import { ok } from "@/lib/api";
import { deleteActivity, getActivity, updateActivity } from "@/lib/crm/repo";
import { activityPatch } from "@/lib/crm/schema";
import { body, id, notFound, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

type P = { id: string };

export const GET = route<P>(async (_req, p) => {
  const activityId = id(p.id, "Activity");
  const me = await requireMember();
  const activity = await me.db((db) => getActivity(db, activityId));
  return activity ? ok(activity) : notFound("Activity");
});

/** PATCH /api/v1/activities/:id  Edit, reschedule, or tick off a task with { "completed": true }. */
export const PATCH = route<P>(async (req, p) => {
  const activityId = id(p.id, "Activity");
  const me = await requireMember({ write: true });
  const patch = await body(req, activityPatch);
  const activity = await me.db(async (db) => ((await updateActivity(db, activityId, patch)) ? getActivity(db, activityId) : null));
  return activity ? ok(activity) : notFound("Activity");
});

export const DELETE = route<P>(async (_req, p) => {
  const activityId = id(p.id, "Activity");
  const me = await requireMember({ write: true });
  return (await me.db((db) => deleteActivity(db, activityId))) ? ok({ deleted: true }) : notFound("Activity");
});
