import { createHash } from "node:crypto";
import type { Express, Request, Response } from "express";
import { hash } from "@node-rs/argon2";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import {
  createAccount,
  issueToken,
  requireCsrf,
  requireUser,
  session,
} from "./auth.js";
import { config } from "./config.js";
import { one, type DB } from "./db.js";
import { digest, equal, HttpError, token } from "./security.js";

const path = "/api/auth/google/callback";
const cookie = "cmm_google_state";
const cookieOptions = () => ({
  path,
  httpOnly: true,
  sameSite: "lax" as const,
  secure: config.production,
});
const identifier = z.string().regex(/^[\w-]{43}$/);
const googleKeys = createRemoteJWKSet(
  new URL("https://www.googleapis.com/oauth2/v3/certs"),
);
const googleClaims = z.object({
  sub: z.string().min(1).max(255),
  nonce: identifier,
  email: z.string().email().max(254),
  email_verified: z.literal(true),
  name: z.string().optional(),
  hd: z.string().min(1).optional(),
});

export const googleEnabled = () =>
  !config.demo && !!(config.googleClientId && config.googleClientSecret);

async function start(db: DB, req: Request, res: Response, link: boolean) {
  if (!googleEnabled())
    throw new HttpError(404, "Google sign-in is unavailable.");
  const nonce = token(),
    verifier = token();
  const pending = identifier.safeParse(req.query.oauth);
  const state = await issueToken(
    db,
    link ? req.userId! : null,
    "google_auth",
    {
      nonce,
      verifier,
      oauth: pending.data,
      sessionHash: link ? digest(req.cookies.cmm_session) : null,
    },
    10,
  );
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: config.googleClientId!,
    redirect_uri: config.origin + path,
    response_type: "code",
    scope: "openid email profile",
    state,
    nonce,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    prompt: "select_account",
  }).toString();
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  res.cookie(cookie, state, { ...cookieOptions(), maxAge: 10 * 60 * 1000 });
  return url.toString();
}

async function identity(code: string, verifier: string, nonce: string) {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    body: new URLSearchParams({
      code,
      code_verifier: verifier,
      client_id: config.googleClientId!,
      client_secret: config.googleClientSecret!,
      redirect_uri: config.origin + path,
      grant_type: "authorization_code",
    }),
  });
  if (!response.ok) throw new Error("Google code exchange failed");
  const { id_token } = z
    .object({ id_token: z.string() })
    .parse(await response.json());
  const { payload } = await jwtVerify(id_token, googleKeys, {
    issuer: ["https://accounts.google.com", "accounts.google.com"],
    audience: config.googleClientId!,
    algorithms: ["RS256"],
    requiredClaims: ["exp", "iat"],
  });
  const claims = googleClaims.parse(payload);
  if (!equal(claims.nonce, nonce)) throw new Error("Google nonce mismatch");
  return claims;
}

export function mountGoogleAuth(app: Express, db: DB) {
  app.get("/api/auth/google/start", async (req, res) => {
    if (req.userId) return res.redirect("/");
    res.redirect(await start(db, req, res, false));
  });
  app.post(
    "/api/auth/google/link",
    requireUser,
    requireCsrf,
    async (req, res) => {
      res.json({ url: await start(db, req, res, true) });
    },
  );
  app.get(path, async (req, res) => {
    if (!googleEnabled())
      throw new HttpError(404, "Google sign-in is unavailable.");
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    const target = new URL("/", config.origin);
    const finish = (status?: string) => {
      if (status) target.searchParams.set("google", status);
      res.redirect(target.toString());
    };
    const state = identifier.safeParse(req.query.state);
    const browserState = req.cookies?.[cookie];
    if (
      !state.success ||
      typeof browserState !== "string" ||
      !equal(state.data, browserState)
    )
      return finish("expired");

    res.clearCookie(cookie, cookieOptions());
    const pending = await one(
      db,
      "DELETE FROM tokens WHERE hash=$1 AND kind='google_auth' AND expires_at>now() RETURNING *",
      [digest(state.data)],
    );
    if (!pending) return finish("expired");
    if (pending.payload.oauth)
      target.searchParams.set("oauth", pending.payload.oauth);
    const linkUser: string | null = pending.user_id;
    if (
      linkUser
        ? req.userId !== linkUser ||
          digest(req.cookies.cmm_session) !== pending.payload.sessionHash
        : !!req.userId
    )
      return finish("expired");
    if (req.query.error === "access_denied") return finish("cancelled");
    const code = z.string().min(1).max(4096).safeParse(req.query.code);
    if (!code.success) return finish("failed");

    let claims;
    try {
      claims = await identity(
        code.data,
        pending.payload.verifier,
        pending.payload.nonce,
      );
    } catch {
      return finish("failed");
    }
    const result = await db.transaction(async (tx) => {
      await tx.query("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE");
      const existing = await one(
        tx,
        "SELECT g.user_id,u.verified FROM google_identities g JOIN users u ON u.id=g.user_id WHERE g.subject=$1",
        [claims.sub],
      );
      if (linkUser) {
        const user = await one(
          tx,
          "SELECT verified FROM users WHERE id=$1 FOR UPDATE",
          [linkUser],
        );
        if (!user?.verified) return "failed";
        if (
          !(await one(
            tx,
            "SELECT hash FROM sessions WHERE hash=$1 AND user_id=$2 AND expires_at>now()",
            [pending.payload.sessionHash, linkUser],
          ))
        )
          return "expired";
        if (existing)
          return existing.user_id === linkUser ? "linked" : "conflict";
        if (
          await one(
            tx,
            "SELECT user_id FROM google_identities WHERE user_id=$1",
            [linkUser],
          )
        )
          return "conflict";
        await tx.query(
          "INSERT INTO google_identities(subject,user_id) VALUES($1,$2)",
          [claims.sub, linkUser],
        );
        return "linked";
      }
      if (existing)
        return existing.verified ? { userId: existing.user_id } : "failed";
      const email = claims.email.toLowerCase();
      if (await one(tx, "SELECT id FROM users WHERE email=$1", [email]))
        return "existing";
      // Google can attest to current mailbox ownership for Gmail and Workspace.
      if (!email.endsWith("@gmail.com") && !claims.hd) return "verify_email";
      try {
        const name = claims.name?.trim().slice(0, 100) || email.split("@")[0];
        const userId = await createAccount(tx, {
          email,
          name,
          workspace: `${name}'s workspace`.slice(0, 100),
          verified: true,
          passwordHash: await hash(token()),
        });
        await tx.query(
          "INSERT INTO google_identities(subject,user_id) VALUES($1,$2)",
          [claims.sub, userId],
        );
        return { userId };
      } catch (error) {
        if (error instanceof HttpError && error.status === 503)
          return "capacity";
        throw error;
      }
    });
    if (typeof result === "string") return finish(result);
    await session(db, result.userId, res);
    finish();
  });
}
