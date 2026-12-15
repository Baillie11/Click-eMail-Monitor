import { createHash } from "node:crypto";
import type { Express } from "express";
import { z } from "zod";
import { audit, workspace } from "./access.js";
import { requireCsrf, requireUser } from "./auth.js";
import { config } from "./config.js";
import { one, type DB } from "./db.js";
import {
  microsoftAuthority,
  microsoftCallback,
  microsoftEnabled,
  microsoftScopes,
  microsoftTokens,
} from "./microsoft.js";
import { imapClient, smtpClient } from "./providers.js";
import {
  decrypt,
  digest,
  encrypt,
  equal,
  HttpError,
  id,
  token,
} from "./security.js";

const cookieName = "cmm_microsoft_connect";
const cookieOptions = {
  httpOnly: true,
  sameSite: "lax" as const,
  path: microsoftCallback,
  secure: config.production || config.origin.startsWith("https://"),
};
const mailboxInput = z.object({
  workspaceId: z.string().min(1).max(64),
  email: z.string().trim().toLowerCase().email().max(254),
});
type ConnectionAttempt = z.infer<typeof mailboxInput> & {
  state: string;
  verifier: string;
  session: string;
  expires: number;
};

const redirectUri = () => new URL(microsoftCallback, config.origin).href;

export function mountMicrosoftMailboxes(app: Express, db: DB) {
  app.post(
    "/api/mailboxes/microsoft/start",
    requireUser,
    requireCsrf,
    async (req, res) => {
      if (!microsoftEnabled())
        throw new HttpError(503, "Microsoft mailbox sign-in is unavailable.");
      const input = mailboxInput.parse(req.body);
      await workspace(db, req.userId!, input.workspaceId, true);
      const attempt: ConnectionAttempt = {
        ...input,
        state: token(),
        verifier: token(),
        session: digest(req.csrf!),
        expires: Date.now() + 600_000,
      };
      const url = new URL(microsoftAuthority + "/authorize");
      url.search = new URLSearchParams({
        client_id: config.microsoftClientId!,
        response_type: "code",
        redirect_uri: redirectUri(),
        scope: microsoftScopes,
        login_hint: input.email,
        prompt: "select_account",
        state: attempt.state,
        code_challenge_method: "S256",
        code_challenge: createHash("sha256")
          .update(attempt.verifier)
          .digest("base64url"),
      }).toString();
      res.set("Cache-Control", "no-store");
      res.cookie(cookieName, encrypt(attempt), {
        ...cookieOptions,
        maxAge: 600_000,
      });
      res.json({ url: url.href });
    },
  );

  app.get(microsoftCallback, async (req, res) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    let attempt: ConnectionAttempt | undefined;
    try {
      if (typeof req.cookies[cookieName] === "string")
        attempt = decrypt<ConnectionAttempt>(req.cookies[cookieName]);
    } catch {
      // Invalid cookies are handled as expired attempts.
    }
    if (
      !microsoftEnabled() ||
      !req.userId ||
      !req.csrf ||
      !attempt ||
      attempt.expires <= Date.now() ||
      !equal(digest(req.csrf), attempt.session) ||
      typeof req.query.state !== "string" ||
      !equal(req.query.state, attempt.state)
    ) {
      res.redirect(303, "/?microsoft=expired");
      return;
    }
    res.clearCookie(cookieName, cookieOptions);
    const { workspaceId, email, verifier } = attempt;
    const finish = (result: string) =>
      res.redirect(
        303,
        "/?" +
          new URLSearchParams({
            microsoft: result,
            workspace: workspaceId,
          }),
      );
    if (typeof req.query.code !== "string" || !req.query.code) {
      finish("cancelled");
      return;
    }
    let stage = "failed";
    try {
      await workspace(db, req.userId, workspaceId, true);
      const secret = encrypt(
        await microsoftTokens({
          grant_type: "authorization_code",
          code: req.query.code,
          redirect_uri: redirectUri(),
          code_verifier: verifier,
        }),
      );
      const settings = {
        imap: {
          host: "outlook.office365.com",
          port: 993,
          tls: "tls",
          username: email,
        },
        smtp: {
          host: "smtp-mail.outlook.com",
          port: 587,
          tls: "starttls",
          username: email,
        },
        importDays: 14,
        pollSeconds: Math.max(300, config.minPoll),
        retentionDays: 30,
        signature: "",
        tone: "Friendly and professional",
        serverSavesSent: false,
      };
      const box = { provider: "microsoft", settings, secret };
      // Verify Microsoft granted access to the mailbox address entered in CMM.
      stage = "imap";
      const imap = await imapClient(box);
      try {
        await imap.connect();
      } finally {
        imap.close();
      }
      stage = "smtp";
      const smtp = await smtpClient(box);
      try {
        await smtp.verify();
      } finally {
        smtp.close();
      }
      stage = "failed";
      const result = await db.transaction(async (tx) => {
        await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
          workspaceId,
        ]);
        await workspace(tx, req.userId!, workspaceId, true);
        const existing = await one(
          tx,
          "SELECT id,provider FROM mailboxes WHERE workspace_id=$1 AND email=$2 FOR UPDATE",
          [workspaceId, email],
        );
        if (existing) {
          if (existing.provider !== "microsoft") return "duplicate";
          await tx.query(
            "UPDATE mailboxes SET secret=$1,next_check=now(),failures=0 WHERE id=$2",
            [secret, existing.id],
          );
          await audit(
            tx,
            workspaceId,
            req.userId!,
            "mailbox.reconnected",
            existing.id,
          );
          return "connected";
        }
        const count = await one(
          tx,
          "SELECT count(*)::int AS count FROM mailboxes WHERE workspace_id=$1",
          [workspaceId],
        );
        if (count.count >= config.mailboxLimit) return "limit";
        const mid = id();
        await tx.query(
          "INSERT INTO mailboxes(id,workspace_id,email,provider,settings,secret) VALUES($1,$2,$3,$4,$5,$6)",
          [
            mid,
            workspaceId,
            email,
            box.provider,
            JSON.stringify(settings),
            secret,
          ],
        );
        await audit(tx, workspaceId, req.userId!, "mailbox.connected", mid);
        return "connected";
      });
      finish(result);
    } catch {
      finish(stage);
    }
  });
}
