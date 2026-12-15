import { createHmac } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import request from "supertest";
import { testDatabase } from "./database.js";
import { one, type DB } from "../server/db.js";
import { migrate } from "../server/schema.js";
import { seed } from "../server/seed.js";
import { config } from "../server/config.js";
import { createApp, errorHandler } from "../server/app.js";
import { digest, id } from "../server/security.js";
import { storeMessage, tick } from "../server/worker.js";
import {
  automationScope,
  useMailboxCapability,
  listAutomation,
  previewAutomationTrash,
  processAutomation,
  proposeAutomation,
  queueAutomationTrash,
  queueTrashRestore,
  requestStandingSend,
  setAutomationControls,
  setMailboxAutomationPause,
  setRuleStatus,
} from "../server/automation.js";
import { moveAutomationMessage } from "../server/automation-trash.js";

let db: DB, user: string, box: any;
const clientId = "fixture-client";
const tokenHash = digest("fixture-only-test-token");
const recipient = "customer@example.invalid";
const limits = { hour: 2, day: 5, week: 10 };
const template = {
  name: "Manual service update",
  subject: "Service notice",
  body: "A planned service update.",
  limits,
};
const actor = () => ({ user, clientId, tokenHash });

beforeAll(async () => {
  config.key = "ab".repeat(32);
  config.demo = true;
  db = await testDatabase();
  await migrate(db);
  await migrate(db);
  await seed(db);
  user = (await one(
    db,
    "SELECT id FROM users WHERE email='demo@example.invalid'",
  ))!.id;
  box = await one(db, "SELECT * FROM mailboxes LIMIT 1");
  await db.query("INSERT INTO oauth_clients(id,metadata) VALUES($1,$2)", [
    clientId,
    JSON.stringify({ client_name: "Fixture" }),
  ]);
}, 30000);
beforeEach(async () => {
  await db.query("DELETE FROM automation_rules");
  await db.query("DELETE FROM automation_controls");
  await db.query("DELETE FROM automation_mailboxes");
  await db.query("DELETE FROM oauth_tokens");
  await db.query(
    "INSERT INTO oauth_tokens(hash,client_id,user_id,resource,expires_at) VALUES($1,$2,$3,$4,$5)",
    [
      tokenHash,
      clientId,
      user,
      config.origin + "/mcp",
      new Date(Date.now() + 3600000),
    ],
  );
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => db?.close());

function assistantScope(overrides = {}) {
  return automationScope.parse({
    ...template,
    trigger: "assistant",
    recipients: [recipient],
    clientId,
    userId: user,
    ...overrides,
  });
}
async function activeAssistant(overrides = {}) {
  const rule = await proposeAutomation(
    db,
    user,
    box.id,
    assistantScope(overrides),
  );
  await setRuleStatus(db, user, rule.id, rule.version, "approve");
  return rule;
}
function enqueue(rule: any, key: string, to = recipient) {
  return requestStandingSend(db, actor(), box.id, rule.id, to, key);
}

it("denies missing, inactive, wrong mailbox, wrong recipient and wrong assistant grants", async () => {
  expect(await enqueue({ id: id() }, "missing-event")).toMatchObject({
    reason: "approval_missing",
  });
  const proposed = await proposeAutomation(db, user, box.id, assistantScope());
  expect(await enqueue(proposed, "pending-event")).toMatchObject({
    reason: "approval_inactive",
  });
  const rule = await activeAssistant();
  expect(
    await enqueue(rule, "wrong-recipient", "other@example.invalid"),
  ).toMatchObject({ reason: "recipient_or_trigger_denied" });
  await expect(
    requestStandingSend(db, actor(), id(), rule.id, recipient, "wrong-mailbox"),
  ).rejects.toMatchObject({ status: 403 });
  expect(
    await requestStandingSend(
      db,
      { ...actor(), clientId: "other" },
      box.id,
      rule.id,
      recipient,
      "wrong-client",
    ),
  ).toMatchObject({ reason: "assistant_mismatch" });
  expect(() =>
    automationScope.parse({
      ...assistantScope(),
      body: "{{unapproved_variable}}",
    }),
  ).toThrow();
});

it("rechecks suppression on standing sends without treating an opt-out as approval", async () => {
  const address = "suppressed-template@example.invalid";
  const rule = await activeAssistant({ recipients: [address] });
  const job = await enqueue(rule, "before-suppression", address);
  expect(job.status).toBe("pending");
  await storeMessage(db, box, "INBOX", "1", 98452, {
    sender: address, body: "Hi team,\nPlease unsubscribe me.\nThanks", subject: "Fixture",
    receivedAt: new Date(), recipients: {}, attachments: [], headers: {}, html: "", unread: true,
  });
  const send = vi.fn();
  await processAutomation(db, send);
  expect(send).not.toHaveBeenCalled();
  expect(await one(db, "SELECT status FROM automation_jobs WHERE id=$1", [job.execution_id]))
    .toMatchObject({ status: "blocked" });
  expect(await enqueue(rule, "after-suppression", address)).toMatchObject({ reason: "recipient_opted_out" });
  expect(await enqueue(rule, "before-suppression", address)).toMatchObject({
    execution_id: job.execution_id, status: "blocked", duplicate: true,
  });
});

it("executes approved template once with concurrent workers and enforces rolling limits", async () => {
  const rule = await activeAssistant({ limits: { hour: 1, day: 5, week: 10 } });
  const [first, duplicate] = await Promise.all([
    enqueue(rule, "same-event"),
    enqueue(rule, "same-event"),
  ]);
  expect(first.execution_id).toBe(duplicate.execution_id);
  const send = vi.fn(async () => {});
  await Promise.all([processAutomation(db, send), processAutomation(db, send)]);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: box.id }),
    { to: recipient, subject: template.subject, body: template.body },
    first.execution_id,
  );
  expect(await enqueue(rule, "another-event")).toMatchObject({
    reason: "limit_exceeded",
  });
});

