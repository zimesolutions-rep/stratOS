import { ok } from "@/lib/api";
import { deleteAutomation, getAutomation, updateAutomation } from "@/lib/mail/repo";
import { automationPatch } from "@/lib/mail/schema";
import { body, id, notFound, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

type P = { id: string };

export const GET = route<P>(async (_req, p) => {
  const me = await requireMember();
  return ok((await me.db((db) => getAutomation(db, id(p.id, "Automation")))) ?? notFound("Automation"));
});

export const PATCH = route<P>(async (req, p) => {
  const me = await requireMember({ admin: true });
  const patch = await body(req, automationPatch);
  const aid = id(p.id, "Automation");
  return ok(await me.db(async (db) => {
    if (!(await updateAutomation(db, aid, patch))) notFound("Automation");
    return getAutomation(db, aid);
  }));
});

export const DELETE = route<P>(async (_req, p) => {
  const me = await requireMember({ admin: true });
  const aid = id(p.id, "Automation");
  if (!(await me.db((db) => deleteAutomation(db, aid)))) notFound("Automation");
  return ok({ id: aid, deleted: true });
});
