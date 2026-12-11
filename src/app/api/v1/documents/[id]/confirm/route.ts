import { ApiError, ok } from "@/lib/api";
import { confirmDocumentUpload, getDocument } from "@/lib/crm/repo";
import { documentConfirmInput } from "@/lib/crm/schema";
import { id, notFound, optionalBody, route } from "@/lib/route";
import { blobSize, requestContext, storageKey } from "@/lib/vault/blob";
import { requireMember } from "@/lib/tenant";

/**
 * POST /api/v1/documents/:id/confirm { sha256? }  Step 3 of an upload. Checks that the file really is in the store
 * with the declared size, then marks the document ready and writes the "upload" entry in the access log.
 */
export const POST = route<{ id: string }>(async (req, p) => {
  const docId = id(p.id, "Document");
  const me = await requireMember({ write: true });
  const input = await optionalBody(req, documentConfirmInput);
  const doc = await me.db((db) => getDocument(db, docId));
  if (!doc || doc.uploaded_by !== me.userId) notFound("Document");
  if (doc.status !== "pending") throw new ApiError(409, "conflict", "This upload was already confirmed");
  const size = await blobSize(storageKey(doc));
  if (size === null) throw new ApiError(409, "not_uploaded", "The file hasn't finished uploading");
  if (size !== doc.size_bytes) throw new ApiError(409, "size_mismatch", "The uploaded file doesn't match its details");
  await me.db((db) => confirmDocumentUpload(db, docId, { sha256: input.sha256, ...requestContext(req) }));
  return ok({ id: docId, status: "ready" });
});
