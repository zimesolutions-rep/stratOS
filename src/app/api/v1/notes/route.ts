import { ApiError, ok } from "@/lib/api";
import { createNote, getNote, listNotes } from "@/lib/crm/repo";
import { noteInput } from "@/lib/crm/schema";
import { body, query, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/notes?account_id=|lead_id=|opportunity_id=|contact_id=  Pinned first, then newest. */
export const GET = route(async (req) => {
  const me = await requireMember();
  const q = query(req);
  const opts = { accountId: q.uuid("account_id"), leadId: q.uuid("lead_id"), opportunityId: q.uuid("opportunity_id"), contactId: q.uuid("contact_id") };
  if (!Object.values(opts).some(Boolean)) throw new ApiError(422, "missing_filter", "Give account_id, lead_id, opportunity_id or contact_id");
  return ok(await me.db((db) => listNotes(db, { ...opts, limit: q.int("limit") })));
});

/**
 * POST /api/v1/notes  Markdown note. `mentions` holds member user ids (see /api/v1/members); each mentioned member
 * gets an in-app notification. Non-members are dropped.
 */
export const POST = route(async (req) => {
  const me = await requireMember({ write: true });
  const input = await body(req, noteInput);
  return ok(await me.db(async (db) => getNote(db, await createNote(db, input))), 201);
});
