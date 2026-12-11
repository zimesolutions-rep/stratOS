import { ok } from "@/lib/api";
import { documentAccessLog } from "@/lib/crm/repo";
import { id, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/documents/:id/log  Admins only: who uploaded, opened, downloaded or deleted this file, and when. */
export const GET = route<{ id: string }>(async (_req, p) => {
  const documentId = id(p.id, "Document");
  const me = await requireMember({ admin: true });
  return ok(await me.db((db) => documentAccessLog(db, { documentId })));
});
