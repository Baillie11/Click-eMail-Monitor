import { sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { one, type DB } from "./db.js";
import { digest } from "./security.js";
import { readSendEvidence } from "./send-evidence.js";

const columns = [
  "Message ID",
  "Accepted at (UTC)",
  "Mailbox",
  "Recipients",
  "Subject",
  "Draft ID",
  "Execution ID",
];
const targetSchema = z.object({
  workspaceId: z.string().min(1).max(64),
  spreadsheetId: z.string().regex(/^[A-Za-z0-9_-]+$/),
  tab: z.string().min(1).max(100),
  credentialFile: z.string().min(1),
  consentTabs: z.array(z.string().min(1).max(100)).min(1).max(25).optional(),
});
const credentialSchema = z.object({
  client_email: z.string().email(),
  private_key: z.string().min(1),
});

async function registerToken(file: string, send: typeof fetch) {
  const credential = credentialSchema.parse(
    JSON.parse(await readFile(file, "utf8")),
  );
  const issuer = "https://oauth2.googleapis.com/token";
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = encode({
    iss: credential.client_email,
    scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: issuer,
    iat: now,
    exp: now + 300,
  });
  const unsigned = encode({ alg: "RS256", typ: "JWT" }) + "." + claims;
  const assertion =
    unsigned +
    "." +
    sign("RSA-SHA256", Buffer.from(unsigned), credential.private_key).toString(
      "base64url",
    );
  const response = await send(issuer, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok)
    throw new Error("Google rejected the outreach register credentials.");
  return z
    .object({ access_token: z.string().min(1) })
    .parse(await response.json()).access_token;
}

export async function registerConsent(
  workspaceId: string,
  setting = process.env.OUTREACH_GOOGLE_REGISTER,
  send: typeof fetch = fetch,
) {
  if (!setting) return null;
  const target = targetSchema.parse(JSON.parse(setting));
  if (target.workspaceId !== workspaceId || !target.consentTabs) return null;
  const token = await registerToken(target.credentialFile, send);
  const params = new URLSearchParams({ valueRenderOption: "FORMULA" });
  for (const tab of target.consentTabs)
    params.append("ranges", "'" + tab.replaceAll("'", "''") + "'!C:L");
  const response = await send(
    `https://sheets.googleapis.com/v4/spreadsheets/${target.spreadsheetId}/values:batchGet?${params}`,
    {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    },
  );
  if (!response.ok)
    throw new Error("The outreach consent register could not be read.");
  const { valueRanges } = z
    .object({
      valueRanges: z.array(
        z.object({ values: z.array(z.array(z.unknown())).default([]) }),
      ),
    })
    .parse(await response.json());
  if (valueRanges.length !== target.consentTabs.length)
    throw new Error(
      "The outreach consent register returned incomplete results.",
    );
  const records = new Map<
    string,
    Array<{ tab: string; row: number; evidence: string }>
  >();
  for (const [tabIndex, { values }] of valueRanges.entries()) {
    if (values[0]?.[0] !== "Email" || values[0]?.[9] !== "Consent basis")
      throw new Error("The outreach consent register layout has changed.");
    for (const [index, cells] of values.slice(1).entries()) {
      if (typeof cells[0] !== "string") continue;
      const recipient = cells[0].trim().toLowerCase();
      const matches = records.get(recipient) ?? [];
      matches.push({
        tab: target.consentTabs[tabIndex],
        row: index + 2,
        evidence: typeof cells[9] === "string" ? cells[9].trim() : "",
      });
      records.set(recipient, matches);
    }
  }
  return records;
}

export async function syncOutreachRegister(
  db: DB,
  setting = process.env.OUTREACH_GOOGLE_REGISTER,
  send: typeof fetch = fetch,
) {
  if (!setting) return;
  const target = targetSchema.parse(JSON.parse(setting));
  const targetId = digest(
    JSON.stringify([target.workspaceId, target.spreadsheetId, target.tab]),
  );
  const smtpStatus =
    db.dialect === "mysql"
      ? "JSON_UNQUOTE(JSON_EXTRACT(e.evidence,'$.smtp.status'))"
      : "(CAST(e.evidence AS jsonb)->'smtp'->>'status')";
  const row = await one(
    db,
    `SELECT o.id,d.id AS draft_id,d.content,b.email
    FROM outreach_approvals a JOIN outbox o ON o.id=a.execution_id
    JOIN send_evidence e ON e.execution_id=o.id
    JOIN drafts d ON d.id=o.draft_id JOIN mailboxes b ON b.id=d.mailbox_id
    LEFT JOIN outreach_register_rows r ON r.target_id=$1 AND r.execution_id=o.id
    WHERE b.workspace_id=$2 AND b.demo=false AND o.status='Accepted by mail server'
      AND ${smtpStatus}='accepted' AND r.synced_at IS NULL
    ORDER BY o.completed_at,o.id LIMIT 1`,
    [targetId, target.workspaceId],
  );
  if (!row) return;
  const evidence = await readSendEvidence(db, row.id);
  if (!evidence.messageId || !evidence.smtp.observedAt)
    throw new Error("Accepted outreach is missing its SMTP receipt.");

  const token = await registerToken(target.credentialFile, send);
  const tab = "'" + target.tab.replaceAll("'", "''") + "'!";
  async function sheet(range: string, values?: string[]) {
    const url =
      "https://sheets.googleapis.com/v4/spreadsheets/" +
      target.spreadsheetId +
      "/values/" +
      encodeURIComponent(tab + range);
    const response = await send(
      url + (values ? "?valueInputOption=RAW" : "?valueRenderOption=FORMULA"),
      {
        method: values ? "PUT" : "GET",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: values ? JSON.stringify({ values: [values] }) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!response.ok)
      throw new Error(
        "Google Sheets rejected the outreach register operation.",
      );
    return values
      ? undefined
      : z
          .object({ values: z.array(z.array(z.unknown())).default([]) })
          .parse(await response.json()).values;
  }
  const rows = (await sheet("A:G"))!;
  if (!columns.every((column, index) => rows[0]?.[index] === column))
    throw new Error(
      "The outreach register headers do not match the configured layout.",
    );
  const existingIndex = rows.findIndex(
    (cells) => cells[0] === evidence.messageId,
  );
  if (existingIndex < 0) {
    const rowNumber = await db.transaction(async (tx) => {
      await one(tx, "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
        target.workspaceId,
      ]);
      const reserved = await one(
        tx,
        "SELECT row_number FROM outreach_register_rows WHERE target_id=$1 AND execution_id=$2",
        [targetId, row.id],
      );
      if (reserved) return reserved.row_number as number;
      const latest = await one(
        tx,
        "SELECT MAX(row_number) AS last_row FROM outreach_register_rows WHERE target_id=$1",
        [targetId],
      );
      const next = Math.max(rows.length, Number(latest?.last_row ?? 0)) + 1;
      await tx.query(
        "INSERT INTO outreach_register_rows(target_id,execution_id,row_number) VALUES($1,$2,$3)",
        [targetId, row.id, next],
      );
      return next;
    });
    const range = `A${rowNumber}:G${rowNumber}`;
    const reservedCells = (await sheet(range))?.[0] ?? [];
    if (reservedCells[0] !== evidence.messageId) {
      if (reservedCells.some((cell) => cell !== "" && cell != null))
        throw new Error("The reserved outreach register row is occupied.");
      await sheet(range, [
        evidence.messageId,
        evidence.smtp.observedAt,
        row.email,
        [
          ...row.content.to,
          ...(row.content.cc ?? []),
          ...(row.content.bcc ?? []),
        ].join(", "),
        row.content.subject,
        row.draft_id,
        row.id,
      ]);
    }
  } else {
    await db.query(
      `INSERT INTO outreach_register_rows(target_id,execution_id,row_number)
      VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
      [targetId, row.id, existingIndex + 1],
    );
  }
  await db.query(
    "UPDATE outreach_register_rows SET synced_at=now() WHERE target_id=$1 AND execution_id=$2",
    [targetId, row.id],
  );
}
