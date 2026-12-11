import type { Db } from "@/lib/db";
import { asService } from "@/lib/db";
import { loadServiceMailbox, markMailboxError, storeSecret, type ServiceMailbox } from "@/lib/mail/mailboxes";
import { microsoftAccessToken, microsoftSend } from "@/lib/mail/providers/microsoft";
import { smtpSend } from "@/lib/mail/providers/smtp";
import { firstName, render } from "@/lib/mail/render";
import { ReauthError, type SmtpConfig } from "@/lib/mail/types";

/**
 * The send queue (service path). Starts due campaigns, then leases queued emails (stratos.claim_queued_emails, which
 * respects each mailbox's daily limit), re-checks the suppression list, renders tracking, sends through the
 * mailbox's own provider and records the result. Safe to run concurrently: rows are leased, and a send that
 * crashed mid-way is retried after its lease expires (at most 3 attempts).
 */

type QueuedMessage = {
  id: string; tenant_id: string; mailbox_id: string; kind: "one_to_one" | "campaign" | "cadence" | "reply";
  to_addresses: string[]; cc_addresses: string[]; subject: string | null; body_html: string | null; body_text: string | null;
  track_opens: boolean; in_reply_to: string | null; references_headers: string[];
  campaign_id: string | null; campaign_status: string | null; from_name: string | null; reply_to: string | null;
  preheader: string | null; full_name: string | null; company: string | null; email: string | null; rep_name: string | null;
  suppressed: string | null;
};

export type SendResult = { campaigns_started: number; sent: number; failed: number; skipped: number; campaigns_finished: number };

async function loadMessage(db: Db, id: string): Promise<QueuedMessage | null> {
  return (await db.query<QueuedMessage>(
    `select m.id, m.tenant_id, m.mailbox_id, m.kind, m.to_addresses, m.cc_addresses, m.subject, m.body_html, m.body_text,
            m.track_opens, m.in_reply_to, m.references_headers, m.campaign_id, c.status as campaign_status,
            c.from_name, c.reply_to, c.preheader,
            coalesce(ct.full_name, l.full_name) as full_name, coalesce(a.name, l.company) as company,
            coalesce(ct.email, l.email, m.to_addresses[1]) as email,
            coalesce(tm.display_name, u.name) as rep_name,
            (select string_agg(r, ', ') from unnest(m.to_addresses || m.cc_addresses) r
              where stratos.is_suppressed(m.tenant_id, r) is not null) as suppressed
       from stratos.email_messages m
       left join stratos.campaigns c on c.id = m.campaign_id
       left join stratos.contacts ct on ct.id = m.contact_id
       left join stratos.accounts a on a.id = coalesce(m.account_id, ct.account_id)
       left join stratos.leads l on l.id = m.lead_id
       left join stratos.tenant_members tm on tm.tenant_id = m.tenant_id
            and tm.user_id = coalesce(m.created_by, c.owner_id, ct.owner_id, l.owner_id)
       left join public."user" u on u.id = tm.user_id
      where m.id = $1`, [id])).rows[0] ?? null;
}

/** Puts a leased message back without counting the attempt (campaign paused, daily limit reached). */
const release = (db: Db, id: string, minutes: number) => db.query(
  `update stratos.email_messages set status = 'queued', locked_until = null, attempts = greatest(attempts - 1, 0),
     scheduled_at = now() + make_interval(mins => $2) where id = $1 and status = 'sending'`, [id, minutes]);

type Session = { mailbox: ServiceMailbox; access?: string; left: number };

async function openSession(id: string, cache: Map<string, Session | null>): Promise<Session | null> {
  if (cache.has(id)) return cache.get(id)!;
  const mailbox = await asService((db) => loadServiceMailbox(db, id));
  let s: Session | null = null;
  if (mailbox && mailbox.status === "active" && mailbox.secret) {
    s = { mailbox, left: mailbox.daily_send_limit - (mailbox.sent_today_date === today() ? mailbox.sent_today : 0) };
    if (mailbox.provider === "microsoft") {
      try {
        const t = await microsoftAccessToken(mailbox.secret);
        s.access = t.access;
        if (t.refresh && t.refresh !== mailbox.secret) await asService((db) => storeSecret(db, id, mailbox.tenant_id, t.refresh!));
      } catch (err) {
        await asService((db) => markMailboxError(db, id, (err as Error).message, err instanceof ReauthError));
        s = null;
      }
    }
  }
  cache.set(id, s);
  return s;
}

const today = () => new Date().toISOString().slice(0, 10);

