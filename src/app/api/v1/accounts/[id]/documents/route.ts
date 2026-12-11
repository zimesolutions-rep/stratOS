import { ok } from "@/lib/api";
import { listDocuments } from "@/lib/crm/repo";
import { id, query, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/accounts/:id/documents?q=&include_deleted=1  The account's vault (deleted files: admins only). */
export const GET = route<{ id: string }>(async (req, p) => {
  const accountId = id(p.id, "Account");
  const me = await requireMember();
  const q = query(req);
  return ok(await me.db((db) => listDocuments(db, { accountId, q: q.str("q"), includeDeleted: me.isAdmin && q.bool("include_deleted") })));
});
