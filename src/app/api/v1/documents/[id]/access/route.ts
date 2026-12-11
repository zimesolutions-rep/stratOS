import { z } from "zod";
import { ok } from "@/lib/api";
import { documentAccess } from "@/lib/crm/repo";
import { body, id, notFound, route } from "@/lib/route";
import { requestContext, SIGNED_URL_TTL_MS, signedGetUrl } from "@/lib/vault/blob";
import { requireMember } from "@/lib/tenant";

/**
 * POST /api/v1/documents/:id/access { "action": "view" | "download" }  Returns a signed link to the private file
 * that works for 10 minutes. The access is written to the document access log in the same transaction, before
 * the link is signed: no link is ever handed out without a log entry. Viewers can open files too.
 */
export const POST = route<{ id: string }>(async (req, p) => {
  const docId = id(p.id, "Document");
  const me = await requireMember();
  const { action } = await body(req, z.object({ action: z.enum(["view", "download"]).default("view") }));
  const expiresAt = new Date(Date.now() + SIGNED_URL_TTL_MS);
  const url = await me.db(async (db) => {
    const key = await documentAccess(db, docId, action, { expiresAt, ...requestContext(req) });
    return key ? signedGetUrl(key, expiresAt, { download: action === "download" }) : null;
  });
  if (!url) notFound("Document");
  return ok({ url, expires_at: expiresAt.toISOString() });
});
