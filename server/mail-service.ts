import { inheritPurpose, optedOutRecipient, recipients, requiresOutreach } from "./outreach-policy.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { type DB, one } from "./db.js";
import { mailbox, audit, visibleMailboxes } from "./access.js";
import { id, digest, HttpError } from "./security.js";
import { config } from "./config.js";
import { draftAttachmentBase64Limit, draftAttachmentLimitBytes, draftAttachmentLimitMiB } from "./draft-attachment-limits.js";
import { emptySendEvidence, readSendEvidence } from "./send-evidence.js";

export type DraftConnector = { clientId: string; tokenHash: string };

export async function connectorFamily(db: DB, user: string, connector: DraftConnector) {
  const connection = await one(db, `SELECT COALESCE(r.family_id,t.hash) AS family_id FROM oauth_tokens t
    LEFT JOIN oauth_refresh_tokens r ON t.hash=r.access_hash AND r.used_at IS NULL AND r.expires_at>now()
    WHERE t.hash=$1 AND t.user_id=$2 AND t.client_id=$3 AND t.resource=$4
      AND t.expires_at>now()`,
    [connector.tokenHash, user, connector.clientId, config.origin + "/mcp"]);
  if (!connection) throw new HttpError(403, "Reconnect the connector before proceeding.");
  return connection.family_id;
}

async function draftConnection(db: DB, draftId: string) {
  return one(db, "SELECT * FROM draft_connections WHERE draft_id=$1", [draftId]);
}

export async function checkDraftApprovalConnection(db: DB, draft: any, box: any, user: string) {
  const connection = await draftConnection(db, draft.id);
  if (!connection) return;
  if (draft.author_id !== user || box.role !== "owner" || box.workspace_id !== connection.workspace_id)
    throw new HttpError(403, "The connected workspace owner must approve this draft.");
  const active = await one(db, `SELECT family_id FROM oauth_refresh_tokens
    WHERE family_id=$1 AND user_id=$2 AND client_id=$3 AND resource=$4
      AND used_at IS NULL AND expires_at>now()
    UNION ALL SELECT hash AS family_id FROM oauth_tokens
    WHERE hash=$1 AND user_id=$2 AND client_id=$3 AND resource=$4 AND expires_at>now() LIMIT 1`,
    [connection.family_id, user, connection.client_id, config.origin + "/mcp"]);
  if (!active) throw new HttpError(403, "The draft's connector connection is inactive.");
}
const email = z.string().email().max(254);
export const contentSchema = z
  .object({
    purpose: z.enum(["marketing", "job_application"]).optional(),
    to: z.array(email).min(1).max(30),
    cc: z.array(email).max(30).default([]),
    bcc: z.array(email).max(30).default([]),
    subject: z
      .string()
      .max(998)
      .refine((x) => !/[\r\n]/.test(x)),
    body: z.string().max(200000),
    attachments: z
      .array(
        z.object({
          filename: z
            .string()
            .min(1)
            .max(200)
            .refine((x) => !/[\r\n/\\]/.test(x)),
          contentType: z.string().max(100).regex(/^[\w.+-]+\/[\w.+-]+$/),
          base64: z
            .string()
            .max(draftAttachmentBase64Limit)
            .refine((x) => x.length > 0 && Buffer.from(x, "base64").toString("base64") === x),
        }),
      )
      .max(5)
      .default([]),
  })
  .refine(
    (x) =>
      x.attachments.reduce(
        (n, a) => n + Buffer.from(a.base64, "base64").length,
        0,
      ) <=
      draftAttachmentLimitBytes,
    `Attachments must total at most ${draftAttachmentLimitMiB} MB.`,
  );
