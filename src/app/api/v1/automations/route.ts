import { ok } from "@/lib/api";
import { createAutomation, getAutomation, listAutomations } from "@/lib/mail/repo";
import { automationInput } from "@/lib/mail/schema";
import { body, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/automations  Every member can see the workspace's rules. */
export const GET = route(async () => {
  const me = await requireMember();
  return ok(await me.db((db) => listAutomations(db)));
});

/**
 * POST /api/v1/automations  Admins. {name, trigger_type, trigger_config (payload filter, e.g. {"to_stage_key":
 * "negotiation"}), actions: [{type: create_task | send_notification | enroll_in_cadence | update_health_score |
 * move_opportunity_stage, ...}]}. The automations job runs them.
 */
export const POST = route(async (req) => {
  const me = await requireMember({ admin: true });
  const input = await body(req, automationInput);
  return ok(await me.db(async (db) => getAutomation(db, await createAutomation(db, input))), 201);
});
