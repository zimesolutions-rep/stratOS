import { ApiError, ok } from "@/lib/api";
import { getEmail, listEmails, queueEmail } from "@/lib/mail/repo";
import { emailInput } from "@/lib/mail/schema";
import { body, query, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/emails?lead_id=|contact_id=|account_id=|opportunity_id=|campaign_id=  Sent and received email, newest first. */
export const GET = route(async (req) => {
  const me = await requireMember();
  const q = query(req);
  const f = { leadId: q.uuid("lead_id"), contactId: q.uuid("contact_id"), accountId: q.uuid("account_id"),
    opportunityId: q.uuid("opportunity_id"), campaignId: q.uuid("campaign_id"), limit: q.int("limit") };
  if (!f.leadId && !f.contactId && !f.accountId && !f.opportunityId && !f.campaignId) {
    throw new ApiError(422, "missing_filter", "Give lead_id, contact_id, account_id, opportunity_id or campaign_id");
  }
  return ok(await me.db((db) => listEmails(db, f)));
});

/**
 * POST /api/v1/emails  1-to-1 email from your mailbox (or a shared one), linked to a lead, contact, account or deal.
 * It is queued (optionally for `scheduled_at`) and logged as an email activity; the send job sends it with open and
 * click tracking. Refused for addresses that unsubscribed or bounced.
 */
export const POST = route(async (req) => {
  const me = await requireMember({ write: true });
  const input = await body(req, emailInput);
  return ok(await me.db(async (db) => getEmail(db, await queueEmail(db, input))), 201);
});
