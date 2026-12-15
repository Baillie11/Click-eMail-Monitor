import { digest } from "./security.js";
import { one, type DB } from "./db.js";
import { imapClient } from "./providers.js";

type SmtpEvidence = {
  status: string; acceptedCount: number; rejectedCount: number; observedAt: string | null;
  accepted?: string[]; rejected?: string[];
};

export function emptySendEvidence() {
  return {
    smtp: { status: "unknown", acceptedCount: 0, rejectedCount: 0, observedAt: null } as SmtpEvidence,
    sent: { status: "unchecked" as string, observedAt: null as string | null, folder: null as string | null, uid: null as number | null, uidValidity: null as string | null },
    delivery: { status: "unverified", source: null as string | null },
    messageId: null as string | null,
    sentChecks: 0,
  };
}

type Evidence = ReturnType<typeof emptySendEvidence>;

export async function readSendEvidence(db: DB, executionId: string) {
  const row = await one(db, "SELECT evidence,next_check FROM send_evidence WHERE execution_id=$1", [executionId]);
  const evidence = row ? JSON.parse(row.evidence) as Evidence : emptySendEvidence();
  const bounces = (await db.query("SELECT recipient,report_id,observed_at FROM recipient_bounces WHERE execution_id=$1", [executionId])).rows;
  return {
    ...evidence,
    delivery: bounces.length ? { status: "bounced", source: "delivery_status_report", bounces } : evidence.delivery,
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
    evidence.sent = await inspectSent(box, evidence.messageId, undefined, db);
    evidence.sentChecks++;
    await saveSendEvidence(db, row.execution_id, evidence);
  }
}

export async function inspectSent(box: any, messageId: string, raw?: Buffer, db?: DB): Promise<Evidence["sent"]> {
  const observation = { ...emptySendEvidence().sent, observedAt: new Date().toISOString() };
  try {
    const client = await imapClient(box, db);
    try {
      await client.connect();
      const findSent = (folders: Awaited<ReturnType<typeof client.list>>) =>
        folders.filter(folder => folder.specialUse === "\\Sent" && !folder.flags?.has("\\Noselect"));
      let folders = await client.list();
      let sent = findSent(folders);
      if (!sent.length && raw && !folders.some(folder => folder.path.toLowerCase() === "sent" || folder.specialUse === "\\Sent")) {
        // Another send may create the folder first. Resolve it again before appending.
        await client.mailboxCreate("Sent").catch(() => {});
        folders = await client.list();
        sent = findSent(folders);
      }
      if (sent.length !== 1) return { ...observation, status: "folder_unavailable" };
      const folder = sent[0].path;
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

// Only correlate a structured failure report with this mailbox and an accepted
// envelope recipient. Never act on a subject, quoted message or free-text claim.
export async function recordBounce(db: DB, box: any, message: any, parsed: any) {
  if (!message.headers?.deliveryReport || message.headers.returnPath !== "<>" ||
      parsed?.headers?.get("content-type")?.params?.["report-type"] !== "delivery-status") return;
  const part = (type: string) => parsed.attachments.find((a: any) => a.contentType === type)?.content.toString("utf8");
  const report = part("message/delivery-status");
  const original = part("message/rfc822") ?? part("text/rfc822-headers");
  const match = original?.split(/\r?\n\r?\n/, 1)[0].match(/^Message-ID:\s*(<([a-f0-9-]{36})@[^<>\s]+>)\s*$/im);
  if (!report || !match) return;
  const job = await one(db, `SELECT o.id FROM outbox o JOIN drafts d ON d.id=o.draft_id
    WHERE o.id=$1 AND d.mailbox_id=$2`, [match[2], box.id]);
  if (!job) return;
  const evidence = await readSendEvidence(db, job.id);
  if (evidence.messageId !== match[1]) return;
  for (const block of report.split(/\r?\n\r?\n/)) {
    const recipient = block.match(/^Final-Recipient:\s*rfc822;\s*([^\s<>]+)\s*$/im)?.[1].toLowerCase();
    if (!recipient || !/^Action:\s*failed\s*$/im.test(block) || !/^Status:\s*5\./im.test(block) ||
        !evidence.smtp.accepted?.some(a => a.toLowerCase() === recipient)) continue;
    await db.query("INSERT INTO recipient_bounces(execution_id,recipient_key,recipient,report_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [job.id, digest(recipient), recipient, message.id]);
  }
}
