import { ok } from "@/lib/api";
import { automationRuns } from "@/lib/mail/repo";
import { id, query, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/automations/:id/runs  Admins: what each run did, or why it failed. */
export const GET = route<{ id: string }>(async (req, p) => {
  const me = await requireMember({ admin: true });
  return ok(await me.db((db) => automationRuns(db, id(p.id, "Automation"), query(req).int("limit"))));
});
