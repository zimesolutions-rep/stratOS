import { ok } from "@/lib/api";
import { listOpportunityStages } from "@/lib/crm/repo";
import { route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/opportunity-stages  The workspace's deal stages in board order, with default win probabilities. */
export const GET = route(async () => {
  const me = await requireMember();
  return ok(await me.db(listOpportunityStages));
});
