import { ok } from "@/lib/api";
import { createOpportunity, getOpportunity, listOpportunities } from "@/lib/crm/repo";
import { opportunityInput } from "@/lib/crm/schema";
import { body, query, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/opportunities?account_id=&stage_id=&status=open|won|lost&owner_id=&q=&limit= */
export const GET = route(async (req) => {
  const me = await requireMember();
  const q = query(req);
  const status = q.str("status");
  return ok(await me.db((db) => listOpportunities(db, {
    accountId: q.uuid("account_id"), stageId: q.uuid("stage_id"), ownerId: q.str("owner_id"), q: q.str("q"),
    status: status && ["open", "won", "lost"].includes(status) ? status : undefined, limit: q.int("limit"),
  })));
});

/** POST /api/v1/opportunities  Starts in the first open stage unless stage_id is given; probability follows the stage. */
export const POST = route(async (req) => {
  const me = await requireMember({ write: true });
  const input = await body(req, opportunityInput);
  return ok(await me.db(async (db) => getOpportunity(db, await createOpportunity(db, input, me.userId))), 201);
});
