import { ok } from "@/lib/api";
import { createActivity, getActivity, listActivities } from "@/lib/crm/repo";
import { ACTIVITY_TYPES, activityInput } from "@/lib/crm/schema";
import { body, query, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/**
 * GET /api/v1/activities?account_id=&lead_id=&opportunity_id=&contact_id=&type=&owner_id=&open_tasks=1&mine=1
 * open_tasks=1 lists unfinished tasks by due date; mine=1 limits to the signed-in user's.
 */
export const GET = route(async (req) => {
  const me = await requireMember();
  const q = query(req);
  const type = q.str("type");
  return ok(await me.db((db) => listActivities(db, {
    accountId: q.uuid("account_id"), leadId: q.uuid("lead_id"), opportunityId: q.uuid("opportunity_id"),
    contactId: q.uuid("contact_id"), type: ACTIVITY_TYPES.includes(type as never) ? type : undefined,
    ownerId: q.bool("mine") ? me.userId : q.str("owner_id"), openTasks: q.bool("open_tasks"), limit: q.int("limit"),
  })));
});

/**
 * POST /api/v1/activities  A meeting (starts_at, ends_at), task (due_at, priority) or 1-to-1 email draft. The account
 * is filled in from the opportunity, contact or converted lead when not given. Sending email arrives in Step 4.
 */
export const POST = route(async (req) => {
  const me = await requireMember({ write: true });
  const input = await body(req, activityInput);
  return ok(await me.db(async (db) => getActivity(db, await createActivity(db, input))), 201);
});
