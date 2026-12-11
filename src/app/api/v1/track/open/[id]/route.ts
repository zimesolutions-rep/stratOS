import { isUuid, PIXEL, recordEvent } from "@/lib/mail/track";

/** GET /api/v1/track/open/:messageId  1x1 pixel; records an open (public, no session). */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  if (isUuid(id)) await recordEvent(req, id, "open");
  return new Response(new Uint8Array(PIXEL), {
    headers: {
      "content-type": "image/gif",
      "cache-control": "no-store, no-cache, must-revalidate, private",
      "content-length": String(PIXEL.length),
    },
  });
}