it.each(["paused", "revoked", "mailbox", "global", "send", "oauth", "edited"])(
  "blocks a queued send after the %s control changes",
  async (kind) => {
    const rule = await activeAssistant();
    const job = await enqueue(rule, "queued-event");
    if (kind === "paused" || kind === "revoked")
      await setRuleStatus(
        db,
        user,
        rule.id,
        rule.version,
        kind === "paused" ? "pause" : "revoke",
      );
    if (kind === "mailbox")
      await setMailboxAutomationPause(db, user, box.id, true);
    if (kind === "global")
      await setAutomationControls(db, user, box.workspace_id, { paused: true });
    if (kind === "send")
      await setAutomationControls(db, user, box.workspace_id, {
        sendingPaused: true,
      });
    if (kind === "oauth") await db.query("DELETE FROM oauth_tokens");
    if (kind === "edited")
      await proposeAutomation(
        db,
        user,
        box.id,
        assistantScope({ body: "Revised content" }),
        rule.id,
        rule.version,
      );
    const send = vi.fn(async () => {});
    await processAutomation(db, send);
    expect(send).not.toHaveBeenCalled();
    expect(
      (await listAutomation(db, user, box.id)).activity.find(
        (r) => r.id === job.execution_id,
      ),
    ).toMatchObject({ status: "blocked" });
  },
);

it("fails closed on expiry and rejects cross-tenant rules and approval", async () => {
  const rule = await activeAssistant();
  await db.query("UPDATE automation_versions SET payload=$1 WHERE rule_id=$2", [
    JSON.stringify(assistantScope({ expiresAt: "2020-01-01T00:00:00Z" })),
    rule.id,
  ]);
  expect(await enqueue(rule, "expired-event")).toMatchObject({
    reason: "approval_expired",
  });
  await expect(listAutomation(db, id(), box.id)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    setRuleStatus(db, id(), rule.id, 1, "revoke"),
  ).rejects.toMatchObject({ status: 403 });
  const member = id();
  await db.query(
    "INSERT INTO users(id,email,password,name) VALUES($1,$2,'unused','Member')",
    [member, member + "@example.invalid"],
  );
  await db.query(
    "INSERT INTO members(workspace_id,user_id,role) VALUES($1,$2,'administrator')",
    [box.workspace_id, member],
  );
  const proposal = await proposeAutomation(
    db,
    member,
    box.id,
    assistantScope(),
  );
  await expect(
    setRuleStatus(db, member, proposal.id, proposal.version, "approve"),
  ).rejects.toMatchObject({ status: 403 });
});

