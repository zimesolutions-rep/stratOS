import { ApiError, ok } from "@/lib/api";
import { enrol, listEnrolments } from "@/lib/mail/repo";
import { enrolInput } from "@/lib/mail/schema";
import { body, query, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/**
 * GET /api/v1/cadences/enrolments?lead_id=|contact_id=|account_id=  Enrolments with cadence_status: ACTIVE, COMPLETED,
 * STOPPED_REPLIED, STOPPED_UNSUBSCRIBED, STOPPED_BOUNCED, STOPPED_NEGATIVE_SENTIMENT, STOPPED_CLOSED or PAUSED.
 */
export const GET = route(async (req) => {
  const me = await requireMember();
  const q = query(req);
  const f = { leadId: q.uuid("lead_id"), contactId: q.uuid("contact_id"), accountId: q.uuid("account_id") };
  if (!f.leadId && !f.contactId && !f.accountId) throw new ApiError(422, "missing_filter", "Give lead_id, contact_id or account_id");
  return ok(await me.db((db) => listEnrolments(db, f)));
});

/** POST /api/v1/cadences/enrolments  {cadence_id, lead_id | contact_id, mailbox_id?}  Email steps go from mailbox_id, else the owner's mailbox. */
export const POST = route(async (req) => {
  const me = await requireMember({ write: true });
  const input = await body(req, enrolInput);
  return ok(await me.db((db) => enrol(db, input)), 201);
});
