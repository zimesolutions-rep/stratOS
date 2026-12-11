import { handleUploadPresigned, type HandleUploadPresignedBody } from "@vercel/blob/client";
import { z } from "zod";
import { ApiError, fail } from "@/lib/api";
import { getDocument } from "@/lib/crm/repo";
import { storageKey, uploadToken } from "@/lib/vault/blob";
import { storageError } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/**
 * POST /api/v1/documents/upload  Step 2 of an upload: called by uploadPresigned() in the browser. Hands out a
 * presigned PUT for exactly one pathname, content type and size, and only for a pending document that the same
 * user created in this workspace. Completion is confirmed by the browser (/confirm), not by a Blob callback, so
 * it works the same on localhost and on Vercel.
 */
export async function POST(req: Request) {
  try {
    const me = await requireMember({ write: true });
    const payload = (await req.json()) as HandleUploadPresignedBody;
    if (payload?.type !== "blob.generate-presigned-url") throw new ApiError(400, "invalid_body", "Unsupported upload event");
    const result = await handleUploadPresigned({
      request: req,
      body: payload,
      // The SDK insists on this key even though it only verifies upload-completed callbacks, which this route never
      // accepts (see the type check above). Without it every upload failed with "Missing webhook public key".
      webhookPublicKey: process.env.BLOB_WEBHOOK_PUBLIC_KEY || "unused",
      getSignedToken: async (pathname, clientPayload) => {
        const documentId = z.uuid().safeParse(clientPayload);
        if (!documentId.success) throw new ApiError(422, "invalid_value", "Missing document id");
        const doc = await me.db((db) => getDocument(db, documentId.data));
        if (!doc || doc.status !== "pending" || doc.uploaded_by !== me.userId || storageKey(doc) !== pathname) {
          throw new ApiError(403, "forbidden", "This upload is not yours or has already finished");
        }
        return {
          token: await uploadToken(pathname, doc.mime_type, doc.size_bytes),
          urlOptions: { addRandomSuffix: false, allowOverwrite: false },
        };
      },
    });
    return Response.json(result);
  } catch (err) {
    return fail(storageError(err));
  }
}