it("records disconnects and interrupted dispatch as uncertain without a resend", async () => {
  const rule = await activeAssistant();
  const job = await enqueue(rule, "smtp-event");
  const send = vi.fn(async () => {
    throw new Error("Socket closed");
  });
  await processAutomation(db, send);
  expect(await enqueue(rule, "smtp-event")).toMatchObject({
    status: "delivery_uncertain",
    duplicate: true,
  });
  const second = await enqueue(rule, "restart-event");
  await db.query(
    "UPDATE automation_jobs SET status='running',started_at=$1 WHERE id=$2",
    [new Date(Date.now() - 900000), second.execution_id],
  );
  await processAutomation(db, send);
  expect(await enqueue(rule, "restart-event")).toMatchObject({
    status: "delivery_uncertain",
    duplicate: true,
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(
    await one(db, "SELECT secret,token_hash FROM automation_jobs WHERE id=$1", [
      job.execution_id,
    ]),
  ).toEqual({ secret: null, token_hash: null });
});

it("requires a signed, confirmed and externally reserved booking and deduplicates accepted events", async () => {
  const scope = automationScope.parse({
    ...template,
    trigger: "booking",
    integration: "fixture",
    body: "Hello {{customer_first_name}}",
    variables: ["customer_first_name"],
  });
  const rule = await proposeAutomation(db, user, box.id, scope);
  const secret = "42".repeat(32);
  vi.stubEnv(
    "AUTOMATION_BOOKING_INTEGRATIONS",
    JSON.stringify({
      fixture: {
        workspaceId: box.workspace_id,
        mailboxId: box.id,
        ruleId: rule.id,
        secret,
      },
    }),
  );
  await setRuleStatus(db, user, rule.id, 1, "approve");
  const app = createApp(db);
  app.use(errorHandler);
  const payload = {
    bookingId: "booking-001",
    status: "confirmed",
    customerEmail: recipient,
    acknowledgement: "reserved_for_click",
    values: { customer_first_name: "Customer" },
  };
  function webhook(data: unknown, signed = true, age = 0) {
    const timestamp = String(Math.floor(Date.now() / 1000) - age);
    const raw = JSON.stringify(data);
    const signature = createHmac("sha256", Buffer.from(secret, "hex"))
      .update(timestamp + ".fixture." + raw)
      .digest("hex");
    return request(app)
      .post("/webhooks/automation/booking/fixture")
      .type("json")
      .set("X-Booking-Timestamp", timestamp)
      .set("X-Booking-Signature", signed ? signature : "0".repeat(64))
      .send(raw);
  }
  await webhook(payload, false).expect(401);
  await webhook(payload, true, 360).expect(401);
  await webhook({ ...payload, status: "cancelled" }).expect(400);
  await webhook({ ...payload, acknowledgement: "already_sent" }).expect(400);
  await webhook({ ...payload, values: {} }).expect(400);
  await webhook({
    ...payload,
    values: { customer_first_name: "Injected\r\nBcc:" },
  }).expect(400);
  const first = await webhook(payload).expect(202);
  const second = await webhook(payload).expect(202);
  expect(second.body).toMatchObject({
    duplicate: true,
    execution_id: first.body.execution_id,
  });
  const closing = await webhook({
    ...payload,
    bookingId: "booking-cancelled",
  }).expect(202);
  await webhook({ bookingId: "booking-cancelled", status: "refunded" }).expect(
    202,
  );
  expect(
    (await webhook({ ...payload, bookingId: "booking-cancelled" }).expect(202))
      .body,
  ).toMatchObject({
    status: "cancelled",
    execution_id: closing.body.execution_id,
  });
  const send = vi.fn(async () => {});
  await processAutomation(db, send);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    { to: recipient, subject: template.subject, body: "Hello Customer" },
    first.body.execution_id,
  );
});

it("previews exact Trash matches, excludes protected messages, moves and batch restores demo mail", async () => {
  const folder = "Test newsletters";
  await db.query(
    "INSERT INTO folders(mailbox_id,path,uidvalidity) VALUES($1,$2,'1')",
    [box.id, folder],
  );
  const make = (uid: number, subject: string, body: string) =>
    storeMessage(db, box, folder, "1", uid, {
      messageId: `<${uid}@newsletter.example.invalid>`,
      sender: "newsletter@example.invalid",
      receivedAt: new Date(Date.now() - 30 * 86400000),
      subject,
      body,
      html: "",
      unread: false,
      recipients: [],
      attachments: [],
      headers: { listIdentifier: "newsletter.example.invalid" },
    });
  const first = await make(1, "Weekly news", "Latest news.");
  const second = await make(2, "Weekly news", "More news.");
  const protectedMessage = await make(
    3,
    "Weekly news",
    "Your payment receipt and booking.",
  );
  const rule = await proposeAutomation(
    db,
    user,
    box.id,
    automationScope.parse({
      name: "Test newsletter cleanup",
      trigger: "trash",
      limits,
      criteria: {
        sender: "newsletter@example.invalid",
        listId: "newsletter.example.invalid",
        subjectContains: "weekly",
        minAgeDays: 14,
        unread: false,
        folders: [folder],
        maxPerExecution: 2,
      },
    }),
  );
  await expect(
    setRuleStatus(db, user, rule.id, 1, "approve"),
  ).rejects.toMatchObject({ status: 409 });
  const preview = await previewAutomationTrash(db, user, rule.id, true);
  expect(preview.count).toBe(2);
  expect(preview.matches.map((m) => m.id)).toEqual(
    expect.arrayContaining([first.id, second.id]),
  );
  expect(
    await one(db, "SELECT folder FROM messages WHERE id=$1", [first.id]),
  ).toEqual({ folder });
  await setRuleStatus(db, user, rule.id, 1, "approve");
  const skipped = await queueAutomationTrash(db, user, rule.id, [
    protectedMessage.id,
  ]);
  expect(skipped.results).toEqual([
    expect.objectContaining({ status: "skipped" }),
  ]);
  const queued = await queueAutomationTrash(
    db,
    user,
    rule.id,
    preview.matches.map((message) => message.id),
  );
  await processAutomation(db);
  await processAutomation(db);
  expect(
    await one(db, "SELECT folder FROM messages WHERE id=$1", [first.id]),
  ).toEqual({ folder: "Trash" });
  const ids = queued.results!.map((row: any) => row.execution_id);
  await queueTrashRestore(db, user, box.id, ids);
  await processAutomation(db);
  await processAutomation(db);
  expect(
    await one(db, "SELECT folder FROM messages WHERE id=$1", [first.id]),
  ).toEqual({ folder });
  expect(
    await one(db, "SELECT folder FROM messages WHERE id=$1", [second.id]),
  ).toEqual({ folder });
});

it("fails safely on providers lacking native MOVE", async () => {
  const client = {
    connect: vi.fn(),
    list: vi.fn(async () => [
      { path: "Trash", specialUse: "\\Trash", flags: new Set() },
    ]),
    capabilities: new Map(),
    messageMove: vi.fn(),
    logout: vi.fn(async () => {}),
  };
  await expect(
    moveAutomationMessage(
      { ...box, demo: false },
      {
        folder: "INBOX",
        uidvalidity: "1",
        uid: 1,
        message_id: null,
      },
      undefined,
      async () => {},
      async () => client as any,
    ),
  ).rejects.toMatchObject({ reason: "safe_move_unavailable" });
  expect(client.messageMove).not.toHaveBeenCalled();
});

it("retries a definite temporary SMTP rejection after backoff and counts attempts", async () => {
  const rule = await activeAssistant();
  const job = await enqueue(rule, "transient-event");
  const send = vi
    .fn<typeof import("../server/automation.js").sendAutomationMail>()
    .mockRejectedValueOnce({ responseCode: 451 })
    .mockResolvedValue(undefined);
  await processAutomation(db, send);
  await processAutomation(db, send);
  expect(send).toHaveBeenCalledTimes(1);
  expect(
    await one(
      db,
      "SELECT attempts,status,reason FROM automation_jobs WHERE id=$1",
      [job.execution_id],
    ),
  ).toMatchObject({
    attempts: 1,
    status: "pending",
    reason: "retry_scheduled",
  });
  await db.query("UPDATE automation_jobs SET available_at=now() WHERE id=$1", [
    job.execution_id,
  ]);
  await processAutomation(db, send);
  expect(send).toHaveBeenCalledTimes(2);
});

it("offers connector proposals but no grant activation and honours destructive tool annotations", async () => {
  const app = createApp(db);
  app.use(errorHandler);
  const rpc = (method: string, params: unknown) =>
    request(app)
      .post("/mcp")
      .set("Authorization", "Bearer fixture-only-test-token")
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: 1, method, params })
      .expect(200);
  const listing = await rpc("tools/list", {});
  const tools = listing.body.result.tools;
  expect(
    tools.some((tool: any) =>
      /approve_automation|activate|resume/.test(tool.name),
    ),
  ).toBe(false);
  expect(
    tools.find((tool: any) => tool.name === "execute_approved_trash_rule")
      ?.annotations,
  ).toMatchObject({
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  });
  const proposal = await rpc("tools/call", {
    name: "propose_automation_rule",
    arguments: { mailboxId: box.id, scope: assistantScope() },
  });
  expect(JSON.parse(proposal.body.result.content[0].text)).toMatchObject({
    status: "pending",
  });
});

