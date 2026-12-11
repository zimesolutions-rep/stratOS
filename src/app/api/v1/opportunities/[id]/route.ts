import { ok } from "@/lib/api";
import { deleteOpportunity, getOpportunity, listActivities, listNotes, stageHistory, updateOpportunity } from "@/lib/crm/repo";
import { opportunityPatch } from "@/lib/crm/schema";
import { body, id, notFound, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

type P = { id: string };

export const GET = route<P>(async (_req, p) => {
  const oppId = id(p.id, "Opportunity");
  const me = await requireMember();
  const data = await me.db(async (db) => {
    const opportunity = await getOpportunity(db, oppId);
    return opportunity && {
      opportunity, history: await stageHistory(db, oppId),
      activities: await listActivities(db, { opportunityId: oppId }), notes: await listNotes(db, { opportunityId: oppId }),
    };
  });
  return data ? ok(data) : notFound("Opportunity");
});

/**
 * PATCH /api/v1/opportunities/:id  Edits, and moves on the board: send stage_id (and board_position) to drag a deal
 * to another column. The database records the move, resets the probability to the stage's, closes won/lost deals
 * and turns a prospect account into a customer on its first win.
 */
export const PATCH = route<P>(async (req, p) => {
  const oppId = id(p.id, "Opportunity");
  const me = await requireMember({ write: true });
  const patch = await body(req, opportunityPatch);
  const opp = await me.db(async (db) => ((await updateOpportunity(db, oppId, patch)) ? getOpportunity(db, oppId) : null));
  return opp ? ok(opp) : notFound("Opportunity");
});

export const DELETE = route<P>(async (_req, p) => {
  const oppId = id(p.id, "Opportunity");
  const me = await requireMember({ admin: true });
  return (await me.db((db) => deleteOpportunity(db, oppId))) ? ok({ deleted: true }) : notFound("Opportunity");
});
