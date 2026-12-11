import { ok } from "@/lib/api";
import { createCampaign, getCampaign, listCampaigns } from "@/lib/mail/repo";
import { campaignInput } from "@/lib/mail/schema";
import { body, query, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/campaigns?status=  Campaigns with their delivery, open, click, unsubscribe and ROI numbers. */
export const GET = route(async (req) => {
  const me = await requireMember();
  const q = query(req);
  return ok(await me.db((db) => listCampaigns(db, { status: q.str("status"), limit: q.int("limit") })));
});

/**
 * POST /api/v1/campaigns  A draft. Body: name, audience (leads | contacts | mixed), segment, mailbox_id, subject,
 * body_html or body_text (placeholders {{first_name}}, {{company}}, {{rep_name}}, {{unsubscribe_url}}), budget.
 */
export const POST = route(async (req) => {
  const me = await requireMember({ write: true });
  const input = await body(req, campaignInput);
  return ok(await me.db(async (db) => getCampaign(db, await createCampaign(db, input, me.userId))), 201);
});
