import { createHash } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import request from "supertest";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createApp, errorHandler } from "../server/app.js";
import { config } from "../server/config.js";
import type { DB } from "../server/db.js";
import { migrate } from "../server/schema.js";
import { token } from "../server/security.js";
import { seed } from "../server/seed.js";
import { testDatabase } from "./database.js";

let db: DB;
let app: ReturnType<typeof createApp>;
const keys = await generateKeyPair("RS256");

beforeAll(async () => {
  Object.assign(config, {
    origin: "http://localhost:3100",
    production: false,
    demo: false,
    key: "ab".repeat(32),
    googleClientId: "test-client",
    googleClientSecret: "test-secret",
  });
  db = await testDatabase();
  await migrate(db);
  await seed(db);
  app = createApp(db);
  app.use(errorHandler);
}, 30_000);

afterEach(() => vi.unstubAllGlobals());
afterAll(async () => db?.close());

async function mockGoogle(
  url: URL,
  sub: string,
  email: string,
  nonce = url.searchParams.get("nonce")!,
) {
  const idToken = await new SignJWT({
    sub,
    email,
    nonce,
    email_verified: true,
    name: "Google Tester",
  })
    .setProtectedHeader({ alg: "RS256", kid: "key" })
    .setIssuer("https://accounts.google.com")
    .setAudience(config.googleClientId!)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);
  const jwk = await exportJWK(keys.publicKey);
  const fetchGoogle = vi.fn(
    async (input: URL | string, options?: RequestInit) => {
      if (String(input) === "https://www.googleapis.com/oauth2/v3/certs")
        return Response.json({ keys: [{ ...jwk, kid: "key", alg: "RS256" }] });
      expect(String(input)).toBe("https://oauth2.googleapis.com/token");
      const body = options!.body as URLSearchParams;
      expect(body.get("client_secret")).toBe("test-secret");
      expect(body.get("redirect_uri")).toBe(
        url.searchParams.get("redirect_uri"),
      );
      expect(
        createHash("sha256")
          .update(body.get("code_verifier")!)
          .digest("base64url"),
      ).toBe(url.searchParams.get("code_challenge"));
      return Response.json({ id_token: idToken });
    },
  );
  vi.stubGlobal("fetch", fetchGoogle);
  return (
    "/api/auth/google/callback?" +
    new URLSearchParams({
      state: url.searchParams.get("state")!,
      code: "test-code",
    })
  );
}

it("creates a verified workspace and resumes pending MCP authorization", async () => {
  const agent = request.agent(app);
  const pending = token();
  const start = await agent
    .get("/api/auth/google/start")
    .query({ oauth: pending })
    .expect(302);
  const url = new URL(start.headers.location);
  expect(url.searchParams.get("scope")).toBe("openid email profile");
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  const callback = await mockGoogle(
    url,
    "new-google-user",
    "newuser@gmail.com",
  );
  await request(app)
    .get(callback)
    .expect(302)
    .expect("location", config.origin + "/?google=expired");
  await agent
    .get(callback)
    .expect(302)
    .expect("location", config.origin + "/?oauth=" + pending);
  const me = await agent.get("/api/me").expect(200);
  expect(me.body.user.email).toBe("newuser@gmail.com");
  expect(me.body.googleLinked).toBe(true);
  expect(me.body.workspaces).toHaveLength(1);
  expect(me.body.workspaces[0].role).toBe("owner");
  await agent
    .get(callback)
    .expect(302)
    .expect("location", config.origin + "/?google=expired");
});

it("requires explicit linking for existing users and later signs in by Google subject", async () => {
  const agent = request.agent(app);
  const email = "demo@example.invalid";
  const initial = await agent.get("/api/auth/google/start").expect(302);
  const callback = await mockGoogle(
    new URL(initial.headers.location),
    "existing-user",
    email,
  );
  await agent
    .get(callback)
    .expect(302)
    .expect("location", config.origin + "/?google=existing");
  await agent.get("/api/me").expect(401);
  const login = await agent
    .post("/api/auth/login")
    .send({ email, password: "Demo-mail-only-2026" })
    .expect(200);
  const me = await agent.get("/api/me").expect(200);
  await agent.post("/api/auth/google/link").expect(403);
  const link = await agent
    .post("/api/auth/google/link")
    .set("origin", config.origin)
    .set("x-csrf-token", login.body.csrf)
    .expect(200);
  const linkCallback = await mockGoogle(
    new URL(link.body.url),
    "existing-user",
    email,
  );
  await agent
    .get(linkCallback)
    .expect(302)
    .expect("location", config.origin + "/?google=linked");
  const returning = request.agent(app);
  const start = await returning.get("/api/auth/google/start").expect(302);
  const returningCallback = await mockGoogle(
    new URL(start.headers.location),
    "existing-user",
    "changed@gmail.com",
  );
  await returning
    .get(returningCallback)
    .expect(302)
    .expect("location", config.origin + "/");
  const profile = await returning.get("/api/me").expect(200);
  expect(profile.body.user).toEqual(me.body.user);
});

it("rejects a signed ID token with the wrong nonce", async () => {
  const agent = request.agent(app);
  const start = await agent.get("/api/auth/google/start").expect(302);
  const callback = await mockGoogle(
    new URL(start.headers.location),
    "bad-nonce",
    "another@gmail.com",
    token(),
  );
  await agent
    .get(callback)
    .expect(302)
    .expect("location", config.origin + "/?google=failed");
  await agent.get("/api/me").expect(401);
});
