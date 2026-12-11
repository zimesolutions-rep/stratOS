import { ok } from "@/lib/api";
import { createAccount, getAccount, listAccounts } from "@/lib/crm/repo";
import { accountInput, LIFECYCLE_STAGES } from "@/lib/crm/schema";
import { body, query, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** GET /api/v1/accounts?q=&lifecycle=&owner_id=&limit=  Account list with won revenue and open pipeline. */
export const GET = route(async (req) => {
  const me = await requireMember();
  const q = query(req);
  const lifecycle = q.str("lifecycle");
  return ok(await me.db((db) => listAccounts(db, {
    q: q.str("q"), ownerId: q.str("owner_id"), limit: q.int("limit"),
    lifecycle: LIFECYCLE_STAGES.includes(lifecycle as never) ? lifecycle : undefined,
  })));
});

/** POST /api/v1/accounts  Creates an account. The domain is normalised and must be unique in the workspace. */
export const POST = route(async (req) => {
  const me = await requireMember({ write: true });
  const input = await body(req, accountInput);
  const account = await me.db(async (db) => getAccount(db, await createAccount(db, input, me.userId)));
  return ok(account, 201);
});
