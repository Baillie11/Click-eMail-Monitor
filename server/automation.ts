import { optedOutRecipient, requiresOutreach } from "./outreach-policy.js";
import { config } from "./config.js";
import { getBookingIntegration } from "./automation-integrations.js";
import {
  hasProtectedContent,
  isPuzzlePathBooking,
  hasProtectedFlags,
  matchesTrash,
  previewTrash,
  trashCriteria,
  moveAutomationMessage,
  MoveNotStarted,
  type MoveIdentity,
} from "./automation-trash.js";
import { z } from "zod";
import { mailbox, workspace, audit, visibleMailboxes } from "./access.js";
import { one, type DB } from "./db.js";
import { HttpError, decrypt, digest, encrypt, id } from "./security.js";
import { createDraftInTransaction, draftSaveReceipt, getDraft } from "./mail-service.js";
import { compose, smtpClient } from "./providers.js";
import { emptySendEvidence, inspectSent } from "./send-evidence.js";

const email = z
  .email()
  .max(254)
  .transform((value) => {
    const at = value.lastIndexOf("@");
    return value.slice(0, at + 1) + value.slice(at + 1).toLowerCase();
  });
const line = z
  .string()
  .max(250)
  .regex(/^[^\x00-\x1f\x7f]*$/u);
export const bookingVariables = [
  "customer_first_name",
  "booking_reference",
  "quest_name",
  "booking_date",
  "participants",
  "access_link",
  "business_name",
  "support_email",
] as const;
const bookingVariable = z.enum(bookingVariables);
const limits = z
  .object({
    hour: z.number().int().min(1).max(100),
    day: z.number().int().min(1).max(500),
    week: z.number().int().min(1).max(2000),
  })
  .strict();
const common = {
  name: z.string().trim().min(1).max(100),
  description: z.string().max(500).default(""),
  limits,
};
const wording = {
  subject: line.min(1),
  body: z
    .string()
    .min(1)
    .max(10000)
    .regex(/^[^\x00-\x08\x0b-\x1f\x7f]*$/u),
};
const schedule = {
  startsAt: z.iso.datetime({ offset: true }).optional(),
  expiresAt: z.iso.datetime({ offset: true }).optional(),
  utcHours: z
    .object({
      start: z.number().int().min(0).max(23),
      end: z.number().int().min(1).max(24),
    })
    .strict()
    .optional(),
};
const assistantIdentity = {
  clientId: z.string().min(1).max(64),
  userId: z.string().min(1).max(64),
};
export const mailboxCapability = z.enum(["read", "monitor", "draft"]);
const folders = z.array(z.string().min(1).max(512)).min(1).max(20);
const exactMessage = {
  ...common,
  ...schedule,
  ...wording,
  ...assistantIdentity,
  sourceId: z.string().min(1).max(64),
  sourceHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  recipient: email,
};
export const automationScope = z
  .discriminatedUnion("trigger", [
    z
      .object({
        ...common,
        ...schedule,
        ...wording,
        ...assistantIdentity,
        trigger: z.literal("assistant"),
        recipients: z.array(email).min(1).max(20),
      })
      .strict(),
    z
      .object({
        ...common,
        ...schedule,
        ...assistantIdentity,
        trigger: z.literal("read"),
        folders,
        senders: z.array(email).min(1).max(50).optional(),
      })
      .strict(),
    z
      .object({
        ...common,
        ...schedule,
        ...assistantIdentity,
        trigger: z.literal("monitor"),
        ongoing: z.boolean().default(false),
        folders,
        alertRuleIds: z
          .array(z.string().min(1).max(64))
          .min(1)
          .max(50)
          .optional(),
      })
      .strict(),
    z
      .object({
        ...common,
        ...schedule,
        ...assistantIdentity,
        ...wording,
        trigger: z.literal("draft"),
        recipients: z.array(email).min(1).max(20),
      })
      .strict(),
    z.object({ ...exactMessage, trigger: z.literal("reply") }).strict(),
    z.object({ ...exactMessage, trigger: z.literal("forward") }).strict(),
    z
      .object({
        ...common,
        ...schedule,
        ...wording,
        trigger: z.literal("booking"),
        integration: z.string().regex(/^[a-z0-9_-]{1,40}$/),
        variables: z.array(bookingVariable).max(bookingVariables.length),
        accessOrigin: z.url({ protocol: /^https$/ }).optional(),
      })
      .strict(),
    z
      .object({
        ...common,
        ...schedule,
        trigger: z.literal("trash"),
        clientId: z.string().min(1).max(64).optional(),
        userId: z.string().min(1).max(64).optional(),
        criteria: trashCriteria.optional(),
        targetMessageId: z.string().min(1).max(64).optional(),
        destinationFolder: z.string().min(1).max(512).optional(),
        targetFingerprint: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        allowRestore: z.boolean().default(false),
        onPoll: z.boolean().default(false),
      })
      .strict(),
  ])
  .superRefine((scope, ctx) => {
    const reject = (message: string) =>
      ctx.addIssue({ code: "custom", message });
    if (
      scope.startsAt &&
      scope.expiresAt &&
      Date.parse(scope.startsAt) >= Date.parse(scope.expiresAt)
    )
      reject("Start must be before expiry.");
    if (scope.utcHours && scope.utcHours.start === scope.utcHours.end)
      reject("Operating hours must define a nonempty interval.");
    if (scope.trigger === "trash") {
      if (Boolean(scope.clientId) !== Boolean(scope.userId))
        reject("Use both OAuth identifiers or neither.");
      if (Boolean(scope.criteria) === Boolean(scope.targetMessageId))
        reject("Choose one exact message or bulk Trash criteria.");
      if (scope.targetFingerprint && !scope.targetMessageId)
        reject("A fingerprint requires an exact message.");
      if (scope.onPoll && scope.targetMessageId)
        reject("An exact message grant cannot run on a schedule.");
      if (scope.onPoll && scope.clientId)
        reject("Choose polling or an OAuth connection for this rule.");
      if (scope.destinationFolder && (!scope.targetMessageId || scope.allowRestore))
        reject("A folder move requires one exact message and destination.");
      return;
    }
    if (scope.trigger === "read" || scope.trigger === "monitor") return;
    const template = scope.subject + "\n" + scope.body;
    const keys = [...template.matchAll(/\{\{([a-z_]+)\}\}/g)].map(
      (match) => match[1],
    );
    if (/[{}]/.test(template.replace(/\{\{[a-z_]+\}\}/g, "")))
      reject("Use {{variable_name}} placeholders.");
    if (scope.trigger !== "booking" && keys.length)
      reject("Assistant sends require fixed wording.");
    if (scope.trigger === "booking") {
      if (
        keys.some(
          (key) =>
            !scope.variables.includes(key as (typeof bookingVariables)[number]),
        )
      )
        reject("Every placeholder must be an approved booking variable.");
      if (
        keys.includes("access_link") &&
        (!scope.accessOrigin ||
          new URL(scope.accessOrigin).origin !== scope.accessOrigin)
      )
        reject("Access links require an exact HTTPS origin.");
    }
  });
type Scope = z.infer<typeof automationScope>;
type Actor = { user: string; clientId: string; tokenHash: string };
type Mail = {
  to: string;
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
};

const bookingId = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
export const bookingCancellation = z
  .object({
    bookingId,
    status: z.enum(["cancelled", "refunded"]),
  })
  .strict();

export const bookingEvent = z
  .object({
    bookingId,
    status: z.literal("confirmed"),
    acknowledgement: z.literal("reserved_for_click"),
    customerEmail: email,
    values: z.partialRecord(bookingVariable, line),
  })
  .strict();
type Booking = z.infer<typeof bookingEvent>;

export function renderBooking(
  scope: Extract<Scope, { trigger: "booking" }>,
  event: Booking,
): Mail {
  const render = (template: string) =>
    template.replace(
      /\{\{([a-z_]+)\}\}/g,
      (_, variable: (typeof bookingVariables)[number]) => {
        const value = event.values[variable];
        if (!scope.variables.includes(variable) || !value?.trim())
          throw new HttpError(400, "A required booking variable is missing.");
        if (variable === "access_link") {
          const url = z.url({ protocol: /^https$/ }).safeParse(value);
          if (
            !url.success ||
            new URL(value).origin !== scope.accessOrigin ||
            new URL(value).username ||
            new URL(value).password
          )
            throw new HttpError(
              400,
              "The booking access link is outside the approved origin.",
            );
        }
        if (
          ["customer_first_name", "quest_name", "business_name"].includes(
            variable,
          ) &&
          !/^[\p{L}\p{N}\p{M} .,'’&()!?–-]{1,150}$/u.test(value)
        )
          throw new HttpError(
            400,
            "A booking text value contains unsupported characters.",
          );
        if (
          variable === "booking_reference" &&
          !/^[a-zA-Z0-9_.-]{1,128}$/.test(value)
        )
          throw new HttpError(400, "Invalid booking reference.");
        if (
          variable === "booking_date" &&
          (!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
            !z.iso.date().safeParse(value).success)
        )
          throw new HttpError(400, "Use an ISO booking date.");
        if (variable === "support_email") email.parse(value);
        if (variable === "participants" && !/^[1-9]\d{0,5}$/.test(value))
          throw new HttpError(
            400,
            "Participant count must be a positive integer.",
          );
        return value;
      },
    );
  return {
    to: event.customerEmail,
    subject: line.min(1).parse(render(scope.subject)),
    body: render(scope.body),
  };
}

async function lockWorkspace(db: DB, workspaceId: string) {
  if (
    !(await one(db, "SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
      workspaceId,
    ]))
  )
    throw new HttpError(404, "Workspace not found.");
}
async function requireOwner(db: DB, user: string, workspaceId: string) {
  if ((await workspace(db, user, workspaceId)).role !== "owner")
    throw new HttpError(
      403,
      "Only the workspace owner can manage standing approvals.",
    );
}
const ruleQuery = `SELECT r.*,v.payload,v.approved_by,v.approved_at,v.previewed_at,b.workspace_id,b.email
  FROM automation_rules r JOIN automation_versions v ON v.rule_id=r.id AND v.version=r.version
  JOIN mailboxes b ON b.id=r.mailbox_id`;
