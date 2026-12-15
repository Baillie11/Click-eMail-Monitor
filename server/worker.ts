import { requiresOutreach, suppressReply, optedOutRecipient, recipients } from "./outreach-policy.js";
import { hasProtectedFlags } from "./automation-trash.js";
import { processAutomation, queuePolledTrash, recordIncomingMatches } from "./automation.js";
import { type DB, one } from "./db.js";
import { id, safeMailError, HttpError } from "./security.js";
import { imapClient, smtpClient, parseMessage, compose } from "./providers.js";
import { matches, approvalHash, checkDraftApprovalConnection } from "./mail-service.js";
import { mailbox, audit } from "./access.js";
import { syncContacts } from "./contact-sync.js";
import { syncOutreachRegister } from "./outreach-register.js";
import { recheckOutreach } from "./outreach.js";
import { config } from "./config.js";
import { recordBounce, emptySendEvidence, inspectSent, readSendEvidence, reconcileSentCopies, saveSendEvidence } from "./send-evidence.js";
export async function storeMessage(
  db: DB,
  box: any,
  folder: string,
  validity: string,
  uid: number,
  message: any,
) {
  const mid = id();
  const m = await one(
    db,
    `INSERT INTO messages(id,mailbox_id,folder,uidvalidity,uid,message_id,thread_key,subject,sender,recipients,received_at,unread,body,html,attachments,headers,protected_flags,incoming_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT(mailbox_id,folder,uidvalidity,uid) DO UPDATE SET unread=excluded.unread,protected_flags=excluded.protected_flags RETURNING *`,
    [
      mid,
      box.id,
      folder,
      validity,
      uid,
      message.messageId,
      message.threadKey || `${box.id}:${folder}:${validity}:${uid}`,
      message.subject,
      message.sender,
      JSON.stringify(message.recipients),
      message.receivedAt,
      message.unread,
      message.body,
      message.html,
      JSON.stringify(message.attachments),
      JSON.stringify(message.headers),
      Boolean(message.protectedFlags),
      message.incomingAt ?? null,
    ],
  );
  const storedFolder = await one(db, "SELECT special_use FROM folders WHERE mailbox_id=$1 AND path=$2", [box.id, folder]);
  if (["\\Trash", "\\Sent"].includes(storedFolder?.special_use)) return m;
  if (folder.toUpperCase() === "INBOX") {
    await suppressReply(db, box.workspace_id, m);
    await recordBounce(db, box, m, message.parsed);
  }
  const rules = (
    await db.query("SELECT * FROM rules WHERE mailbox_id=$1 AND enabled=true", [
      box.id,
    ])
  ).rows;
  for (const r of rules) {
    if (matches(r.criteria, m))
      await db.query(
        "INSERT INTO alerts(id,mailbox_id,rule_id,message_id) VALUES($1,$2,$3,$4) ON CONFLICT(rule_id,message_id) DO NOTHING",
        [id(), box.id, r.id, m.id],
      );
  }
  return m;
}
export async function syncMailbox(db: DB, box: any, makeClient = imapClient) {
  const client = await makeClient(box, db);
  let imported = 0;
  const coverage = [];
  try {
    await client.connect();
    const folders = await client.list();
    const available = folders.filter((f) => !f.flags.has("\\Noselect"));
    await db.query(
      "DELETE FROM folders WHERE mailbox_id=$1 AND NOT(path=ANY($2::text[]))",
      [box.id, available.map((f) => f.path)],
    );
    for (const f of available) {
      const lock = await client.getMailboxLock(f.path);
      try {
        if (!client.mailbox) throw new Error("Folder could not be selected.");
        const validity = String(client.mailbox.uidValidity);
        await db.transaction(async (tx) => {
          const prev = await one(
            tx,
            "SELECT * FROM folders WHERE mailbox_id=$1 AND path=$2",
            [box.id, f.path],
          );
          if (prev && prev.uidvalidity !== validity) {
            await tx.query("DELETE FROM folder_import_gaps WHERE mailbox_id=$1 AND folder=$2", [box.id, f.path]);
            await tx.query(
              "DELETE FROM messages WHERE mailbox_id=$1 AND folder=$2",
              [box.id, f.path],
            );
          }
          await tx.query(
            `INSERT INTO folders(mailbox_id,path,special_use,uidvalidity) VALUES($1,$2,$3,$4) ON CONFLICT(mailbox_id,path) DO UPDATE SET special_use=excluded.special_use,last_uid=CASE WHEN folders.uidvalidity=excluded.uidvalidity THEN folders.last_uid ELSE 0 END,uidvalidity=excluded.uidvalidity`,
            [box.id, f.path, f.specialUse || null, validity],
          );
        });
        const folder = await one(
          db,
          "SELECT * FROM folders WHERE mailbox_id=$1 AND path=$2",
          [box.id, f.path],
        );
        const since = new Date(Date.now() - box.settings.importDays * 86400000);
        const found = await client.search(
          { since, uid: `${Number(folder.last_uid) + 1}:*` },
          { uid: true },
        );
        if (!found) throw new Error("Folder search failed.");
        const remaining = found
          .filter((u) => u > Number(folder.last_uid))
          .sort((a, b) => a - b);
        const uids = remaining.slice(0, 100);
        const scope = [box.id, f.path, validity];
        const gapFilter = "mailbox_id=$1 AND folder=$2 AND uidvalidity=$3";
        // Retry a bounded rotating set without consuming the new-mail page.
        const retry = (await db.query(
          `SELECT uid FROM folder_import_gaps WHERE ${gapFilter} AND uid<=$4 ORDER BY checked_at,uid LIMIT 20`,
          [...scope, folder.last_uid],
        )).rows.map(row => Number(row.uid));
        const known = new Set((await db.query(
          `SELECT uid FROM messages WHERE ${gapFilter} AND uid=ANY($4::bigint[])`,
          [...scope, [...retry, ...uids]],
        )).rows.map(row => Number(row.uid)));
        for (const uid of [...retry, ...uids]) {
          const key = [...scope, uid];
          const retrying = uid <= Number(folder.last_uid);
          if (!known.has(uid)) {
            const envelope = await client.fetchOne(
              uid,
              { size: true, flags: true, internalDate: true },
              { uid: true },
            );
            if (!envelope) {
              if (!retrying) throw new Error("Message metadata unavailable.");
              // A failed FETCH alone is not proof the gap disappeared.
              const present = await client.search({ uid: String(uid) }, { uid: true });
              if (!present || present.includes(uid)) throw new Error("Skipped UID could not be verified.");
            } else if ((envelope.size ?? Infinity) > config.maxMessageBytes) {
              // Persist the gap before advancing. An interrupted sync will
              // revisit the UID without losing evidence of incomplete coverage.
              await db.query(`INSERT INTO folder_import_gaps(mailbox_id,folder,uidvalidity,uid)
                VALUES($1,$2,$3,$4) ON CONFLICT(mailbox_id,folder,uidvalidity,uid) DO UPDATE SET checked_at=now()`, key);
              continue;
            } else {
              const item = await client.fetchOne(
                uid,
                { source: { start: 0, maxLength: config.maxMessageBytes + 1 } },
                { uid: true },
              );
              if (!item || !item.source) throw new Error("Message source unavailable.");
              const msg = await parseMessage(item.source);
              // Never retain a new message without its suppression and alert checks.
              await db.transaction(tx => storeMessage(tx, box, f.path, validity, uid, {
                ...msg,
                unread: !envelope.flags?.has("\\Seen"),
                protectedFlags: hasProtectedFlags(envelope.flags),
                incomingAt: envelope.internalDate ? new Date(envelope.internalDate) : undefined,
              }));
              imported++;
            }
          }
          await db.query(`DELETE FROM folder_import_gaps WHERE ${gapFilter} AND uid=$4`, key);
        }
        // Advance only after the whole page was accounted for. Known UIDs
        // are skipped on retry so a partial page does not duplicate mail.
        if (uids.length) await db.query(
          "UPDATE folders SET last_uid=$1 WHERE mailbox_id=$2 AND path=$3",
          [uids.at(-1), box.id, f.path],
        );
        const skipped = Number((await one(db, `SELECT count(*) AS total FROM folder_import_gaps WHERE ${gapFilter}`, scope)).total);
        coverage.push({
          path: f.path, specialUse: f.specialUse || null, uidValidity: validity,
          lastUid: uids.at(-1) ?? Number(folder.last_uid), pageSize: 100,
          remaining: remaining.length - uids.length, skippedOversize: skipped,
        });
        // Refresh flags/deletions for the bounded retained window without changing read state.
        const retained = (
          await db.query(
            "SELECT uid FROM messages WHERE mailbox_id=$1 AND folder=$2 AND uidvalidity=$3",
            [box.id, f.path, validity],
          )
        ).rows.map((r) => Number(r.uid));
        for (let i = 0; i < retained.length; i += 200) {
          const batch = retained.slice(i, i + 200),
            seen: number[] = [];
          for await (const item of client.fetch(
            batch,
            { uid: true, flags: true },
            { uid: true },
          )) {
            seen.push(item.uid);
            await db.query(
              "UPDATE messages SET unread=$1,protected_flags=$6 WHERE mailbox_id=$2 AND folder=$3 AND uidvalidity=$4 AND uid=$5",
              [!item.flags?.has("\\Seen"), box.id, f.path, validity, item.uid, hasProtectedFlags(item.flags)],
            );
          }
          const removed = batch.filter((u) => !seen.includes(u));
          if (removed.length)
            await db.query(
              "DELETE FROM messages WHERE mailbox_id=$1 AND folder=$2 AND uid=ANY($3::bigint[])",
              [box.id, f.path, removed],
            );
        }
      } finally {
        lock.release();
      }
    }
  } finally {
    await client.logout().catch(() => client.close());
  }
  await db.query(`INSERT INTO mailbox_coverage(mailbox_id,checked_at,report) VALUES($1,now(),$2)
    ON CONFLICT(mailbox_id) DO UPDATE SET checked_at=excluded.checked_at,report=excluded.report`,
    [box.id, JSON.stringify({ folders: coverage, imported })]);
  return imported;
}
export async function claimMailbox(db: DB, owner: string) {
  return db.transaction(async (tx) => {
    const b = await one(
      tx,
      `SELECT * FROM mailboxes WHERE paused=false AND demo=false AND next_check<=now() AND (lease_until IS NULL OR lease_until<now()) ORDER BY next_check FOR UPDATE SKIP LOCKED LIMIT 1`,
    );
    if (!b) return;
    await tx.query(
      "UPDATE mailboxes SET lease_until=now()+interval '2 minutes',lease_owner=$1 WHERE id=$2",
      [owner, b.id],
    );
    return b;
  });
}
export async function recoverOutbox(db: DB) {
  const stale = await db.transaction(async (tx) => {
    const stale = (
      await tx.query(
        `UPDATE outbox SET status='Delivery uncertain',result='Worker stopped during sending. Reconcile with Sent folder before any resend.',completed_at=now() WHERE status='Sending' AND started_at<now()-interval '5 minutes' RETURNING id,draft_id`,
      )
    ).rows;
    for (const s of stale)
      await tx.query(
        `UPDATE drafts SET status='Delivery uncertain' WHERE id=$1`,
        [s.draft_id],
      );
    return stale;
  });
  for (const job of stale) {
    const box = await one(db, "SELECT b.* FROM drafts d JOIN mailboxes b ON b.id=d.mailbox_id WHERE d.id=$1", [job.draft_id]);
    if (!box || box.demo) continue;
    const evidence = await readSendEvidence(db, job.id);
    evidence.messageId ??= `<${job.id}@${box.email.split("@")[1]}>`;
    evidence.sent = await inspectSent(box, evidence.messageId, undefined, db);
    evidence.sentChecks++;
    await saveSendEvidence(db, job.id, evidence);
  }
}
// Fence every sync database operation. An expired/replaced worker may finish a
// network read but cannot commit stale data after another worker takes the lease.
export function leasedDatabase(db: DB, mid: string, owner: string): DB {
  const fence = async (tx: DB) => {
    const valid = await one(
      tx,
      "SELECT id FROM mailboxes WHERE id=$1 AND lease_owner=$2 AND lease_until>now() FOR UPDATE",
      [mid, owner],
    );
    if (!valid) throw new Error("Mailbox sync lease was lost.");
  };
  return {
    dialect: db.dialect,
    query: async (s, v) =>
      db.transaction(async (tx) => {
        await fence(tx);
        return tx.query(s, v);
      }),
    transaction: async (fn) =>
      db.transaction(async (tx) => {
        await fence(tx);
        return fn(tx);
      }),
    close: async () => {},
  };
}
class OutreachHeld extends Error {}

