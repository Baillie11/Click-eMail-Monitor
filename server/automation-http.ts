import { getBookingIntegration } from "./automation-integrations.js";
import express, { type Express } from "express";
import { createHmac } from "node:crypto";
import { z } from "zod";
import type { DB } from "./db.js";
import { mailbox, workspace } from "./access.js";
import { readMessage } from "./mail-service.js";
import { equal, HttpError } from "./security.js";
import {
  workspaceAutomationSummary,
  automationScope,
  getAutomationExecution,
  bookingEvent,
  bookingCancellation,
  cancelBookingSend,
  getAutomationRule,
  listAutomation,
  proposeAutomation,
  requestBookingSend,
  previewAutomationTrash,
  processAutomation,
  queueAutomationTrash,
  queueTrashRestore,
  setAutomationControls,
  setRuleStatus,
  ruleHistory,
  setMailboxAutomationPause,
} from "./automation.js";

const identifier = z.string().min(1).max(64);
export function mountBookingWebhook(app: Express, db: DB) {
  app.post(
    "/webhooks/automation/booking/:integration",
    express.raw({ type: "application/json", limit: "32kb", inflate: false }),
    async (req, res) => {
      const integration = getBookingIntegration(req.params.integration);
      const timestamp = req.get("X-Booking-Timestamp") ?? "";
      const signature = req.get("X-Booking-Signature") ?? "";
      if (
        !integration ||
        !/^\d{10}$/.test(timestamp) ||
        Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
        !Buffer.isBuffer(req.body) ||
        !/^[a-f0-9]{64}$/.test(signature)
      )
        throw new HttpError(401, "Booking event authentication failed.");
      const expected = createHmac(
        "sha256",
        Buffer.from(integration.secret, "hex"),
      )
        .update(timestamp + "." + req.params.integration + ".")
        .update(req.body)
        .digest("hex");
      if (!equal(expected, signature))
        throw new HttpError(401, "Booking event authentication failed.");
      let payload: unknown;
      try {
        payload = JSON.parse(req.body.toString("utf8"));
      } catch {
        throw new HttpError(400, "Invalid booking JSON.");
      }
      const event = z.union([bookingEvent, bookingCancellation]).parse(payload);
      const result =
        event.status === "confirmed"
          ? await requestBookingSend(
              db,
              integration.workspaceId,
              integration.mailboxId,
              integration.ruleId,
              req.params.integration,
              event,
            )
          : await cancelBookingSend(
              db,
              integration.workspaceId,
              integration.mailboxId,
              integration.ruleId,
              req.params.integration,
              event.bookingId,
            );
      res
        .status(result.status === "awaiting_approval" ? 409 : 202)
        .json(result);
    },
  );
}

export const activityFilters = z.object({
  status: z.string().max(64).optional(),
  ruleId: identifier.optional(),
  days: z.coerce.number().int().min(1).max(365).optional(),
  action: z
    .enum([
      "send",
      "reply",
      "forward",
      "trash",
      "move",
      "restore",
      "read",
      "monitor",
      "monitor_match",
      "draft",
    ])
    .optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  until: z.iso.datetime({ offset: true }).optional(),
});

