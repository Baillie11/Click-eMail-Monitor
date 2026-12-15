import { newText } from "./outreach-policy.js";
import { z } from "zod";
import { mailbox, workspace } from "./access.js";
import { one, type DB } from "./db.js";
import {
  approveDraftInTransaction,
  connectorFamily,
  getDraft,
  getSendReceipt,
  recipientMatch,
  type DraftConnector,
} from "./mail-service.js";
import { HttpError, digest } from "./security.js";
import { registerConsent } from "./outreach-register.js";

function hasRecordedConsent(records: Array<{ evidence: string }> | undefined) {
  return Boolean(
    records?.length &&
    records.every(({ evidence }) =>
      /^(Express|Inferred):\s*(?!(?:needs review|pending|unknown|n\/a|none|tbd)\b)\S/i.test(
        evidence,
      ),
    ),
  );
}

export async function checkOutreachDraft(
  db: DB,
  user: string,
  connector: DraftConnector,
  draftId: string,
) {
  const draft = await getDraft(db, user, draftId, connector);
  const box = await mailbox(db, user, draft.mailbox_id, true);
  const consent = await registerConsent(box.workspace_id).catch(() => {
    throw new HttpError(503, "The outreach consent register is unavailable.");
  });
  const checks = [];
  for (const recipient of recipients(draft.content)) {
    const history = await checkRecipientCorrespondence(
      db,
      user,
      box.id,
      recipient,
      draft.id,
    );
    checks.push({
      recipient,
      consent: consent
        ? hasRecordedConsent(consent.get(recipient))
          ? "recorded"
          : "on_hold"
        : "requires_review",
      optedOut: history.optedOut,
      correspondenceFound: Boolean(
        history.submission || history.sentCopy || history.outstandingDraft,
      ),
    });
  }
  return { draftId, version: draft.version, status: draft.status, checks };
}

export const outreachBatch = z.object({
  workspaceId: z.string().min(1).max(64),
  verifiedSenderAndUnsubscribe: z.literal(true),
  checkedOptOutsAndCorrespondence: z.literal(true),
  drafts: z
    .array(
      z.object({
        id: z.string().min(1).max(64),
        version: z.number().int().positive(),
        consentReference: z.string().trim().min(1).max(2000),
      }),
    )
    .min(1)
    .max(25)
    .refine(
      (drafts) =>
        new Set(drafts.map((draft) => draft.id)).size === drafts.length,
      "Select each draft once.",
    ),
});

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

