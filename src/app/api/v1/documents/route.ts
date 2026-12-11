import { ok } from "@/lib/api";
import { createDocumentUpload } from "@/lib/crm/repo";
import { documentUploadInput } from "@/lib/crm/schema";
import { body, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/**
 * POST /api/v1/documents  Step 1 of 3 of an upload. Records the file's details as a pending document and returns
 * its id and the blob pathname to upload to. Step 2: the browser uploads straight to Vercel Blob with
 * uploadPresigned(pathname, file, { access: "private", handleUploadUrl: "/api/v1/documents/upload",
 * clientPayload: document_id }). Step 3: POST /api/v1/documents/:id/confirm.
 */
export const POST = route(async (req) => {
  const me = await requireMember({ write: true });
  const input = await body(req, documentUploadInput);
  const created = await me.db((db) => createDocumentUpload(db, { ...input, title: input.title || input.file_name }));
  return ok({ document_id: created.document_id, pathname: created.storage_key, content_type: input.mime_type }, 201);
});
