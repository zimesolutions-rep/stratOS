import { ok } from "@/lib/api";
import { documentAccess } from "@/lib/crm/repo";
import { id, route } from "@/lib/route";
import { requestContext } from "@/lib/vault/blob";
import { requireMember } from "@/lib/tenant";

/** POST /api/v1/documents/:id/restore  Admins only: brings a deleted document back (logged). */
export const POST = route<{ id: string }>(async (req, p) => {
  const docId = id(p.id, "Document");
  const me = await requireMember({ admin: true });
  await me.db((db) => documentAccess(db, docId, "restore", requestContext(req)));
  return ok({ restored: true });
});
