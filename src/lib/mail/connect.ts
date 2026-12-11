import { ApiError } from "@/lib/api";
import { asService } from "@/lib/db";
import { getMailbox, storeSecret, upsertMailbox } from "@/lib/mail/mailboxes";
import { verifySmtp } from "@/lib/mail/providers/smtp";
import type { SmtpMailboxInput } from "@/lib/mail/schema";
import type { SmtpConfig } from "@/lib/mail/types";
import type { Me } from "@/lib/tenant";

/** Checks the SMTP (and IMAP) login, saves the mailbox as the signed-in user, then stores the password encrypted. */
export async function connectSmtp(
  me: Me,
  input: SmtpMailboxInput,
) {
  if (input.shared && !me.isAdmin) throw new ApiError(403, "forbidden", "Only admins can add a shared mailbox");
  const config: SmtpConfig = {
    smtp_host: input.smtp_host, smtp_port: input.smtp_port, smtp_secure: input.smtp_secure || input.smtp_port === 465,
    username: input.username, imap_host: input.imap_host, imap_port: input.imap_host ? input.imap_port ?? 993 : null,
    imap_secure: input.imap_host ? true : null,
  };
  try {
    await verifySmtp(config, input.password);
  } catch (err) {
    throw new ApiError(422, "mailbox_login_failed", (err as Error).message);
  }
  const id = await me.db((db) => upsertMailbox(db, {
    userId: input.shared ? null : me.userId, provider: "smtp", fromAddress: input.from_address,
    displayName: input.display_name ?? null, config, dailySendLimit: input.daily_send_limit,
  }));
  await asService((db) => storeSecret(db, id, me.tenant.id, input.password));
  return me.db((db) => getMailbox(db, id));
}
