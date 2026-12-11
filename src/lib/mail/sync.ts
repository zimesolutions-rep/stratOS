import type { Db } from "@/lib/db";
import { asService } from "@/lib/db";
import { loadServiceMailbox, markMailboxError, storeSecret } from "@/lib/mail/mailboxes";
import { microsoftAccessToken, microsoftInbox } from "@/lib/mail/providers/microsoft";
import { imapInbox } from "@/lib/mail/providers/smtp";
import { ReauthError, type InboundMail, type SmtpConfig } from "@/lib/mail/types";

/**
 * Reply and bounce sync (service path). Reads each connected inbox since its cursor and hands every message to
 * stratos.record_inbound_email(), which logs the reply on the timeline, stops that person's cadences
 * (STOPPED_REPLIED) and unsubscribes opt-out wording everywhere in the workspace. Bounce reports are matched to the
 * email they bounce (our X-StratOS-Id header or Message-ID) and recorded as bounces, which suppress hard failures.
 * Out-of-office and other automatic replies are skipped so they don't stop cadences.
 */

export type SyncResult = { mailboxes: number; replies: number; bounces: number; ignored: number; errors: number };

const BOUNCE_FROM = /^(mailer-daemon|postmaster|microsoftexchange[0-9a-f]*|mail-daemon)@/i;
const BOUNCE_SUBJECT = /(undeliver|delivery status notification|delivery has failed|failure notice|returned mail|mail delivery failed|could not be delivered)/i;
const AUTO_REPLY = /(^|\n)auto-submitted:\s*auto-(replied|generated)|(^|\n)x-autoreply:|(^|\n)x-autorespond:|(^|\n)precedence:\s*(auto_reply|bulk|junk)/i;
const AUTO_SUBJECT = /^(automatic reply|auto(matic)?[- ]?reply|out of (the )?office|autoreply|abwesenheit)/i;

export function isBounce(m: InboundMail) {
  return BOUNCE_FROM.test(m.from) || (BOUNCE_SUBJECT.test(m.subject ?? "") && /(5\.\d\.\d|4\.\d\.\d|diagnostic-code|final-recipient)/i.test(m.fullText));
}

export function isAutoReply(m: InboundMail) {
  return AUTO_SUBJECT.test((m.subject ?? "").trim()) || AUTO_REPLY.test(m.fullText.slice(0, 20_000));
}

/** "hard" for permanent (5.x.x) failures, "soft" for temporary (4.x.x) ones. */
export function bounceType(text: string): "hard" | "soft" {
  const status = text.match(/\b([245])\.\d{1,3}\.\d{1,3}\b/g)?.find((s) => !s.startsWith("2"));
  return status?.startsWith("4") ? "soft" : "hard";
}

async function bouncedMessage(db: Db, tenantId: string, m: InboundMail): Promise<string | null> {
  const ours = m.fullText.match(/X-StratOS-Id:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)?.[1];
  if (ours) return ours;
  const ids = [...new Set(m.fullText.match(/<[^<>\s]+@[^<>\s]+>/g) ?? [])].slice(0, 50);
  if (!ids.length) return null;
  return (await db.query<{ id: string }>(
    `select id from stratos.email_messages where tenant_id = $1 and direction = 'outbound' and message_id_header = any ($2)
      order by sent_at desc nulls last limit 1`, [tenantId, ids])).rows[0]?.id ?? null;
}

/** One received message: bounce, automatic reply (ignored) or a reply. Exported for tests. */
export async function handleInbound(mailboxId: string, tenantId: string, own: string, m: InboundMail, out: SyncResult) {
  if (!m.from || m.from === own) { out.ignored++; return; }
  if (isBounce(m)) {
    const hit = await asService(async (db) => {
      const id = await bouncedMessage(db, tenantId, m);
      if (!id) return false;
      const diag = m.fullText.match(/diagnostic-code:\s*([^\n]+)/i)?.[1] ?? m.subject ?? "Bounced";
      await db.query("select stratos.record_email_event($1, 'bounce', null, null, null, false, $2, $3)",
        [id, bounceType(m.fullText), diag.slice(0, 500)]);
      return true;
    });
    if (hit) out.bounces++; else out.ignored++;
    return;
  }
  if (isAutoReply(m)) { out.ignored++; return; }
  const id = await asService(async (db) => (await db.query<{ id: string | null }>(
    "select stratos.record_inbound_email($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) as id",
    [mailboxId, m.from, m.subject, m.text.slice(0, 50_000), m.messageId, m.inReplyTo, m.references.slice(0, 50),
     m.threadRef, m.receivedAt, m.providerMessageId])).rows[0]?.id);
  if (id) out.replies++; else out.ignored++;
}

export async function syncMailbox(mailboxId: string, out: SyncResult) {
  const box = await asService((db) => loadServiceMailbox(db, mailboxId));
  if (!box || box.status !== "active" || !box.secret) return;
  try {
    let mails: InboundMail[] = [];
    let cursor: string;
    if (box.provider === "microsoft") {
      const t = await microsoftAccessToken(box.secret);
      if (t.refresh && t.refresh !== box.secret) await asService((db) => storeSecret(db, box.id, box.tenant_id, t.refresh!));
      ({ mails, cursor } = await microsoftInbox(t.access, box.sync_cursor ?? box.created_at));
    } else if (box.provider === "smtp" && (box.config as SmtpConfig).imap_host) {
      const since = new Date(new Date(box.created_at).getTime() - 86_400_000);
      ({ mails, cursor } = await imapInbox(box.config as unknown as SmtpConfig, box.secret, box.sync_cursor, since));
    } else {
      return;
    }
    for (const m of mails) await handleInbound(box.id, box.tenant_id, box.from_address.toLowerCase(), m, out);
    await asService((db) => db.query(
      "update stratos.mailboxes set sync_cursor = $2, last_synced_at = now(), last_error = null where id = $1", [box.id, cursor]));
    out.mailboxes++;
  } catch (err) {
    out.errors++;
    console.error("[mail] sync failed", box.id, (err as Error).message);
    await asService((db) => markMailboxError(db, box.id, `Reply sync: ${(err as Error).message}`, err instanceof ReauthError));
  }
}

export async function runReplySync(deadline: number): Promise<SyncResult> {
  const out: SyncResult = { mailboxes: 0, replies: 0, bounces: 0, ignored: 0, errors: 0 };
  const boxes = await asService(async (db) => (await db.query<{ id: string }>(
    `select id from stratos.mailboxes
      where status = 'active' and secret_ciphertext is not null
        and (provider = 'microsoft' or (provider = 'smtp' and coalesce(config ->> 'imap_host', '') <> ''))
      order by last_synced_at nulls first limit 50`)).rows);
  for (const b of boxes) {
    if (Date.now() >= deadline) break;
    await syncMailbox(b.id, out);
  }
  return out;
}
