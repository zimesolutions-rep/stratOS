import { ok } from "@/lib/api";
import { getEmail } from "@/lib/mail/repo";
import { id, notFound, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/emails/:id  One email with its body and tracking counts. */
export const GET = route<{ id: string }>(async (_req, p) => {
  const me = await requireMember();
  return ok((await me.db((db) => getEmail(db, id(p.id, "Email")))) ?? notFound("Email"));
});
