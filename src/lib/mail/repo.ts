import { ApiError } from "@/lib/api";
import type { Db } from "@/lib/db";
import type { CampaignInput, EmailInput } from "@/lib/mail/schema";
import { htmlToText, textToHtml } from "@/lib/mail/text";

/** Signed-in SQL for email, campaigns, enrolment, suppressions and automations. RLS scopes every statement. */

const JSON_COLS = new Set(["segment", "trigger_config", "actions"]);

function setClause(patch: Record<string, unknown>, allowed: readonly string[], start = 2) {
  const cols = Object.keys(patch).filter((k) => allowed.includes(k));
  return {
    sql: cols.map((c, i) => `${c} = $${start + i}`).join(", "),
    values: cols.map((c) => (JSON_COLS.has(c) ? JSON.stringify(patch[c]) : patch[c])),
  };
}

// ---------------------------------------------------------------------------
// 1-to-1 email
// ---------------------------------------------------------------------------

export type EmailMessage = {
  id: string; mailbox_id: string | null; direction: "outbound" | "inbound"; kind: string;
  lead_id: string | null; contact_id: string | null; account_id: string | null; opportunity_id: string | null;
  campaign_id: string | null; from_address: string | null; to_addresses: string[]; cc_addresses: string[];
  subject: string | null; status: string; error: string | null; scheduled_at: string; sent_at: string | null;
  first_opened_at: string | null; open_count: number; first_clicked_at: string | null; click_count: number;
  replied_at: string | null; unsubscribed_at: string | null; bounce_type: string | null; created_at: string;
};

const EMAIL_COLS = `id, mailbox_id, direction, kind, lead_id, contact_id, account_id, opportunity_id, campaign_id,
  from_address, to_addresses, cc_addresses, subject, status, error, scheduled_at, sent_at, first_opened_at, open_count,
  first_clicked_at, click_count, replied_at, unsubscribed_at, bounce_type, created_at`;

export async function queueEmail(db: Db, e: EmailInput): Promise<string> {
  const html = e.body_html?.trim() ? e.body_html : textToHtml(e.body_text ?? "");
  const text = e.body_text?.trim() ? e.body_text : htmlToText(html);
  return (await db.query<{ id: string }>(
    `select stratos.queue_email($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, '{}', coalesce($11::timestamptz, now())) as id`,
    [e.mailbox_id, e.to, e.subject, html, text, e.lead_id ?? null, e.contact_id ?? null, e.account_id ?? null,
     e.opportunity_id ?? null, e.cc, e.scheduled_at])).rows[0].id;
}

export async function listEmails(db: Db, f: { leadId?: string; contactId?: string; accountId?: string; opportunityId?: string;
  campaignId?: string; limit?: number }): Promise<EmailMessage[]> {
  return (await db.query<EmailMessage>(
    `select ${EMAIL_COLS} from stratos.email_messages
      where ($1::uuid is null or lead_id = $1) and ($2::uuid is null or contact_id = $2)
        and ($3::uuid is null or account_id = $3) and ($4::uuid is null or opportunity_id = $4)
        and ($5::uuid is null or campaign_id = $5)
      order by coalesce(sent_at, scheduled_at) desc limit $6`,
    [f.leadId ?? null, f.contactId ?? null, f.accountId ?? null, f.opportunityId ?? null, f.campaignId ?? null,
     Math.min(f.limit ?? 50, 200)])).rows;
}

export async function getEmail(db: Db, id: string) {
  return (await db.query<EmailMessage & { body_html: string | null; body_text: string | null }>(
    `select ${EMAIL_COLS}, body_html, body_text from stratos.email_messages where id = $1`, [id])).rows[0] ?? null;
}

