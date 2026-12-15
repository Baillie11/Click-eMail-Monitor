import { type DB, one } from "./db.js";
import { digest } from "./security.js";

export function requiresOutreach(
  email: string,
  content: { purpose?: string; subject: string; body: string },
) {
  return (
    content.purpose === "marketing" ||
    /^(partnerships?|sponsorships?)@puzzlepath\.com\.au$/i.test(email) ||
    /\b(unsubscribe|opt[ -]?out|partner(?:ship)? opportunity|sponsorship proposal)\b/i.test(
      content.subject + "\n" + newText(content.body),
    )
  );
}

export function newText(body: string) {
  return body
    .split(
      /^[ \t]*(?:>|On .+wrote:|From:|_{4,}|-{2,}\s*(?:Original Message|Forwarded message)|--\s*$)/im,
      1,
    )[0]
    .trim();
}

export function clearOptOut(body: string) {
  return /^(?:please[ ,]+)?(?:unsubscribe(?: me| us)?|remove (?:me|us) from (?:your|the) (?:mailing )?list|stop (?:emailing|contacting) (?:me|us)|do not (?:email|contact) (?:me|us)|opt[ -]?out)(?:[, ]+please)?[.! ]*$/i.test(
    newText(body).split(/\r?\n/, 1)[0].trim(),
  );
}

export async function suppressReply(db: DB, workspaceId: string, message: any) {
  const recipient = message.sender.trim().toLowerCase();
  if (
    !recipient ||
    !clearOptOut(message.body) ||
    !/^[^\s@]+@[^\s@]+$/.test(recipient)
  )
    return;
  await db.query(
    "INSERT INTO outreach_opt_outs(workspace_id,recipient_key,recipient,recorded_by) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
    [workspaceId, digest(recipient), recipient, message.id],
  );
}

export async function backfillOptOuts(db: DB) {
  if (await one(db, "SELECT version FROM migration_versions WHERE version=8"))
    return;
  let after = "";
  for (;;) {
    const { rows } = await db.query(
      `SELECT m.id,m.sender,left(m.body,4096) AS body,b.workspace_id
       FROM messages m JOIN mailboxes b ON b.id=m.mailbox_id
       WHERE m.id>$1 AND UPPER(m.folder)='INBOX' ORDER BY m.id LIMIT 200`,
      [after],
    );
    for (const row of rows) await suppressReply(db, row.workspace_id, row);
    if (rows.length < 200) break;
    after = rows[rows.length - 1].id;
  }
  await db.query(
    "INSERT INTO migration_versions(version) VALUES(8) ON CONFLICT DO NOTHING",
  );
}
