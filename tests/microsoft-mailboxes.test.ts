import { createHash } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp, errorHandler } from "../server/app.js";
import { config } from "../server/config.js";
import { one, type DB } from "../server/db.js";
import {
  microsoftAccessToken,
  type MicrosoftSecret,
} from "../server/microsoft.js";
import * as providers from "../server/providers.js";
import { migrate } from "../server/schema.js";
import { decrypt, encrypt } from "../server/security.js";
import { seed } from "../server/seed.js";
import { testDatabase } from "./database.js";

let db: DB;

beforeAll(async () => {
  Object.assign(config, {
    origin: "http://localhost:3100",
    production: false,
    demo: false,
    key: "ab".repeat(32),
    microsoftClientId: "test-client",
    microsoftClientSecret: "test-secret",
  });
  db = await testDatabase();
  await migrate(db);
  await seed(db);
}, 30_000);

afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await db?.close();
});

it("binds the callback to the initiating session and persists encrypted renewable credentials", async () => {
  const app = createApp(db);
  app.use(errorHandler);
  const agent = request.agent(app);
  const login = await agent.post("/api/auth/login").send({
    email: "demo@example.invalid",
    password: "Demo-mail-only-2026",
  });
  expect(login.status).toBe(200);
  const workspace = await one(db, "SELECT id FROM workspaces LIMIT 1");
  const email = "mailbox@hotmail.com";
  const start = await agent
    .post("/api/mailboxes/microsoft/start")
    .set("origin", config.origin)
    .set("x-csrf-token", login.body.csrf)
    .send({ email, workspaceId: workspace.id });
  expect(start.status).toBe(200);
  const authorise = new URL(start.body.url);
  expect(authorise.origin + authorise.pathname).toBe(
    "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize",
  );
  expect(authorise.searchParams.get("code_challenge_method")).toBe("S256");
  const callbackPath = new URL(authorise.searchParams.get("redirect_uri")!)
    .pathname;
  const state = authorise.searchParams.get("state")!;
  const callback =
    callbackPath + "?" + new URLSearchParams({ state, code: "test-code" });

  const fetchToken = vi.fn(async (_url: string, options: RequestInit) => {
    const body = options.body as URLSearchParams;
    if (body.get("grant_type") === "authorization_code") {
      expect(body.get("code")).toBe("test-code");
      const challenge = createHash("sha256")
        .update(body.get("code_verifier")!)
        .digest("base64url");
      expect(challenge).toBe(authorise.searchParams.get("code_challenge"));
      return Response.json({
        access_token: "first-access",
        refresh_token: "first-refresh",
        expires_in: 3600,
      });
    }
    expect(body.get("refresh_token")).toBe("first-refresh");
    return Response.json({
      access_token: "renewed-access",
      refresh_token: "rotated-refresh",
      expires_in: 3600,
    });
  });
  vi.stubGlobal("fetch", fetchToken);
  const imap = vi.spyOn(providers, "imapClient").mockResolvedValue({
    connect: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
  } as any);
  const smtp = vi.spyOn(providers, "smtpClient").mockResolvedValue({
    verify: vi.fn().mockResolvedValue(true),
    close: vi.fn(),
  } as any);

  // The attempt cookie alone is insufficient without the matching CMM session.
  const attemptCookie = (
    start.headers["set-cookie"] as unknown as string[]
  )[0].split(";")[0];
  const otherSession = await request(app)
    .get(callback)
    .set("Cookie", attemptCookie);
  expect(otherSession.headers.location).toBe("/?microsoft=expired");
  const wrongState = await agent.get(
    callbackPath + "?state=wrong&code=test-code",
  );
  expect(wrongState.headers.location).toBe("/?microsoft=expired");
  expect(fetchToken).not.toHaveBeenCalled();

  const complete = await agent.get(callback);
  expect(complete.headers.location).toContain("microsoft=connected");
  expect(imap).toHaveBeenCalledOnce();
  expect(smtp).toHaveBeenCalledOnce();
  const box = await one(
    db,
    "SELECT * FROM mailboxes WHERE workspace_id=$1 AND email=$2",
    [workspace.id, email],
  );
  expect(box.provider).toBe("microsoft");
  expect(box.secret).not.toContain("first-refresh");
  expect(decrypt(box.secret).refreshToken).toBe("first-refresh");
  const list = await agent.get("/api/mailboxes");
  expect(
    list.body.find((entry: { id: string }) => entry.id === box.id),
  ).not.toHaveProperty("secret");

  await db.query("UPDATE mailboxes SET secret=$1 WHERE id=$2", [
    encrypt({ ...decrypt<MicrosoftSecret>(box.secret), expiresAt: 0 }),
    box.id,
  ]);
  expect(await microsoftAccessToken(box, db)).toBe("renewed-access");
  expect(await microsoftAccessToken(box, db)).toBe("renewed-access");
  const updated = await one(db, "SELECT secret FROM mailboxes WHERE id=$1", [
    box.id,
  ]);
  expect(decrypt(updated.secret).refreshToken).toBe("rotated-refresh");
  expect(fetchToken).toHaveBeenCalledTimes(2);
});