it("pins exact reply and forward sources and excludes bounces and automated replies", async () => {
  const folder = "Service fixtures";
  await db.query(
    "INSERT INTO folders(mailbox_id,path,uidvalidity) VALUES($1,$2,'1')",
    [box.id, folder],
  );
  const make = (uid: number, headers: unknown) =>
    storeMessage(db, box, folder, "1", uid, {
      messageId: `<fixture-${uid}@example.invalid>`,
      sender: recipient,
      receivedAt: new Date(),
      subject: "Service question",
      body: "What are your opening hours?",
      html: "",
      unread: false,
      recipients: [],
      attachments: [],
      headers,
    });
  const source = await make(1, {});
  const machine = await make(2, {
    autoSubmitted: "auto-replied",
    deliveryReport: true,
  });
  const scope = (trigger: "reply" | "forward", sourceId: string) =>
    automationScope.parse({
      ...template,
      trigger,
      sourceId,
      recipient,
      clientId,
      userId: user,
    });
  await expect(
    proposeAutomation(db, user, box.id, scope("reply", machine.id)),
  ).rejects.toMatchObject({ status: 400 });
  const reply = await proposeAutomation(
    db,
    user,
    box.id,
    scope("reply", source.id),
  );
  await setRuleStatus(db, user, reply.id, 1, "approve");
  const queued = await requestStandingSend(
    db,
    actor(),
    box.id,
    reply.id,
    recipient,
    "fixture-reply",
    false,
    "reply",
  );
  const duplicate = await requestStandingSend(
    db,
    actor(),
    box.id,
    reply.id,
    recipient,
    "another-request",
    false,
    "reply",
  );
  expect(duplicate).toMatchObject({
    execution_id: queued.execution_id,
    duplicate: true,
  });
  const send = vi.fn(async () => {});
  await processAutomation(db, send);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({ inReplyTo: source.message_id }),
    queued.execution_id,
  );

  const forward = await proposeAutomation(
    db,
    user,
    box.id,
    scope("forward", source.id),
  );
  await setRuleStatus(db, user, forward.id, 1, "approve");
  await db.query("UPDATE messages SET body='The source changed.' WHERE id=$1", [
    source.id,
  ]);
  expect(
    await requestStandingSend(
      db,
      actor(),
      box.id,
      forward.id,
      recipient,
      "fixture-forward",
      false,
      "forward",
    ),
  ).toMatchObject({ reason: "source_unverified" });
});

