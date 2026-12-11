import { createHmac, randomBytes } from "node:crypto";
import { env } from "@/lib/env";
import { safeEqual } from "@/lib/inbound/tokens";

/**
 * OAuth `state` for mailbox connect: who started it, in which workspace, whether as a shared mailbox, and a nonce that
 * must match the short-lived cookie set on this browser. Signed with BETTER_AUTH_SECRET and valid for 10 minutes.
 */
export const OAUTH_COOKIE = "stratos.mail_oauth";

type State = { u: string; t: string; s: boolean; n: string; e: number };

const sign = (body: string) => createHmac("sha256", env.authSecret()).update(`mail-oauth.${body}`).digest("base64url");

export function newOAuthState(userId: string, tenantId: string, shared: boolean) {
  const nonce = randomBytes(16).toString("base64url");
  const body = Buffer.from(JSON.stringify({ u: userId, t: tenantId, s: shared, n: nonce, e: Date.now() + 600_000 } satisfies State))
    .toString("base64url");
  return { state: `${body}.${sign(body)}`, nonce };
}

export function readOAuthState(state: string | null, cookieNonce: string | undefined): State | null {
  if (!state || !cookieNonce) return null;
  const [body, mac] = state.split(".");
  if (!body || !mac || !safeEqual(mac, sign(body))) return null;
  try {
    const s = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as State;
    return s.e > Date.now() && safeEqual(s.n, cookieNonce) ? s : null;
  } catch {
    return null;
  }
}
