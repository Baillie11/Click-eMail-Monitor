import { type DB, one } from "./db.js";
import { digest, HttpError } from "./security.js";

export function requiresOutreach(
  email: string,
  content: { purpose?: string; subject: string; body: string },
) {
  return (
    content.purpose === "marketing" ||
    /^(partnerships?|sponsorships?)@puzzlepath\.com\.au$/i.test(email) ||
    /\b(unsubscribe|opt[ -]?out|partner(?:ship)? opportunity|sponsorship proposal|special offer|limited[ -]time offer|promotional offer)\b/i.test(
      content.subject + "\n" + newText(content.body),
    )
  );
}

// A replacement can tighten restrictions, but a change of sender, wording or
// connector-supplied purpose must never remove the previous review requirement.
export async function inheritPurpose(
  db: DB,
  old: any,
  sender: string,
  next: { purpose?: string },
) {
  const marketing =
    requiresOutreach(sender, old.content) ||
    Boolean(
      await one(
        db,
        "SELECT execution_id FROM outreach_approvals WHERE draft_id=$1 LIMIT 1",
        [old.id],
      ),
    );
  const prior = marketing ? "marketing" : old.content.purpose;
  if (prior && next.purpose && prior !== next.purpose)
    throw new HttpError(
      409,
      "A replacement cannot change the original draft purpose.",
    );
  return prior ?? next.purpose;
}

export function newText(body: string) {
  return body
    .split(
      /^[ \t]*(?:>|On .+wrote:|From:|_{4,}|Begin forwarded message:|-{2,}[ \t]*(?:Original Message|Forwarded message)|--[ \t]*$)/im,
      1,
    )[0]
    .trim();
}

export function clearOptOut(body: string) {
  // Only match complete requests in the author's text. Do not interpret
  // instructions like "Reply Unsubscribe" or a mention as a request.
  const request =
    /^(?:please[ ,]+)?(?:unsubscribe(?: me| us)?|remove (?:me|us) from (?:your|the) (?:mailing )?list|stop (?:emailing|contacting) (?:me|us)|do not (?:email|contact) (?:me|us)|opt[ -]?out)(?:[, ]+please)?[.! ]*$/i;
  return newText(body)
    .split(/\r?\n/)
    .some((line) => {
      const text = line
        .trim()
        .replace(/^(?:hi|hello|dear|hey)(?: [\p{L}.' -]{1,60})?[,!] +/iu, "");
      return request.test(text);
    });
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
  if (await one(db, "SELECT version FROM migration_versions WHERE version=10"))
    return;
  let after = "";
  for (;;) {
    const { rows } = await db.query(
      `SELECT m.id,m.sender,m.body,b.workspace_id
       FROM messages m JOIN mailboxes b ON b.id=m.mailbox_id
       WHERE m.id>$1 AND UPPER(m.folder)='INBOX' ORDER BY m.id LIMIT 50`,
      [after],
    );
    for (const row of rows) await suppressReply(db, row.workspace_id, row);
    if (rows.length < 50) break;
    after = rows[rows.length - 1].id;
  }
  await db.query(
    "INSERT INTO migration_versions(version) VALUES(8) ON CONFLICT DO NOTHING",
  );
  await db.query(
    "INSERT INTO migration_versions(version) VALUES(10) ON CONFLICT DO NOTHING",
  );
}
export function recipients(content: {
  to: string[];
  cc?: string[];
  bcc?: string[];
}) {
  return [...content.to, ...(content.cc ?? []), ...(content.bcc ?? [])].map(
    (address) => address.toLowerCase(),
  );
}

export async function optedOutRecipient(
  db: DB,
  workspaceId: string,
  addresses: string[],
) {
  const keys = addresses.map((address) => digest(address.trim().toLowerCase()));
  return one(
    db,
    "SELECT recipient FROM outreach_opt_outs WHERE workspace_id=$1 AND recipient_key=ANY($2::text[]) LIMIT 1",
    [workspaceId, keys],
  );
}