export async function recordOutreachOptOut(
  db: DB,
  user: string,
  workspaceId: string,
  address: string,
) {
  const member = await workspace(db, user, workspaceId, true);
  const recipient = address.trim().toLowerCase();
  await db.query(
    `INSERT INTO outreach_opt_outs(workspace_id,recipient_key,recipient,recorded_by)
    VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    [member.workspace_id, digest(recipient), recipient, user],
  );
  return { recipient, optedOut: true };
}

async function correspondence(
  db: DB,
  recipient: string,
  scope: {
    mailboxId?: string;
    workspaceId?: string;
    excludeExecution?: string;
    excludeDraft?: string;
  },
) {
  const matchesDraft = recipientMatch(db, "d.content", "$2");
  const matchesSent = recipientMatch(db, "m.recipients", "$2");
  const filter = scope.mailboxId ? "b.id=$1" : "b.workspace_id=$1";
  const args = [scope.mailboxId ?? scope.workspaceId, recipient.toLowerCase()];
  const submission = await one(
    db,
    `SELECT o.status,o.completed_at
    FROM outbox o JOIN drafts d ON d.id=o.draft_id JOIN mailboxes b ON b.id=d.mailbox_id
    WHERE ${filter} AND ${matchesDraft} AND o.id<>$3
      AND o.status IN ('Approved','Sending','Accepted by mail server','Delivery uncertain')
    ORDER BY o.completed_at DESC,o.id DESC LIMIT 1`,
    [...args, scope.excludeExecution ?? ""],
  );
  const sentCopy = await one(
    db,
    `SELECT m.message_id AS message_id,m.received_at
    FROM messages m JOIN mailboxes b ON b.id=m.mailbox_id
    JOIN folders f ON f.mailbox_id=m.mailbox_id AND f.path=m.folder
    WHERE ${filter} AND f.special_use=$3 AND ${matchesSent}
    ORDER BY m.received_at DESC,m.id DESC LIMIT 1`,
    [...args, "\\Sent"],
  );
  const pending = await one(
    db,
    `SELECT d.id FROM drafts d JOIN mailboxes b ON b.id=d.mailbox_id
    WHERE ${filter} AND ${matchesDraft} AND d.status IN ('Needs review','Approved','Failed')
    AND d.id<>$3 LIMIT 1`,
    [...args, scope.excludeDraft ?? ""],
  );
  return {
    submission: submission ?? null,
    sentCopy: sentCopy ?? null,
    outstandingDraft: Boolean(pending),
  };
}

export async function checkRecipientCorrespondence(
  db: DB,
  user: string,
  mailboxId: string,
  recipient: string,
  excludeDraft?: string,
) {
  const box = await mailbox(db, user, mailboxId, true);
  return {
    ...(await correspondence(
      db,
      recipient,
      box.role === "owner"
        ? { workspaceId: box.workspace_id, excludeDraft }
        : { mailboxId, excludeDraft },
    )),
    lastMailboxCheck: box.last_check,
    sentImportDays: box.settings.importDays,
    optedOut: Boolean(
      await optedOutRecipient(db, box.workspace_id, [recipient]),
    ),
  };
}

export async function approveOutreachBatch(
  db: DB,
  user: string,
  input: z.infer<typeof outreachBatch>,
) {
  const member = await workspace(db, user, input.workspaceId);
  if (member.role !== "owner")
    throw new HttpError(403, "Only the workspace owner can approve outreach.");
  const consent = await registerConsent(input.workspaceId).catch(() => {
    throw new HttpError(
      503,
      "The outreach consent register is unavailable. No drafts were queued.",
    );
  });
  return db.transaction(async (tx) => {
    const member = await workspace(tx, user, input.workspaceId);
    if (member.role !== "owner")
      throw new HttpError(
        403,
        "Only the workspace owner can approve outreach.",
      );
    await one(tx, "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
      input.workspaceId,
    ]);
    const seen = new Set<string>();
    const confirmations = [];
    for (const item of [...input.drafts].sort((a, b) =>
      a.id.localeCompare(b.id),
    )) {
      const draft = await one(
        tx,
        "SELECT * FROM drafts WHERE id=$1 FOR UPDATE",
        [item.id],
      );
      if (!draft) throw new HttpError(404, "Draft not found.");
      const box = await mailbox(tx, user, draft.mailbox_id, true);
      if (box.workspace_id !== input.workspaceId)
        throw new HttpError(403, "Draft belongs to another workspace.");
      if (draft.version !== item.version)
        throw new HttpError(
          409,
          "A draft changed. Review the latest version before approving.",
        );
      const existing = await one(
        tx,
        `SELECT o.id FROM outbox o
        JOIN outreach_approvals a ON a.execution_id=o.id WHERE o.draft_id=$1 AND o.version=$2`,
        [item.id, item.version],
      );
      if (existing) {
        confirmations.push(await getSendReceipt(tx, user, existing.id));
        continue;
      }
      if (!["Needs review", "Failed"].includes(draft.status))
        throw new HttpError(
          409,
          "A selected draft already has an approval or send in progress.",
        );
      requireInstructions(draft.content.body);
      const addresses = recipients(draft.content);
      const optOut = await optedOutRecipient(tx, input.workspaceId, addresses);
      if (optOut)
        throw new HttpError(
          409,
          "Recipient has opted out: " + optOut.recipient,
        );
      const consentRecords = [];
      for (const recipient of addresses) {
        if (!consent)
          throw new HttpError(
            409,
            "No independent consent register is configured. Outreach is on hold.",
          );
        const records = consent.get(recipient);
        if (!records || !hasRecordedConsent(records))
          throw new HttpError(
            409,
            "Verified consent is missing from the register for " +
              recipient +
              ".",
          );
        consentRecords.push(
          ...records.map((record) => ({ recipient, ...record })),
        );
        if (seen.has(recipient))
          throw new HttpError(
            409,
            "Duplicate recipient in the outreach batch: " + recipient,
          );
        seen.add(recipient);
        const history = await correspondence(tx, recipient, {
          workspaceId: input.workspaceId,
          excludeDraft: draft.id,
        });
        if (history.submission || history.sentCopy || history.outstandingDraft)
          throw new HttpError(
            409,
            "Previous, draft or queued correspondence found for " +
              recipient +
              ".",
          );
      }
      const receipt = await approveDraftInTransaction(
        tx,
        user,
        draft.id,
        item.version,
        true,
        true,
      );
      await tx.query(
        "INSERT INTO outreach_approvals(execution_id,draft_id,evidence) VALUES($1,$2,$3)",
        [
          receipt.executionId,
          draft.id,
          JSON.stringify({
            reviewer: user,
            consentReference: item.consentReference,
            consentRecords,
            recipients: recipients(draft.content),
            verifiedSenderAndUnsubscribe: true,
            checkedOptOutsAndCorrespondence: true,
          }),
        ],
      );
      confirmations.push(receipt);
    }
    return { confirmations };
  });
}

export async function listAcceptedOutreach(
  db: DB,
  user: string,
  connector: DraftConnector,
  mailboxId: string,
  limit: number,
  offset: number,
) {
  await mailbox(db, user, mailboxId, true);
  const family = await connectorFamily(db, user, connector);
  const { rows } = await db.query(
    `SELECT o.id,d.id AS draft_id,d.content
    FROM outreach_approvals a JOIN outbox o ON o.id=a.execution_id
    JOIN drafts d ON d.id=o.draft_id JOIN mailboxes b ON b.id=d.mailbox_id
    LEFT JOIN draft_connections c ON c.draft_id=d.id
    WHERE d.mailbox_id=$1 AND b.demo=false AND o.status='Accepted by mail server'
      AND (c.draft_id IS NULL OR (d.author_id=$4 AND c.client_id=$5 AND c.family_id=$6))
    ORDER BY o.completed_at,o.id LIMIT $2 OFFSET $3`,
    [mailboxId, limit + 1, offset, user, connector.clientId, family],
  );
  const accepted = [];
  for (const row of rows.slice(0, limit)) {
    const receipt = await getSendReceipt(db, user, row.id, connector);
    if (
      receipt.evidence.smtp.status === "accepted" &&
      receipt.evidence.messageId
    ) {
      accepted.push({
        messageId: receipt.evidence.messageId,
        executionId: row.id,
        draftId: row.draft_id,
        mailboxId,
        recipients: recipients(row.content),
        subject: row.content.subject,
        acceptedAt: receipt.evidence.smtp.observedAt,
      });
    }
  }
  return { accepted, nextOffset: rows.length > limit ? offset + limit : null };
}

function requireInstructions(body: string) {
  if (
    !/\b(?:reply|email)\b[^\n]{0,100}\b(?:unsubscribe|opt[ -]?out)\b|\b(?:unsubscribe|opt[ -]?out)\b[^\n]{0,100}\b(?:reply|email)\b/i.test(
      newText(body),
    )
  )
    throw new HttpError(
      409,
      "Include clear instructions to reply to unsubscribe.",
    );
}

export async function recheckOutreach(
  db: DB,
  workspaceId: string,
  content: any,
  executionId: string,
) {
  requireInstructions(content.body);
  const addresses = recipients(content);
  const boxes = (
    await db.query(
      `SELECT b.status,b.paused,b.last_check,c.report FROM mailboxes b
    LEFT JOIN mailbox_coverage c ON c.mailbox_id=b.id WHERE b.workspace_id=$1 AND b.demo=false`,
      [workspaceId],
    )
  ).rows;
  for (const box of boxes) {
    const folders = box.report && JSON.parse(box.report).folders;
    if (
      box.paused ||
      box.status !== "Connected" ||
      !box.last_check ||
      Date.now() - new Date(box.last_check).getTime() > 30 * 60_000 ||
      !folders?.some((f: any) => f.specialUse === "\\Sent") ||
      !folders.some((f: any) => f.path.toUpperCase() === "INBOX") ||
      folders.some((f: any) => f.remaining || f.skippedOversize)
    )
      throw new HttpError(409, "Incomplete correspondence coverage.");
  }
  const consent = await registerConsent(workspaceId);
  if (
    !consent ||
    addresses.some((address) => !hasRecordedConsent(consent.get(address)))
  )
    throw new HttpError(409, "Consent unavailable.");
  for (const recipient of addresses) {
    const history = await correspondence(db, recipient, {
      workspaceId,
      excludeExecution: executionId,
    });
    if (history.submission || history.sentCopy || history.outstandingDraft)
      throw new HttpError(409, "Prior correspondence.");
  }
  if (await optedOutRecipient(db, workspaceId, addresses))
    throw new HttpError(409, "Opted out.");
}
