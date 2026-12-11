import { ok } from "@/lib/api";
import { deleteAccount, getAccount, getAccountSummary, listContacts, listOpportunities, updateAccount } from "@/lib/crm/repo";
import { accountPatch } from "@/lib/crm/schema";
import { body, id, notFound, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

type P = { id: string };

/** GET /api/v1/accounts/:id  The account, its revenue summary, contacts and opportunities (Customer 360 header). */
export const GET = route<P>(async (_req, p) => {
  const accountId = id(p.id, "Account");
  const me = await requireMember();
  const data = await me.db(async (db) => {
    const account = await getAccount(db, accountId);
    if (!account) return null;
    return {
      account,
      summary: await getAccountSummary(db, accountId),
      contacts: await listContacts(db, { accountId }),
      opportunities: await listOpportunities(db, { accountId }),
    };
  });
  return data ? ok(data) : notFound("Account");
});

export const PATCH = route<P>(async (req, p) => {
  const accountId = id(p.id, "Account");
  const me = await requireMember({ write: true });
  const patch = await body(req, accountPatch);
  const account = await me.db(async (db) => ((await updateAccount(db, accountId, patch)) ? getAccount(db, accountId) : null));
  return account ? ok(account) : notFound("Account");
});

/** Admins only. Deletes the account with its opportunities, activities, notes and documents. */
export const DELETE = route<P>(async (_req, p) => {
  const accountId = id(p.id, "Account");
  const me = await requireMember({ admin: true });
  return (await me.db((db) => deleteAccount(db, accountId))) ? ok({ deleted: true }) : notFound("Account");
});