async function deliver(s: Session, m: QueuedMessage) {
  const r = await render({
    id: m.id, kind: m.kind, fromAddress: s.mailbox.from_address,
    fromName: m.from_name || s.mailbox.display_name, replyTo: m.reply_to,
    to: m.to_addresses, cc: m.cc_addresses, subject: m.subject, preheader: m.preheader,
    html: m.body_html, text: m.body_text, trackOpens: m.track_opens,
    inReplyTo: m.in_reply_to, references: m.references_headers,
    vars: {
      first_name: firstName(m.full_name), last_name: m.full_name?.trim().split(/\s+/).slice(1).join(" ") || null,
      full_name: m.full_name, company: m.company, email: m.email, rep_name: m.rep_name,
    },
  });
  // The click endpoint only redirects to these, so store them before the email can be opened.
  await asService((db) => db.query("update stratos.email_messages set tracked_links = $2 where id = $1", [m.id, r.trackedLinks]));

  let header = r.messageIdHeader;
  let providerId: string | null = null;
  let threadRef: string | null = null;
  switch (s.mailbox.provider) {
    case "microsoft": {
      const out = await microsoftSend(s.access!, r.mime);
      header = out.messageIdHeader || header; providerId = out.providerMessageId; threadRef = out.threadRef;
      break;
    }
    case "smtp": {
      const out = await smtpSend(s.mailbox.config as unknown as SmtpConfig, s.mailbox.secret!,
        { from: s.mailbox.from_address, to: [...m.to_addresses, ...m.cc_addresses] }, r.mime);
      providerId = out.providerMessageId;
      break;
    }
    default:
      throw new Error("Gmail sending isn't available yet. Connect this address with SMTP instead.");
  }
  await asService((db) => db.query("select stratos.mark_email_sent($1, $2, $3, $4)", [m.id, header, providerId, threadRef]));
}

export async function runSendQueue(deadline: number): Promise<SendResult> {
  const out: SendResult = { campaigns_started: 0, sent: 0, failed: 0, skipped: 0, campaigns_finished: 0 };

  await asService(async (db) => {
    // A worker that died mid-send leaves rows in 'sending'; hand them back once the lease is long gone.
    await db.query(`update stratos.email_messages set status = 'queued', locked_until = null
                     where status = 'sending' and locked_until < now() - interval '10 minutes'`);
  });
  const due = await asService(async (db) => (await db.query<{ id: string }>(
    `select id from stratos.campaigns where status = 'scheduled' and coalesce(scheduled_at, now()) <= now()
      order by scheduled_at nulls first limit 20`)).rows);
  for (const c of due) {
    await asService((db) => db.query("select stratos.launch_campaign($1)", [c.id]));
    out.campaigns_started++;
  }

  const sessions = new Map<string, Session | null>();
  while (Date.now() < deadline) {
    const batch = await asService(async (db) => (await db.query<{ message_id: string; mailbox_id: string }>(
      "select message_id, mailbox_id from stratos.claim_queued_emails(20)")).rows);
    if (!batch.length) break;
    for (const { message_id, mailbox_id } of batch) {
      if (Date.now() >= deadline) { await asService((db) => release(db, message_id, 0)); continue; }
      const m = await asService((db) => loadMessage(db, message_id));
      if (!m) continue;
      if (m.campaign_status === "paused") { await asService((db) => release(db, m.id, 15)); continue; }
      if (m.campaign_status === "cancelled" || m.suppressed) {
        await asService(async (db) => {
          await db.query(`update stratos.email_messages set status = 'cancelled', locked_until = null,
                            error = $2 where id = $1`, [m.id, m.suppressed ? "Recipient unsubscribed or bounced" : "Campaign cancelled"]);
          await db.query(`update stratos.campaign_recipients set status = 'skipped', skip_reason = $2
                           where email_message_id = $1 and status in ('pending', 'queued')`,
            [m.id, m.suppressed ? "suppressed" : null]);
        });
        out.skipped++;
        continue;
      }
      const s = await openSession(mailbox_id, sessions);
      if (!s) {
        await asService((db) => db.query("select stratos.mark_email_failed($1, $2)", [m.id, "Mailbox needs to be reconnected"]));
        out.failed++;
        continue;
      }
      if (s.left <= 0) { await asService((db) => release(db, m.id, 60)); continue; }
      try {
        await deliver(s, m);
        s.left--;
        out.sent++;
      } catch (err) {
        const msg = (err as Error).message || "Send failed";
        console.error("[mail] send failed", m.id, msg);
        await asService(async (db) => {
          await db.query("select stratos.mark_email_failed($1, $2)", [m.id, msg]);
          if (err instanceof ReauthError) await markMailboxError(db, mailbox_id, msg, true);
        });
        if (err instanceof ReauthError) sessions.set(mailbox_id, null);
        out.failed++;
      }
    }
  }

  out.campaigns_finished = await asService(async (db) => (await db.query(
    `update stratos.campaigns c set status = 'sent', completed_at = now()
      where c.status = 'sending'
        and not exists (select 1 from stratos.email_messages m where m.campaign_id = c.id and m.status in ('queued', 'sending'))
        and not exists (select 1 from stratos.campaign_recipients r where r.campaign_id = c.id and r.status = 'pending')`)).rowCount ?? 0);
  return out;
}
