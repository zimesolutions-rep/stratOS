import { ok } from "@/lib/api";
import { getMailbox } from "@/lib/mail/mailboxes";
import { mailboxPatch } from "@/lib/mail/schema";
import { body, id, notFound, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

type P = { id: string };

export const GET = route<P>(async (_req, p) => {
  const me = await requireMember();
  return ok((await me.db((db) => getMailbox(db, id(p.id, "Mailbox")))) ?? notFound("Mailbox"));
});

/** PATCH /api/v1/mailboxes/:id  display_name, daily_send_limit, status (active | disabled). Owner or admin. */
export const PATCH = route<P>(async (req, p) => {
  const me = await requireMember({ write: true });
  const patch = await body(req, mailboxPatch);
  const mailboxId = id(p.id, "Mailbox");
  return ok(await me.db(async (db) => {
    const cols = Object.keys(patch) as (keyof typeof patch)[];
    if (cols.length) {
      const r = await db.query(`update stratos.mailboxes set ${cols.map((c, i) => `${c} = $${i + 2}`).join(", ")} where id = $1`,
        [mailboxId, ...cols.map((c) => patch[c])]);
      if (!r.rowCount) notFound("Mailbox");
    }
    return (await getMailbox(db, mailboxId)) ?? notFound("Mailbox");
  }));
});

/** DELETE /api/v1/mailboxes/:id  Disconnects it and deletes the stored secret. Sent history stays. Owner or admin. */
export const DELETE = route<P>(async (_req, p) => {
  const me = await requireMember({ write: true });
  const mailboxId = id(p.id, "Mailbox");
  const gone = await me.db(async (db) => (await db.query("delete from stratos.mailboxes where id = $1", [mailboxId])).rowCount);
  if (!gone) notFound("Mailbox");
  return ok({ id: mailboxId, deleted: true });
});
