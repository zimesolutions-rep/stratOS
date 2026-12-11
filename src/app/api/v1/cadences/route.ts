import { ok } from "@/lib/api";
import { listCadences } from "@/lib/mail/repo";
import { route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/cadences  The workspace's cadences with their steps. */
export const GET = route(async () => {
  const me = await requireMember();
  return ok(await me.db((db) => listCadences(db)));
});