it("uses native UID MOVE only after checking current envelope and flags", async () => {
  const client = {
    connect: vi.fn(),
    list: vi.fn(async () => [
      { path: "Trash", specialUse: "\\Trash", flags: new Set() },
    ]),
    capabilities: new Map([["MOVE", true]]),
    mailbox: { uidValidity: 4n },
    getMailboxLock: vi.fn(async (folder: string) => {
      client.mailbox.uidValidity = folder === "Trash" ? 9n : 4n;
      return { release: vi.fn() };
    }),
    fetchOne: vi.fn(async (uid: number) => ({
      uid,
      envelope: { messageId: "<test@example.invalid>" },
      flags: new Set(["\\Flagged"]),
      internalDate: new Date("2021-01-01"),
    })),
    messageMove: vi.fn(async () => ({
      uidValidity: 9n,
      uidMap: new Map([[42, 91]]),
    })),
    logout: vi.fn(async () => {}),
  };
  const source = {
    folder: "INBOX",
    uidvalidity: "4",
    uid: 42,
    message_id: "<test@example.invalid>",
  };
  const makeClient = async () => client as any;
  const recheck = vi.fn(async (flags: Set<string>) => {
    if (flags.has("\\Flagged")) throw new Error("Protected");
  });
  await expect(
    moveAutomationMessage(
      { ...box, demo: false },
      source,
      undefined,
      recheck,
      makeClient,
    ),
  ).rejects.toThrow();
  expect(client.messageMove).not.toHaveBeenCalled();
  const target = await moveAutomationMessage(
    { ...box, demo: false },
    source,
    undefined,
    async () => {},
    makeClient,
  );
  expect(client.messageMove).toHaveBeenCalledExactlyOnceWith("42", "Trash", {
    uid: true,
  });
  expect(target).toEqual({
    folder: "Trash",
    uidvalidity: "9",
    uid: 91,
    message_id: source.message_id,
  });
  expect(client.fetchOne).toHaveBeenLastCalledWith(
    91, { uid: true, envelope: true }, { uid: true },
  );
  client.fetchOne.mockResolvedValueOnce({
    uid: 42,
    envelope: { messageId: source.message_id },
    flags: new Set(),
    internalDate: new Date("2021-01-01"),
  }).mockResolvedValueOnce({
    uid: 91,
    envelope: { messageId: "<different@example.invalid>" },
    flags: new Set(),
    internalDate: new Date("2021-01-01"),
  });
  await expect(moveAutomationMessage(
    { ...box, demo: false }, source, undefined, async () => {}, makeClient,
  )).resolves.toBeNull();
});

