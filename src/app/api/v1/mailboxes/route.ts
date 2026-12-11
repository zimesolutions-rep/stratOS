import { ok } from "@/lib/api";
import { connectSmtp } from "@/lib/mail/connect";
import { listMailboxes } from "@/lib/mail/mailboxes";
import { smtpMailboxInput } from "@/lib/mail/schema";
import { body, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

export const maxDuration = 60;

/** GET /api/v1/mailboxes  The workspace's connected mailboxes (yours first). Secrets are never returned. */
export const GET = route(async () => {
  const me = await requireMember();
  return ok(await me.db((db) => listMailboxes(db, me.userId)));
});

/**
 * POST /api/v1/mailboxes  Connect an SMTP mailbox (with IMAP for reply sync). The login is checked first; the password
 * is stored encrypted (AES-256-GCM). Microsoft 365 connects through /api/v1/mailboxes/oauth/microsoft/start instead.
 * `shared: true` (admins) makes a workspace mailbox that every writer can send from.
 */
export const POST = route(async (req) => {
  const me = await requireMember({ write: true });
  const input = await body(req, smtpMailboxInput);
  return ok(await connectSmtp(me, input), 201);
});
