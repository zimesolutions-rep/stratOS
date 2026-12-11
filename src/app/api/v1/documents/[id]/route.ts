import { ok } from "@/lib/api";
import { documentAccess, getDocument, updateDocument } from "@/lib/crm/repo";
import { documentPatch } from "@/lib/crm/schema";
import type { VaultDocument } from "@/lib/crm/types";
import { body, id, notFound, route } from "@/lib/route";
import { requestContext } from "@/lib/vault/blob";
import { requireMember } from "@/lib/tenant";

type P = { id: string };

/** The workspace id is only needed server-side (to rebuild the blob pathname). */
const publicDoc = ({ tenant_id: _tenant, ...doc }: VaultDocument & { tenant_id: string }) => doc; // eslint-disable-line @typescript-eslint/no-unused-vars

/** GET /api/v1/documents/:id  Details only. To open the file, POST /api/v1/documents/:id/access. */
export const GET = route<P>(async (_req, p) => {
  const docId = id(p.id, "Document");
  const me = await requireMember();
  const doc = await me.db((db) => getDocument(db, docId));
  if (!doc) notFound("Document");
  return ok(publicDoc(doc));
});

/** PATCH /api/v1/documents/:id  Title, category, tags, linked opportunity, PHI flag. */
export const PATCH = route<P>(async (req, p) => {
  const docId = id(p.id, "Document");
  const me = await requireMember({ write: true });
  const patch = await body(req, documentPatch);
  const doc = await me.db(async (db) => ((await updateDocument(db, docId, patch)) ? getDocument(db, docId) : null));
  if (!doc) notFound("Document");
  return ok(publicDoc(doc));
});

/**
 * DELETE /api/v1/documents/:id  Moves the file to the vault's bin (logged). Admins can restore it; the stored file
 * is kept until the workspace's retention purge.
 */
export const DELETE = route<P>(async (req, p) => {
  const docId = id(p.id, "Document");
  const me = await requireMember({ write: true });
  await me.db((db) => documentAccess(db, docId, "delete", requestContext(req)));
  return ok({ deleted: true });
});