it("uses independently owner-approved read, monitoring and draft grants through OAuth MCP", async () => {
  const app = createApp(db);
  app.use(errorHandler);
  const owner = request.agent(app);
  const login = await owner
    .post("/api/auth/login")
    .send({
      email: "demo@example.invalid",
      password: "Demo-mail-only-2026",
    })
    .expect(200);
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const response = await request(app)
      .post("/mcp")
      .set("Authorization", "Bearer fixture-only-test-token")
      .set("Accept", "application/json, text/event-stream")
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      })
      .expect(200);
    expect(response.body.result.isError).not.toBe(true);
    return JSON.parse(response.body.result.content[0].text);
  };
  const monitoredRule = id();
  await db.query(
    "INSERT INTO rules(id,mailbox_id,name,criteria) VALUES($1,$2,$3,$4)",
    [
      monitoredRule,
      box.id,
      "Capability fixture",
      JSON.stringify({ subject: "Capability fixture" }),
    ],
  );
  const makeMessage = (uid: number, sender: string, folder = "INBOX") =>
    storeMessage(db, box, folder, "1", uid, {
      messageId: `<capability-${uid}@example.invalid>`,
      sender,
      receivedAt: new Date(),
      subject: "Capability fixture",
      body: "Synthetic private text",
      html: "",
      unread: true,
      recipients: { to: [], cc: [] },
      attachments: [],
      headers: {},
    });
  const source = await makeMessage(110, recipient);
  const excludedSender = await makeMessage(111, "other@example.invalid");
  await db.query(
    "INSERT INTO folders(mailbox_id,path,special_use,uidvalidity) VALUES($1,$2,$3,'1')",
    [box.id, "Capability Trash", "\\Trash"],
  );
  const trashed = await makeMessage(112, recipient, "Capability Trash");

  const propose = (scope: Record<string, unknown>) =>
    invoke("propose_automation_rule", {
      mailboxId: box.id,
      scope: {
        name: "Capability fixture",
        clientId,
        userId: user,
        limits: { hour: 1, day: 5, week: 10 },
        ...scope,
      },
    });
  const approve = (rule: any) =>
    owner
      .post("/api/automation/" + rule.id + "/approve")
      .set("Origin", config.origin)
      .set("X-CSRF-Token", login.body.csrf)
      .send({ version: rule.version, confirmed: true })
      .expect(200);

  const reading = await propose({
    trigger: "read",
    folders: ["INBOX", "Capability Trash"],
    senders: [recipient],
  });
  const readingArgs = {
    mailboxId: box.id,
    ruleId: reading.id,
    messageId: source.id,
  };
  expect(
    await invoke("read_under_standing_approval", readingArgs),
  ).toMatchObject({ reason: "approval_inactive" });
  await approve(reading);
  const otherMailbox = await one(
    db,
    "SELECT id FROM mailboxes WHERE workspace_id=$1 AND id<>$2 LIMIT 1",
    [box.workspace_id, box.id],
  );
  expect(
    await invoke("read_under_standing_approval", {
      ...readingArgs,
      mailboxId: otherMailbox!.id,
    }),
  ).toMatchObject({ reason: "approval_missing" });
  expect(
    await invoke("read_under_standing_approval", {
      ...readingArgs,
      messageId: excludedSender.id,
    }),
  ).toMatchObject({ reason: "message_outside_scope" });
  expect(
    await invoke("read_under_standing_approval", {
      ...readingArgs,
      messageId: trashed.id,
    }),
  ).toMatchObject({ reason: "message_outside_scope" });
  expect(
    await invoke("read_under_standing_approval", readingArgs),
  ).toMatchObject({
    status: "completed",
    message: { id: source.id, body: "Synthetic private text", unread: true },
  });
  expect(
    await invoke("read_under_standing_approval", readingArgs),
  ).toMatchObject({ reason: "limit_exceeded" });

  const monitoring = await propose({
    trigger: "monitor",
    folders: ["INBOX"],
    alertRuleIds: [monitoredRule],
  });
  await approve(monitoring);
  expect(
    await invoke("monitor_under_standing_approval", readingArgs),
  ).toMatchObject({ reason: "trigger_mismatch" });
  const monitored = await invoke("monitor_under_standing_approval", {
    mailboxId: box.id,
    ruleId: monitoring.id,
  });
  expect(monitored.alerts).toHaveLength(2);
  expect(monitored.alerts.map((alert: any) => alert.message_id)).toEqual(
    expect.arrayContaining([source.id, excludedSender.id]),
  );
  expect(monitored.alerts[0]).not.toHaveProperty("body");

  const drafting = await propose({
    trigger: "draft",
    recipients: [recipient],
    subject: template.subject,
    body: template.body,
  });
  await approve(drafting);
  const draftArgs = {
    mailboxId: box.id,
    ruleId: drafting.id,
    recipient,
    idempotencyKey: "scoped-draft-retry",
  };
  expect(
    await invoke("create_draft_under_standing_approval", {
      ...draftArgs,
      recipient: "other@example.invalid",
    }),
  ).toMatchObject({ reason: "recipient_denied" });
  const created = await invoke(
    "create_draft_under_standing_approval",
    draftArgs,
  );
  expect(created).toMatchObject({
    status: "completed",
    draftId: created.draft.id,
    approvalUrl: config.origin + "/?draft=" + created.draft.id,
    receipt: { state: "waiting_for_approval" },
    draft: { status: "Needs review" },
  });
  expect(
    await invoke("create_draft_under_standing_approval", draftArgs),
  ).toMatchObject({ draftId: created.draft.id, approvalUrl: created.approvalUrl, duplicate: true });
  expect(
    await one(db, "SELECT content,approved_by FROM drafts WHERE id=$1", [
      created.draft.id,
    ]),
  ).toMatchObject({
    content: {
      to: [recipient],
      subject: template.subject,
      body: template.body,
    },
    approved_by: null,
  });
  expect(
    await one(db, "SELECT id FROM outbox WHERE draft_id=$1", [
      created.draft.id,
    ]),
  ).toBeUndefined();
  expect(
    (
      await invoke("get_automation_activity", {
        mailboxId: box.id,
        action: "draft",
      })
    ).activity,
  ).toEqual([
    expect.objectContaining({ action: "draft", status: "completed" }),
  ]);
  await setMailboxAutomationPause(db, user, box.id, true);
  expect(
    await invoke("create_draft_under_standing_approval", draftArgs),
  ).toMatchObject({ reason: "mailbox_paused" });
  expect(
    (await db.query("SELECT id FROM automation_rules WHERE status='active'"))
      .rows,
  ).toHaveLength(3);
});

