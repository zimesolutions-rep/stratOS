/** Shared shapes for the native email engine (mailbox connect, send queue, reply sync). */

export type MailProvider = "smtp" | "gmail" | "microsoft";
export type MailboxStatus = "active" | "needs_reauth" | "disabled";

/** What signed-in users may read about a mailbox (column grants): never the secret. */
export type Mailbox = {
  id: string;
  user_id: string | null;
  provider: MailProvider;
  from_address: string;
  display_name: string | null;
  config: Record<string, unknown>;
  status: MailboxStatus;
  daily_send_limit: number;
  sent_today: number;
  sent_today_date: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  created_at: string;
};

/** Non-secret SMTP / IMAP settings kept in mailboxes.config. */
export type SmtpConfig = {
  smtp_host: string;
  smtp_port: number;
  smtp_secure: boolean;   // true = TLS from the start (465); false = STARTTLS (587)
  username: string;
  imap_host?: string | null;
  imap_port?: number | null;
  imap_secure?: boolean | null;
};

/** One received message, as each provider's sync hands it to stratos.record_inbound_email(). */
export type InboundMail = {
  from: string;
  subject: string | null;
  text: string;            // the reply's own text, quoted history removed
  fullText: string;        // everything, for bounce parsing
  messageId: string;
  inReplyTo: string | null;
  references: string[];
  threadRef: string | null;
  receivedAt: string;
  providerMessageId: string | null;
};

/** The provider refused the stored credentials: the mailbox needs to be connected again. */
export class ReauthError extends Error {}
