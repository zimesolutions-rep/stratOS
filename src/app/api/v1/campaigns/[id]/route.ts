import { ok } from "@/lib/api";
import { deleteCampaign, getCampaign, updateCampaign } from "@/lib/mail/repo";
import { campaignPatch } from "@/lib/mail/schema";
import { body, id, notFound, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

type P = { id: string };

export const GET = route<P>(async (_req, p) => {
  const me = await requireMember();
  return ok((await me.db((db) => getCampaign(db, id(p.id, "Campaign")))) ?? notFound("Campaign"));
});

/** PATCH /api/v1/campaigns/:id  Content and audience only while draft or scheduled; name, notes and budget any time. */
export const PATCH = route<P>(async (req, p) => {
  const me = await requireMember({ write: true });
  const patch = await body(req, campaignPatch);
  const cid = id(p.id, "Campaign");
  return ok(await me.db(async (db) => {
    if (!(await updateCampaign(db, cid, patch))) notFound("Campaign");
    return getCampaign(db, cid);
  }));
});

/** DELETE /api/v1/campaigns/:id  Admins, draft or cancelled campaigns only. */
export const DELETE = route<P>(async (_req, p) => {
  const me = await requireMember({ admin: true });
  const cid = id(p.id, "Campaign");
  if (!(await me.db((db) => deleteCampaign(db, cid)))) notFound("Campaign (only drafts and cancelled campaigns can be deleted)");
  return ok({ id: cid, deleted: true });
});