it("continuously collects scoped incoming mail on scheduled sync without an active MCP session", async () => {
  const scope = (ongoing: boolean) =>
    automationScope.parse({
      name: "Incoming service mail",
      trigger: "monitor",
      ongoing,
      clientId,
      userId: user,
      folders: ["INBOX", "Excluded Sent"],
      limits: { hour: 2, day: 2, week: 2 },
    });
  const ongoing = await proposeAutomation(db, user, box.id, scope(true));
  const legacy = await proposeAutomation(db, user, box.id, scope(false));
  await setRuleStatus(db, user, ongoing.id, ongoing.version, "approve");
  await setRuleStatus(db, user, legacy.id, legacy.version, "approve");
  await db.query(
    "UPDATE automation_versions SET approved_at=$1 WHERE rule_id=$2",
    [new Date(Date.now() - 60_000), ongoing.id],
  );
  await db.query(
    "INSERT INTO folders(mailbox_id,path,special_use,uidvalidity) VALUES($1,$2,$3,'1')",
    [box.id, "Excluded Sent", "\\Sent"],
  );
  await db.query("DELETE FROM oauth_tokens WHERE hash=$1", [tokenHash]);
  const refresh = digest("scheduled-monitoring-refresh-fixture");
  await db.query(
    `INSERT INTO oauth_refresh_tokens(hash,user_id,client_id,resource,family_id,access_hash,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [
      refresh,
      user,
      clientId,
      config.origin + "/mcp",
      id(),
      tokenHash,
      new Date(Date.now() + 3600000),
    ],
  );
  await db.query(
    "UPDATE mailboxes SET demo=false,next_check=now() WHERE id=$1",
    [box.id],
  );

  const message = async (
    leased: DB,
    mailbox: any,
    uid: number,
    folder: string,
    age: number,
  ) =>
    storeMessage(leased, mailbox, folder, "1", uid, {
      messageId: `<ongoing-${uid}@example.invalid>`,
      sender: recipient,
      subject: "Incoming fixture " + uid,
      body: "Synthetic private content",
      html: "",
      unread: true,
      receivedAt: new Date(),
      incomingAt: new Date(Date.now() - age),
      recipients: { to: [], cc: [] },
      headers: {},
      attachments: [],
    });
  try {
    let pass = 0;
    const sync = async (leased: DB, mailbox: any) => {
      expect(mailbox.id).toBe(box.id);
      pass++;
      await message(leased, mailbox, 320, "INBOX", 1000);
      if (pass === 1) {
        await message(leased, mailbox, 321, "INBOX", 120000);
        await message(leased, mailbox, 322, "Excluded Sent", 1000);
      }
      if (pass > 1)
        await message(leased, mailbox, 319 + pass + 3, "INBOX", 1000);
      return 1;
    };
    const run = async () => {
      await db.query("UPDATE mailboxes SET next_check=now() WHERE id=$1", [
        box.id,
      ]);
      await tick(db, sync);
    };
    const count = async (ruleId: string) =>
      Number(
        (
          await one(
            db,
            "SELECT count(*) AS count FROM automation_jobs WHERE rule_id=$1 AND action='monitor_match'",
            [ruleId],
          )
        )?.count,
      );
    await run();
    expect(await count(ongoing.id)).toBe(1);
    expect(await count(legacy.id)).toBe(0);
    await run();
    expect(await count(ongoing.id)).toBe(2);
    await run();
    expect(await count(ongoing.id)).toBe(2);
    await db.query(
      "INSERT INTO oauth_tokens(hash,client_id,user_id,resource,expires_at) VALUES($1,$2,$3,$4,$5)",
      [
        tokenHash,
        clientId,
        user,
        config.origin + "/mcp",
        new Date(Date.now() + 3600000),
      ],
    );
    const result = await useMailboxCapability(db, actor(), box.id, ongoing.id, {
      action: "monitor",
    });
    expect(result).toMatchObject({
      status: "completed",
      monitoring: { ongoing: true },
      incoming: [
        expect.not.objectContaining({ body: expect.anything() }),
        expect.not.objectContaining({ body: expect.anything() }),
      ],
    });
    await db.query(
      "UPDATE automation_jobs SET started_at=$1 WHERE rule_id=$2",
      [new Date(Date.now() - 30 * 86400000), ongoing.id],
    );
    await setRuleStatus(db, user, ongoing.id, ongoing.version, "revoke");
    await run();
    expect(await count(ongoing.id)).toBe(2);
    expect(
      await useMailboxCapability(db, actor(), box.id, ongoing.id, {
        action: "monitor",
      }),
    ).toMatchObject({ reason: "approval_inactive" });
    expect(
      (
        await db.query(
          "SELECT action FROM automation_jobs WHERE action IN ('send','trash')",
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await db.query("UPDATE mailboxes SET demo=true WHERE id=$1", [box.id]);
    await db.query("DELETE FROM oauth_refresh_tokens WHERE hash=$1", [refresh]);
  }
});

it("lets a named MCP client Trash just the individually approved delivery failure", async () => {
  const fixture = (uid: number) =>
    storeMessage(db, box, "INBOX", "1", uid, {
      messageId: `<bounce-${uid}@example.invalid>`,
      sender: "mailer-daemon@example.invalid",
      subject: "Mail delivery failed: returning message to sender",
      body: "Could not deliver the booking receipt.",
      attachments: [{ filename: "original.eml" }],
      headers: { deliveryReport: true, returnPath: "<>", important: true },
      recipients: { to: [], cc: [] },
      html: "",
      unread: true,
      receivedAt: new Date(),
    });
  const target = await fixture(421);
  const other = await fixture(422);
  const scope = {
    name: "Reviewed delivery failure",
    trigger: "trash",
    targetMessageId: target.id,
    clientId,
    userId: user,
    allowRestore: true,
    limits: { hour: 2, day: 2, week: 2 },
  };
  expect(() => automationScope.parse({ ...scope, onPoll: true })).toThrow();
  const rule = await proposeAutomation(
    db,
    user,
    box.id,
    automationScope.parse(scope),
  );
  await expect(
    setRuleStatus(db, user, rule.id, rule.version, "approve"),
  ).rejects.toMatchObject({ status: 409 });
  const preview = await previewAutomationTrash(db, user, rule.id, true);
  expect(preview).toMatchObject({ count: 1, matches: [{ id: target.id }] });
  await setRuleStatus(db, user, rule.id, rule.version, "approve");
  expect(
    await queueAutomationTrash(db, user, rule.id, [target.id], {
      ...actor(),
      clientId: "other",
    }),
  ).toMatchObject({ reason: "assistant_mismatch" });
  expect(
    await queueAutomationTrash(db, user, rule.id, [other.id], actor()),
  ).toMatchObject({ results: [{ messageId: other.id, status: "skipped" }] });
  const app = createApp(db);
  app.use(errorHandler);
  const reply = await request(app)
    .post("/mcp")
    .set("Authorization", "Bearer fixture-only-test-token")
    .set("Accept", "application/json, text/event-stream")
    .send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "execute_approved_trash_rule",
        arguments: { ruleId: rule.id, messageIds: [target.id] },
      },
    })
    .expect(200);
  const outcome = JSON.parse(reply.body.result.content[0].text);
  expect(outcome).toMatchObject({
    status: "queued",
    results: [{ status: "pending" }],
  });
  await processAutomation(db);
  expect(
    await one(db, "SELECT folder FROM messages WHERE id=$1", [target.id]),
  ).toEqual({ folder: "Trash" });
  expect(
    await one(db, "SELECT folder FROM messages WHERE id=$1", [other.id]),
  ).toEqual({ folder: "INBOX" });
  await queueTrashRestore(
    db,
    user,
    box.id,
    [outcome.results[0].execution_id],
    actor(),
  );
  await processAutomation(db);
  expect(
    await one(db, "SELECT folder FROM messages WHERE id=$1", [target.id]),
  ).toEqual({ folder: "INBOX" });
});

it("invalidates an exact Trash grant when the message identity changes before dispatch", async () => {
  const target = await storeMessage(db, box, "INBOX", "1", 425, {
    messageId: "<changing@example.invalid>",
    sender: "sender@example.invalid",
    subject: "Synthetic test",
    body: "test",
    attachments: [],
    headers: {},
    recipients: { to: [], cc: [] },
    html: "",
    unread: true,
    receivedAt: new Date(),
  });
  const rule = await proposeAutomation(
    db,
    user,
    box.id,
    automationScope.parse({
      name: "Reviewed original",
      trigger: "trash",
      targetMessageId: target.id,
      clientId,
      userId: user,
      limits,
    }),
  );
  await previewAutomationTrash(db, user, rule.id, true);
  await setRuleStatus(db, user, rule.id, rule.version, "approve");
  const queued = await queueAutomationTrash(
    db,
    user,
    rule.id,
    [target.id],
    actor(),
  );
  expect(queued).toMatchObject({ results: [{ status: "pending" }] });
  await db.query("UPDATE messages SET uid=$1 WHERE id=$2", [426, target.id]);
  await processAutomation(db);
  const status = await listAutomation(db, user, box.id, { action: "trash" });
  expect(status.activity).toMatchObject([
    { status: "blocked", reason: "criteria_changed" },
  ]);
  expect(
    await one(db, "SELECT folder FROM messages WHERE id=$1", [target.id]),
  ).toEqual({ folder: "INBOX" });
});