export function mountAutomationDashboard(app: Express, db: DB) {
  app.post("/api/messages/:id/trash-preview", async (req, res) => {
    const user = req.userId!;
    const message = await readMessage(db, user, req.params.id);
    const box = await mailbox(db, user, message.mailbox_id);
    if (box.role !== "owner") throw new HttpError(403, "The workspace owner must approve this move.");
    const rule = await proposeAutomation(db, user, message.mailbox_id, automationScope.parse({
      name: "Exact move to Trash",
      trigger: "trash",
      targetMessageId: message.id,
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
      allowRestore: true,
      limits: { hour: 2, day: 2, week: 2 },
    }));
    res.json(await previewAutomationTrash(db, user, rule.id, true));
  });
  app.get("/api/workspaces/:id/automation/summary", async (req, res) => {
    const days = activityFilters.parse(req.query).days ?? 1;
    res.json(
      await workspaceAutomationSummary(db, req.userId!, req.params.id, days),
    );
  });
  app.get("/api/mailboxes/:id/automation", async (req, res) =>
    res.json(
      await listAutomation(
        db,
        req.userId!,
        req.params.id,
        activityFilters.parse(req.query),
      ),
    ),
  );
  app.get("/api/mailboxes/:id/automation.csv", async (req, res) => {
    const { activity } = await listAutomation(
      db,
      req.userId!,
      req.params.id,
      activityFilters.parse(req.query),
      true,
    );
    const fields = [
      "id",
      "rule_id",
      "version",
      "actor",
      "entity_id",
      "idempotency_key",
      "action",
      "status",
      "reason",
      "attempts",
      "available_at",
      "created_at",
      "started_at",
      "completed_at",
    ];
    const cell = (value: unknown) => {
      let text =
        value instanceof Date ? value.toISOString() : String(value ?? "");
      if (/^[\s\uFEFF]*[=+@-]/u.test(text)) text = "'" + text;
      return '"' + text.replaceAll('"', '""') + '"';
    };
    res
      .attachment("automation-activity.csv")
      .type("text/csv")
      .send(
        [
          fields.join(","),
          ...activity.map((row) =>
            fields.map((field) => cell(row[field])).join(","),
          ),
        ].join("\r\n"),
      );
  });
  app.patch("/api/mailboxes/:id/automation", async (req, res) => {
    const { paused } = z
      .object({ paused: z.boolean() })
      .strict()
      .parse(req.body);
    await setMailboxAutomationPause(db, req.userId!, req.params.id, paused);
    res.json({ ok: true });
  });
  app.post("/api/mailboxes/:id/automation", async (req, res) =>
    res
      .status(201)
      .json(
        await proposeAutomation(
          db,
          req.userId!,
          req.params.id,
          automationScope.parse(req.body),
        ),
      ),
  );
  app.put("/api/mailboxes/:id/automation/:rule", async (req, res) => {
    const edit = z
      .object({
        expectedVersion: z.number().int().positive(),
        scope: automationScope,
      })
      .strict()
      .parse(req.body);
    res.json(
      await proposeAutomation(
        db,
        req.userId!,
        req.params.id,
        edit.scope,
        req.params.rule,
        edit.expectedVersion,
      ),
    );
  });
  app.post("/api/automation/:rule/trash-preview", async (req, res) =>
    res.json(
      await previewAutomationTrash(db, req.userId!, req.params.rule, true),
    ),
  );
  app.post("/api/automation/:rule/trash-execute", async (req, res) => {
    const data = z
      .object({
        ids: z.array(identifier).min(1).max(25),
        version: z.number().int().positive(),
        confirmed: z.literal(true),
        approveExact: z.boolean().optional(),
        runNow: z.boolean().optional(),
        destination: z.string().min(1).max(1024).optional(),
      })
      .parse(req.body);
    if (data.runNow && !data.approveExact)
      throw new HttpError(400, "Run now requires an exact Trash approval.");
    const result = await queueAutomationTrash(
      db,
      req.userId!,
      req.params.rule,
      data.ids,
      undefined,
      data.version,
      data.approveExact,
      data.destination,
    );
    const outcome = result.results?.[0];
    if (data.runNow && outcome && "execution_id" in outcome && outcome.execution_id) {
      const executionId = outcome.execution_id;
      // Use the same claim, lease and approval checks as the scheduled worker.
      if (outcome.status === "pending") {
        try {
          await processAutomation(db, undefined, executionId);
        } catch {
          console.error("Confirmed Trash request could not run immediately.");
        }
      }
      const execution = await getAutomationExecution(db, req.userId!, executionId);
      res.status(["queued", "processing"].includes(execution.state) ? 202 : 200).json({
        ...result,
        results: [{ ...outcome, status: execution.status, reason: execution.reason }],
      });
      return;
    }
    res.status(202).json(result);
  });
  app.post("/api/mailboxes/:id/automation/restore", async (req, res) => {
    const data = z
      .object({
        ids: z.array(identifier).min(1).max(25),
        confirmed: z.literal(true),
      })
      .parse(req.body);
    res
      .status(202)
      .json(await queueTrashRestore(db, req.userId!, req.params.id, data.ids));
  });
  app.get("/api/automation/executions/:id", async (req, res) =>
    res.json(await getAutomationExecution(db, req.userId!, req.params.id)),
  );
  app.get("/api/automation/:rule/history", async (req, res) =>
    res.json(await ruleHistory(db, req.userId!, req.params.rule)),
  );
  app.post("/api/automation/:rule/:action", async (req, res) => {
    const action = z
      .enum(["approve", "pause", "resume", "revoke"])
      .parse(req.params.action);
    const { version, confirmed } = z
      .object({
        version: z.number().int().positive(),
        confirmed: z.literal(true),
      })
      .parse(req.body);
    if (action === "approve" && confirmed) {
      const rule = await getAutomationRule(db, req.userId!, req.params.rule);
      if (rule.payload.trigger === "booking") {
        const integration = getBookingIntegration(rule.payload.integration);
        if (
          !integration ||
          integration.workspaceId !== rule.workspace_id ||
          integration.mailboxId !== rule.mailbox_id ||
          integration.ruleId !== rule.id
        )
          throw new HttpError(
            409,
            "Configure the verified booking integration for this rule before approving it.",
          );
      }
    }
    res.json(
      await setRuleStatus(db, req.userId!, req.params.rule, version, action),
    );
  });
  app.patch("/api/workspaces/:id/automation", async (req, res) => {
    const changes = z
      .object({
        paused: z.boolean().optional(),
        sendingPaused: z.boolean().optional(),
        trashPaused: z.boolean().optional(),
        revokeAll: z.literal(true).optional(),
        confirmation: z.literal("REVOKE ALL").optional(),
      })
      .strict()
      .parse(req.body);
    if (changes.revokeAll && !changes.confirmation)
      throw new HttpError(400, "Confirm revocation.");
    await setAutomationControls(db, req.userId!, req.params.id, changes);
    res.json({ ok: true });
  });
  app.get("/api/workspaces/:id/automation/connections", async (req, res) => {
    if ((await workspace(db, req.userId!, req.params.id)).role !== "owner")
      throw new HttpError(403, "Owner access required.");
    const connections = await db.query(
      `SELECT t.client_id, t.user_id, u.email, c.metadata
      FROM oauth_tokens t JOIN oauth_clients c ON c.id=t.client_id JOIN users u ON u.id=t.user_id
      JOIN members m ON m.workspace_id=$1 AND m.user_id=t.user_id WHERE t.expires_at>now()`,
      [req.params.id],
    );
    res.json(
      [
        ...new Map(
          connections.rows.map((row) => [
            row.client_id + ":" + row.user_id,
            row,
          ]),
        ).values(),
      ].map(({ client_id, user_id, email, metadata }) => ({
        clientId: client_id,
        userId: user_id,
        email,
        name:
          typeof metadata === "string"
            ? JSON.parse(metadata).client_name
            : metadata.client_name,
      })),
    );
  });
}