export async function getAutomationRule(db: DB, user: string, ruleId: string) {
  const rule = await one(db, ruleQuery + " WHERE r.id=$1", [ruleId]);
  if (!rule) throw new HttpError(404, "Standing approval not found.");
  await mailbox(db, user, rule.mailbox_id);
  return { ...withStatus(rule), approvalUrl: ruleLink(rule) };
}
function ruleLink(rule: { id: string; workspace_id: string; mailbox_id: string }) {
  return config.origin + "/?" + new URLSearchParams({ automation: rule.id, workspace: rule.workspace_id, mailbox: rule.mailbox_id });
}
function withStatus(rule: any) {
  const expires = rule.payload.expiresAt;
  return expires &&
    Date.parse(expires) <= Date.now() &&
    ["active", "paused"].includes(rule.status)
    ? { ...rule, status: "expired" }
    : rule;
}

export async function proposeAutomation(
  db: DB,
  user: string,
  mailboxId: string,
  payload: Scope,
  ruleId?: string,
  expectedVersion?: number,
) {
  const scope = automationScope.parse(payload);
  if ("clientId" in scope && scope.clientId && !scope.expiresAt)
    scope.expiresAt = new Date(Date.now() + 30 * 86400000).toISOString();
  return db.transaction(async (tx) => {
    const box = await mailbox(tx, user, mailboxId);
    await lockWorkspace(tx, box.workspace_id);
    if (scope.trigger === "reply" || scope.trigger === "forward") {
      const source = await scopedSource(tx, box, scope);
      if (!source)
        throw new HttpError(
          400,
          "The source message is ineligible for automatic reply or forwarding.",
        );
      scope.sourceHash = source.hash;
    }
    if (scope.trigger === "trash" && scope.targetMessageId) {
      const message = await trashMessageRecord(
        tx,
        box.id,
        scope.targetMessageId,
      );
      if (!message || message.special_use === "\\Trash")
        throw new HttpError(
          400,
          "Choose an existing message in this mailbox outside Trash.",
        );
      if (isPuzzlePathBooking(message))
        throw new HttpError(409, "Protected messages cannot be moved to Trash.");
      scope.targetFingerprint = trashFingerprint(message);
      if (scope.destinationFolder &&
          (!await exactMoveDestination(tx, box.id, scope.destinationFolder) || scope.destinationFolder === message.folder))
        throw new HttpError(409, "Choose a different existing folder in this mailbox.");
    }
    const proposedId = ruleId ?? id();
    let version = 1;
    if (ruleId) {
      await requireOwner(tx, user, box.workspace_id);
      const previous = await getAutomationRule(tx, user, ruleId);
      if (
        previous.mailbox_id !== mailboxId ||
        previous.status === "revoked" ||
        previous.version !== expectedVersion
      )
        throw new HttpError(
          409,
          "Rule cannot be edited. Create a new proposal.",
        );
      version = previous.version + 1;
      await tx.query(
        "UPDATE automation_rules SET status='pending',version=$1 WHERE id=$2",
        [version, ruleId],
      );
    } else {
      await tx.query(
        "INSERT INTO automation_rules(id,mailbox_id,version,status,created_by) VALUES($1,$2,1,'pending',$3)",
        [proposedId, mailboxId, user],
      );
    }
    await tx.query(
      "INSERT INTO automation_versions(rule_id,version,payload,created_by) VALUES($1,$2,$3,$4)",
      [proposedId, version, JSON.stringify(scope), user],
    );
    await audit(tx, box.workspace_id, user, "automation.proposed", proposedId);
    return getAutomationRule(tx, user, proposedId);
  });
}

export async function setRuleStatus(
  db: DB,
  user: string,
  ruleId: string,
  version: number,
  action: "approve" | "pause" | "resume" | "revoke",
) {
  return db.transaction((tx) => setRuleStatusInTransaction(tx, user, ruleId, version, action));
}

async function setRuleStatusInTransaction(
  tx: DB,
  user: string,
  ruleId: string,
  version: number,
  action: "approve" | "pause" | "resume" | "revoke",
) {
    let rule = await getAutomationRule(tx, user, ruleId);
    await lockWorkspace(tx, rule.workspace_id);
    await requireOwner(tx, user, rule.workspace_id);
    rule = await getAutomationRule(tx, user, ruleId);
    if (rule.version !== version)
      throw new HttpError(409, "Review the current rule version.");
    const expected = { approve: "pending", pause: "active", resume: "paused" };
    if (action !== "revoke" && rule.status !== expected[action])
      throw new HttpError(409, "This rule cannot make that status transition.");
    if (action === "approve") {
      if (
        rule.payload.trigger === "reply" ||
        rule.payload.trigger === "forward"
      ) {
        const box = await mailbox(tx, user, rule.mailbox_id);
        const source = await scopedSource(tx, box, rule.payload);
        if (!source || source.hash !== rule.payload.sourceHash)
          throw new HttpError(
            409,
            "The approved source message is no longer available. Review a new version.",
          );
      }
      if (
        rule.payload.trigger === "trash" &&
        rule.payload.targetMessageId &&
        !(await previewExactTrash(tx, rule.mailbox_id, rule.payload)).count
      )
        throw new HttpError(
          409,
          "The exact message changed. Create a new proposal.",
        );
      if (rule.payload.trigger === "trash" && !rule.previewed_at)
        throw new HttpError(
          409,
          "Preview the current Trash rule version before approving it.",
        );
      if (
        rule.payload.expiresAt &&
        Date.parse(rule.payload.expiresAt) <= Date.now()
      )
        throw new HttpError(409, "The proposed rule has expired.");
      await tx.query(
        "UPDATE automation_versions SET approved_by=$1,approved_at=now() WHERE rule_id=$2 AND version=$3",
        [user, ruleId, version],
      );
    }
    const status = {
      approve: "active",
      pause: "paused",
      resume: "active",
      revoke: "revoked",
    }[action];
    await tx.query("UPDATE automation_rules SET status=$1 WHERE id=$2", [
      status,
      ruleId,
    ]);
    await audit(tx, rule.workspace_id, user, "automation." + action, ruleId);
    return getAutomationRule(tx, user, ruleId);
}

export async function setAutomationControls(
  db: DB,
  user: string,
  workspaceId: string,
  changes: {
    paused?: boolean;
    sendingPaused?: boolean;
    trashPaused?: boolean;
    revokeAll?: true;
  },
) {
  await db.transaction(async (tx) => {
    await lockWorkspace(tx, workspaceId);
    await requireOwner(tx, user, workspaceId);
    await tx.query(
      "INSERT INTO automation_controls(workspace_id) VALUES($1) ON CONFLICT DO NOTHING",
      [workspaceId],
    );
    if (changes.paused !== undefined)
      await tx.query(
        "UPDATE automation_controls SET paused=$1 WHERE workspace_id=$2",
        [changes.paused, workspaceId],
      );
    if (changes.sendingPaused !== undefined)
      await tx.query(
        "UPDATE automation_controls SET sending_paused=$1 WHERE workspace_id=$2",
        [changes.sendingPaused, workspaceId],
      );
    if (changes.trashPaused !== undefined)
      await tx.query(
        "UPDATE automation_controls SET trash_paused=$1 WHERE workspace_id=$2",
        [changes.trashPaused, workspaceId],
      );
    if (changes.revokeAll)
      await tx.query(
        "UPDATE automation_rules SET status='revoked' WHERE mailbox_id IN (SELECT id FROM mailboxes WHERE workspace_id=$1)",
        [workspaceId],
      );
    await audit(
      tx,
      workspaceId,
      user,
      changes.revokeAll ? "automation.revoked_all" : "automation.controls",
      workspaceId,
    );
  });
}

const usageWindows = { hour: 3600000, day: 86400000, week: 604800000 } as const;
async function denied(
  db: DB,
  rule: any,
  box: any,
  actor?: Actor,
  currentJob = "",
  background = false,
) {
  if (!rule || rule.status !== "active" || !rule.approved_by)
    return "approval_inactive";
  const scope = automationScope.parse(rule.payload);
  const now = new Date();
  if (scope.expiresAt && Date.parse(scope.expiresAt) <= +now)
    return "approval_expired";
  if (scope.startsAt && Date.parse(scope.startsAt) > +now)
    return "approval_not_started";
  if (scope.utcHours) {
    const { start, end } = scope.utcHours;
    const hour = now.getUTCHours();
    if (
      !(start < end ? hour >= start && hour < end : hour >= start || hour < end)
    )
      return "outside_operating_hours";
  }
  if (
    (box.paused && !["read", "draft"].includes(scope.trigger)) ||
    Number(
      (
        await one(
          db,
          "SELECT paused FROM automation_mailboxes WHERE mailbox_id=$1",
          [box.id],
        )
      )?.paused,
    )
  )
    return "mailbox_paused";
  const controls = await one(
    db,
    "SELECT * FROM automation_controls WHERE workspace_id=$1",
    [box.workspace_id],
  );
  if (
    controls?.paused ||
    (scope.trigger === "trash"
      ? Number(controls?.trash_paused)
      : ["assistant", "reply", "forward", "booking"].includes(scope.trigger) &&
        Number(controls?.sending_paused))
  )
    return "automation_paused";
  if (
    (
      await one(
        db,
        "SELECT role FROM members WHERE workspace_id=$1 AND user_id=$2",
        [box.workspace_id, rule.approved_by],
      )
    )?.role !== "owner"
  )
    return "approver_is_no_longer_owner";
  const smtpAssistant = ["assistant", "reply", "forward"].includes(
    scope.trigger,
  );
  if (
    smtpAssistant &&
    !box.demo &&
    process.env.AUTOMATION_ASSISTANT_SEND_ENABLED !== "true"
  )
    return "assistant_sending_disabled";
  if (
    scope.trigger === "assistant" ||
    scope.trigger === "reply" ||
    scope.trigger === "forward" ||
    mailboxCapability.safeParse(scope.trigger).success ||
    (scope.trigger === "trash" && actor)
  ) {
    if (
      !("clientId" in scope) ||
      !actor ||
      actor.clientId !== scope.clientId ||
      actor.user !== scope.userId
    )
      return "assistant_mismatch";
    const connected = background
      ? scope.trigger === "monitor" &&
        scope.ongoing &&
        (await one(
          db,
          `SELECT user_id FROM oauth_refresh_tokens
          WHERE user_id=$1 AND client_id=$2 AND resource=$3 AND expires_at>now() AND used_at IS NULL
          UNION ALL SELECT user_id FROM oauth_tokens
          WHERE user_id=$1 AND client_id=$2 AND resource=$3 AND expires_at>now() LIMIT 1`,
          [actor.user, actor.clientId, config.origin + "/mcp"],
        ))
      : await one(
          db,
          `SELECT hash FROM oauth_tokens WHERE hash=$1 AND user_id=$2 AND client_id=$3 AND expires_at>now()
          UNION ALL SELECT active.hash FROM oauth_refresh_tokens original
          JOIN oauth_refresh_tokens active ON active.family_id=original.family_id
          WHERE $4=1 AND original.access_hash=$1 AND active.user_id=$2 AND active.client_id=$3
            AND active.resource=$5 AND active.expires_at>now() AND active.used_at IS NULL LIMIT 1`,
          [actor.tokenHash, actor.user, actor.clientId,
            scope.trigger === "trash" && scope.targetMessageId ? 1 : 0,
            config.origin + "/mcp"],
        );
    if (!connected) return "connection_inactive";
    try {
      await mailbox(
        db,
        actor.user,
        box.id,
        scope.trigger !== "read" && scope.trigger !== "monitor",
      );
    } catch (error) {
      if (error instanceof HttpError) return "mailbox_access_denied";
      throw error;
    }
  } else if (actor) return "trigger_mismatch";
  if (scope.trigger === "booking") {
    const link = getBookingIntegration(scope.integration);
    if (
      !link ||
      link.workspaceId !== box.workspace_id ||
      link.mailboxId !== box.id ||
      link.ruleId !== rule.id
    )
      return "booking_integration_inactive";
  }
  if (background) return;
  if ((await remainingUses(db, rule, scope, currentJob, false)) < 1)
    return "limit_exceeded";
}

