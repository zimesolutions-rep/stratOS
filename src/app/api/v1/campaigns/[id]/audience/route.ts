import { ok } from "@/lib/api";
import { buildAudience } from "@/lib/mail/repo";
import { id, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/**
 * POST /api/v1/campaigns/:id/audience  (Re)builds the recipient list from the segment. People without consent
 * (unless the segment allows unknown consent), unsubscribed or bounced are listed as skipped so the numbers add up.
 */
export const POST = route<{ id: string }>(async (_req, p) => {
  const me = await requireMember({ write: true });
  return ok(await me.db((db) => buildAudience(db, id(p.id, "Campaign"))));
});
