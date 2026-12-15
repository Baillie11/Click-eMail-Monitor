import { z } from "zod";
import { config } from "./config.js";
import { one, type DB } from "./db.js";
import { decrypt, encrypt, equal, HttpError } from "./security.js";

export const microsoftAuthority =
  "https://login.microsoftonline.com/consumers/oauth2/v2.0";
export const microsoftCallback = "/api/mailboxes/microsoft/callback";
export const microsoftScopes =
  "offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send";

export const microsoftEnabled = () =>
  !config.demo && !!config.microsoftClientId && !!config.microsoftClientSecret;

export type MicrosoftSecret = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
};

const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.coerce.number().positive(),
});

export async function microsoftTokens(
  grant: Record<string, string>,
  previousRefreshToken?: string,
): Promise<MicrosoftSecret> {
  if (!microsoftEnabled())
    throw new HttpError(503, "Microsoft sign-in is unavailable.");
  const response = await fetch(microsoftAuthority + "/token", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    body: new URLSearchParams({
      client_id: config.microsoftClientId!,
      client_secret: config.microsoftClientSecret!,
      scope: microsoftScopes,
      ...grant,
    }),
  });
  if (!response.ok) {
    if (response.status >= 500 || response.status === 429)
      throw new HttpError(503, "Microsoft sign-in is temporarily unavailable.");
    throw new HttpError(
      401,
      "Microsoft authorisation failed. Connect the mailbox again.",
    );
  }
  const result = tokenResponse.safeParse(await response.json());
  const refreshToken = result.data?.refresh_token ?? previousRefreshToken;
  if (!result.success || !refreshToken)
    throw new HttpError(
      502,
      "Microsoft did not return the credentials needed for mailbox sync.",
    );
  return {
    accessToken: result.data.access_token,
    refreshToken,
    expiresAt: Date.now() + result.data.expires_in * 1000,
  };
}

export async function microsoftAccessToken(
  box: { id: string; secret: string },
  db?: DB,
) {
  if (!db) {
    // The connection probe uses tokens from the current sign-in before the mailbox is saved.
    return decrypt<MicrosoftSecret>(box.secret).accessToken;
  }
  const current = await one<{ secret: string }>(
    db,
    "SELECT secret FROM mailboxes WHERE id=$1",
    [box.id],
  );
  if (!current) throw new HttpError(404, "Mailbox not found.");
  const secret = decrypt<MicrosoftSecret>(current.secret);
  if (secret.expiresAt > Date.now() + 120_000) return secret.accessToken;
  const renewed = await microsoftTokens(
    { grant_type: "refresh_token", refresh_token: secret.refreshToken },
    secret.refreshToken,
  );
  const updated = await db.query(
    "UPDATE mailboxes SET secret=$1 WHERE id=$2 AND secret=$3",
    [encrypt(renewed), box.id, current.secret],
  );
  if (updated.rowCount) return renewed.accessToken;
  const latest = await one<{ secret: string }>(
    db,
    "SELECT secret FROM mailboxes WHERE id=$1",
    [box.id],
  );
  if (!latest || equal(latest.secret, current.secret))
    throw new HttpError(409, "Mailbox credentials changed. Try again.");
  return decrypt<MicrosoftSecret>(latest.secret).accessToken;
}