async function remainingUses(
  db: DB,
  rule: any,
  scope: Scope,
  currentJob: string,
  background: boolean,
) {
  const now = Date.now();
  const count = await one(
    db,
    `SELECT
    SUM(CASE WHEN started_at>=$2 THEN 1 ELSE 0 END) AS used_hour,
    SUM(CASE WHEN started_at>=$3 THEN 1 ELSE 0 END) AS used_day,
    COUNT(*) AS used_week FROM automation_jobs WHERE rule_id=$1 AND started_at>=$4 AND id<>$5
    AND ${background ? "action='monitor_match'" : "action<>'monitor_match' AND NOT(action='restore' AND actor='dashboard')"}`,
    [
      rule.id,
      new Date(now - usageWindows.hour),
      new Date(now - usageWindows.day),
      new Date(now - usageWindows.week),
      currentJob,
    ],
  );
  return Math.min(
    scope.limits.hour - Number(count?.used_hour ?? 0),
    scope.limits.day - Number(count?.used_day ?? 0),
    scope.limits.week - Number(count?.used_week ?? 0),
  );
}

async function enqueue(
  db: DB,
  ruleId: string,
  entity: string,
  input:
    | {
        actor: Actor;
        mailboxId: string;
        to: string;
        check?: boolean;
        action?: "reply" | "forward";
      }
    | {
        event: Booking;
        integration: string;
        mailboxId: string;
        workspaceId: string;
      },
) {
  return db.transaction(async (tx) => {
    if ("actor" in input)
      await mailbox(tx, input.actor.user, input.mailboxId, true);
    const box = await one(tx, "SELECT * FROM mailboxes WHERE id=$1", [
      input.mailboxId,
    ]);
    if (
      !box ||
      ("workspaceId" in input && box.workspace_id !== input.workspaceId)
    )
      throw new HttpError(404, "Mailbox not found.");
    await lockWorkspace(tx, box.workspace_id);
    const rule = await one(
      tx,
      ruleQuery + " WHERE r.id=$1 AND r.mailbox_id=$2",
      [ruleId, box.id],
    );
    const actor = "actor" in input ? input.actor : undefined;
    const approvalUrl = rule ? ruleLink(rule) : undefined;
    const reject = (reason: string, execution_id?: string) => ({
      approvalUrl,
      status: "awaiting_approval",
      reason,
      rule_id: ruleId,
      execution_id,
    });
    if (!rule) {
      if (actor && !("check" in input && input.check))
        await audit(
          tx,
          box.workspace_id,
          actor.user,
          "automation.approval_missing",
          ruleId,
        );
      return reject("approval_missing");
    }
    const scope = automationScope.parse(rule.payload);
    const action = "actor" in input ? (input.action ?? "send") : "send";
    let mail: Mail;
    let identity: unknown = [ruleId, actor?.clientId, actor?.user, entity];
    if ("actor" in input) {
      if (
        (scope.trigger === "reply" || scope.trigger === "forward") &&
        scope.trigger === action &&
        scope.recipient === input.to
      ) {
        const source = await scopedSource(tx, box, scope);
        if (!source || source.hash !== scope.sourceHash)
          return reject("source_unverified");
        identity =
          action === "reply"
            ? source.message.thread_key
            : [source.hash, scope.recipient];
        mail = buildMessageAction(scope, source.message);
      } else if (
        scope.trigger === "assistant" &&
        action === "send" &&
        scope.recipients.includes(input.to)
      ) {
        mail = { to: input.to, subject: scope.subject, body: scope.body };
      } else {
        if (!input.check)
          await audit(
            tx,
            box.workspace_id,
            input.actor.user,
            "automation.recipient_or_trigger_denied",
            ruleId,
          );
        return reject("recipient_or_trigger_denied");
      }
    } else {
      if (
        scope.trigger !== "booking" ||
        scope.integration !== input.integration
      )
        return reject("trigger_mismatch");
      mail = renderBooking(scope, input.event);
    }
    const key =
      scope.trigger === "booking"
        ? bookingKey(box, entity)
        : digest(JSON.stringify([box.workspace_id, box.id, action, identity]));
    if (scope.trigger !== "booking" && requiresOutreach(box.email, mail)) return reject("outreach_review_required");
    const fingerprint = digest(JSON.stringify(mail));
    const reason = await denied(tx, rule, box, actor);
    const checking = "check" in input && input.check;
    const previous =
      !checking &&
      (!reason || reason === "limit_exceeded") &&
      (await one(
        tx,
        "SELECT id,status,request_hash,actor,user_id FROM automation_jobs WHERE idempotency_key=$1",
        [key],
      ));
    if (previous) {
      if (
        actor &&
        (previous.actor !== actor.clientId || previous.user_id !== actor.user)
      )
        return reject("identity_conflict");
      if (previous.request_hash && previous.request_hash !== fingerprint)
        return reject("idempotency_conflict");
      return {
        status: previous.status,
        approvalUrl,
        execution_id: previous.id,
        mailbox: box.email,
        duplicate: true,
      };
    }
    if (scope.trigger !== "booking" && await optedOutRecipient(tx, box.workspace_id, [mail.to]))
      return reject("recipient_opted_out");
    if (checking)
      return reason
        ? reject(reason)
        : {
            status: "authorised",
            rule_id: ruleId,
            version: rule.version,
            execution_id: undefined,
          };
    const job = id();
    await tx.query(
      `INSERT INTO automation_jobs(id,mailbox_id,rule_id,version,idempotency_key,actor,user_id,token_hash,entity_id,secret,status,reason,request_hash,action)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        job,
        box.id,
        ruleId,
        rule.version,
        reason ? digest(job) : key,
        actor?.clientId ??
          ("integration" in input ? input.integration : "worker"),
        actor?.user ?? null,
        actor?.tokenHash ?? null,
        digest(entity),
        reason ? null : encrypt(mail),
        reason ? "blocked" : "pending",
        reason ?? null,
        fingerprint,
        action,
      ],
    );
    return reason
      ? { ...reject(reason), execution_id: job }
      : {
          status: "pending",
          mailbox: box.email,
          rule_id: ruleId,
          approval_id: ruleId + ":" + rule.version,
          execution_id: job,
          approvalUrl,
          authorisation: "standing_approval",
        };
  });
}
export function requestStandingSend(
  db: DB,
  actor: Actor,
  mailboxId: string,
  ruleId: string,
  to: string,
  key: string,
  check = false,
  action?: "reply" | "forward",
) {
  return enqueue(db, ruleId, key, {
    actor,
    mailboxId,
    to: email.parse(to),
    check,
    action,
  });
}
export function requestBookingSend(
  db: DB,
  workspaceId: string,
  mailboxId: string,
  ruleId: string,
  integration: string,
  event: Booking,
) {
  const parsed = bookingEvent.parse(event);
  return enqueue(db, ruleId, parsed.bookingId, {
    event: parsed,
    workspaceId,
    mailboxId,
    integration,
  });
}

function bookingKey(box: any, booking: string) {
  return digest(
    JSON.stringify([box.workspace_id, box.id, "send", "booking", booking]),
  );
}

export async function cancelBookingSend(
  db: DB,
  workspaceId: string,
  mailboxId: string,
  ruleId: string,
  integration: string,
  booking: string,
) {
  return db.transaction(async (tx) => {
    await lockWorkspace(tx, workspaceId);
    const box = await one(
      tx,
      "SELECT id,workspace_id FROM mailboxes WHERE id=$1 AND workspace_id=$2",
      [mailboxId, workspaceId],
    );
    if (!box) throw new HttpError(404, "Mailbox not found.");
    const rule = await one(
      tx,
      ruleQuery + " WHERE r.id=$1 AND r.mailbox_id=$2",
      [ruleId, box.id],
    );
    if (
      !rule ||
      rule.payload.trigger !== "booking" ||
      rule.payload.integration !== integration
    )
      return { status: "awaiting_approval", reason: "trigger_mismatch" };
    const key = bookingKey(box, booking);
    const job = await one(
      tx,
      "SELECT id,status FROM automation_jobs WHERE idempotency_key=$1 FOR UPDATE",
      [key],
    );
    if (job?.status === "running") {
      await tx.query(
        "UPDATE automation_jobs SET reason='booking_closed' WHERE id=$1",
        [job.id],
      );
      return {
        status: "running",
        execution_id: job.id,
        cancellation: "requested",
      };
    }
    if (job && !["pending", "blocked", "cancelled"].includes(job.status))
      return {
        status: job.status,
        execution_id: job.id,
        cancellation: "already_started_or_terminal",
      };
    if (job) {
      await tx.query(
        "UPDATE automation_jobs SET status='cancelled',reason='booking_closed',secret=NULL,token_hash=NULL,completed_at=now() WHERE id=$1",
        [job.id],
      );
      return { status: "cancelled", execution_id: job.id };
    }
    const execution = id();
    await tx.query(
      `INSERT INTO automation_jobs(id,mailbox_id,rule_id,version,idempotency_key,actor,entity_id,status,reason,completed_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,'cancelled','booking_closed',now())`,
      [
        execution,
        box.id,
        rule.id,
        rule.version,
        key,
        integration,
        digest(booking),
      ],
    );
    return { status: "cancelled", execution_id: execution };
  });
}

class SubmissionNotStarted extends Error {}
export async function sendAutomationMail(
  box: any,
  mail: Mail,
  jobId: string,
  recheck?: () => Promise<void>,
  db?: DB,
) {
  if (box.demo) return;
  const messageId = `<automation-${jobId}@${box.email.split("@")[1]}>`;
  const raw = await compose(
    box,
    { ...mail, to: [mail.to] },
    messageId,
  );
  const transport = await smtpClient(box, db).catch(() => {
    throw new SubmissionNotStarted();
  });
  try {
    await recheck?.();
    const result = await transport.sendMail({
      envelope: { from: box.email, to: [mail.to] },
      raw,
    });
    if (!result.accepted.length)
      throw new Error("SMTP acceptance could not be established.");
    return {
      messageId,
      smtp: {
        status: result.rejected?.length ? "partially_accepted" : "accepted",
        acceptedCount: result.accepted.length,
        rejectedCount: result.rejected?.length ?? 0,
        observedAt: new Date().toISOString(),
      },
    };
  } finally {
    transport.close();
  }
}

export async function processAutomation(db: DB, send: (
  ...args: Parameters<typeof sendAutomationMail>
) => Promise<unknown> = sendAutomationMail, dashboardTrashId?: string) {
  if (!dashboardTrashId) {
    await db.query(
      "INSERT INTO automation_runtime(id,last_seen) VALUES(1,now()) ON CONFLICT(id) DO UPDATE SET last_seen=excluded.last_seen",
    );
    await db.query(`UPDATE automation_jobs SET status=CASE WHEN action IN ('send','reply','forward') THEN 'delivery_uncertain' ELSE 'move_uncertain' END,secret=NULL,token_hash=NULL,
      reason='worker_interrupted',completed_at=now() WHERE status='running' AND started_at<now()-interval '10 minutes'`);
  }
  const target = dashboardTrashId
    ? "AND j.id=$1 AND j.actor='dashboard' AND j.action='trash' AND j.token_hash IS NULL"
    : "";
  const candidates = (
    await db.query(`SELECT j.id,j.mailbox_id,b.workspace_id FROM automation_jobs j
    JOIN mailboxes b ON b.id=j.mailbox_id WHERE j.status='pending' AND j.available_at<=now() ${target}
    ORDER BY j.available_at,j.created_at LIMIT 30`, dashboardTrashId ? [dashboardTrashId] : [])
  ).rows;
  for (const candidate of candidates) {
    const work = await db.transaction(async (tx) => {
      await lockWorkspace(tx, candidate.workspace_id);
      const box = await one(
        tx,
        "SELECT * FROM mailboxes WHERE id=$1 FOR UPDATE",
        [candidate.mailbox_id],
      );
      if (!box) return;
      const job = await one(
        tx,
        "SELECT * FROM automation_jobs WHERE id=$1 AND status='pending' AND available_at<=now() FOR UPDATE",
        [candidate.id],
      );
      if (!job) return;
      if (
        await one(
          tx,
          "SELECT id FROM automation_jobs WHERE mailbox_id=$1 AND status='running' LIMIT 1",
          [box.id],
        )
      )
        return;
      const rule = await one(
        tx,
        ruleQuery + " WHERE r.id=$1 AND r.mailbox_id=$2",
        [job.rule_id, box.id],
      );
      const actor = job.token_hash
        ? { user: job.user_id, clientId: job.actor, tokenHash: job.token_hash }
        : undefined;
      if (["trash", "restore", "move"].includes(job.action)) {
        const busy = await one(
          tx,
          "SELECT id FROM mailboxes WHERE id=$1 AND lease_until>now()",
          [box.id],
        );
        if (busy) return;
      }
      const reason =
        job.action === "restore"
          ? await authoriseRestore(tx, box, job, actor)
          : rule?.version !== job.version
            ? "version_changed"
            : await denied(tx, rule, box, actor);
      if (reason) {
        await tx.query(
          "UPDATE automation_jobs SET status='blocked',reason=$1,secret=NULL,token_hash=NULL,completed_at=now() WHERE id=$2",
          [reason, job.id],
        );
        return;
      }
      const payload = decrypt<Mail | MoveJob>(job.secret);
      await tx.query(
        "UPDATE automation_jobs SET status='running',started_at=now(),attempts=attempts+1 WHERE id=$1",
        [job.id],
      );
      if (["trash", "restore", "move"].includes(job.action))
        await tx.query(
          "UPDATE mailboxes SET lease_until=now()+interval '2 minutes',lease_owner=$1 WHERE id=$2",
          [job.id, box.id],
        );
      return { box, job, payload, trigger: rule?.payload.trigger };
    });
    if (!work) continue;
    if (["trash", "restore", "move"].includes(work.job.action)) {
      await runMove(db, work.box, work.job, work.payload as MoveJob);
      return;
    }
    if (work.trigger !== "booking" && (requiresOutreach(work.box.email, work.payload as Mail) ||
        await optedOutRecipient(db, work.box.workspace_id, [(work.payload as Mail).to]).catch(() => true))) {
      await finishMove(db, work.job.id, "blocked", "outreach_review_required");
      return;
    }
    let status = work.box.demo ? "simulated" : "sent";
    let reason: string | null = null;
    const collectEvidence = work.trigger !== "booking" && send === sendAutomationMail;
    const evidence = emptySendEvidence();
    try {
      if (send === sendAutomationMail) {
        const submitted = await sendAutomationMail(
          work.box, work.payload as Mail, work.job.id,
          () => recheckSend(db, work.box, work.job, (work.payload as Mail).to), db,
        );
        if (collectEvidence && submitted) {
          Object.assign(evidence, submitted);
          await saveAutomationSendEvidence(db, work.job.id, evidence);
          evidence.sent = await inspectSent(work.box, submitted.messageId, undefined, db);
        }
      } else await send(work.box, work.payload as Mail, work.job.id);
    } catch (error: any) {
      if (error instanceof MoveNotStarted) {
        await finishMove(
          db,
          work.job.id,
          error.reason === "booking_closed" ? "cancelled" : "blocked",
          error.reason,
        );
        return;
      }
      const code = Number(error?.responseCode);
      const transient =
        error instanceof SubmissionNotStarted || (code >= 400 && code < 500);
      if (transient) {
        const current = await one(
          db,
          "SELECT reason FROM automation_jobs WHERE id=$1",
          [work.job.id],
        );
        if (current?.reason === "booking_closed") {
          await finishMove(db, work.job.id, "cancelled", "booking_closed");
          return;
        }
        if (await retryBeforeSubmission(db, work.job)) return;
      }
      status =
        transient || (code >= 400 && code < 600) || error?.code === "EAUTH"
          ? "failed"
          : "delivery_uncertain";
      reason =
        error instanceof SubmissionNotStarted
          ? "provider_unavailable"
          : status === "failed"
            ? "smtp_rejected"
            : "smtp_outcome_unknown";
      if (collectEvidence && !work.box.demo) {
        evidence.messageId ??= `<automation-${work.job.id}@${work.box.email.split("@")[1]}>`;
        if (status === "delivery_uncertain")
          evidence.sent = await inspectSent(work.box, evidence.messageId, undefined, db);
        else evidence.smtp.status = "failed";
      }
    }
    if (collectEvidence && work.box.demo) {
      evidence.smtp.status = "simulated";
      evidence.sent.status = "simulated";
    }
    await db.transaction(async (tx) => {
    if (collectEvidence) await saveAutomationSendEvidence(tx, work.job.id, evidence);
    await tx.query(
      `UPDATE automation_jobs SET status=$1,reason=$2,secret=NULL,token_hash=NULL,
      completed_at=now() WHERE id=$3 AND status='running'`,
      [status, reason, work.job.id],
    );
    });
    return;
  }
}

async function saveAutomationSendEvidence(db: DB, executionId: string, evidence: ReturnType<typeof emptySendEvidence>) {
  await db.query(`INSERT INTO automation_send_evidence(execution_id,evidence) VALUES($1,$2)
    ON CONFLICT(execution_id) DO UPDATE SET evidence=excluded.evidence`,
    [executionId, JSON.stringify(evidence)]);
}

export async function getAutomationExecution(db: DB, user: string, executionId: string) {
  const job = await one(
    db,
    `SELECT id,mailbox_id,rule_id,version,entity_id,action,status,reason,
      attempts,created_at,available_at,started_at,completed_at
      FROM automation_jobs WHERE id=$1`,
    [executionId],
  );
  if (!job) throw new HttpError(404, "Execution not found.");
  const box = await mailbox(db, user, job.mailbox_id);
  const evidence = await one(db, "SELECT evidence FROM move_evidence WHERE execution_id=$1", [job.id]);
  const submission = ["send", "reply", "forward"].includes(job.action)
    ? await one(db, "SELECT evidence FROM automation_send_evidence WHERE execution_id=$1", [job.id])
    : undefined;
  const verifiedMove = Boolean(evidence);
  const states: Record<string, string> = {
    pending: "queued", running: "processing", blocked: "failed", cancelled: "failed",
    move_uncertain: "unknown_outcome", delivery_uncertain: "unknown_outcome", sent: "smtp_accepted",
  };
  return {
    ...job,
    approvalUrl: ruleLink({ id: job.rule_id, workspace_id: box.workspace_id, mailbox_id: box.id }),
    approval_id: `${job.rule_id}:${job.version}`,
    state: verifiedMove ? box.demo ? "simulated" : "verified_success" : states[job.status] ?? job.status,
    evidence: evidence ? JSON.parse(evidence.evidence) : submission ? JSON.parse(submission.evidence) : null,
    simulated: Boolean(box.demo),
    retryable: job.status === "pending",
  };
}

export async function listAutomation(
  db: DB,
  user: string,
  mailboxId: string,
  filters: {
    status?: string;
    ruleId?: string;
    days?: number;
    action?: string;
    from?: string;
    until?: string;
  } = {},
  exportCsv = false,
) {
  const { workspace_id, paused, last_check, next_check, status } =
    await mailbox(db, user, mailboxId);
  const now = Date.now();
  const args: unknown[] = [
    mailboxId,
    new Date(filters.from ?? now - (filters.days ?? 30) * 86400000),
  ];
  const conditions = ["mailbox_id=$1", "created_at>=$2"];
  if (filters.action) conditions.push("action=$" + args.push(filters.action));
  if (filters.until)
    conditions.push("created_at<$" + args.push(new Date(filters.until)));
  if (filters.status) conditions.push("status=$" + args.push(filters.status));
  if (filters.ruleId) conditions.push("rule_id=$" + args.push(filters.ruleId));
  const where = conditions.join(" AND ");
  const rules = (
    await db.query(ruleQuery + " WHERE r.mailbox_id=$1 ORDER BY r.id", [
      mailboxId,
    ])
  ).rows.map(withStatus);
  const usage = await db.query(
    `SELECT rule_id,CASE WHEN action='monitor_match' THEN 'incoming' ELSE 'requests' END AS meter,
    SUM(CASE WHEN started_at>=$2 THEN 1 ELSE 0 END) AS used_hour,
    SUM(CASE WHEN started_at>=$3 THEN 1 ELSE 0 END) AS used_day,
    COUNT(*) AS used_week FROM automation_jobs WHERE mailbox_id=$1 AND started_at>=$4 AND NOT(action='restore' AND actor='dashboard') GROUP BY rule_id,CASE WHEN action='monitor_match' THEN 'incoming' ELSE 'requests' END`,
    [
      mailboxId,
      new Date(now - usageWindows.hour),
      new Date(now - usageWindows.day),
      new Date(now - usageWindows.week),
    ],
  );
  const activity = (
    await db.query(
      `SELECT id,rule_id,version,actor,entity_id,idempotency_key,action,status,reason,attempts,available_at,
    created_at,started_at,completed_at,(SELECT restored_at FROM automation_restores WHERE trash_job_id=automation_jobs.id) AS restored_at FROM automation_jobs WHERE ${where} ORDER BY created_at DESC LIMIT ${exportCsv ? 10000 : 200}`,
      args,
    )
  ).rows;
  const counts = (
    await db.query(
      `SELECT status,count(*) AS total FROM automation_jobs WHERE ${where} GROUP BY status`,
      args,
    )
  ).rows;
  const controls = await one(
    db,
    "SELECT paused,sending_paused,trash_paused FROM automation_controls WHERE workspace_id=$1",
    [workspace_id],
  );
  const mailboxControls = await one(
    db,
    "SELECT paused FROM automation_mailboxes WHERE mailbox_id=$1",
    [mailboxId],
  );
  const runtime = await one(
    db,
    "SELECT last_seen FROM automation_runtime WHERE id=1",
  );
  return {
    rules,
    activity,
    counts,
    controls,
    usage: usage.rows,
    workerLastSeen: runtime?.last_seen,
    mailboxPaused: Boolean(mailboxControls?.paused),
    monitoring: { paused, last_check, next_check, status },
  };
}

export async function ruleHistory(db: DB, user: string, ruleId: string) {
  await getAutomationRule(db, user, ruleId);
  return (
    await db.query(
      "SELECT version,payload,created_by,created_at,approved_by,approved_at FROM automation_versions WHERE rule_id=$1 ORDER BY version DESC",
      [ruleId],
    )
  ).rows;
}

export async function setMailboxAutomationPause(
  db: DB,
  user: string,
  mailboxId: string,
  paused: boolean,
) {
  await db.transaction(async (tx) => {
    const box = await mailbox(tx, user, mailboxId);
    await lockWorkspace(tx, box.workspace_id);
    await requireOwner(tx, user, box.workspace_id);
    await tx.query(
      "INSERT INTO automation_mailboxes(mailbox_id,paused) VALUES($1,$2) ON CONFLICT(mailbox_id) DO UPDATE SET paused=excluded.paused",
      [mailboxId, paused],
    );
    await audit(
      tx,
      box.workspace_id,
      user,
      paused ? "automation.mailbox_paused" : "automation.mailbox_resumed",
      mailboxId,
    );
  });
}

type MoveJob = {
  messageId: string;
  source: MoveIdentity;
  originalFolder?: string;
  expectedDestination?: string;
  trashJobId?: string;
};

async function trashDestination(db: DB, mailboxId: string) {
  const rows = (await db.query("SELECT path FROM folders WHERE mailbox_id=$1 AND special_use=$2",
    [mailboxId, "\\Trash"])).rows;
  if (rows.length === 1) return String(rows[0].path);
  const box = await one(db, "SELECT demo FROM mailboxes WHERE id=$1", [mailboxId]);
  return box?.demo ? "Trash" : null;
}

async function exactMoveDestination(db: DB, mailboxId: string, path: string) {
  const folder = await one(db, "SELECT path,special_use FROM folders WHERE mailbox_id=$1 AND path=$2",
    [mailboxId, path]);
  return folder && folder.special_use !== "\\Trash" ? String(folder.path) : null;
}

function proposedDestination(db: DB, mailboxId: string, scope: TrashScope) {
  return scope.destinationFolder
    ? exactMoveDestination(db, mailboxId, scope.destinationFolder)
    : trashDestination(db, mailboxId);
}

export async function previewAutomationTrash(
  db: DB,
  user: string,
  ruleId: string,
  record = false,
) {
  const rule = await getAutomationRule(db, user, ruleId);
  const scope = automationScope.parse(rule.payload);
  if (scope.trigger !== "trash")
    throw new HttpError(400, "Select a Trash rule.");
  const preview = scope.targetMessageId
    ? await previewExactTrash(db, rule.mailbox_id, scope)
    : await previewTrash(db, rule.mailbox_id, scope.criteria!);
  if (record && scope.targetMessageId && !preview.count)
    throw new HttpError(
      409,
      "The exact message changed. Create a new proposal.",
    );
  if (record) {
    await requireOwner(db, user, rule.workspace_id);
    await db.query(
      "UPDATE automation_versions SET previewed_at=now() WHERE rule_id=$1 AND version=$2",
      [ruleId, rule.version],
    );
  }
  return { ...preview, ruleId, version: rule.version, mailbox: rule.email,
    destination: await proposedDestination(db, rule.mailbox_id, scope) };
}

export async function queueAutomationTrash(
  db: DB,
  user: string,
  ruleId: string,
  ids: string[],
  actor?: Actor,
  expectedVersion?: number,
  approveExact = false,
  expectedDestination?: string,
) {
  const initial = await getAutomationRule(db, user, ruleId);
  return db.transaction(async (tx) => {
    await lockWorkspace(tx, initial.workspace_id);
    let rule = await getAutomationRule(tx, user, ruleId);
    const box = await mailbox(tx, user, rule.mailbox_id);
    if (!actor) await requireOwner(tx, user, rule.workspace_id);
    const scope = automationScope.parse(rule.payload);
    if (scope.trigger !== "trash")
      throw new HttpError(400, "Select a Trash rule.");
    const action = scope.destinationFolder ? "move" : "trash";
    if (expectedVersion !== undefined && rule.version !== expectedVersion)
      return { status: "awaiting_approval", reason: "version_changed" };
    if (approveExact && (actor || !scope.targetMessageId || scope.onPoll ||
        ids.length !== 1 || ids[0] !== scope.targetMessageId))
      throw new HttpError(400, "Select the exact message shown in the current preview.");
    if (scope.targetMessageId && ids.length === 1 && ids[0] === scope.targetMessageId &&
        (approveExact || (scope.clientId === actor?.clientId && scope.userId === actor?.user))) {
      const previous = await one(tx, `SELECT id,status FROM automation_jobs
        WHERE rule_id=$1 AND version=$2 AND entity_id=$3 AND action=$4`,
        [rule.id, rule.version, scope.targetMessageId, action]);
      if (previous) return { status: previous.status, approval_id: `${rule.id}:${rule.version}`, results: [{
        execution_id: previous.id, messageId: scope.targetMessageId,
        status: previous.status, duplicate: true,
      }] };
    }
    if (approveExact && scope.clientId) {
      if (scope.userId !== user) throw new HttpError(403, "The connected owner must approve this move.");
      const token = await one(tx, `SELECT hash FROM oauth_tokens
        WHERE user_id=$1 AND client_id=$2 AND resource=$3 AND expires_at>now()
        ORDER BY expires_at DESC LIMIT 1`, [user, scope.clientId, config.origin + "/mcp"]);
      if (!token) throw new HttpError(409, "Reconnect the approved connector and try again.");
      actor = { user, clientId: scope.clientId, tokenHash: token.hash };
    }
    if (approveExact && rule.status === "pending")
      rule = await setRuleStatusInTransaction(tx, user, ruleId, rule.version, "approve");
    if (approveExact && (!expectedDestination || expectedDestination !== await proposedDestination(tx, box.id, scope)))
      throw new HttpError(409, "The destination changed or is unavailable. Refresh the preview.");
    if (!actor && scope.clientId) {
      // A connector-bound grant authorises that connector only.
      return { status: "awaiting_approval", reason: "assistant_mismatch" };
    }
    const reason = await denied(tx, rule, box, actor);
    if (reason) {
      if (approveExact) throw new HttpError(409, "Cannot queue this move: " + reason);
      return { status: "awaiting_approval", reason };
    }
    if (ids.length > (scope.criteria?.maxPerExecution ?? 1))
      throw new HttpError(
        400,
        "Selection exceeds the rule's per-execution limit.",
      );
    const results = [];
    for (const messageId of new Set(ids)) {
      const message = await trashMessageRecord(tx, box.id, messageId);
      if (!matchesTrashGrant(scope, message)) {
        if (approveExact) throw new HttpError(409, "The exact message changed. Review a new preview.");
        results.push({
          messageId,
          status: "skipped",
          reason: "criteria_changed",
        });
        continue;
      }
      const source: MoveIdentity = {
        folder: message.folder,
        uid: Number(message.uid),
        uidvalidity: message.uidvalidity,
        message_id: message.message_id,
      };
      const key = digest(
        JSON.stringify([
          box.workspace_id,
          box.id,
          ...(scope.destinationFolder ? ["move", scope.destinationFolder] : ["trash"]),
          source.folder,
          source.uidvalidity,
          source.uid,
        ]),
      );
      results.push({
        ...await insertMove(
          tx,
          rule,
          key,
          action,
          { messageId, source, expectedDestination: scope.destinationFolder ?? (approveExact ? expectedDestination : undefined) },
          user,
          actor,
        ),
        messageId,
      });
    }
    return { status: "queued", approval_id: `${rule.id}:${rule.version}`, results };
  });
}

type TrashScope = Extract<Scope, { trigger: "trash" }>;

function trashFingerprint(message: any) {
  return digest(
    JSON.stringify([
      message.id,
      message.mailbox_id,
      message.folder,
      String(message.uidvalidity),
      Number(message.uid),
      message.message_id,
      message.sender,
      message.subject,
    ]),
  );
}

function matchesTrashGrant(scope: TrashScope, message: any) {
  if (!message) return false;
  if (scope.targetMessageId)
    return (
      message.id === scope.targetMessageId &&
      message.special_use !== "\\Trash" &&
      !isPuzzlePathBooking(message) &&
      trashFingerprint(message) === scope.targetFingerprint
    );
  return Boolean(scope.criteria && matchesTrash(scope.criteria, message));
}

async function previewExactTrash(db: DB, mailboxId: string, scope: TrashScope) {
  const message = await trashMessageRecord(
    db,
    mailboxId,
    scope.targetMessageId!,
  );
  if (!matchesTrashGrant(scope, message)) return { count: 0, matches: [] };
  const {
    id,
    folder,
    uidvalidity,
    uid,
    message_id,
    sender,
    subject,
    received_at,
  } = message;
  return {
    count: 1,
    matches: [
      {
        id,
        folder,
        uidvalidity,
        uid: Number(uid),
        message_id,
        sender,
        subject,
        received_at,
        reason: "Exact message selected for individual approval",
        proposedAction: "move_to_trash",
      },
    ],
  };
}
async function trashMessageRecord(
  db: DB,
  mailboxId: string,
  messageId: string,
) {
  return one(
    db,
    `SELECT m.*,f.special_use FROM messages m
    JOIN folders f ON f.mailbox_id=m.mailbox_id AND f.path=m.folder AND f.uidvalidity=m.uidvalidity
    WHERE m.mailbox_id=$1 AND m.id=$2`,
    [mailboxId, messageId],
  );
}

async function insertMove(
  db: DB,
  rule: any,
  key: string,
  action: "trash" | "restore" | "move",
  payload: MoveJob,
  user: string,
  actor?: Actor,
) {
  const previous = await one(
    db,
    "SELECT id,status FROM automation_jobs WHERE idempotency_key=$1",
    [key],
  );
  if (previous)
    return {
      execution_id: previous.id,
      status: previous.status,
      duplicate: true,
    };
  const job = id();
  await db.query(
    `INSERT INTO automation_jobs(id,mailbox_id,rule_id,version,idempotency_key,actor,user_id,token_hash,entity_id,secret,action,status)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending')`,
    [
      job,
      rule.mailbox_id,
      rule.id,
      rule.version,
      key,
      actor?.clientId ?? "dashboard",
      user,
      actor?.tokenHash,
      payload.messageId,
      encrypt(payload),
      action,
    ],
  );
  return { execution_id: job, status: "pending" };
}

async function restoreDenied(db: DB, box: any, user: string) {
  try {
    await requireOwner(db, user, box.workspace_id);
  } catch (error) {
    if (error instanceof HttpError) return "owner_required";
    throw error;
  }
}
export async function queueTrashRestore(
  db: DB,
  user: string,
  mailboxId: string,
  executionIds: string[],
  actor?: Actor,
) {
  return db.transaction(async (tx) => {
    const box = await mailbox(tx, user, mailboxId);
    await lockWorkspace(tx, box.workspace_id);
    if (!actor) await requireOwner(tx, user, box.workspace_id);
    const results = [];
    for (const execution of new Set(executionIds)) {
      const moved = await one(
        tx,
        `SELECT j.rule_id,j.version,r.payload FROM automation_jobs j
        JOIN automation_restores r ON r.trash_job_id=j.id WHERE j.mailbox_id=$1 AND j.id=$2`,
        [mailboxId, execution],
      );
      if (!moved) {
        results.push({
          execution_id: execution,
          status: "skipped",
          reason: "restore_unavailable",
        });
        continue;
      }
      const key = digest(
        JSON.stringify([box.workspace_id, box.id, "restore", execution]),
      );
      const rule = await one(
        tx,
        ruleQuery + " WHERE r.id=$1 AND r.mailbox_id=$2",
        [moved.rule_id, mailboxId],
      );
      const previous = await one(
        tx,
        "SELECT id FROM automation_jobs WHERE idempotency_key=$1",
        [key],
      );
      const reason =
        actor &&
        (await authoriseRestore(
          tx,
          box,
          { id: previous?.id, rule_id: moved.rule_id, version: rule?.version, user_id: user },
          actor,
        ));
      if (reason) {
        results.push({
          execution_id: execution,
          status: "awaiting_approval",
          reason,
        });
        continue;
      }
      results.push({
        ...await insertMove(
          tx,
          {
            id: moved.rule_id,
            version: rule?.version ?? moved.version,
            mailbox_id: mailboxId,
          },
          key,
          "restore",
          { ...moved.payload, trashJobId: execution },
          user,
          actor,
        ),
        trash_execution_id: execution,
        messageId: moved.payload.messageId,
        destination: moved.payload.originalFolder,
      });
    }
    return { status: "queued", results };
  });
}

async function runMove(db: DB, box: any, job: any, payload: MoveJob) {
  const heartbeat = setInterval(
    () =>
      void db
        .query(
          "UPDATE mailboxes SET lease_until=now()+interval '2 minutes' WHERE id=$1 AND lease_owner=$2",
          [box.id, job.id],
        )
        .catch(() => {}),
    20000,
  );
  let status = job.action === "trash" ? "moved_to_trash" : job.action === "move" ? "moved" : "restored";
  try {
    const destination = await moveAutomationMessage(
      box,
      payload.source,
      payload.originalFolder,
      async (flags, internalDate) => {
        await db.transaction(async (tx) => {
          await lockWorkspace(tx, box.workspace_id);
          const current = await one(
            tx,
            "SELECT * FROM mailboxes WHERE id=$1 AND lease_owner=$2 AND lease_until>now()",
            [box.id, job.id],
          );
          if (
            !current ||
            !(await one(
              tx,
              "SELECT id FROM automation_jobs WHERE id=$1 AND status='running'",
              [job.id],
            ))
          )
            throw new MoveNotStarted("mailbox_lease_lost");
          const actor = job.token_hash
            ? {
                user: job.user_id,
                clientId: job.actor,
                tokenHash: job.token_hash,
              }
            : undefined;
          if (job.action === "restore") {
            const error = await authoriseRestore(tx, current, job, actor);
            if (error) throw new MoveNotStarted(error);
            return;
          }
          const rule = await one(
            tx,
            ruleQuery + " WHERE r.id=$1 AND r.mailbox_id=$2",
            [job.rule_id, box.id],
          );
          if (!actor && (await restoreDenied(tx, current, job.user_id)))
            throw new MoveNotStarted("owner_required");
          const error =
            rule?.version !== job.version
              ? "version_changed"
              : await denied(tx, rule, current, actor, job.id);
          if (error) throw new MoveNotStarted(error);
          const message = await trashMessageRecord(
            tx,
            box.id,
            payload.messageId,
          );
          const scope = automationScope.parse(rule.payload);
          if (
            !message ||
            scope.trigger !== "trash" ||
            message.folder !== payload.source.folder ||
            message.uidvalidity !== payload.source.uidvalidity ||
            Number(message.uid) !== payload.source.uid ||
            !matchesTrashGrant(scope, {
              ...message,
              received_at: box.demo ? message.received_at : internalDate,
              unread: box.demo ? message.unread : !flags.has("\\Seen"),
              protected_flags:
                Boolean(message.protected_flags) || hasProtectedFlags(flags),
            })
          )
            throw new MoveNotStarted("criteria_changed");
        });
      },
      undefined,
      payload.expectedDestination,
      job.action === "move",
      db,
    );
    if (!destination) {
      await finishMove(db, job.id, "move_uncertain", "destination_identity_unverified");
      return;
    }
    await db.transaction(async (tx) => {
      if (box.demo && destination) {
        const uid = await one(
          tx,
          "SELECT max(uid) AS highest FROM messages WHERE mailbox_id=$1 AND folder=$2",
          [box.id, destination.folder],
        );
        destination.uid = Number(uid?.highest ?? 0) + 1;
        const folder = await one(
          tx,
          "SELECT uidvalidity FROM folders WHERE mailbox_id=$1 AND path=$2",
          [box.id, destination.folder],
        );
        if (folder) destination.uidvalidity = folder.uidvalidity;
        await tx.query(
          "INSERT INTO folders(mailbox_id,path,uidvalidity,special_use) VALUES($1,$2,$3,$4) ON CONFLICT(mailbox_id,path) DO NOTHING",
          [
            box.id,
            destination.folder,
            destination.uidvalidity,
            job.action === "trash" ? "\\Trash" : null,
          ],
        );
        await tx.query(
          "UPDATE messages SET folder=$1,uidvalidity=$2,uid=$3 WHERE mailbox_id=$4 AND id=$5",
          [
            destination.folder,
            destination.uidvalidity,
            destination.uid,
            box.id,
            payload.messageId,
          ],
        );
      } else {
        await tx.query(
          "DELETE FROM messages WHERE mailbox_id=$1 AND folder=$2 AND uidvalidity=$3 AND uid=$4",
          [
            box.id,
            payload.source.folder,
            payload.source.uidvalidity,
            payload.source.uid,
          ],
        );
      }
      if (job.action === "trash" && destination)
        await tx.query(
          "INSERT INTO automation_restores(trash_job_id,payload) VALUES($1,$2)",
          [
            job.id,
            JSON.stringify({
              messageId: payload.messageId,
              source: destination,
              originalFolder: payload.source.folder,
            }),
          ],
        );
      if (payload.trashJobId)
        await tx.query(
          "UPDATE automation_restores SET restored_at=now() WHERE trash_job_id=$1",
          [payload.trashJobId],
        );
      await tx.query("INSERT INTO move_evidence(execution_id,evidence) VALUES($1,$2)", [
        job.id, JSON.stringify({
          source: payload.source, destination, observedAt: new Date().toISOString(),
          kind: box.demo ? "simulation" : "imap_destination_fetch",
        }),
      ]);
      await tx.query("DELETE FROM alerts WHERE message_id=$1", [
        payload.messageId,
      ]);
      await finishMove(tx, job.id, status, null);
    });
  } catch (error) {
    if (
      error instanceof MoveNotStarted &&
      error.reason === "provider_unavailable" &&
      (await retryBeforeSubmission(db, job))
    )
      return;
    status = error instanceof MoveNotStarted ? "blocked" : "move_uncertain";
    const reason =
      error instanceof MoveNotStarted
        ? error.reason
        : "provider_move_outcome_unknown";
    await finishMove(db, job.id, status, reason);
  } finally {
    clearInterval(heartbeat);
    await db.query(
      "UPDATE mailboxes SET lease_until=NULL,lease_owner=NULL WHERE id=$1 AND lease_owner=$2",
      [box.id, job.id],
    );
  }
}

async function finishMove(
  db: DB,
  jobId: string,
  status: string,
  reason: string | null,
) {
  await db.query(
    "UPDATE automation_jobs SET status=$1,reason=$2,secret=NULL,token_hash=NULL,completed_at=now() WHERE id=$3 AND status='running'",
    [status, reason, jobId],
  );
}

async function authoriseRestore(db: DB, box: any, job: any, actor?: Actor) {
  if (!actor) return restoreDenied(db, box, job.user_id);
  const rule = await one(db, ruleQuery + " WHERE r.id=$1 AND r.mailbox_id=$2", [
    job.rule_id,
    box.id,
  ]);
  if (
    !rule ||
    rule.version !== job.version ||
    rule.payload.trigger !== "trash" ||
    !rule.payload.allowRestore
  )
    return "restore_not_authorised";
  return denied(db, rule, box, actor, job.id);
}

async function retryBeforeSubmission(db: DB, job: any) {
  const attempts = Number(job.attempts) + 1;
  if (attempts >= 3) return false;
  await db.query(
    `UPDATE automation_jobs SET status=CASE WHEN reason='booking_closed' THEN 'cancelled' ELSE 'pending' END,
    secret=CASE WHEN reason='booking_closed' THEN NULL ELSE secret END,
    token_hash=CASE WHEN reason='booking_closed' THEN NULL ELSE token_hash END,
    completed_at=CASE WHEN reason='booking_closed' THEN now() ELSE completed_at END,
    available_at=$1,reason=CASE WHEN reason='booking_closed' THEN reason ELSE 'retry_scheduled' END
    WHERE id=$2 AND status='running'`,
    [new Date(Date.now() + 30000 * 2 ** (attempts - 1)), job.id],
  );
  return true;
}

async function recheckSend(db: DB, box: any, job: any, recipient: string) {
  await db.transaction(async (tx) => {
    await lockWorkspace(tx, box.workspace_id);
    const current = await one(tx, "SELECT * FROM mailboxes WHERE id=$1", [
      box.id,
    ]);
    const running = await one(
      tx,
      "SELECT status,reason FROM automation_jobs WHERE id=$1 FOR UPDATE",
      [job.id],
    );
    if (!current || running?.status !== "running")
      throw new MoveNotStarted("claim_lost");
    if (running.reason === "booking_closed")
      throw new MoveNotStarted("booking_closed");
    const rule = await one(
      tx,
      ruleQuery + " WHERE r.id=$1 AND r.mailbox_id=$2",
      [job.rule_id, box.id],
    );
    const actor = job.token_hash
      ? { user: job.user_id, clientId: job.actor, tokenHash: job.token_hash }
      : undefined;
    const reason =
      rule?.version !== job.version
        ? "version_changed"
        : await denied(tx, rule, current, actor, job.id);
    if (reason) throw new MoveNotStarted(reason);
    const scope = automationScope.parse(rule.payload);
    if (scope.trigger !== "booking" && await optedOutRecipient(tx, box.workspace_id, [recipient]).catch(() => true))
      throw new MoveNotStarted("suppression_hold");
    if (scope.trigger === "reply" || scope.trigger === "forward") {
      const source = await scopedSource(tx, current, scope);
      if (!source || source.hash !== scope.sourceHash)
        throw new MoveNotStarted("source_unverified");
    }
  });
}

export async function queuePolledTrash(db: DB, mailboxId: string) {
  const rules = (
    await db.query(ruleQuery + " WHERE r.mailbox_id=$1 AND r.status='active'", [
      mailboxId,
    ])
  ).rows;
  for (const rule of rules) {
    const scope = automationScope.parse(rule.payload);
    if (scope.trigger !== "trash" || !scope.onPoll || !scope.criteria) continue;
    const box = await one(db, "SELECT * FROM mailboxes WHERE id=$1", [
      mailboxId,
    ]);
    if (!box || (await denied(db, rule, box))) continue;
    const { matches } = await previewTrash(db, mailboxId, scope.criteria, true);
    if (matches.length)
      await queueAutomationTrash(
        db,
        rule.approved_by,
        rule.id,
        matches.map((message) => message.id),
        undefined,
        rule.version,
      );
  }
}

type MessageScope = Extract<Scope, { trigger: "reply" | "forward" }>;
async function scopedSource(db: DB, box: any, scope: MessageScope) {
  const message = await trashMessageRecord(db, box.id, scope.sourceId);
  if (
    !message ||
    message.special_use === "\\Trash" ||
    Number(message.protected_flags) ||
    message.attachments?.length ||
    message.body.length > 10000 ||
    !message.headers ||
    hasProtectedContent(message)
  )
    return;
  const header = message.headers;
  const sender = email.safeParse(message.sender);
  if (
    !sender.success ||
    sender.data.toLowerCase() === box.email.toLowerCase() ||
    /(?:mailer-daemon|postmaster|no[-_.]?reply|do[-_.]?not[-_.]?reply)@/i.test(
      sender.data,
    ) ||
    (header.autoSubmitted && header.autoSubmitted.toLowerCase() !== "no") ||
    header.listId ||
    header.deliveryReport ||
    header.returnPath === "<>" ||
    /bulk|list|junk|auto/i.test(header.precedence) ||
    /out of (the )?office|automated|automatic reply|delivery (status|failure)|undeliver(ed|able)/i.test(
      message.subject,
    ) ||
    /^<automation-/i.test(message.message_id ?? "")
  )
    return;
  if (
    scope.trigger === "reply" &&
    (scope.recipient !== sender.data ||
      !/^<[\w.+-]+@[\w.-]+>$/.test(message.message_id ?? ""))
  )
    return;
  const hash = digest(
    JSON.stringify([
      message.id,
      message.sender,
      message.subject,
      message.body,
      message.message_id,
      message.thread_key,
    ]),
  );
  return { message, hash };
}
function buildMessageAction(scope: MessageScope, source: any): Mail {
  const base = {
    to: scope.recipient,
    subject: scope.subject,
    body: scope.body,
  };
  if (scope.trigger === "reply")
    return {
      ...base,
      inReplyTo: source.message_id,
      references: source.message_id,
    };
  return {
    ...base,
    body:
      scope.body +
      "\n\n---------- Forwarded message ----------\n" +
      "From: " +
      source.sender +
      "\nSubject: " +
      source.subject.replace(/[\r\n]/g, " ") +
      "\n\n" +
      source.body,
  };
}

export async function workspaceAutomationSummary(
  db: DB,
  user: string,
  workspaceId: string,
  days: number,
) {
  await workspace(db, user, workspaceId);
  const boxes = (
    await db.query(visibleMailboxes + " AND b.workspace_id=$2", [
      user,
      workspaceId,
    ])
  ).rows;
  const ids = boxes.map((box) => box.id);
  if (!ids.length)
    return {
      activity: [],
      activeRules: 0,
      pausedRules: 0,
      pendingRules: 0,
      monitoredMailboxes: 0,
    };
  const rules = (
    await db.query(ruleQuery + " WHERE r.mailbox_id=ANY($1::text[])", [ids])
  ).rows.map(withStatus);
  const activity = (
    await db.query(
      `SELECT action,status,count(*) AS total FROM automation_jobs
    WHERE mailbox_id=ANY($1::text[]) AND created_at>=$2 GROUP BY action,status`,
      [ids, new Date(Date.now() - days * 86400000)],
    )
  ).rows;
  const runtime = await one(
    db,
    "SELECT last_seen FROM automation_runtime WHERE id=1",
  );
  const lastCheck = boxes
    .map((box) => box.last_check)
    .filter(Boolean)
    .map((time) => +new Date(time))
    .sort((a, b) => b - a)[0];
  const scheduled = boxes.filter((box) => !box.paused && !box.demo);
  const nextCheck = scheduled
    .map((box) => +new Date(box.next_check))
    .sort((a, b) => a - b)[0];
  return {
    activity,
    activeRules: rules.filter((rule) => rule.status === "active").length,
    pausedRules: rules.filter((rule) => rule.status === "paused").length,
    pendingRules: rules.filter((rule) => rule.status === "pending").length,
    monitoredMailboxes: scheduled.length,
    lastCheck: Number.isFinite(lastCheck) ? new Date(lastCheck) : undefined,
    nextCheck: Number.isFinite(nextCheck) ? new Date(nextCheck) : undefined,
    workerLastSeen: runtime?.last_seen,
  };
}

type CapabilityRequest =
  | { action: "read"; messageId: string }
  | { action: "monitor" }
  | { action: "draft"; recipient: string; idempotencyKey: string };

// Cached reads, alert inspection and draft writes complete in the same
// transaction as the policy check and usage record. They never enter dispatch.
export async function useMailboxCapability(
  db: DB,
  actor: Actor,
  mailboxId: string,
  ruleId: string,
  request: CapabilityRequest,
) {
  const reject = (reason: string) => ({
    status: "awaiting_approval",
    reason,
    rule_id: ruleId,
  });
  return db.transaction(async (tx) => {
    const access = await mailbox(
      tx,
      actor.user,
      mailboxId,
      request.action === "draft",
    );
    await lockWorkspace(tx, access.workspace_id);
    const box = await one(
      tx,
      "SELECT id,workspace_id,paused,status,last_check,next_check FROM mailboxes WHERE id=$1 FOR UPDATE",
      [mailboxId],
    );
    if (!box) return reject("mailbox_access_denied");
    const rule = await one(
      tx,
      ruleQuery + " WHERE r.id=$1 AND r.mailbox_id=$2",
      [ruleId, box.id],
    );
    if (!rule) return reject("approval_missing");
    const scope = automationScope.parse(rule.payload);
    if (scope.trigger !== request.action) return reject("trigger_mismatch");
    const reason = await denied(tx, rule, box, actor);
    if (reason && reason !== "limit_exceeded") return reject(reason);
    const executionId = id();
    let key = digest(executionId);
    let entityId = executionId;
    let result: object;

    if (scope.trigger === "draft" && request.action === "draft") {
      const recipient = email.parse(request.recipient);
      if (!scope.recipients.includes(recipient))
        return reject("recipient_denied");
      key = digest(
        JSON.stringify([
          "draft",
          box.id,
          ruleId,
          actor.clientId,
          actor.user,
          request.idempotencyKey,
        ]),
      );
      const previous = await one(
        tx,
        "SELECT id,entity_id,request_hash,version FROM automation_jobs WHERE idempotency_key=$1",
        [key],
      );
      if (previous) {
        if (
          previous.request_hash !== digest(recipient) ||
          previous.version !== rule.version
        )
          return reject("idempotency_conflict");
        const draft = await getDraft(tx, actor.user, previous.entity_id, actor);
        const receipt = draftSaveReceipt(draft);
        return {
          ...receipt,
          status: "completed",
          execution_id: previous.id,
          draft: receipt,
          duplicate: true,
        };
      }
      if (reason) return reject(reason);
      const draft = await createDraftInTransaction(tx, actor.user, box.id, {
        to: [recipient],
        subject: scope.subject,
        body: scope.body,
      }, undefined, actor);
      entityId = draft.id;
      const receipt = draftSaveReceipt(draft);
      result = { ...receipt, draft: receipt };
    } else {
      if (reason) return reject(reason);
      if (scope.trigger === "read" && request.action === "read") {
        const message = await one(
          tx,
          `SELECT m.* FROM messages m WHERE m.id=$1 AND m.mailbox_id=$2
          AND m.folder=ANY($3::text[]) AND NOT EXISTS(SELECT 1 FROM folders f
            WHERE f.mailbox_id=m.mailbox_id AND f.path=m.folder AND f.special_use=$4)`,
          [request.messageId, box.id, scope.folders, "\\Trash"],
        );
        const sender = email.safeParse(message?.sender);
        if (
          !message ||
          (scope.senders &&
            (!sender.success || !scope.senders.includes(sender.data)))
        )
          return reject("message_outside_scope");
        entityId = message.id;
        result = { message };
      } else if (scope.trigger === "monitor") {
        const ruleFilter = scope.alertRuleIds
          ? " AND a.rule_id=ANY($4::text[])"
          : "";
        const values = [
          box.id,
          scope.folders,
          "\\Trash",
          ...(scope.alertRuleIds ? [scope.alertRuleIds] : []),
        ];
        const alerts = (
          await tx.query(
            `SELECT a.id,a.rule_id,a.message_id,a.created_at,a.seen,m.subject,m.sender,m.folder
          FROM alerts a JOIN messages m ON m.id=a.message_id AND m.mailbox_id=a.mailbox_id
          WHERE a.mailbox_id=$1 AND m.folder=ANY($2::text[]) AND NOT EXISTS(SELECT 1 FROM folders f
            WHERE f.mailbox_id=m.mailbox_id AND f.path=m.folder AND f.special_use=$3)${ruleFilter}
          ORDER BY a.created_at DESC,a.id LIMIT 100`,
            values,
          )
        ).rows;
        result = {
          alerts,
          incoming: scope.ongoing
            ? (
                await tx.query(
                  `SELECT j.id,j.created_at,m.id AS message_id,m.subject,m.sender,m.folder,m.incoming_at
            FROM automation_jobs j JOIN messages m ON m.id=j.entity_id AND m.mailbox_id=j.mailbox_id
            JOIN folders f ON f.mailbox_id=m.mailbox_id AND f.path=m.folder
            WHERE j.rule_id=$1 AND j.version=$2 AND j.action='monitor_match' AND m.folder=ANY($3::text[])
            AND (f.special_use IS NULL OR f.special_use=$4)
            ORDER BY j.created_at DESC,j.id LIMIT 100`,
                  [rule.id, rule.version, scope.folders, "\\Inbox"],
                )
              ).rows
            : [],
          monitoring: {
            ongoing: scope.ongoing,
            status: box.status,
            last_check: box.last_check,
            next_check: box.next_check,
          },
        };
      } else return reject("trigger_mismatch");
    }

    await tx.query(
      `INSERT INTO automation_jobs(id,mailbox_id,rule_id,version,idempotency_key,actor,user_id,
      entity_id,action,status,started_at,completed_at,attempts,request_hash)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'completed',now(),now(),1,$10)`,
      [
        executionId,
        box.id,
        rule.id,
        rule.version,
        key,
        actor.clientId,
        actor.user,
        entityId,
        request.action,
        request.action === "draft"
          ? digest(email.parse(request.recipient))
          : null,
      ],
    );
    return { ...result, status: "completed", execution_id: executionId };
  });
}

// Use provider arrival time, never the sender-controlled Date header. Each
// approved version has its own durable match set and starts at approval.
export async function recordIncomingMatches(db: DB, mailboxId: string) {
  const initial = await one(
    db,
    "SELECT workspace_id FROM mailboxes WHERE id=$1",
    [mailboxId],
  );
  if (!initial) return;
  await db.transaction(async (tx) => {
    await lockWorkspace(tx, initial.workspace_id);
    const box = await one(
      tx,
      "SELECT * FROM mailboxes WHERE id=$1 FOR UPDATE",
      [mailboxId],
    );
    if (!box) return;
    const rules = (
      await tx.query(
        ruleQuery + " WHERE r.mailbox_id=$1 AND r.status='active'",
        [mailboxId],
      )
    ).rows;
    for (const rule of rules) {
      const scope = automationScope.parse(rule.payload);
      if (scope.trigger !== "monitor" || !scope.ongoing) continue;
      const actor = {
        user: scope.userId,
        clientId: scope.clientId,
        tokenHash: "",
      };
      if (await denied(tx, rule, box, actor, "", true)) continue;
      const capacity = Math.min(
        100,
        await remainingUses(tx, rule, scope, "", true),
      );
      if (capacity < 1) continue;
      const startTime = new Date(
        Math.max(
          +new Date(rule.approved_at),
          scope.startsAt ? Date.parse(scope.startsAt) : 0,
        ),
      );
      const optionalFilter = scope.alertRuleIds
        ? " AND EXISTS(SELECT 1 FROM alerts a WHERE a.mailbox_id=m.mailbox_id AND a.message_id=m.id AND a.rule_id=ANY($8::text[]))"
        : "";
      const candidates = (
        await tx.query(
          `SELECT m.id FROM messages m JOIN folders f ON f.mailbox_id=m.mailbox_id AND f.path=m.folder
        WHERE m.mailbox_id=$1 AND m.folder=ANY($2::text[]) AND m.incoming_at >= $3 AND m.incoming_at <= now()
        AND (f.special_use IS NULL OR f.special_use=$4)
        AND NOT EXISTS(SELECT 1 FROM automation_jobs j WHERE j.rule_id=$5 AND j.version=$6 AND j.action='monitor_match' AND j.entity_id=m.id)
        ${optionalFilter} ORDER BY m.incoming_at,m.id LIMIT $7`,
          [
            box.id,
            scope.folders,
            startTime,
            "\\Inbox",
            rule.id,
            rule.version,
            capacity,
            ...(scope.alertRuleIds ? [scope.alertRuleIds] : []),
          ],
        )
      ).rows;
      for (const message of candidates) {
        const key = digest(
          JSON.stringify(["monitor_match", rule.id, rule.version, message.id]),
        );
        await tx.query(
          `INSERT INTO automation_jobs(id,mailbox_id,rule_id,version,idempotency_key,actor,user_id,entity_id,action,status,started_at,completed_at,attempts)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,'monitor_match','completed',now(),now(),1) ON CONFLICT DO NOTHING`,
          [
            id(),
            box.id,
            rule.id,
            rule.version,
            key,
            scope.clientId,
            scope.userId,
            message.id,
          ],
        );
      }
    }
  });
}
