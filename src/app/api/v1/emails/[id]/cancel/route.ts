import { ApiError, ok } from "@/lib/api";
import { cancelEmail, getEmail } from "@/lib/mail/repo";
import { id, notFound, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** POST /api/v1/emails/:id/cancel  Stops a queued or scheduled email that hasn't been sent yet. */
export const POST = route<{ id: string }>(async (_req, p) => {
  const me = await requireMember({ write: true });
  const emailId = id(p.id, "Email");
  return ok(await me.db(async (db) => {
    const e = (await getEmail(db, emailId)) ?? notFound("Email");
    if (!(await cancelEmail(db, emailId))) throw new ApiError(409, "already_sent", `This email is ${e.status} and can't be cancelled`);
    return getEmail(db, emailId);
  }));
});
