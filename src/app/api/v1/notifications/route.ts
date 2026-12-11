import { ok } from "@/lib/api";
import { listNotifications } from "@/lib/crm/repo";
import { query, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/notifications?unread=1  The signed-in user's own notifications in this workspace. */
export const GET = route(async (req) => {
  const me = await requireMember();
  const q = query(req);
  return ok(await me.db((db) => listNotifications(db, { unreadOnly: q.bool("unread"), limit: q.int("limit") })));
});