export const ruleSchema = z.object({
  sender: z.string().max(254).optional(),
  domain: z.string().max(253).optional(),
  recipient: z.string().max(254).optional(),
  subject: z.string().max(200).optional(),
  unread: z.boolean().optional(),
});
export function matches(criteria: any, message: any) {
  const lower = (s: string) => s.toLowerCase();
  return (
    (!criteria.sender || lower(message.sender) === lower(criteria.sender)) &&
    (!criteria.domain ||
      lower(message.sender.split("@")[1] || "") === lower(criteria.domain)) &&
    (!criteria.recipient ||
      [...message.recipients.to, ...message.recipients.cc].some(
        (r: any) => lower(r.address) === lower(criteria.recipient),
      )) &&
    (!criteria.subject ||
      lower(message.subject).includes(lower(criteria.subject))) &&
    (criteria.unread === undefined || criteria.unread === message.unread)
  );
}
export async function listMessages(db: DB, user: string, options: any = {}) {
  const folderView = ["inbox", "sent"].includes(options.folderView) ? options.folderView : null;
  const boxes = (await db.query(visibleMailboxes, [user])).rows
    .filter(
      (x) => !options.workspaceId || x.workspace_id === options.workspaceId,
    )
    .map((x) => x.id);
  if (options.mailboxId) await mailbox(db, user, options.mailboxId);
  return (
    await db.query(
      `SELECT * FROM (
       SELECT id,mailbox_id,folder,subject,sender,recipients,received_at,unread,thread_key,attachments,left(body,180) AS preview,
       ROW_NUMBER() OVER (PARTITION BY CASE WHEN $2::text IS NULL AND message_id IS NOT NULL AND message_id<>''
         THEN message_id ELSE id END, sender, subject ORDER BY received_at DESC,id) AS copy_rank,
       EXISTS(SELECT 1 FROM folders tf WHERE tf.mailbox_id=messages.mailbox_id AND tf.path=messages.folder AND tf.special_use=$6) AS in_trash
       FROM messages
       WHERE ($3::text IS NOT NULL OR NOT EXISTS(SELECT 1 FROM folders tf WHERE tf.mailbox_id=messages.mailbox_id AND tf.path=messages.folder AND tf.special_use=$6))
       AND mailbox_id=ANY($1::text[])
       AND ($2::text IS NULL OR mailbox_id=$2)
       AND ($3::text IS NULL OR folder=$3)
       AND ($7::text IS NULL OR ($7='inbox' AND UPPER(folder)='INBOX')
         OR ($7='sent' AND EXISTS(SELECT 1 FROM folders sf WHERE sf.mailbox_id=messages.mailbox_id AND sf.path=messages.folder AND sf.special_use=$8)))
       AND ($4::text IS NULL OR subject ILIKE '%'||$4||'%' OR sender ILIKE '%'||$4||'%' OR body ILIKE '%'||$4||'%')
       ) ranked WHERE copy_rank=1 ORDER BY received_at DESC,id LIMIT 40 OFFSET $5`,
      [
        boxes,
        options.mailboxId || null,
        options.folder || null,
        options.q || null,
        Math.max(0, Number(options.page) || 0) * 40,
        "\\Trash",
        folderView,
        "\\Sent",
      ],
    )
  ).rows;
}
export async function readMessage(db: DB, user: string, mid: string) {
  const message = await one(db, "SELECT * FROM messages WHERE id=$1", [mid]);
  if (!message) throw new HttpError(404, "Message not found.");
  const box = await mailbox(db, user, message.mailbox_id);
  const folder = await one(db, "SELECT special_use FROM folders WHERE mailbox_id=$1 AND path=$2", [box.id, message.folder]);
  return { ...message, can_delete: box.role !== "member" && folder?.special_use !== "\\Trash" };

}
export async function getDraft(db: DB, user: string, did: string, connector?: DraftConnector) {
  const d = await one(db, "SELECT * FROM drafts WHERE id=$1", [did]);
  if (!d) throw new HttpError(404, "Draft not found.");
  await mailbox(db, user, d.mailbox_id, true);
  const connection = await draftConnection(db, d.id);
  if (connection && connector && (d.author_id !== user ||
      connection.client_id !== connector.clientId ||
      connection.family_id !== await connectorFamily(db, user, connector)))
    throw new HttpError(403, "This draft belongs to another connector connection.");
  return { ...d, connectorId: connection?.client_id ?? null, receipt: await draftReceipt(db, d) };
}

export function draftReviewLink(draftId: string) {
  return config.origin + "/?draft=" + encodeURIComponent(draftId);
}

export function draftSaveReceipt(draft: Awaited<ReturnType<typeof getDraft>>) {
  return {
    id: draft.id,
    draftId: draft.id,
    mailboxId: draft.mailbox_id,
    status: draft.status,
    saved: true,
    review: { ...draft.receipt.review, body: draft.content.body },
    version: draft.version,
    approvalUrl: draftReviewLink(draft.id),
    receipt: draft.receipt,
  };
}