/** Only a still-queued email can be cancelled (RLS: writers, status 'queued'). */
export async function cancelEmail(db: Db, id: string): Promise<boolean> {
  return ((await db.query("update stratos.email_messages set status = 'cancelled' where id = $1 and status = 'queued'", [id])).rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Campaigns
// ---------------------------------------------------------------------------

const CAMPAIGN_WRITABLE = ["name", "description", "audience", "segment", "mailbox_id", "from_name", "reply_to", "subject",
  "preheader", "body_html", "body_text", "budget", "currency", "attribution_window_days", "owner_id"] as const;

export type Campaign = {
  id: string; name: string; description: string | null; status: string; audience: string; segment: Record<string, unknown>;
  mailbox_id: string | null; from_name: string | null; reply_to: string | null; subject: string | null;
  preheader: string | null; body_html: string | null; body_text: string | null; budget: number; currency: string;
  attribution_window_days: number; scheduled_at: string | null; started_at: string | null; completed_at: string | null;
  owner_id: string | null; created_at: string; updated_at: string;
};

export type CampaignMetrics = {
  recipients: number; skipped: number; sent: number; bounced: number; delivered: number; opened: number; clicked: number;
  replied: number; unsubscribed: number; delivery_rate: number | null; open_rate: number | null;
  click_through_rate: number | null; click_to_open_rate: number | null; unsubscribe_rate: number | null;
  attributed_opportunities: number; attributed_pipeline: number; attributed_won_revenue: number; roi_percent: number | null;
};

const METRIC_COLS = `m.recipients, m.skipped, m.sent, m.bounced, m.delivered, m.opened, m.clicked, m.replied, m.unsubscribed,
  m.delivery_rate, m.open_rate, m.click_through_rate, m.click_to_open_rate, m.unsubscribe_rate, m.attributed_opportunities,
  m.attributed_pipeline, m.attributed_won_revenue, m.roi_percent`;

export async function listCampaigns(db: Db, opts: { status?: string; limit?: number } = {}) {
  return (await db.query<Campaign & CampaignMetrics>(
    `select c.*, ${METRIC_COLS}, (select count(*) from stratos.campaign_recipients r where r.campaign_id = c.id and r.status = 'pending') as pending
       from stratos.campaigns c join stratos.campaign_metrics m on m.campaign_id = c.id
      where ($1::text is null or c.status = $1)
      order by c.created_at desc limit $2`, [opts.status ?? null, Math.min(opts.limit ?? 100, 500)])).rows;
}

export async function getCampaign(db: Db, id: string) {
  return (await db.query<Campaign & CampaignMetrics & { pending: number }>(
    `select c.*, ${METRIC_COLS}, (select count(*) from stratos.campaign_recipients r where r.campaign_id = c.id and r.status = 'pending') as pending
       from stratos.campaigns c join stratos.campaign_metrics m on m.campaign_id = c.id where c.id = $1`, [id])).rows[0] ?? null;
}

export async function createCampaign(db: Db, input: CampaignInput, userId: string): Promise<string> {
  const v = { owner_id: userId, ...input } as Record<string, unknown>;
  const cols = CAMPAIGN_WRITABLE.filter((c) => v[c] !== undefined);
  return (await db.query<{ id: string }>(
    `insert into stratos.campaigns (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
    cols.map((c) => (JSON_COLS.has(c) ? JSON.stringify(v[c]) : v[c])))).rows[0].id;
}

/** Content and audience can change only before sending starts. */
export async function updateCampaign(db: Db, id: string, patch: CampaignInput): Promise<boolean> {
  const status = (await db.query<{ status: string }>("select status from stratos.campaigns where id = $1", [id])).rows[0]?.status;
  if (!status) return false;
  const contentKeys = Object.keys(patch).filter((k) => !["name", "description", "budget", "currency", "owner_id"].includes(k));
  if (contentKeys.length && !["draft", "scheduled"].includes(status)) {
    throw new ApiError(409, "campaign_started", "This campaign has started; only its name, notes and budget can change");
  }
  const { sql, values } = setClause(patch as Record<string, unknown>, CAMPAIGN_WRITABLE);
  if (!sql) return true;
  return ((await db.query(`update stratos.campaigns set ${sql} where id = $1`, [id, ...values])).rowCount ?? 0) > 0;
}

export async function deleteCampaign(db: Db, id: string): Promise<boolean> {
  return ((await db.query("delete from stratos.campaigns where id = $1", [id])).rowCount ?? 0) > 0;
}

export async function buildAudience(db: Db, id: string): Promise<{ added: number; pending: number; skipped: number }> {
  const added = (await db.query<{ n: number }>("select stratos.build_campaign_audience($1) as n", [id])).rows[0].n;
  const c = (await db.query<{ pending: number; skipped: number }>(
    `select count(*) filter (where status = 'pending') as pending, count(*) filter (where status = 'skipped') as skipped
       from stratos.campaign_recipients where campaign_id = $1`, [id])).rows[0];
  return { added, ...c };
}

/**
 * Status changes a person may make: draft <-> scheduled (launch; scheduled_at defaults to now and the send job
 * starts it), pause and resume while sending, cancel before or while paused. Scheduling checks the campaign is
 * ready: mailbox, subject, content and at least one recipient.
 */
export async function setCampaignStatus(db: Db, id: string, status: string, scheduledAt: string | null) {
  const c = await getCampaign(db, id);
  if (!c) return null;
  if (status === "scheduled") {
    const missing = [!c.mailbox_id && "a mailbox", !c.subject?.trim() && "a subject",
      !(c.body_html?.trim() || c.body_text?.trim()) && "a message", Number(c.pending) === 0 && "recipients (build the audience)"]
      .filter(Boolean);
    if (missing.length) throw new ApiError(422, "not_ready", `Add ${missing.join(", ")} before launching`);
    const box = (await db.query<{ status: string }>("select status from stratos.mailboxes where id = $1", [c.mailbox_id])).rows[0];
    if (box?.status !== "active") throw new ApiError(422, "not_ready", "The campaign's mailbox needs to be reconnected");
  }
  await db.query(
    `update stratos.campaigns set status = $2,
       scheduled_at = case when $2 = 'scheduled' then coalesce($3::timestamptz, now()) else scheduled_at end
     where id = $1`, [id, status, scheduledAt]);
  return getCampaign(db, id);
}

export async function listRecipients(db: Db, id: string, opts: { status?: string; limit?: number; offset?: number } = {}) {
  return (await db.query(
    `select id, lead_id, contact_id, email, status, skip_reason, email_message_id, sent_at, opened_at, clicked_at, replied_at,
            unsubscribed_at, bounced_at
       from stratos.campaign_recipients where campaign_id = $1 and ($2::text is null or status = $2)
      order by email limit $3 offset $4`,
    [id, opts.status ?? null, Math.min(opts.limit ?? 100, 1000), opts.offset ?? 0])).rows;
}

// ---------------------------------------------------------------------------
// Cadences and enrolment
// ---------------------------------------------------------------------------

export async function listCadences(db: Db) {
  return (await db.query(
    `select c.id, c.key, c.name, c.description, c.active,
            coalesce(jsonb_agg(jsonb_build_object('position', s.position, 'channel', s.channel, 'delay_minutes', s.delay_minutes,
              'subject', s.subject, 'body', s.body, 'send_window_start', s.send_window_start, 'send_window_end', s.send_window_end)
              order by s.position) filter (where s.id is not null), '[]') as steps
       from stratos.cadences c left join stratos.cadence_steps s on s.cadence_id = c.id
      group by c.id order by c.name`)).rows;
}

export async function enrol(db: Db, v: { cadence_id: string; lead_id?: string | null; contact_id?: string | null; mailbox_id?: string | null }) {
  const r = await db.query<{ id: string }>(
    v.contact_id
      ? `insert into stratos.lead_cadence_state (contact_id, cadence_id, mailbox_id) values ($1, $2, $3)
           on conflict (contact_id, cadence_id) do nothing returning id`
      : `insert into stratos.lead_cadence_state (lead_id, cadence_id) values ($1, $2)
           on conflict (lead_id, cadence_id) do nothing returning id`,
    v.contact_id ? [v.contact_id, v.cadence_id, v.mailbox_id ?? null] : [v.lead_id, v.cadence_id]);
  if (!r.rows[0]) throw new ApiError(409, "already_enrolled", "Already enrolled in this cadence");
  if (v.lead_id && v.mailbox_id) await db.query("update stratos.lead_cadence_state set mailbox_id = $2 where id = $1", [r.rows[0].id, v.mailbox_id]);
  return getEnrolment(db, r.rows[0].id);
}

export async function getEnrolment(db: Db, id: string) {
  return (await db.query(
    `select s.id, s.cadence_id, c.name as cadence_name, s.lead_id, s.contact_id, s.mailbox_id, s.next_step, s.next_run_at,
            s.cadence_active, s.cadence_status, s.stop_reason, s.stopped_at, s.completed_at, s.created_at
       from stratos.lead_cadence_state s join stratos.cadences c on c.id = s.cadence_id where s.id = $1`, [id])).rows[0] ?? null;
}

export async function listEnrolments(db: Db, f: { leadId?: string; contactId?: string; accountId?: string }) {
  return (await db.query(
    `select s.id, s.cadence_id, c.name as cadence_name, s.lead_id, s.contact_id, ct.full_name as contact_name, s.mailbox_id,
            s.next_step, s.next_run_at, s.cadence_active, s.cadence_status, s.stop_reason, s.stopped_at, s.completed_at
       from stratos.lead_cadence_state s join stratos.cadences c on c.id = s.cadence_id
       left join stratos.contacts ct on ct.id = s.contact_id
      where ($1::uuid is null or s.lead_id = $1) and ($2::uuid is null or s.contact_id = $2)
        and ($3::uuid is null or ct.account_id = $3)
      order by s.created_at desc limit 200`, [f.leadId ?? null, f.contactId ?? null, f.accountId ?? null])).rows;
}

// ---------------------------------------------------------------------------
// Suppressions (stored hashed; an address can be checked, not listed)
// ---------------------------------------------------------------------------

export async function addSuppression(db: Db, email: string) {
  await db.query(
    `insert into stratos.email_suppressions (email_hash, reason) values (stratos.email_hash($1), 'manual')
     on conflict do nothing`, [email]);
}

export async function suppressionStatus(db: Db, email: string) {
  return (await db.query<{ reason: string; created_at: string }>(
    "select reason, created_at from stratos.email_suppressions where email_hash = stratos.email_hash($1)", [email])).rows[0] ?? null;
}

export async function suppressionCounts(db: Db) {
  return (await db.query<{ reason: string; n: number }>(
    "select reason, count(*) as n from stratos.email_suppressions group by reason order by reason")).rows;
}

// ---------------------------------------------------------------------------
// Automations
// ---------------------------------------------------------------------------

const AUTOMATION_WRITABLE = ["name", "description", "active", "trigger_type", "trigger_config", "actions"] as const;

export async function listAutomations(db: Db) {
  return (await db.query(
    `select id, name, description, active, trigger_type, trigger_config, actions, last_run_at, run_count, created_at, updated_at
       from stratos.automations order by created_at`)).rows;
}

export async function getAutomation(db: Db, id: string) {
  return (await db.query(
    `select id, name, description, active, trigger_type, trigger_config, actions, last_run_at, run_count, created_at, updated_at
       from stratos.automations where id = $1`, [id])).rows[0] ?? null;
}

export async function createAutomation(db: Db, input: Record<string, unknown>): Promise<string> {
  const cols = AUTOMATION_WRITABLE.filter((c) => input[c] !== undefined);
  return (await db.query<{ id: string }>(
    `insert into stratos.automations (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
    cols.map((c) => (JSON_COLS.has(c) ? JSON.stringify(input[c]) : input[c])))).rows[0].id;
}

export async function updateAutomation(db: Db, id: string, patch: Record<string, unknown>): Promise<boolean> {
  const { sql, values } = setClause(patch, AUTOMATION_WRITABLE);
  if (!sql) return (await db.query("select 1 from stratos.automations where id = $1", [id])).rowCount! > 0;
  return ((await db.query(`update stratos.automations set ${sql} where id = $1`, [id, ...values])).rowCount ?? 0) > 0;
}

export async function deleteAutomation(db: Db, id: string) {
  return ((await db.query("delete from stratos.automations where id = $1", [id])).rowCount ?? 0) > 0;
}

export async function automationRuns(db: Db, id: string, limit = 50) {
  return (await db.query(
    `select r.id, r.event_id, e.type as event_type, e.entity, e.entity_id, r.status, r.result, r.error, r.ran_at
       from stratos.automation_runs r left join stratos.automation_events e on e.id = r.event_id
      where r.automation_id = $1 order by r.ran_at desc limit $2`, [id, Math.min(limit, 200)])).rows;
}
