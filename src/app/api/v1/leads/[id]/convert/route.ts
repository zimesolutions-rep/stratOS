import { ok } from "@/lib/api";
import { convertLead } from "@/lib/crm/repo";
import { convertLeadInput } from "@/lib/crm/schema";
import { id, optionalBody, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/**
 * POST /api/v1/leads/:id/convert  Turns a lead into an account (matched by email domain or company name, or new),
 * a contact and, unless create_opportunity is false, an opportunity. The lead keeps its history, is marked
 * converted and its cadences stop. Body (all optional): account_id, account_name, create_opportunity,
 * opportunity_name, amount, stage_id, expected_close_date.
 */
export const POST = route<{ id: string }>(async (req, p) => {
  const leadId = id(p.id, "Lead");
  const me = await requireMember({ write: true });
  const input = await optionalBody(req, convertLeadInput);
  return ok(await me.db((db) => convertLead(db, leadId, input)), 201);
});
