import { z } from "zod";
import { ok } from "@/lib/api";
import { markNotificationsRead } from "@/lib/crm/repo";
import { body, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** POST /api/v1/notifications/read { "ids": [...] } or { "all": true } */
export const POST = route(async (req) => {
  const me = await requireMember();
  const input = await body(req, z.union([z.object({ all: z.literal(true) }), z.object({ ids: z.array(z.uuid()).min(1).max(200) })]));
  return ok({ marked: await me.db((db) => markNotificationsRead(db, "all" in input ? "all" : input.ids)) });
});
