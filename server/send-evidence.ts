import { one, type DB } from "./db.js";
import { imapClient } from "./providers.js";

export function emptySendEvidence() {
  return {
    smtp: { status: "unknown" as string, acceptedCount: 0, rejectedCount: 0, observedAt: null as string | null },
    sent: { status: "unchecked" as string, observedAt: null as string | null, folder: null as string | null, uid: null as number | null, uidValidity: null as string | null },
    delivery: { status: "unverified", source: null },
    messageId: null as string | null,
    sentChecks: 0,
  };
}

type Evidence = ReturnType<typeof emptySendEvidence>;

export async function readSendEvidence(db: DB, executionId: string) {
  const row = await one(db, "SELECT evidence,next_check FROM send_evidence WHERE execution_id=$1", [executionId]);
  return {
    ...(row ? JSON.parse(row.evidence) as Evidence : emptySendEvidence()),
    nextSentCheckAt: row?.next_check ?? null,
  };
}

export async function saveSendEvidence(db: DB, executionId: string, evidence: Evidence) {
  const nextCheck = evidence.sentChecks > 0 && evidence.sentChecks < 3 &&
    ["not_found", "provider_unavailable"].includes(evidence.sent.status)
    ? new Date(Date.now() + evidence.sentChecks * 5 * 60000)
    : null;
  await db.query(`INSERT INTO send_evidence(execution_id,evidence,next_check) VALUES($1,$2,$3)
    ON CONFLICT(execution_id) DO UPDATE SET evidence=excluded.evidence,next_check=excluded.next_check`,
    [executionId, JSON.stringify(evidence), nextCheck]);
}

export async function reconcileSentCopies(db: DB) {
  const { rows } = await db.query(`SELECT e.execution_id,d.mailbox_id,e.evidence
    FROM send_evidence e JOIN outbox o ON o.id=e.execution_id
    JOIN drafts d ON d.id=o.draft_id
    WHERE e.next_check<=now() AND o.status IN ('Accepted by mail server','Delivery uncertain')
    ORDER BY e.next_check LIMIT 3`);
  for (const row of rows) {
    const box = await one(db, "SELECT * FROM mailboxes WHERE id=$1", [row.mailbox_id]);
    const evidence = JSON.parse(row.evidence) as Evidence;
    if (!box || box.demo || !evidence.messageId) continue;
    evidence.sent = await inspectSent(box, evidence.messageId);
    evidence.sentChecks++;
    await saveSendEvidence(db, row.execution_id, evidence);
  }
}

export async function inspectSent(box: any, messageId: string, raw?: Buffer): Promise<Evidence["sent"]> {
  const observation = { ...emptySendEvidence().sent, observedAt: new Date().toISOString() };
  try {
    const client = await imapClient(box);
    try {
      await client.connect();
      const folders = (await client.list()).filter((folder) => folder.specialUse === "\\Sent");
      if (folders.length !== 1) return { ...observation, status: "folder_unavailable" };
      const folder = folders[0].path;
      const lock = await client.getMailboxLock(folder);
      try {
        const lookup = async () => {
          const matches = await client.search({ header: { "message-id": messageId } }, { uid: true });
          for (const uid of matches || []) {
            const message = await client.fetchOne(uid, { envelope: true }, { uid: true });
            if (message && message.envelope?.messageId === messageId) return uid;
          }
        };
        let uid = await lookup();
        if (!uid && raw) {
          await client.append(folder, raw, ["\\Seen"]);
          uid = await lookup();
        }
        if (!uid || !client.mailbox) return { ...observation, folder, status: "not_found" };
        return { ...observation, folder, status: "present", uid, uidValidity: String(client.mailbox.uidValidity) };
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => client.close());
    }
  } catch {
    return { ...observation, status: "provider_unavailable" };
  }
}
