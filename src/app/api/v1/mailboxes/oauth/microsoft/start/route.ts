import { NextResponse } from "next/server";
import { ApiError, fail } from "@/lib/api";
import { env } from "@/lib/env";
import { newOAuthState, OAUTH_COOKIE } from "@/lib/mail/oauth-state";
import { microsoftAuthorizeUrl } from "@/lib/mail/providers/microsoft";
import { requireMember } from "@/lib/tenant";

/**
 * GET /api/v1/mailboxes/oauth/microsoft/start[?shared=1]  Sends the browser to Microsoft to connect an Outlook /
 * Microsoft 365 mailbox. Microsoft returns to .../callback, which stores the refresh token encrypted.
 */
export async function GET(req: Request) {
  try {
    const me = await requireMember({ write: true });
    if (!env.microsoftConfigured()) throw new ApiError(503, "not_configured", "Microsoft sign-in isn't set up (MICROSOFT_CLIENT_ID)");
    const shared = new URL(req.url).searchParams.get("shared") === "1";
    if (shared && !me.isAdmin) throw new ApiError(403, "forbidden", "Only admins can add a shared mailbox");
    const { state, nonce } = newOAuthState(me.userId, me.tenant.id, shared);
    const res = NextResponse.redirect(microsoftAuthorizeUrl(state, shared ? undefined : me.email));
    res.cookies.set(OAUTH_COOKIE, nonce, {
      httpOnly: true, secure: new URL(req.url).protocol === "https:", sameSite: "lax", path: "/api/v1/mailboxes/oauth", maxAge: 600,
    });
    return res;
  } catch (err) {
    return fail(err);
  }
}
