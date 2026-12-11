import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { currentUserId } from "@/lib/auth/current-user";
import { asService, asTenantUser } from "@/lib/db";
import { env } from "@/lib/env";
import { storeSecret, upsertMailbox } from "@/lib/mail/mailboxes";
import { OAUTH_COOKIE, readOAuthState } from "@/lib/mail/oauth-state";
import { exchangeMicrosoftCode, microsoftProfile } from "@/lib/mail/providers/microsoft";

export const maxDuration = 30;

/**
 * GET /api/v1/mailboxes/oauth/microsoft/callback  Microsoft's redirect after consent. Checks the signed state and this
 * browser's cookie, exchanges the code, reads the mailbox address, saves the mailbox in the workspace (database rules
 * apply as the signed-in user) and stores the refresh token encrypted. Ends on Settings > Email.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const back = (q: Record<string, string>) => {
    const res = NextResponse.redirect(new URL(`/settings/email?${new URLSearchParams(q)}`, env.siteUrl()));
    res.cookies.set(OAUTH_COOKIE, "", { path: "/api/v1/mailboxes/oauth", maxAge: 0 });
    return res;
  };
  const msError = url.searchParams.get("error_description") ?? url.searchParams.get("error");
  if (msError) return back({ error: `Microsoft: ${msError.split(/\r?\n/)[0].slice(0, 200)}` });

  const state = readOAuthState(url.searchParams.get("state"), (await cookies()).get(OAUTH_COOKIE)?.value);
  const userId = await currentUserId();
  if (!state || !userId || userId !== state.u) return back({ error: "The sign-in link expired. Try Connect again." });
  const code = url.searchParams.get("code");
  if (!code) return back({ error: "Microsoft didn't return a code. Try Connect again." });

  try {
    const tokens = await exchangeMicrosoftCode(code);
    if (!tokens.refresh_token) return back({ error: "Microsoft didn't grant offline access. Try again and accept all permissions." });
    const profile = await microsoftProfile(tokens.access_token);
    const id = await asTenantUser(state.u, state.t, (db) => upsertMailbox(db, {
      userId: state.s ? null : state.u, provider: "microsoft", fromAddress: profile.email, displayName: profile.name,
      config: { scopes: tokens.scope ?? null },
    }));
    await asService((db) => storeSecret(db, id, state.t, tokens.refresh_token!));
    return back({ connected: profile.email });
  } catch (err) {
    console.error("[mail] microsoft connect failed", (err as Error).message);
    return back({ error: (err as Error).message.slice(0, 200) || "Couldn't connect the mailbox" });
  }
}
