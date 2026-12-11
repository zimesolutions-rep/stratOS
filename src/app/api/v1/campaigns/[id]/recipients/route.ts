import { ok } from "@/lib/api";
import { listRecipients } from "@/lib/mail/repo";
import { id, query, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/campaigns/:id/recipients?status=&limit=&offset=  Who gets it, who was skipped and why, and what each did. */
export const GET = route<{ id: string }>(async (req, p) => {
  const me = await requireMember();
  const q = query(req);
  return ok(await me.db((db) => listRecipients(db, id(p.id, "Campaign"),
    { status: q.str("status"), limit: q.int("limit"), offset: q.int("offset") })));
});
