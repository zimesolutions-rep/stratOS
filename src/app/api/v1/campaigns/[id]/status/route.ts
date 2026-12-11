import { ok } from "@/lib/api";
import { setCampaignStatus } from "@/lib/mail/repo";
import { campaignStatusInput } from "@/lib/mail/schema";
import { body, id, notFound, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/**
 * POST /api/v1/campaigns/:id/status  {status, scheduled_at?}
 * scheduled = launch (now, or at scheduled_at; the send job starts it), draft = unschedule, paused / sending =
 * pause or resume, cancelled = stop for good (before sending, or while paused).
 */
export const POST = route<{ id: string }>(async (req, p) => {
  const me = await requireMember({ write: true });
  const { status, scheduled_at } = await body(req, campaignStatusInput);
  return ok((await me.db((db) => setCampaignStatus(db, id(p.id, "Campaign"), status, scheduled_at))) ?? notFound("Campaign"));
});