export function recipientMatch(db: DB, column: "d.content" | "m.recipients", recipient: string) {
  const matches = ["to", "cc", "bcc"].map((field) => {
    if (db.dialect === "mysql") {
      return column === "d.content"
        ? `JSON_CONTAINS(LOWER(JSON_EXTRACT(${column}, '$.${field}')), JSON_QUOTE(${recipient}))`
        : `EXISTS (SELECT 1 FROM JSON_TABLE(${column}, '$.${field}[*]'
             COLUMNS(address VARCHAR(320) PATH '$.address')) AS r WHERE BINARY LOWER(r.address)=${recipient})`;
    }
    return column === "d.content"
      ? `EXISTS (SELECT 1 FROM jsonb_array_elements_text(${column}->'${field}') AS r(email) WHERE LOWER(r.email)=${recipient})`
      : `EXISTS (SELECT 1 FROM jsonb_array_elements(${column}->'${field}') AS r(contact) WHERE LOWER(r.contact->>'address')=${recipient})`;
  });
  return "(" + matches.join(" OR ") + ")";
}

export async function listPendingDrafts(
  db: DB,
  user: string,
  connector: DraftConnector,
  filters: { mailboxId?: string; recipient?: string; limit: number; offset: number; includeOutstanding?: boolean },
) {
  if (filters.mailboxId) await mailbox(db, user, filters.mailboxId, true);
  const family = await connectorFamily(db, user, connector);
  const values: unknown[] = [user, connector.clientId, family];
  const conditions = [
    filters.includeOutstanding
      ? "d.status IN ('Needs review','Approved','Sending','Failed','Delivery uncertain')"
      : "d.status='Needs review'",
    "d.mailbox_id IN (SELECT permitted.id FROM (" + visibleMailboxes + ") permitted WHERE permitted.can_send)",
    "(c.draft_id IS NULL OR (d.author_id=$1 AND c.client_id=$2 AND c.family_id=$3))",
  ];
  if (filters.mailboxId) {
    conditions.push("d.mailbox_id=$" + values.push(filters.mailboxId));
  }
  if (filters.recipient) {
    const recipient = "$" + values.push(filters.recipient.toLowerCase());
    conditions.push(recipientMatch(db, "d.content", recipient));
  }
  const limit = values.push(filters.limit + 1);
  const offset = values.push(filters.offset);
  const { rows } = await db.query(
    `SELECT d.id,d.mailbox_id,d.version,d.status,d.created_at,d.content,d.approved_at,
       o.id AS execution_id,o.status AS queue_status,r.execution_id AS outreach_execution_id
     FROM drafts d LEFT JOIN draft_connections c ON c.draft_id=d.id
     LEFT JOIN outbox o ON o.draft_id=d.id
     LEFT JOIN outreach_approvals r ON r.execution_id=o.id
     WHERE ${conditions.join(" AND ")}
     ORDER BY d.created_at DESC,d.id DESC LIMIT $${limit} OFFSET $${offset}`,
    values,
  );
  return {
    drafts: rows.slice(0, filters.limit).map((d) => ({
      id: d.id,
      draftId: d.id,
      mailboxId: d.mailbox_id,
      version: d.version,
      status: d.status,
      approvedAt: d.approved_at,
      executionId: d.execution_id,
      queueStatus: d.queue_status,
      outreachApproved: Boolean(d.outreach_execution_id),
      createdAt: d.created_at,
      subject: d.content.subject,
      to: d.content.to,
      cc: d.content.cc ?? [],
      bcc: d.content.bcc ?? [],
      approvalUrl: draftReviewLink(d.id),
    })),
    nextOffset: rows.length > filters.limit ? filters.offset + filters.limit : null,
  };
}
async function draftReceipt(db: DB, draft: any) {
  const job = await one(db, "SELECT * FROM outbox WHERE draft_id=$1", [draft.id]);
  const evidence = job ? await readSendEvidence(db, job.id) : emptySendEvidence();
  const sender = await one(db, "SELECT email FROM mailboxes WHERE id=$1", [draft.mailbox_id]);
  const { to, cc, bcc, subject, attachments = [] } = draft.content;
  const files = attachments.map(({ filename, contentType, base64 }: any) => {
    const bytes = Buffer.from(base64, "base64");
    return { filename, contentType, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  });
  const states: Record<string, string> = {
    Approved: "queued",
    Sending: "processing",
    "Accepted by mail server": "smtp_accepted",
    Failed: "failed",
    "Delivery uncertain": "unknown_outcome",
  };
  return {
    draftId: draft.id,
    version: draft.version,
    approvalUrl: draftReviewLink(draft.id),
    review: { from: draft.content.from ?? sender.email, to, cc, bcc, subject, files, purpose: draft.content.purpose ?? null },
    approvalId: draft.approved_hash && draft.approved_at
      ? digest(JSON.stringify([draft.id, draft.approved_hash, draft.approved_by, draft.approved_at]))
      : null,
    state: draft.status === "Superseded" ? "superseded" : job?.result?.startsWith("DEMO:") ? "simulated" :
      job ? states[job.status] : draft.approved_hash ? "approved" : "waiting_for_approval",
    executionId: job?.id ?? null,
    queued: job?.status === "Approved",
    approvedAt: draft.approved_at ?? null,
    startedAt: job?.started_at ?? null,
    completedAt: job?.completed_at ?? null,
    reason: job?.result ?? null,
    reasonCode: job?.status === "Delivery uncertain" ? "smtp_outcome_unknown"
      : job?.status === "Failed" ? draft.status === "Needs review" ? "approval_invalid" : "submission_failed"
      : evidence.smtp.status === "partially_accepted" ? "smtp_partial_acceptance" : null,
    evidence,
    retryable: false,
  };
}

export async function getSendReceipt(db: DB, user: string, executionId: string, connector?: DraftConnector) {
  const job = await one(db, "SELECT draft_id FROM outbox WHERE id=$1", [executionId]);
  if (job) {
    const draft = await getDraft(db, user, job.draft_id, connector);
    if (draft.receipt.executionId === executionId) return draft.receipt;
  }
  const archived = await one(db, "SELECT draft_id,receipt FROM send_receipt_history WHERE execution_id=$1", [executionId]);
  if (!archived) throw new HttpError(404, "Execution not found.");
  await getDraft(db, user, archived.draft_id, connector);
  return JSON.parse(archived.receipt);
}

async function archiveSendReceipt(db: DB, draft: any, state?: string) {
  const receipt = await draftReceipt(db, draft);
  if (!receipt.executionId) return;
  if (state && receipt.queued) {
    receipt.state = state;
    receipt.queued = false;
    receipt.reason = "Draft changed before worker submission.";
    receipt.reasonCode = "draft_changed";
    receipt.completedAt = new Date().toISOString();
  }
  await db.query("INSERT INTO send_receipt_history(execution_id,draft_id,receipt) VALUES($1,$2,$3)",
    [receipt.executionId, draft.id, JSON.stringify(receipt)]);
}
export function approvalHash(d: any) {
  return digest(
    JSON.stringify({
      mailboxId: d.mailbox_id,
      version: d.version,
      content: d.content,
    }),
  );
}
export async function createDraft(
  db: DB,
  user: string,
  mid: string,
  content: any,
  messageId?: string,
  connector?: DraftConnector,
  action?: "send" | "reply" | "forward",
  idempotencyKey?: string,
  supersedes?: { id: string; version: number },
) {
  return db.transaction(async tx => {
    if (!idempotencyKey && !supersedes)
      return createDraftInTransaction(tx, user, mid, content, messageId, connector, action);
    const box = await mailbox(tx, user, mid, true);
    await one(tx, "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [box.workspace_id]);
    const key = digest(JSON.stringify([user, box.workspace_id, connector?.clientId, idempotencyKey]));
    const parsed = contentSchema.parse(content);
    const fingerprint = digest(JSON.stringify([mid, parsed, messageId, action, supersedes]));
    if (idempotencyKey) {
      const previous = await one(tx, "SELECT * FROM draft_requests WHERE request_key=$1", [key]);
      if (previous) {
        if (previous.request_hash !== fingerprint)
          throw new HttpError(409, "This idempotency key belongs to a different request.");
        return getDraft(tx, user, previous.draft_id, connector);
      }
    }
    if (supersedes) {
      await one(tx, "SELECT id FROM drafts WHERE id=$1 FOR UPDATE", [supersedes.id]);
      const old = await getDraft(tx, user, supersedes.id, connector);
      const sourceBox = await mailbox(tx, user, old.mailbox_id, true);
      if (box.workspace_id !== sourceBox.workspace_id || old.author_id !== user ||
          (connector && !old.connectorId) || old.version !== supersedes.version ||
          !["Needs review", "Failed", "Approved"].includes(old.status))
        throw new HttpError(409, "Only your exact unsent draft can be replaced.");
      parsed.purpose = await inheritPurpose(tx, old, sourceBox.email, parsed);
      await archiveSendReceipt(tx, old, "cancelled");
      await tx.query("DELETE FROM outbox WHERE draft_id=$1", [old.id]);
      await tx.query("UPDATE drafts SET status='Superseded',approved_hash=NULL,approved_at=NULL,approved_by=NULL WHERE id=$1", [old.id]);
      await audit(tx, box.workspace_id, user, "draft.superseded", old.id);
    }
    const draft = await createDraftInTransaction(tx, user, mid, parsed, messageId, connector, action);
    if (idempotencyKey) await tx.query("INSERT INTO draft_requests(request_key,request_hash,draft_id) VALUES($1,$2,$3)", [key, fingerprint, draft.id]);
    return draft;
  });
}

export async function createDraftInTransaction(
  db: DB,
  user: string,
  mid: string,
  content: any,
  messageId?: string,
  connector?: DraftConnector,
  action: "send" | "reply" | "forward" = messageId ? "reply" : "send",
) {
  const box = await mailbox(db, user, mid, true);
  const parsed = contentSchema.parse(content);
  if ((action === "send") === Boolean(messageId))
    throw new HttpError(400, "Replies and forwards require the original message in this mailbox.");
  let headers: any = { action };
  if (messageId) {
    const m = await readMessage(db, user, messageId);
    if (m.mailbox_id !== mid)
      throw new HttpError(400, "Reply must use the original mailbox.");
    headers = {
      action,
      source: { id: m.id, messageId: m.message_id, subject: m.subject, threadKey: m.thread_key },
      inReplyTo: action === "reply" ? m.message_id : undefined,
      references: action === "reply" ? [
        ...(Array.isArray(m.headers.references) ? m.headers.references : []),
        m.message_id,
      ].filter(Boolean) : undefined,
    };
  }
  const did = id();
  await db.query(
    "INSERT INTO drafts(id,mailbox_id,message_id,author_id,content) VALUES($1,$2,$3,$4,$5)",
    [
      did,
      mid,
      messageId || null,
      user,
      JSON.stringify({ ...parsed, ...headers, from: box.email }),
    ],
  );
  if (connector) {
    const family = await connectorFamily(db, user, connector);
    await db.query("INSERT INTO draft_connections(draft_id,workspace_id,client_id,family_id) VALUES($1,$2,$3,$4)",
      [did, box.workspace_id, connector.clientId, family]);
  }
  await audit(db, box.workspace_id, user, "draft.created", did);
  return getDraft(db, user, did, connector);
}
export async function updateDraft(
  db: DB,
  user: string,
  did: string,
  content: any,
  version: number,
  connector?: DraftConnector,
) {
  const old = await getDraft(db, user, did, connector);
  const parsed = contentSchema.parse(content);
  return db.transaction(async (tx) => {
    const previous = await one(tx, "SELECT * FROM drafts WHERE id=$1 FOR UPDATE", [did]);
    const changed = await one(
      tx,
      `UPDATE drafts SET content=$1,version=version+1,status='Needs review',approved_hash=NULL,approved_by=NULL,approved_at=NULL WHERE id=$2 AND version=$3 AND status IN ('Needs review','Approved','Failed') AND NOT EXISTS (SELECT 1 FROM outbox WHERE draft_id=$2 AND status IN ('Sending','Accepted by mail server','Delivery uncertain')) RETURNING *`,
      [
        JSON.stringify({
          ...parsed,
          from: old.content.from ?? old.receipt.review.from,
          purpose: await inheritPurpose(tx, old, old.receipt.review.from, parsed),
          action: old.content.action,
          source: old.content.source,
          inReplyTo: old.content.inReplyTo,
          references: old.content.references,
        }),
        did,
        version,
      ],
    );
    if (!changed)
      throw new HttpError(
        409,
        "Draft changed or is already being sent. Reload it.",
      );
    await archiveSendReceipt(tx, previous, "cancelled");
    await tx.query("DELETE FROM outbox WHERE draft_id=$1", [did]);
    return getDraft(tx, user, did, connector);
  });
}
export async function approveDraft(
  db: DB,
  user: string,
  did: string,
  version: number,
  execute = false,
) {
  return db.transaction((tx) => approveDraftInTransaction(tx, user, did, version, execute));
}

export async function approveDraftInTransaction(tx: DB, user: string, did: string, version: number, execute: boolean, outreach = false) {
    const d = await one(tx, "SELECT * FROM drafts WHERE id=$1 FOR UPDATE", [
      did,
    ]);
    if (!d) throw new HttpError(404, "Draft not found.");
    const box = await mailbox(tx, user, d.mailbox_id, true);
    await checkDraftApprovalConnection(tx, d, box, user);
    const queueOnApproval = execute || Boolean(await draftConnection(tx, did));
    if (queueOnApproval && d.version === version && d.approved_by === user &&
        d.approved_hash === approvalHash(d)) {
      const receipt = await draftReceipt(tx, d);
      if (receipt.executionId) return { status: d.status, ...receipt };
      if (d.status === "Approved") return enqueueDraft(tx, d, box.workspace_id, user);
    }
    if (d.version !== version || !["Needs review", "Failed"].includes(d.status))
      throw new HttpError(409, "Review the latest draft before approval.");
    if (d.content.from && d.content.from !== box.email)
      throw new HttpError(409, "Sender changed. Create a new draft.");
    if (d.content.purpose === "job_application" && (box.role !== "owner" || !/@hotmail\.com$/i.test(box.email)))
      throw new HttpError(409, "Job applications require separate approval from the designated Hotmail mailbox.");
    if (!outreach && requiresOutreach(box.email, d.content))
      throw new HttpError(409, "Use Review outreach batch with independent register consent.");
    if (await optedOutRecipient(tx, box.workspace_id, recipients(d.content)))
      throw new HttpError(409, "Recipient has opted out. Submission blocked.");
    const hash = approvalHash(d);
    // A definitively failed send needs fresh human approval before a new attempt.
    const priorJob = await one(tx, "SELECT status FROM outbox WHERE draft_id=$1", [did]);
    if (priorJob?.status === "Failed") {
      await archiveSendReceipt(tx, d);
      await tx.query(
        "DELETE FROM outbox WHERE draft_id=$1 AND status='Failed'",
        [did],
      );
    }
    await tx.query(
      `UPDATE drafts SET status='Approved',approved_hash=$1,approved_by=$2,approved_at=now() WHERE id=$3`,
      [hash, user, did],
    );
    await audit(tx, box.workspace_id, user, "draft.approved", did);
    const approved = await one(tx, "SELECT * FROM drafts WHERE id=$1", [did]);
    return queueOnApproval
      ? enqueueDraft(tx, approved, box.workspace_id, user)
      : { status: "Approved", ...await draftReceipt(tx, approved) };
}
export async function queueDraft(db: DB, user: string, did: string, connector?: DraftConnector) {
  const draft = await getDraft(db, user, did, connector);
  if (connector && !draft.connectorId && !draft.receipt.executionId)
    throw new HttpError(409, "Queue this draft in the dashboard or create a new connector draft.");
  return db.transaction(async (tx) => {
    const d = await one(tx, "SELECT * FROM drafts WHERE id=$1 FOR UPDATE", [
      did,
    ]);
    const box = await mailbox(tx, user, d.mailbox_id, true);
    const receipt = await draftReceipt(tx, d);
    if (receipt.executionId && d.approved_hash === approvalHash(d))
      return { status: d.status, ...receipt };
    if (d.status !== "Approved" || d.approved_hash !== approvalHash(d))
      throw new HttpError(
        409,
        "This exact draft needs approval in the web application.",
      );
    const approver = await mailbox(tx, d.approved_by || "", d.mailbox_id, true);
    await checkDraftApprovalConnection(tx, d, approver, d.approved_by);
    return enqueueDraft(tx, d, box.workspace_id, user);
  });
}

async function enqueueDraft(tx: DB, draft: any, workspaceId: string, user: string) {
  const executionId = id();
  await tx.query(
    "INSERT INTO outbox(id,draft_id,version,content_hash) VALUES($1,$2,$3,$4)",
    [executionId, draft.id, draft.version, draft.approved_hash],
  );
  await audit(tx, workspaceId, user, "send.queued", executionId);
  return { status: "Approved", ...await draftReceipt(tx, draft) };
}
