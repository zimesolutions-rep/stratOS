import { ok } from "@/lib/api";
import { documentAccessLog } from "@/lib/crm/repo";
import { id, query, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/accounts/:id/document-log  Admins only: every upload, view, download and delete in the account's vault. */
export const GET = route<{ id: string }>(async (req, p) => {
  const accountId = id(p.id, "Account");
  const me = await requireMember({ admin: true });
  return ok(await me.db((db) => documentAccessLog(db, { accountId, limit: query(req).int("limit") })));
});