export async function sendNext(
  db: DB,
  send?: (box: any, draft: any) => Promise<string>,
) {
  const next = await one(db, "SELECT id,draft_id FROM outbox WHERE status='Approved' ORDER BY id LIMIT 1");
  if (!next) return;
  const item = await db.transaction(async (tx) => {
    const d = await one(tx, "SELECT * FROM drafts WHERE id=$1 FOR UPDATE SKIP LOCKED", [next.draft_id]);
    if (!d) return;
    const o = await one(
      tx,
      "SELECT * FROM outbox WHERE id=$1 AND status='Approved' FOR UPDATE",
      [next.id],
    );
    if (!o) return;
    const b = await one(tx, "SELECT * FROM mailboxes WHERE id=$1 FOR UPDATE", [
      d.mailbox_id,
    ]);
    try {
      const approver = await mailbox(tx, d.approved_by, d.mailbox_id, true);
      await checkDraftApprovalConnection(tx, d, approver, d.approved_by);
      if (
        (d.content.from && d.content.from !== b.email) ||
        o.version !== d.version ||
        o.content_hash !== approvalHash(d) ||
        d.approved_hash !== o.content_hash ||
        d.status !== "Approved"
      )
        throw new Error("Approval is no longer valid.");
    } catch {
      await tx.query(
        `UPDATE outbox SET status='Failed',completed_at=now(),result='Approval or mailbox permission is no longer valid.' WHERE id=$1`,
        [o.id],
      );
      await tx.query(
        `UPDATE drafts SET status='Needs review' WHERE id=$1`,
        [d.id],
      );
      return;
    }
    const outreach = await one(tx, "SELECT execution_id FROM outreach_approvals WHERE execution_id=$1", [o.id]);
    if (await optedOutRecipient(tx, b.workspace_id, recipients(d.content))) {
      await tx.query("UPDATE outbox SET status='Failed',completed_at=now(),result='Recipient opted out before submission.' WHERE id=$1", [o.id]);
      await tx.query("UPDATE drafts SET status='Failed' WHERE id=$1", [d.id]);
      await audit(tx, b.workspace_id, null, "send.outreach_opt_out", o.id);
      return;
    }
    await tx.query(
      `UPDATE outbox SET status='Sending',started_at=now() WHERE id=$1`,
      [o.id],
    );
    await tx.query(`UPDATE drafts SET status='Sending' WHERE id=$1`, [d.id]);
    return { o, d, b, outreach };
  });
  if (!item) return;
  const { o, d, b, outreach } = item;
  const preflight = async () => {
    try {
      if (outreach) {
        await recheckOutreach(db, b.workspace_id, d.content, o.id);
      } else if (requiresOutreach(b.email, d.content) ||
                 await optedOutRecipient(db, b.workspace_id, recipients(d.content))) {
        throw new OutreachHeld();
      }
    } catch {
      // Missing evidence or an unavailable lookup must never fall through to SMTP.
      throw new OutreachHeld();
    }
  };
  let status = "Accepted by mail server",
    result = "";
  const evidence = emptySendEvidence();
  try {
    if (send || b.demo) await preflight();
    if (send) result = await send(b, d);
    else if (b.demo) {
      result = "DEMO: simulated acceptance; no email was sent.";
      evidence.smtp.status = "simulated";
      evidence.sent.status = "simulated";
    } else {
      const messageId = `<${o.id}@${b.email.split("@")[1]}>`;
      evidence.messageId = messageId;
      const raw = await compose(b, d.content, messageId);
      const transport = await smtpClient(b, db);
      try {
        await preflight();
        const sent = await transport.sendMail({
          envelope: {
            from: b.email,
            to: [...d.content.to, ...d.content.cc, ...d.content.bcc],
          },
          raw,
        });
        evidence.smtp = {
          status: sent.accepted.length ? sent.rejected.length ? "partially_accepted" : "accepted" : "rejected",
          accepted: sent.accepted.map(String), rejected: sent.rejected.map(String),
          acceptedCount: sent.accepted.length,
          rejectedCount: sent.rejected.length,
          observedAt: new Date().toISOString(),
        };
        result = sent.rejected.length
          ? "SMTP accepted some recipients; others were rejected. Reconcile before resending."
          : "Accepted by SMTP server; delivery is not confirmed.";
        if (!sent.accepted.length) {
          status = "Failed";
          result = "SMTP accepted no recipients.";
        }
      } finally {
        transport.close();
      }
      await saveSendEvidence(db, o.id, evidence);
      if (evidence.smtp.acceptedCount) {
        evidence.sent = await inspectSent(b, messageId, b.settings.serverSavesSent ? undefined : raw, db);
        evidence.sentChecks++;
        const { folder, uid, uidValidity } = evidence.sent;
        if (folder && uid && uidValidity && raw.length <= config.maxMessageBytes) {
          try {
            const message = await parseMessage(raw);
            await db.transaction(async tx => {
              await tx.query(
                "INSERT INTO folders(mailbox_id,path,special_use,uidvalidity) VALUES($1,$2,$3,$4) ON CONFLICT(mailbox_id,path) DO NOTHING",
                [b.id, folder, "\\Sent", uidValidity],
              );
              const known = await one(tx, "SELECT uidvalidity,special_use FROM folders WHERE mailbox_id=$1 AND path=$2 FOR UPDATE", [b.id, folder]);
              if (known?.uidvalidity !== uidValidity) return;
              if (known.special_use !== "\\Sent")
                await tx.query("UPDATE folders SET special_use=$3 WHERE mailbox_id=$1 AND path=$2", [b.id, folder, "\\Sent"]);
              await storeMessage(tx, b, folder, uidValidity, uid, { ...message, unread: false });
            });
          } catch {
            // The provider copy is already present and will be imported by normal mailbox sync.
            console.error("Sent copy could not be indexed immediately.");
          }
        }
      }
    }
  } catch (e: any) {
    const definite = e instanceof OutreachHeld ||
      ["EAUTH", "EDNS", "ETLS"].includes(e.code) ||
      Number(e.responseCode) >= 400;
    status = definite ? "Failed" : "Delivery uncertain";
    result = e instanceof OutreachHeld ? "Outreach held before SMTP. Check consent, suppression, unsubscribe instructions and prior correspondence." : definite
      ? safeMailError(e, b.provider)
      : "Sending ended without a definitive result. Check the provider Sent folder or logs before creating another reply.";
    if (evidence.smtp.status === "unknown" && definite)
      evidence.smtp = { ...evidence.smtp, status: "failed", observedAt: new Date().toISOString() };
    if (!definite && evidence.messageId) {
      evidence.sent = await inspectSent(b, evidence.messageId, undefined, db);
      evidence.sentChecks++;
    }
  }
  await db.transaction(async (tx) => {
    await saveSendEvidence(tx, o.id, evidence);
    await tx.query(
      "UPDATE outbox SET status=$1,result=$2,completed_at=now() WHERE id=$3",
      [status, result, o.id],
    );
    await tx.query("UPDATE drafts SET status=$1 WHERE id=$2", [status, d.id]);
    await audit(tx, b.workspace_id, null, "send." + status, o.id);
  });
}
// Manual and scheduled checks share the same lease, heartbeat and failure handling.
export async function checkMailboxNow(db: DB, user: string, mid: string, sync = syncMailbox) {
  const owner = id();
  const box = await db.transaction(async (tx) => {
    await mailbox(tx, user, mid);
    const b = await one(tx, "SELECT * FROM mailboxes WHERE id=$1 FOR UPDATE", [mid]);
    if (!b || b.demo) throw new HttpError(400, "Demo mailboxes cannot check for new email.");
    const busy = await one(tx, "SELECT id FROM mailboxes WHERE id=$1 AND lease_until>now()", [mid]);
    if (busy) throw new HttpError(409, "This mailbox is already being checked. Please try again shortly.");
    await tx.query("UPDATE mailboxes SET lease_until=now()+interval '2 minutes',lease_owner=$1 WHERE id=$2", [owner, mid]);
    return b;
  });
  return runMailboxCheck(db, box, owner, sync);
}
async function runMailboxCheck(db: DB, box: any, owner: string, sync = syncMailbox) {
    const heartbeat = setInterval(() => {
      void db
        .query(
          "UPDATE mailboxes SET lease_until=now()+interval '2 minutes' WHERE id=$1 AND lease_owner=$2",
          [box.id, owner],
        )
        .catch(() => {});
    }, 20000);
    try {
      const imported = await sync(leasedDatabase(db, box.id, owner), box);
      await db.query(
        `UPDATE mailboxes SET status='Connected',last_check=now(),failures=0,next_check=now()+($1*interval '1 second') WHERE id=$2 AND lease_owner=$3`,
        [Math.max(config.minPoll, box.settings.pollSeconds), box.id, owner],
      );
      return { ok: true as const, imported };
    } catch (e) {
      await db.query(
        `UPDATE mailboxes SET status=$1,failures=failures+1,next_check=now()+($2*interval '1 second') WHERE id=$3 AND lease_owner=$4`,
        [
          safeMailError(e, box.provider),
          Math.min(
            86400,
            Math.max(config.minPoll, box.settings.pollSeconds) *
              2 ** Math.min(box.failures + 1, 8),
          ),
          box.id,
          owner,
        ],
      );
      return { ok: false as const, error: safeMailError(e, box.provider) };
    } finally {
      clearInterval(heartbeat);
      await db.query(
        "UPDATE mailboxes SET lease_until=NULL,lease_owner=NULL WHERE id=$1 AND lease_owner=$2",
        [box.id, owner],
      );
    }
}
export async function tick(db: DB, sync = syncMailbox) {
  await recoverOutbox(db);
  await sendNext(db);
  try { await reconcileSentCopies(db); } catch { console.error("Sent copy reconciliation could not complete."); }
  try { await processAutomation(db); } catch { console.error("Standing approval worker could not process the queue."); }
  const owner = id(),
    box = await claimMailbox(db, owner);
  if (box && (await runMailboxCheck(db, box, owner, sync)).ok) {
    try { await recordIncomingMatches(db, box.id); }
    catch { console.error("Incoming monitoring could not evaluate this mailbox check."); }
    try { await queuePolledTrash(db, box.id); }
    catch { console.error("Trash automation could not evaluate this mailbox check."); }
  }
  // CRM outages must not prevent mailbox checks or retention cleanup.
  try {
    const result = await syncContacts(db);
    if (result.failed) console.error("Contact sync delivery failed; will retry on the next worker run.");
  } catch {
    console.error("Contact sync unavailable; check its configuration and migration.");
  }
  await db.query(
    `DELETE FROM messages m USING mailboxes b WHERE m.mailbox_id=b.id AND m.received_at<now()-((b.settings->>'retentionDays')::int*interval '1 day')`,
  );
  await db.query("DELETE FROM sessions WHERE expires_at<now()");
  await db.query("DELETE FROM tokens WHERE expires_at<now()");
  await db.query("DELETE FROM oauth_codes WHERE expires_at<now()");
  await db.query("DELETE FROM oauth_tokens WHERE expires_at<now()");
  await db.query("DELETE FROM oauth_refresh_tokens WHERE expires_at<now()");
  try {
    await syncOutreachRegister(db);
  } catch {
    console.error("Outreach register sync failed; check the Google Sheets connection and register layout.");
  }
}
