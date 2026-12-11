import { ok } from "@/lib/api";
import { createContact, getContact, listContacts } from "@/lib/crm/repo";
import { contactInput } from "@/lib/crm/schema";
import { body, query, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/contacts?account_id=&q=&limit= */
export const GET = route(async (req) => {
  const me = await requireMember();
  const q = query(req);
  return ok(await me.db((db) => listContacts(db, { accountId: q.uuid("account_id"), q: q.str("q"), limit: q.int("limit") })));
});

/** POST /api/v1/contacts  The first contact added to an account becomes its primary contact. */
export const POST = route(async (req) => {
  const me = await requireMember({ write: true });
  const input = await body(req, contactInput);
  return ok(await me.db(async (db) => getContact(db, await createContact(db, input, me.userId))), 201);
});
