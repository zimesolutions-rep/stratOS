import { ok } from "@/lib/api";
import { addSuppression, suppressionCounts, suppressionStatus } from "@/lib/mail/repo";
import { suppressionInput } from "@/lib/mail/schema";
import { body, query, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/**
 * GET /api/v1/suppressions[?email=]  Counts by reason, or whether one address is suppressed. Addresses are stored
 * only as hashes, so the list itself can't be read back.
 */
export const GET = route(async (req) => {
  const me = await requireMember();
  const email = query(req).str("email");
  if (email) return ok({ email: email.toLowerCase(), suppressed: await me.db((db) => suppressionStatus(db, email)) });
  return ok(await me.db((db) => suppressionCounts(db)));
});

/** POST /api/v1/suppressions  {email}  Admins: never email this address again (reason "manual"). */
export const POST = route(async (req) => {
  const me = await requireMember({ admin: true });
  const { email } = await body(req, suppressionInput);
  await me.db((db) => addSuppression(db, email));
  return ok({ email, suppressed: true }, 201);
});
