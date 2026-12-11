import { ok } from "@/lib/api";
import { listMembers } from "@/lib/crm/repo";
import { route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/members: active members of the workspace, for owner pickers and @mentions. */
export const GET = route(async () => {
  const me = await requireMember();
  return ok(await me.db(listMembers));
});
