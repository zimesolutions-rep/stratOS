import { ok } from "@/lib/api";
import { setPrimaryContact } from "@/lib/crm/repo";
import { id, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** POST /api/v1/contacts/:id/primary  Makes this the account's primary contact (the previous one is demoted). */
export const POST = route<{ id: string }>(async (_req, p) => {
  const contactId = id(p.id, "Contact");
  const me = await requireMember({ write: true });
  await me.db((db) => setPrimaryContact(db, contactId));
  return ok({ primary: true });
});
