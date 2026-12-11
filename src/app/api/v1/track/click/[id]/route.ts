import { NextResponse } from "next/server";
import { isUuid, recordEvent } from "@/lib/mail/track";
import { notice } from "@/lib/mail/pages";

/**
 * GET /api/v1/track/click/:messageId?url=...  Records the click and redirects, but only to a URL that was in that
 * email (stored when it was sent), so the endpoint can't be used as an open redirect.
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const url = new URL(req.url).searchParams.get("url");
  const target = isUuid(id) && url ? await recordEvent(req, id, "click", url) : null;
  if (!target) return notice("Link not available", "This link isn't valid any more. Open the original email and try again.", 404);
  return NextResponse.redirect(target, { status: 302, headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}
