import { ApiError, ok } from "@/lib/api";
import { accountTimeline } from "@/lib/crm/repo";
import { id, query, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/**
 * GET /api/v1/accounts/:id/timeline?before=&limit=  Calls, messages, notes, meetings, tasks and tickets for the
 * account, including the history of leads converted into it. Pinned notes first, then newest first.
 */
export const GET = route<{ id: string }>(async (req, p) => {
  const accountId = id(p.id, "Account");
  const me = await requireMember();
  const q = query(req);
  const before = q.str("before");
  if (before && Number.isNaN(Date.parse(before))) throw new ApiError(422, "invalid_value", "before must be a timestamp");
  return ok(await me.db((db) => accountTimeline(db, accountId, { before, limit: q.int("limit") })));
});
