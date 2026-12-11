import { asService } from "@/lib/db";
import { escapeHtml } from "@/lib/mail/text";
import { notice, page } from "@/lib/mail/pages";
import { isUuid, recordEvent } from "@/lib/mail/track";

/**
 * /api/v1/track/unsubscribe/:messageId (public)
 * GET shows a confirm button: link scanners open every URL, so a GET alone never unsubscribes anyone.
 * POST unsubscribes: the button, or a mail client's RFC 8058 one-click request (List-Unsubscribe-Post). The address
 * is added to the workspace's suppression list, which stops cadences and skips it in every future campaign.
 */
async function sender(id: string) {
  return asService(async (db) => (await db.query<{ from_address: string | null; name: string | null }>(
    `select m.from_address, t.name from stratos.email_messages m join stratos.tenants t on t.id = m.tenant_id
      where m.id = $1 and m.direction = 'outbound'`, [id])).rows[0] ?? null);
}

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const s = isUuid(id) ? await sender(id).catch(() => null) : null;
  if (!s) return notice("Link not available", "This unsubscribe link isn't valid. Reply to the email with \"unsubscribe\" instead.", 404);
  const who = escapeHtml(s.name ?? s.from_address ?? "this sender");
  return page("Unsubscribe", `<h1>Unsubscribe?</h1>
    <p>You'll stop getting marketing and follow-up emails from ${who}.</p>
    <form method="post"><button type="submit">Unsubscribe</button></form>`);
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  if (!isUuid(id)) return notice("Link not available", "This unsubscribe link isn't valid.", 404);
  const s = await sender(id).catch(() => null);
  if (!s) return notice("Link not available", "This unsubscribe link isn't valid.", 404);
  await recordEvent(req, id, "unsubscribe");
  return notice("You're unsubscribed", `You won't get more of these emails from ${escapeHtml(s.name ?? s.from_address ?? "this sender")}.`);
}
