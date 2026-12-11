import { env } from "@/lib/env";
import { stripQuoted } from "@/lib/mail/text";
import { ReauthError, type InboundMail } from "@/lib/mail/types";

/**
 * Microsoft 365 / Outlook through Microsoft Graph, with the "StratOS" Entra app (multi-tenant + personal accounts).
 * Delegated scopes: send as the user, read the inbox for replies and bounces, and a refresh token (offline_access).
 * Mail.ReadWrite (not just Mail.Read) because an email is created as a draft from our MIME, then sent, so Graph
 * returns its conversationId and internetMessageId for reply matching.
 */
const AUTHORITY = "https://login.microsoftonline.com/common/oauth2/v2.0";
const GRAPH = "https://graph.microsoft.com/v1.0";
export const MICROSOFT_SCOPES = [
  "openid", "email", "profile", "offline_access",
  "https://graph.microsoft.com/User.Read",
  "https://graph.microsoft.com/Mail.ReadWrite",
  "https://graph.microsoft.com/Mail.Send",
];

export const microsoftRedirectUri = () => `${env.siteUrl().replace(/\/$/, "")}/api/v1/mailboxes/oauth/microsoft/callback`;

export function microsoftAuthorizeUrl(state: string, loginHint?: string): string {
  const u = new URL(`${AUTHORITY}/authorize`);
  u.searchParams.set("client_id", env.microsoftClientId());
  u.searchParams.set("response_type", "code");
  u.searchParams.set("redirect_uri", microsoftRedirectUri());
  u.searchParams.set("response_mode", "query");
  u.searchParams.set("scope", MICROSOFT_SCOPES.join(" "));
  u.searchParams.set("state", state);
  u.searchParams.set("prompt", "select_account");
  if (loginHint) u.searchParams.set("login_hint", loginHint);
  return u.toString();
}

type TokenResponse = { access_token: string; refresh_token?: string; expires_in: number; scope?: string };

async function token(params: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(`${AUTHORITY}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.microsoftClientId(), client_secret: env.microsoftClientSecret(), ...params,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json().catch(() => ({}))) as TokenResponse & { error?: string; error_description?: string };
  if (!res.ok) {
    const msg = `Microsoft sign-in: ${json.error ?? res.status} ${(json.error_description ?? "").split("\r\n")[0]}`.trim();
    if (json.error === "invalid_grant" || json.error === "interaction_required") throw new ReauthError(msg);
    throw new Error(msg);
  }
  return json;
}

export const exchangeMicrosoftCode = (code: string) =>
  token({ grant_type: "authorization_code", code, redirect_uri: microsoftRedirectUri(), scope: MICROSOFT_SCOPES.join(" ") });

/** A fresh access token. Microsoft may rotate the refresh token: store `refresh` when it comes back. */
export async function microsoftAccessToken(refreshToken: string): Promise<{ access: string; refresh?: string }> {
  const t = await token({ grant_type: "refresh_token", refresh_token: refreshToken, scope: MICROSOFT_SCOPES.join(" ") });
  return { access: t.access_token, refresh: t.refresh_token };
}

async function graph<T>(access: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path.startsWith("https://") ? path : `${GRAPH}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${access}`, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(25_000),
  });
  if (res.status === 401) throw new ReauthError("Microsoft refused the token (401)");
  if (!res.ok) {
    const j = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    throw new Error(`Microsoft Graph ${res.status}: ${j?.error?.code ?? ""} ${j?.error?.message ?? ""}`.trim());
  }
  return (res.status === 202 || res.status === 204 ? null : await res.json()) as T;
}

export async function microsoftProfile(access: string): Promise<{ email: string; name: string | null }> {
  const me = await graph<{ mail: string | null; userPrincipalName: string; displayName: string | null }>(
    access, "/me?$select=mail,userPrincipalName,displayName");
  return { email: (me.mail || me.userPrincipalName).toLowerCase(), name: me.displayName };
}

/** Creates a draft from our MIME (keeps our headers), then sends it. */
export async function microsoftSend(access: string, mime: Buffer) {
  const draft = await graph<{ id: string; conversationId: string; internetMessageId: string }>(
    access, "/me/messages?$select=id,conversationId,internetMessageId",
    { method: "POST", headers: { "content-type": "text/plain" }, body: mime.toString("base64") });
  await graph(access, `/me/messages/${encodeURIComponent(draft.id)}/send`, { method: "POST" });
  return { providerMessageId: draft.id, threadRef: draft.conversationId, messageIdHeader: draft.internetMessageId };
}

type GraphMessage = {
  id: string;
  internetMessageId: string | null;
  conversationId: string | null;
  subject: string | null;
  receivedDateTime: string;
  from?: { emailAddress?: { address?: string } };
  body?: { content?: string };
  uniqueBody?: { content?: string };
  internetMessageHeaders?: { name: string; value: string }[];
};

/**
 * Inbox messages received after the cursor (an ISO time), oldest first. Returns the messages and the new cursor.
 * Junk is not read; bounces (NDRs) arrive in the inbox.
 */
export async function microsoftInbox(access: string, since: string, top = 50): Promise<{ mails: InboundMail[]; cursor: string }> {
  const q = new URLSearchParams({
    $filter: `receivedDateTime gt ${since}`,
    $orderby: "receivedDateTime asc",
    $top: String(top),
    $select: "id,internetMessageId,conversationId,subject,receivedDateTime,from,body,uniqueBody,internetMessageHeaders",
  });
  const page = await graph<{ value: GraphMessage[] }>(access, `/me/mailFolders/inbox/messages?${q}`, {
    headers: { prefer: 'outlook.body-content-type="text"' },
  });
  let cursor = since;
  const mails = page.value.map((m): InboundMail => {
    const h = (name: string) => m.internetMessageHeaders?.find((x) => x.name.toLowerCase() === name)?.value ?? null;
    const full = m.body?.content ?? "";
    cursor = m.receivedDateTime > cursor ? m.receivedDateTime : cursor;
    return {
      from: m.from?.emailAddress?.address?.toLowerCase() ?? "",
      subject: m.subject,
      text: stripQuoted(m.uniqueBody?.content ?? full),
      fullText: full + "\n" + (m.internetMessageHeaders ?? []).map((x) => `${x.name}: ${x.value}`).join("\n"),
      messageId: m.internetMessageId ?? `<graph-${m.id}>`,
      inReplyTo: h("in-reply-to"),
      references: (h("references") ?? "").split(/\s+/).filter(Boolean),
      threadRef: m.conversationId,
      receivedAt: m.receivedDateTime,
      providerMessageId: m.id,
    };
  });
  return { mails, cursor };
}
