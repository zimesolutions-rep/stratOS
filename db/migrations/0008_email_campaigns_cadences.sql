-- Phase 2, part 2: native email. Connected mailboxes (SMTP, Gmail, Microsoft Graph), every email sent or received,
-- open / click / bounce / unsubscribe events from our own tracking endpoints, a tenant-wide suppression list,
-- marketing campaigns with recipients and ROI attribution, and the cadence engine extended to account contacts
-- with reply- and unsubscribe-aware auto-stop.
--
-- No per-contact email platform: the app sends through the tenant's own mailbox and serves
--   GET /api/v1/track/open/[message_id]          1x1 pixel      -> stratos.record_email_event(id, 'open')
--   GET /api/v1/track/click/[message_id]?url=... redirect       -> stratos.record_email_event(id, 'click', url)
--   GET|POST /api/v1/track/unsubscribe/[message_id] one-click   -> stratos.record_email_event(id, 'unsubscribe')
-- [message_id] is the email_messages.id of that one recipient's copy, so the same endpoints track campaign, cadence
-- and 1-to-1 email. Clicks only redirect to URLs stored in the message's tracked_links (no open redirect).

-- ---------------------------------------------------------------------------
-- Mailboxes
-- ---------------------------------------------------------------------------

create table stratos.mailboxes (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references stratos.tenants (id) on delete cascade,
  user_id text references public."user" (id) on delete cascade, -- null = shared workspace mailbox
  provider text not null check (provider in ('smtp', 'gmail', 'microsoft')),
  from_address text not null check (from_address ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  display_name text,
  -- Non-secret settings: SMTP host / port / username / IMAP host, or the OAuth account id and granted scopes.
  config jsonb not null default '{}',
  -- AES-256-GCM (key STRATOS_ENCRYPTION_KEY) of the SMTP password or OAuth refresh token. Written by the service
  -- path only and never readable by stratos_app.
  secret_ciphertext bytea,
  -- Reply detection: Gmail historyId, Graph delta link, or last IMAP UID.
  sync_cursor text,
  status text not null default 'active' check (status in ('active', 'needs_reauth', 'disabled')),
  daily_send_limit int not null default 300 check (daily_send_limit between 1 and 5000),
  sent_today int not null default 0,
  sent_today_date date,
  last_synced_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id)
);
create unique index mailboxes_address_uidx on stratos.mailboxes (tenant_id, lower(from_address));

-- ---------------------------------------------------------------------------
-- Suppression list: one row per opted-out or dead address, kept as a hash so it survives erasure without PII.
-- ---------------------------------------------------------------------------

create function stratos.email_hash(p_email text) returns text
language sql immutable as $$
  select encode(sha256(convert_to(lower(trim(p_email)), 'UTF8')), 'hex')
$$;

create table stratos.email_suppressions (
  tenant_id uuid not null references stratos.tenants (id) on delete cascade,
  email_hash text not null check (email_hash ~ '^[0-9a-f]{64}$'),
  reason text not null check (reason in ('unsubscribed', 'bounced', 'complained', 'manual')),
  source_message_id uuid,
  created_by text,
  created_at timestamptz not null default now(),
  primary key (tenant_id, email_hash)
);

create function stratos.is_suppressed(p_tenant uuid, p_email text) returns text
language sql stable security definer set search_path = '' as $$
  select reason from stratos.email_suppressions where tenant_id = p_tenant and email_hash = stratos.email_hash(p_email)
$$;

-- ---------------------------------------------------------------------------
-- Campaigns and recipients
-- ---------------------------------------------------------------------------

create table stratos.campaigns (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references stratos.tenants (id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  description text,
  status text not null default 'draft' check (status in ('draft', 'scheduled', 'sending', 'paused', 'sent', 'cancelled')),
  audience text not null default 'leads' check (audience in ('leads', 'contacts', 'mixed')),
  -- Segment filters, applied by stratos.build_campaign_audience():
  -- {"leads": {"sources": [...], "stage_keys": [...], "statuses": ["active"], "min_score": 40, "owner_ids": [...]},
  --  "contacts": {"account_ids": [...], "lifecycle_stages": [...], "industries": [...]},
  --  "allow_unknown_consent": false}
  segment jsonb not null default '{}',
  mailbox_id uuid,
  from_name text,
  reply_to text check (reply_to is null or reply_to ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  subject text,
  preheader text,
  body_html text,
  body_text text,
  budget numeric(14, 2) not null default 0 check (budget >= 0),
  currency text not null default 'INR' check (currency ~ '^[A-Z]{3}$'),
  -- An opportunity created within this many days of a recipient's click or reply is attributed to the campaign.
  attribution_window_days int not null default 90 check (attribution_window_days between 1 and 365),
  scheduled_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  owner_id text references public."user" (id) on delete set null,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id),
  foreign key (mailbox_id, tenant_id) references stratos.mailboxes (id, tenant_id) on delete set null (mailbox_id)
);
create index campaigns_tenant_status_idx on stratos.campaigns (tenant_id, status);

create table stratos.campaign_recipients (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  campaign_id uuid not null,
  lead_id uuid,
  contact_id uuid,
  email text not null,
  status text not null default 'pending'
    check (status in ('pending', 'skipped', 'queued', 'sent', 'bounced', 'failed', 'unsubscribed')),
  skip_reason text check (skip_reason in ('no_consent', 'suppressed', 'unsubscribed', 'duplicate')),
  email_message_id uuid,
  sent_at timestamptz,
  opened_at timestamptz,
  clicked_at timestamptz,
  replied_at timestamptz,
  unsubscribed_at timestamptz,
  bounced_at timestamptz,
  created_at timestamptz not null default now(),
  unique (id, tenant_id),
  foreign key (campaign_id, tenant_id) references stratos.campaigns (id, tenant_id) on delete cascade,
  foreign key (lead_id, tenant_id) references stratos.leads (id, tenant_id) on delete cascade,
  foreign key (contact_id, tenant_id) references stratos.contacts (id, tenant_id) on delete cascade,
  check (num_nonnulls(lead_id, contact_id) = 1)
);
create unique index campaign_recipients_email_uidx on stratos.campaign_recipients (campaign_id, lower(email));
create index campaign_recipients_lead_idx on stratos.campaign_recipients (lead_id) where lead_id is not null;
create index campaign_recipients_contact_idx on stratos.campaign_recipients (contact_id) where contact_id is not null;
create index campaign_recipients_pending_idx on stratos.campaign_recipients (campaign_id) where status = 'pending';

-- ---------------------------------------------------------------------------
-- Email messages and tracking events
-- ---------------------------------------------------------------------------

create table stratos.email_messages (
  id uuid primary key default gen_random_uuid(),   -- also the tracking id in pixel / click / unsubscribe URLs
  tenant_id uuid not null references stratos.tenants (id) on delete cascade,
  mailbox_id uuid,
  direction text not null check (direction in ('outbound', 'inbound')),
  kind text not null check (kind in ('one_to_one', 'campaign', 'cadence', 'reply')),
  lead_id uuid,
  contact_id uuid,
  account_id uuid,
  opportunity_id uuid,
  campaign_id uuid,
  campaign_recipient_id uuid,
  cadence_state_id uuid,
  cadence_step int,
  interaction_id uuid,
  from_address text,
  to_addresses text[] not null default '{}',
  cc_addresses text[] not null default '{}',
  subject text,
  body_html text,
  body_text text,
  message_id_header text,              -- RFC 5322 Message-ID (ours for outbound; theirs for inbound)
  in_reply_to text,
  references_headers text[] not null default '{}',
  thread_ref text,                     -- Gmail threadId / Graph conversationId
  provider_message_id text,
  tracked_links text[] not null default '{}', -- the only URLs the click endpoint will redirect to
  track_opens boolean not null default true,
  status text not null default 'queued'
    check (status in ('queued', 'sending', 'sent', 'delivered', 'bounced', 'failed', 'received', 'cancelled')),
  bounce_type text check (bounce_type in ('hard', 'soft', 'complaint')),
  error text,
  attempts int not null default 0,
  scheduled_at timestamptz not null default now(),
  locked_until timestamptz,
  sent_at timestamptz,
  delivered_at timestamptz,
  first_opened_at timestamptz,
  open_count int not null default 0,
  first_clicked_at timestamptz,
  click_count int not null default 0,
  replied_at timestamptz,
  unsubscribed_at timestamptz,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id),
  foreign key (mailbox_id, tenant_id) references stratos.mailboxes (id, tenant_id) on delete set null (mailbox_id),
  foreign key (lead_id, tenant_id) references stratos.leads (id, tenant_id) on delete cascade,
  foreign key (contact_id, tenant_id) references stratos.contacts (id, tenant_id) on delete cascade,
  foreign key (account_id, tenant_id) references stratos.accounts (id, tenant_id) on delete set null (account_id),
  foreign key (opportunity_id, tenant_id) references stratos.opportunities (id, tenant_id) on delete set null (opportunity_id),
  foreign key (campaign_id, tenant_id) references stratos.campaigns (id, tenant_id) on delete set null (campaign_id),
  foreign key (campaign_recipient_id, tenant_id) references stratos.campaign_recipients (id, tenant_id) on delete set null (campaign_recipient_id),
  foreign key (cadence_state_id, tenant_id) references stratos.lead_cadence_state (id, tenant_id) on delete set null (cadence_state_id),
  foreign key (interaction_id, tenant_id) references stratos.interactions (id, tenant_id) on delete set null (interaction_id),
  check (direction = 'inbound' or num_nonnulls(lead_id, contact_id, account_id) >= 1)
);
create unique index email_messages_msgid_uidx on stratos.email_messages (tenant_id, message_id_header)
  where message_id_header is not null;
create index email_messages_queue_idx on stratos.email_messages (scheduled_at) where status = 'queued';
create index email_messages_thread_idx on stratos.email_messages (tenant_id, thread_ref) where thread_ref is not null;
create index email_messages_lead_idx on stratos.email_messages (lead_id, created_at desc) where lead_id is not null;
create index email_messages_contact_idx on stratos.email_messages (contact_id, created_at desc) where contact_id is not null;
create index email_messages_account_idx on stratos.email_messages (account_id, created_at desc) where account_id is not null;
create index email_messages_campaign_idx on stratos.email_messages (campaign_id) where campaign_id is not null;
create trigger email_messages_fill_account before insert on stratos.email_messages
  for each row execute function stratos.fill_account_link();

alter table stratos.campaign_recipients
  add foreign key (email_message_id, tenant_id) references stratos.email_messages (id, tenant_id) on delete set null (email_message_id);
alter table stratos.activities
  add foreign key (email_message_id, tenant_id) references stratos.email_messages (id, tenant_id) on delete set null (email_message_id);
alter table stratos.opportunities
  add foreign key (campaign_id, tenant_id) references stratos.campaigns (id, tenant_id) on delete set null (campaign_id);
create index opportunities_campaign_idx on stratos.opportunities (campaign_id) where campaign_id is not null;

create table stratos.email_events (
  id bigint generated always as identity primary key,
  tenant_id uuid not null,
  email_message_id uuid not null,
  campaign_id uuid,
  campaign_recipient_id uuid,
  type text not null check (type in ('delivered', 'open', 'click', 'bounce', 'complaint', 'unsubscribe', 'reply')),
  url text,
  ip_hash text,
  user_agent text,
  -- Apple Mail Privacy Protection and link scanners fetch pixels and links automatically. Kept, but not counted.
  is_bot boolean not null default false,
  occurred_at timestamptz not null default now(),
  foreign key (email_message_id, tenant_id) references stratos.email_messages (id, tenant_id) on delete cascade
);
create index email_events_message_idx on stratos.email_events (email_message_id, occurred_at);
create index email_events_campaign_idx on stratos.email_events (campaign_id, type) where campaign_id is not null;

-- ---------------------------------------------------------------------------
-- Cadences: enrol account contacts too, email steps get a subject, readable status
-- ---------------------------------------------------------------------------

alter table stratos.cadence_steps add column subject text;

alter table stratos.lead_cadence_state
  alter column lead_id drop not null,
  add column contact_id uuid,
  add column mailbox_id uuid,
  add foreign key (contact_id, tenant_id) references stratos.contacts (id, tenant_id) on delete cascade,
  add foreign key (mailbox_id, tenant_id) references stratos.mailboxes (id, tenant_id) on delete set null (mailbox_id),
  add constraint lead_cadence_state_subject_check check (num_nonnulls(lead_id, contact_id) = 1),
  add constraint lead_cadence_state_contact_uniq unique (contact_id, cadence_id),
  -- The spec's cadence_status, derived from the stop reason so the two can never disagree.
  add column cadence_status text generated always as (
    case
      when completed_at is not null then 'COMPLETED'
      when cadence_active then 'ACTIVE'
      when stop_reason = 'lead_responded' then 'STOPPED_REPLIED'
      when stop_reason in ('unsubscribed', 'consent_withdrawn') then 'STOPPED_UNSUBSCRIBED'
      when stop_reason = 'email_bounced' then 'STOPPED_BOUNCED'
      when stop_reason = 'hostile_sentiment' then 'STOPPED_NEGATIVE_SENTIMENT'
      when stop_reason = 'lead_closed' then 'STOPPED_CLOSED'
      when stop_reason in ('ticket_open', 'manual_pause') then 'PAUSED'
      else 'STOPPED'
    end) stored;
create index lead_cadence_contact_idx on stratos.lead_cadence_state (contact_id) where contact_id is not null;

grant insert (contact_id, mailbox_id) on stratos.lead_cadence_state to stratos_app;
grant update (mailbox_id) on stratos.lead_cadence_state to stratos_app;

create function stratos.stop_contact_cadences(p_contact uuid, p_reason stratos.stop_reason, p_ticket uuid default null)
returns int
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  update stratos.lead_cadence_state
  set cadence_active = false, stop_reason = p_reason, stopped_at = now(),
      paused_by_ticket_id = case when p_reason = 'ticket_open' then p_ticket else paused_by_ticket_id end
  where contact_id = p_contact and cadence_active and completed_at is null;
  get diagnostics n = row_count;
  return n;
end $$;

-- The single answer to "may we message this person now?", for leads and contacts. Suppression (unsubscribe,
-- bounce) blocks email steps; lead status and consent block every channel.
create or replace function stratos.cadence_stop_reason(p_state uuid) returns stratos.stop_reason
language plpgsql stable security definer set search_path = '' as $$
declare
  s stratos.lead_cadence_state;
  l stratos.leads;
  c stratos.contacts;
  v_email text;
  v_tenant uuid;
  v_next stratos.step_channel;
  v_supp text;
begin
  select * into s from stratos.lead_cadence_state where id = p_state;
  if not found then return null; end if;
  select st.channel into v_next from stratos.cadence_steps st where st.cadence_id = s.cadence_id and st.position = s.next_step;

  if s.lead_id is not null then
    select * into l from stratos.leads where id = s.lead_id;
    if l.consent_status in ('withdrawn', 'erasure_requested') then return 'consent_withdrawn'; end if;
    if l.status = 'unsubscribed' then return 'unsubscribed'; end if;
    if l.status in ('won', 'lost', 'archived', 'converted') then return 'lead_closed'; end if;
    if exists (select 1 from stratos.tickets t where t.lead_id = l.id and t.status in ('open', 'pending')) then
      return 'ticket_open';
    end if;
    if (select i.sentiment from stratos.interactions i
        where i.lead_id = l.id and i.sentiment is not null and i.occurred_at >= s.active_since
        order by i.occurred_at desc limit 1) = 'negative' then
      return 'hostile_sentiment';
    end if;
    if l.last_inbound_at > s.active_since then return 'lead_responded'; end if;
    v_email := l.email; v_tenant := l.tenant_id;
  else
    select * into c from stratos.contacts where id = s.contact_id;
    if c.consent_status in ('withdrawn', 'erasure_requested') then return 'consent_withdrawn'; end if;
    if c.email_unsubscribed_at is not null and v_next = 'email' then return 'unsubscribed'; end if;
    if c.email_bounced_at is not null and v_next = 'email' then return 'email_bounced'; end if;
    if exists (select 1 from stratos.tickets t where t.contact_id = c.id and t.status in ('open', 'pending')) then
      return 'ticket_open';
    end if;
    if (select i.sentiment from stratos.interactions i
        where i.contact_id = c.id and i.sentiment is not null and i.occurred_at >= s.active_since
        order by i.occurred_at desc limit 1) = 'negative' then
      return 'hostile_sentiment';
    end if;
    if c.last_inbound_at > s.active_since then return 'lead_responded'; end if;
    v_email := c.email; v_tenant := c.tenant_id;
  end if;

  if v_next = 'email' and v_email is not null then
    v_supp := stratos.is_suppressed(v_tenant, v_email);
    if v_supp in ('unsubscribed', 'complained', 'manual') then return 'unsubscribed'; end if;
    if v_supp = 'bounced' then return 'email_bounced'; end if;
  end if;
  return null;
end $$;

-- Worker claim now also returns the contact (return type changed, so drop and recreate).
drop function stratos.claim_due_cadences(int);
create function stratos.claim_due_cadences(p_limit int default 100)
returns table (state_id uuid, tenant_id uuid, lead_id uuid, contact_id uuid, cadence_id uuid, step_position int)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
begin
  if not stratos.is_service() then raise exception 'service only' using errcode = '42501'; end if;
  return query
  with due as (
    select s.id from stratos.lead_cadence_state s
    join stratos.cadences c on c.id = s.cadence_id and c.active
    where s.cadence_active and s.completed_at is null and s.next_run_at <= now()
      and (s.locked_until is null or s.locked_until < now())
    order by s.next_run_at
    limit p_limit
    for update of s skip locked
  )
  update stratos.lead_cadence_state s set locked_until = now() + interval '5 minutes'
  from due where s.id = due.id
  returning s.id, s.tenant_id, s.lead_id, s.contact_id, s.cadence_id, s.next_step;
end $$;

-- 0002's after_interaction, extended to contacts: an inbound reply on any channel stops the person's cadences
-- ("STOPPED_REPLIED"), and negative sentiment stops them too.
create or replace function stratos.after_interaction() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if new.lead_id is not null then
      update stratos.leads set
        last_activity_at = greatest(last_activity_at, new.occurred_at),
        last_inbound_at = case when new.direction = 'inbound' then greatest(coalesce(last_inbound_at, new.occurred_at), new.occurred_at)
                               else last_inbound_at end
      where id = new.lead_id;
    end if;
    if new.contact_id is not null then
      update stratos.contacts set
        last_activity_at = greatest(last_activity_at, new.occurred_at),
        last_inbound_at = case when new.direction = 'inbound' then greatest(coalesce(last_inbound_at, new.occurred_at), new.occurred_at)
                               else last_inbound_at end
      where id = new.contact_id;
    end if;

    if new.direction = 'inbound' and new.channel in ('whatsapp', 'sms', 'chat', 'email') then
      if new.lead_id is not null then
        perform stratos.stop_cadences(new.lead_id, 'lead_responded');
        perform stratos.apply_score(new.lead_id, 'inbound_reply', new.id);
      end if;
      if new.contact_id is not null then
        perform stratos.stop_contact_cadences(new.contact_id, 'lead_responded');
      end if;
    end if;
    if new.lead_id is not null and new.channel = 'call' and new.answered is true then
      perform stratos.apply_score(new.lead_id, 'call_answered', new.id);
    elsif new.lead_id is not null and new.channel = 'call' and new.answered is false and new.direction = 'outbound' then
      perform stratos.apply_score(new.lead_id, 'call_missed', new.id);
    end if;
  end if;

  if new.sentiment is not null and (tg_op = 'INSERT' or old.sentiment is distinct from new.sentiment) then
    if new.lead_id is not null then
      perform stratos.apply_score(new.lead_id, 'sentiment_' || new.sentiment::text, new.id);
    end if;
    if new.sentiment = 'negative' then
      if new.lead_id is not null then perform stratos.stop_cadences(new.lead_id, 'hostile_sentiment'); end if;
      if new.contact_id is not null then perform stratos.stop_contact_cadences(new.contact_id, 'hostile_sentiment'); end if;
    end if;
  end if;
  return null;
end $$;

-- 0002's after_ticket_change, extended to contacts.
create or replace function stratos.after_ticket_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.lead_id is null and new.contact_id is null then return null; end if;

  if new.status in ('open', 'pending') and (tg_op = 'INSERT' or old.status in ('resolved', 'closed')) then
    if new.lead_id is not null then perform stratos.stop_cadences(new.lead_id, 'ticket_open', new.id); end if;
    if new.contact_id is not null then perform stratos.stop_contact_cadences(new.contact_id, 'ticket_open', new.id); end if;
  elsif tg_op = 'UPDATE' and new.status = 'resolved' and old.status in ('open', 'pending') then
    update stratos.lead_cadence_state s
    set cadence_active = true, stop_reason = null, stopped_at = null, paused_by_ticket_id = null,
        active_since = now(), next_run_at = greatest(s.next_run_at, now())
    where ((new.lead_id is not null and s.lead_id = new.lead_id
            and not exists (select 1 from stratos.tickets t where t.lead_id = new.lead_id and t.id <> new.id
                            and t.status in ('open', 'pending')))
        or (new.contact_id is not null and s.contact_id = new.contact_id
            and not exists (select 1 from stratos.tickets t where t.contact_id = new.contact_id and t.id <> new.id
                            and t.status in ('open', 'pending'))))
      and not s.cadence_active and s.completed_at is null and s.stop_reason = 'ticket_open';
    update stratos.lead_cadence_state s
    set cadence_active = false, stop_reason = stratos.cadence_stop_reason(s.id), stopped_at = now()
    where ((new.lead_id is not null and s.lead_id = new.lead_id) or (new.contact_id is not null and s.contact_id = new.contact_id))
      and s.cadence_active and stratos.cadence_stop_reason(s.id) is not null;
  end if;
  return null;
end $$;
drop trigger tickets_after_change on stratos.tickets;
create trigger tickets_after_change after insert or update of status on stratos.tickets
  for each row execute function stratos.after_ticket_change();

-- 0007's after_contact_change, plus: consent withdrawal and email opt-out stop the contact's cadences.
create or replace function stratos.after_contact_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.consent_status in ('withdrawn', 'erasure_requested') and old.consent_status is distinct from new.consent_status then
    perform stratos.stop_contact_cadences(new.id, 'consent_withdrawn');
  elsif new.email_unsubscribed_at is not null and old.email_unsubscribed_at is null then
    perform stratos.stop_contact_cadences(new.id, 'unsubscribed');
  elsif new.email_bounced_at is not null and old.email_bounced_at is null then
    perform stratos.stop_contact_cadences(new.id, 'email_bounced');
  end if;
  if new.consent_status = 'erasure_requested' and old.consent_status is distinct from new.consent_status then
    insert into stratos.erasure_requests (tenant_id, contact_id, subject_hash, requested_by)
    values (new.tenant_id, new.id,
            encode(sha256(convert_to(coalesce(lower(new.email), '') || '|' || coalesce(new.phone, ''), 'UTF8')), 'hex'),
            stratos.current_user_id());
  end if;
  return null;
end $$;

-- ---------------------------------------------------------------------------
-- Global opt-out: one function used by the unsubscribe link, opt-out replies, bounces and complaints.
-- Unsubscribed or complained: active leads with that address become 'unsubscribed' (their cadences stop through
-- the existing lead trigger), contacts get email_unsubscribed_at (cadences stop), pending campaign sends are skipped.
-- Bounced: contacts get email_bounced_at; email steps stop for leads and contacts.
-- ---------------------------------------------------------------------------

create function stratos.suppress_email(p_tenant uuid, p_email text, p_reason text, p_message uuid default null)
returns void
language plpgsql security definer set search_path = '' as $$
declare v_hash text := stratos.email_hash(p_email);
begin
  if p_email is null or trim(p_email) = '' then return; end if;
  insert into stratos.email_suppressions (tenant_id, email_hash, reason, source_message_id, created_by)
  values (p_tenant, v_hash, p_reason, p_message, stratos.current_user_id())
  on conflict (tenant_id, email_hash) do update
    set reason = case when stratos.email_suppressions.reason = 'bounced' then excluded.reason
                      else stratos.email_suppressions.reason end;

  if p_reason in ('unsubscribed', 'complained', 'manual') then
    update stratos.leads set status = 'unsubscribed'
    where tenant_id = p_tenant and lower(email) = lower(trim(p_email)) and status = 'active';
    update stratos.contacts set email_unsubscribed_at = now()
    where tenant_id = p_tenant and lower(email) = lower(trim(p_email)) and email_unsubscribed_at is null;
    update stratos.campaign_recipients set status = 'skipped', skip_reason = 'unsubscribed'
    where tenant_id = p_tenant and lower(email) = lower(trim(p_email)) and status = 'pending';
  else
    update stratos.contacts set email_bounced_at = now()
    where tenant_id = p_tenant and lower(email) = lower(trim(p_email)) and email_bounced_at is null;
    update stratos.lead_cadence_state s set cadence_active = false, stop_reason = 'email_bounced', stopped_at = now()
    from stratos.leads l, stratos.cadence_steps st
    where s.lead_id = l.id and l.tenant_id = p_tenant and lower(l.email) = lower(trim(p_email))
      and st.cadence_id = s.cadence_id and st.position = s.next_step and st.channel = 'email'
      and s.cadence_active and s.completed_at is null;
  end if;
end $$;

-- Replies that ask to stop. Only the reply's own text (quoted history stripped by the app) is checked.
create function stratos.is_opt_out_reply(p_body text) returns boolean
language sql immutable as $$
  select coalesce(p_body, '') ~* '^\s*(stop|unsubscribe|remove|opt[ -]?out|stop all)\s*[.!]*\s*$'
      or left(coalesce(p_body, ''), 600) ~* '(unsubscribe me|please unsubscribe|opt me out|remove me from|take me off|stop (emailing|contacting|sending|messaging)|do not (email|contact|message) me|don''t (email|contact|message) me|no more emails)'
$$;

-- ---------------------------------------------------------------------------
-- Tracking (service path: the public endpoints have no session). One function for every event type.
-- Returns, for 'click', the URL to redirect to (null if the URL was not in the email); otherwise null.
-- ---------------------------------------------------------------------------

create function stratos.record_email_event(
  p_message uuid, p_type text, p_url text default null, p_ip_hash text default null, p_user_agent text default null,
  p_is_bot boolean default false, p_bounce_type text default null, p_error text default null
) returns text
language plpgsql security definer set search_path = '' as $$
declare
  m stratos.email_messages;
  v_url text;
  v_email text;
begin
  if not stratos.is_service() then raise exception 'service only' using errcode = '42501'; end if;
  select * into m from stratos.email_messages where id = p_message and direction = 'outbound' for update;
  if not found then return null; end if;

  if p_type = 'click' then
    v_url := case when p_url = any (m.tracked_links) then p_url end;
    if v_url is null then return null; end if;
  end if;

  insert into stratos.email_events (tenant_id, email_message_id, campaign_id, campaign_recipient_id, type, url, ip_hash,
                                    user_agent, is_bot)
  values (m.tenant_id, m.id, m.campaign_id, m.campaign_recipient_id, p_type, v_url, p_ip_hash, left(p_user_agent, 300),
          coalesce(p_is_bot, false));
  if coalesce(p_is_bot, false) then return v_url; end if;

  v_email := m.to_addresses[1];
  if p_type = 'open' then
    update stratos.email_messages set open_count = open_count + 1, first_opened_at = coalesce(first_opened_at, now())
    where id = m.id;
    update stratos.campaign_recipients set opened_at = coalesce(opened_at, now()) where id = m.campaign_recipient_id;
  elsif p_type = 'click' then
    update stratos.email_messages set click_count = click_count + 1, first_clicked_at = coalesce(first_clicked_at, now()),
      first_opened_at = coalesce(first_opened_at, now()) -- a click implies the email was opened
    where id = m.id;
    update stratos.campaign_recipients set clicked_at = coalesce(clicked_at, now()), opened_at = coalesce(opened_at, now())
    where id = m.campaign_recipient_id;
  elsif p_type = 'delivered' then
    update stratos.email_messages set status = 'delivered', delivered_at = coalesce(delivered_at, now())
    where id = m.id and status = 'sent';
  elsif p_type in ('bounce', 'complaint') then
    update stratos.email_messages set status = 'bounced', bounce_type = coalesce(p_bounce_type, case when p_type = 'complaint' then 'complaint' end),
      error = coalesce(p_error, error)
    where id = m.id;
    update stratos.campaign_recipients set status = 'bounced', bounced_at = now() where id = m.campaign_recipient_id;
    if p_type = 'complaint' then
      perform stratos.suppress_email(m.tenant_id, v_email, 'complained', m.id);
    elsif coalesce(p_bounce_type, 'hard') = 'hard' then
      perform stratos.suppress_email(m.tenant_id, v_email, 'bounced', m.id);
    end if;
  elsif p_type = 'unsubscribe' then
    update stratos.email_messages set unsubscribed_at = coalesce(unsubscribed_at, now()) where id = m.id;
    update stratos.campaign_recipients set status = 'unsubscribed', unsubscribed_at = coalesce(unsubscribed_at, now())
    where id = m.campaign_recipient_id;
    perform stratos.suppress_email(m.tenant_id, v_email, 'unsubscribed', m.id);
  end if;
  return v_url;
end $$;

-- ---------------------------------------------------------------------------
-- Reply detection. The inbox sync (Gmail history / Graph delta / IMAP) and inbound-mail webhooks call this for
-- every received message. It finds the email being answered (In-Reply-To, References, provider thread), else the
-- lead or contact by sender address, records the reply as an inbound email interaction (which stops cadences
-- through the interaction trigger: STOPPED_REPLIED), and treats opt-out wording as an unsubscribe
-- (STOPPED_UNSUBSCRIBED). Idempotent on the Message-ID. Returns the stored message id, or null if unmatched.
-- ---------------------------------------------------------------------------

create function stratos.record_inbound_email(
  p_mailbox uuid, p_from text, p_subject text, p_body_text text, p_message_id_header text,
  p_in_reply_to text default null, p_references text[] default '{}', p_thread_ref text default null,
  p_received_at timestamptz default now(), p_provider_message_id text default null
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_box stratos.mailboxes;
  v_orig stratos.email_messages;
  v_lead uuid; v_contact uuid; v_account uuid; v_opp uuid;
  v_interaction uuid;
  v_id uuid;
begin
  if not stratos.is_service() then raise exception 'service only' using errcode = '42501'; end if;
  select * into v_box from stratos.mailboxes where id = p_mailbox;
  if not found then raise exception 'Unknown mailbox'; end if;

  select id into v_id from stratos.email_messages
  where tenant_id = v_box.tenant_id and message_id_header = p_message_id_header;
  if v_id is not null then return v_id; end if; -- already recorded

  select * into v_orig from stratos.email_messages m
  where m.tenant_id = v_box.tenant_id and m.direction = 'outbound'
    and (m.message_id_header = p_in_reply_to
         or m.message_id_header = any (coalesce(p_references, '{}'))
         or (p_thread_ref is not null and m.thread_ref = p_thread_ref and m.mailbox_id = p_mailbox))
  order by m.sent_at desc nulls last limit 1;

  if found then
    v_lead := v_orig.lead_id; v_contact := v_orig.contact_id; v_account := v_orig.account_id; v_opp := v_orig.opportunity_id;
  else
    select id into v_contact from stratos.contacts
    where tenant_id = v_box.tenant_id and lower(email) = lower(trim(p_from)) order by last_activity_at desc limit 1;
    if v_contact is null then
      select id into v_lead from stratos.leads
      where tenant_id = v_box.tenant_id and lower(email) = lower(trim(p_from)) and status <> 'converted'
      order by last_activity_at desc limit 1;
    end if;
  end if;
  if v_lead is null and v_contact is null and v_account is null then return null; end if; -- not a CRM conversation

  insert into stratos.interactions (tenant_id, lead_id, contact_id, account_id, opportunity_id, channel, direction,
                                    occurred_at, provider, provider_ref, body)
  values (v_box.tenant_id, v_lead, v_contact, v_account, v_opp, 'email', 'inbound', p_received_at, 'email',
          p_message_id_header, left(coalesce(p_subject, '') || E'\n\n' || coalesce(p_body_text, ''), 20000))
  on conflict (tenant_id, provider, provider_ref) where provider_ref is not null do nothing
  returning id into v_interaction;

  insert into stratos.email_messages (tenant_id, mailbox_id, direction, kind, lead_id, contact_id, account_id,
    opportunity_id, campaign_id, campaign_recipient_id, cadence_state_id, interaction_id, from_address, to_addresses,
    subject, body_text, message_id_header, in_reply_to, references_headers, thread_ref, provider_message_id, status, sent_at)
  values (v_box.tenant_id, p_mailbox, 'inbound', 'reply', v_lead, v_contact, v_account, v_opp, v_orig.campaign_id,
    v_orig.campaign_recipient_id, v_orig.cadence_state_id, v_interaction, lower(trim(p_from)), array[v_box.from_address],
    p_subject, p_body_text, p_message_id_header, p_in_reply_to, coalesce(p_references, '{}'), p_thread_ref,
    p_provider_message_id, 'received', p_received_at)
  returning id into v_id;

  if v_orig.id is not null then
    update stratos.email_messages set replied_at = coalesce(replied_at, p_received_at) where id = v_orig.id;
    insert into stratos.email_events (tenant_id, email_message_id, campaign_id, campaign_recipient_id, type, occurred_at)
    values (v_box.tenant_id, v_orig.id, v_orig.campaign_id, v_orig.campaign_recipient_id, 'reply', p_received_at);
    update stratos.campaign_recipients set replied_at = coalesce(replied_at, p_received_at) where id = v_orig.campaign_recipient_id;
  end if;

  if stratos.is_opt_out_reply(p_body_text) then
    perform stratos.suppress_email(v_box.tenant_id, p_from, 'unsubscribed', v_id);
  end if;
  return v_id;
end $$;

-- ---------------------------------------------------------------------------
-- Sending: 1-to-1 composer (signed-in), queue worker (service)
-- ---------------------------------------------------------------------------

-- The 1-to-1 composer: queues the email and logs it as an 'email' activity on the record. Refuses suppressed
-- recipients and mailboxes the caller may not use.
create function stratos.queue_email(
  p_mailbox uuid, p_to text[], p_subject text, p_body_html text, p_body_text text default null,
  p_lead uuid default null, p_contact uuid default null, p_account uuid default null, p_opportunity uuid default null,
  p_cc text[] default '{}', p_tracked_links text[] default '{}', p_scheduled_at timestamptz default now()
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_tenant uuid := stratos.current_tenant_id();
  v_box stratos.mailboxes;
  v_id uuid;
  v_activity uuid;
  r text;
begin
  if not stratos.can_write() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into v_box from stratos.mailboxes where id = p_mailbox and tenant_id = v_tenant and status = 'active';
  if not found or (v_box.user_id is not null and v_box.user_id <> stratos.current_user_id() and not stratos.is_tenant_admin()) then
    raise exception 'Mailbox not available' using errcode = '42501';
  end if;
  if coalesce(cardinality(p_to), 0) = 0 then raise exception 'Add a recipient' using errcode = '22023'; end if;
  foreach r in array p_to || coalesce(p_cc, '{}') loop
    if stratos.is_suppressed(v_tenant, r) is not null then
      raise exception '% has unsubscribed or bounced', r using errcode = '42501';
    end if;
  end loop;
  -- The linked records must be in this tenant (the composite foreign keys enforce it too).
  insert into stratos.email_messages (tenant_id, mailbox_id, direction, kind, lead_id, contact_id, account_id,
    opportunity_id, from_address, to_addresses, cc_addresses, subject, body_html, body_text, tracked_links,
    scheduled_at, created_by)
  values (v_tenant, p_mailbox, 'outbound', 'one_to_one', p_lead, p_contact, p_account, p_opportunity,
    v_box.from_address, p_to, coalesce(p_cc, '{}'), p_subject, p_body_html, p_body_text, coalesce(p_tracked_links, '{}'),
    coalesce(p_scheduled_at, now()), stratos.current_user_id())
  returning id into v_id;
  if num_nonnulls(p_lead, p_account, p_opportunity) > 0 then
    insert into stratos.activities (tenant_id, type, lead_id, contact_id, account_id, opportunity_id, title, email_message_id,
                                    owner_id, created_by)
    values (v_tenant, 'email', p_lead, p_contact, p_account, p_opportunity, coalesce(nullif(trim(p_subject), ''), '(no subject)'),
            v_id, stratos.current_user_id(), stratos.current_user_id())
    returning id into v_activity;
  end if;
  return v_id;
end $$;

-- Leases queued outbound mail for 5 minutes, respecting each mailbox's daily limit.
create function stratos.claim_queued_emails(p_limit int default 50)
returns table (message_id uuid, tenant_id uuid, mailbox_id uuid)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
begin
  if not stratos.is_service() then raise exception 'service only' using errcode = '42501'; end if;
  update stratos.mailboxes set sent_today = 0, sent_today_date = current_date
  where sent_today_date is distinct from current_date;
  return query
  with due as (
    select m.id from stratos.email_messages m
    join stratos.mailboxes b on b.id = m.mailbox_id and b.status = 'active' and b.sent_today < b.daily_send_limit
    where m.status = 'queued' and m.direction = 'outbound' and m.scheduled_at <= now()
      and (m.locked_until is null or m.locked_until < now())
    order by m.scheduled_at
    limit p_limit
    for update of m skip locked
  )
  update stratos.email_messages m set locked_until = now() + interval '5 minutes', status = 'sending',
    attempts = attempts + 1
  from due where m.id = due.id
  returning m.id, m.tenant_id, m.mailbox_id;
end $$;

-- After the provider accepts the message: record it on the timeline (outbound email interaction).
create function stratos.mark_email_sent(p_message uuid, p_message_id_header text, p_provider_message_id text default null,
                                        p_thread_ref text default null)
returns void
language plpgsql security definer set search_path = '' as $$
declare m stratos.email_messages; v_interaction uuid;
begin
  if not stratos.is_service() then raise exception 'service only' using errcode = '42501'; end if;
  select * into m from stratos.email_messages where id = p_message for update;
  if not found or m.status in ('sent', 'delivered') then return; end if;
  insert into stratos.interactions (tenant_id, lead_id, contact_id, account_id, opportunity_id, channel, direction,
                                    provider, provider_ref, body, actor_id, cadence_state_id)
  values (m.tenant_id, m.lead_id, m.contact_id, m.account_id, m.opportunity_id, 'email', 'outbound', 'email',
          p_message_id_header, m.subject, m.created_by, m.cadence_state_id)
  on conflict (tenant_id, provider, provider_ref) where provider_ref is not null do nothing
  returning id into v_interaction;
  update stratos.email_messages set status = 'sent', sent_at = now(), locked_until = null,
    message_id_header = p_message_id_header, provider_message_id = p_provider_message_id,
    thread_ref = coalesce(p_thread_ref, thread_ref), interaction_id = v_interaction, error = null
  where id = m.id;
  update stratos.mailboxes set sent_today = sent_today + 1 where id = m.mailbox_id;
  update stratos.campaign_recipients set status = 'sent', sent_at = now() where id = m.campaign_recipient_id;
end $$;

-- Provider refused or timed out: retry up to 3 times, 30 minutes apart, then give up.
create function stratos.mark_email_failed(p_message uuid, p_error text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not stratos.is_service() then raise exception 'service only' using errcode = '42501'; end if;
  update stratos.email_messages set
    status = case when attempts >= 3 then 'failed' else 'queued' end,
    scheduled_at = now() + interval '30 minutes', locked_until = null, error = left(p_error, 1000)
  where id = p_message and status = 'sending';
  update stratos.campaign_recipients r set status = 'failed'
  from stratos.email_messages m where m.id = p_message and r.id = m.campaign_recipient_id and m.status = 'failed';
end $$;

-- ---------------------------------------------------------------------------
-- Campaign audience and launch
-- ---------------------------------------------------------------------------

-- Fills campaign_recipients from the segment. People without an email, without consent (unless the segment allows
-- unknown consent, e.g. B2B legitimate interest where the tenant's laws permit it), or on the suppression list are
-- recorded as skipped so the numbers add up. Re-runnable while the campaign is a draft or scheduled.
create function stratos.build_campaign_audience(p_campaign uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare
  c stratos.campaigns;
  v_allow_unknown boolean;
  n int := 0;
  k int;
begin
  select * into c from stratos.campaigns where id = p_campaign
    and (stratos.is_service() or (tenant_id = stratos.current_tenant_id() and stratos.can_write()))
  for update;
  if not found then raise exception 'Campaign not found' using errcode = '42501'; end if;
  if c.status not in ('draft', 'scheduled') then raise exception 'Campaign already started' using errcode = '42501'; end if;
  v_allow_unknown := coalesce((c.segment ->> 'allow_unknown_consent')::boolean, false);
  delete from stratos.campaign_recipients where campaign_id = c.id and status in ('pending', 'skipped');

  if c.audience in ('leads', 'mixed') then
    insert into stratos.campaign_recipients (tenant_id, campaign_id, lead_id, email, status, skip_reason)
    select distinct on (lower(l.email)) c.tenant_id, c.id, l.id, lower(l.email),
      case when stratos.is_suppressed(c.tenant_id, l.email) is not null then 'skipped'
           when l.consent_status = 'granted' or (v_allow_unknown and l.consent_status = 'unknown') then 'pending'
           else 'skipped' end,
      case when stratos.is_suppressed(c.tenant_id, l.email) is not null then 'suppressed'
           when l.consent_status = 'granted' or (v_allow_unknown and l.consent_status = 'unknown') then null
           else 'no_consent' end
    from stratos.leads l
    left join stratos.pipeline_stages ps on ps.id = l.stage_id
    where l.tenant_id = c.tenant_id and l.email is not null
      and l.status = any (case when c.segment -> 'leads' -> 'statuses' is null then array['active']::stratos.lead_status[]
                               else array(select jsonb_array_elements_text(c.segment -> 'leads' -> 'statuses'))::stratos.lead_status[] end)
      and (c.segment -> 'leads' -> 'sources' is null
           or l.source::text in (select jsonb_array_elements_text(c.segment -> 'leads' -> 'sources')))
      and (c.segment -> 'leads' -> 'stage_keys' is null
           or ps.key in (select jsonb_array_elements_text(c.segment -> 'leads' -> 'stage_keys')))
      and (c.segment -> 'leads' -> 'owner_ids' is null
           or l.owner_id in (select jsonb_array_elements_text(c.segment -> 'leads' -> 'owner_ids')))
      and l.conversion_probability >= coalesce((c.segment -> 'leads' ->> 'min_score')::numeric, 0)
    order by lower(l.email), l.last_activity_at desc
    on conflict do nothing;
    get diagnostics k = row_count; n := n + k;
  end if;

  if c.audience in ('contacts', 'mixed') then
    insert into stratos.campaign_recipients (tenant_id, campaign_id, contact_id, email, status, skip_reason)
    select distinct on (lower(ct.email)) c.tenant_id, c.id, ct.id, lower(ct.email),
      case when stratos.is_suppressed(c.tenant_id, ct.email) is not null or ct.email_unsubscribed_at is not null
                or ct.email_bounced_at is not null then 'skipped'
           when ct.consent_status = 'granted' or (v_allow_unknown and ct.consent_status = 'unknown') then 'pending'
           else 'skipped' end,
      case when stratos.is_suppressed(c.tenant_id, ct.email) is not null or ct.email_unsubscribed_at is not null
                or ct.email_bounced_at is not null then 'suppressed'
           when ct.consent_status = 'granted' or (v_allow_unknown and ct.consent_status = 'unknown') then null
           else 'no_consent' end
    from stratos.contacts ct
    left join stratos.accounts a on a.id = ct.account_id
    where ct.tenant_id = c.tenant_id and ct.email is not null
      and (c.segment -> 'contacts' -> 'account_ids' is null
           or ct.account_id::text in (select jsonb_array_elements_text(c.segment -> 'contacts' -> 'account_ids')))
      and (c.segment -> 'contacts' -> 'lifecycle_stages' is null
           or a.lifecycle_stage in (select jsonb_array_elements_text(c.segment -> 'contacts' -> 'lifecycle_stages')))
      and (c.segment -> 'contacts' -> 'industries' is null
           or a.industry in (select jsonb_array_elements_text(c.segment -> 'contacts' -> 'industries')))
    order by lower(ct.email), ct.last_activity_at desc
    on conflict do nothing; -- a lead and a contact with the same address get one email
    get diagnostics k = row_count; n := n + k;
  end if;
  return n;
end $$;

-- Service path (campaign worker): creates one queued email per pending recipient, with the recipient's own
-- message id for tracking. The app renders personalisation, tracking pixel, rewritten links and the unsubscribe
-- link (plus List-Unsubscribe headers) when it sends each message.
create function stratos.launch_campaign(p_campaign uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare c stratos.campaigns; n int;
begin
  if not stratos.is_service() then raise exception 'service only' using errcode = '42501'; end if;
  select * into c from stratos.campaigns where id = p_campaign for update;
  if not found or c.status not in ('scheduled', 'sending') or c.mailbox_id is null then return 0; end if;
  with sent as (
    insert into stratos.email_messages (tenant_id, mailbox_id, direction, kind, lead_id, contact_id, campaign_id,
      campaign_recipient_id, from_address, to_addresses, subject, body_html, body_text, created_by)
    select c.tenant_id, c.mailbox_id, 'outbound', 'campaign', r.lead_id, r.contact_id, c.id, r.id,
           b.from_address, array[r.email], c.subject, c.body_html, c.body_text, c.owner_id
    from stratos.campaign_recipients r join stratos.mailboxes b on b.id = c.mailbox_id
    where r.campaign_id = c.id and r.status = 'pending'
      and stratos.is_suppressed(c.tenant_id, r.email) is null
    returning id, campaign_recipient_id
  )
  update stratos.campaign_recipients r set status = 'queued', email_message_id = sent.id
  from sent where r.id = sent.campaign_recipient_id;
  get diagnostics n = row_count;
  update stratos.campaign_recipients set status = 'skipped', skip_reason = 'suppressed'
  where campaign_id = c.id and status = 'pending';
  update stratos.campaigns set status = 'sending', started_at = coalesce(started_at, now()) where id = c.id;
  return n;
end $$;

-- ---------------------------------------------------------------------------
-- Attribution: a new opportunity is credited to the last campaign its lead or contact clicked or replied to
-- within that campaign's attribution window (unless one is set explicitly).
-- ---------------------------------------------------------------------------

create function stratos.attribute_opportunity() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.campaign_id is null and (new.source_lead_id is not null or new.primary_contact_id is not null) then
    select r.campaign_id into new.campaign_id
    from stratos.campaign_recipients r join stratos.campaigns c on c.id = r.campaign_id
    where r.tenant_id = new.tenant_id
      and (r.lead_id = new.source_lead_id or r.contact_id = new.primary_contact_id)
      and greatest(r.clicked_at, r.replied_at) > now() - make_interval(days => c.attribution_window_days)
    order by greatest(r.clicked_at, r.replied_at) desc
    limit 1;
  end if;
  return new;
end $$;
-- "zz": after opportunities_stamp_tenant, so tenant_id is set.
create trigger opportunities_zz_attribute before insert on stratos.opportunities
  for each row execute function stratos.attribute_opportunity();

-- Campaign ROI dashboard: delivery, open, click-through and unsubscribe rates, and attributed pipeline.
-- Rates are per delivered email (sent and not bounced); bot opens and clicks are excluded.
create view stratos.campaign_metrics with (security_invoker = true) as
select c.id as campaign_id, c.tenant_id, c.name, c.status, c.budget, c.currency, c.started_at,
       r.recipients, r.skipped, r.sent, r.bounced, r.delivered, r.opened, r.clicked, r.replied, r.unsubscribed,
       round(100.0 * r.delivered / nullif(r.sent, 0), 2) as delivery_rate,
       round(100.0 * r.opened / nullif(r.delivered, 0), 2) as open_rate,
       round(100.0 * r.clicked / nullif(r.delivered, 0), 2) as click_through_rate,
       round(100.0 * r.clicked / nullif(r.opened, 0), 2) as click_to_open_rate,
       round(100.0 * r.unsubscribed / nullif(r.delivered, 0), 2) as unsubscribe_rate,
       coalesce(o.opportunities, 0) as attributed_opportunities,
       coalesce(o.pipeline, 0) as attributed_pipeline,
       coalesce(o.won_revenue, 0) as attributed_won_revenue,
       case when c.budget > 0 then round(100.0 * (coalesce(o.won_revenue, 0) - c.budget) / c.budget, 2) end as roi_percent
from stratos.campaigns c
left join lateral (
  select count(*) filter (where status <> 'skipped') as recipients,
         count(*) filter (where status = 'skipped') as skipped,
         count(*) filter (where sent_at is not null) as sent,
         count(*) filter (where bounced_at is not null) as bounced,
         count(*) filter (where sent_at is not null and bounced_at is null) as delivered,
         count(*) filter (where opened_at is not null) as opened,
         count(*) filter (where clicked_at is not null) as clicked,
         count(*) filter (where replied_at is not null) as replied,
         count(*) filter (where unsubscribed_at is not null) as unsubscribed
  from stratos.campaign_recipients where campaign_id = c.id
) r on true
left join lateral (
  select count(*) as opportunities,
         sum(amount) filter (where status = 'open') as pipeline,
         sum(amount) filter (where status = 'won') as won_revenue
  from stratos.opportunities where campaign_id = c.id
) o on true;

-- Engagement score (0007) plus email: human opens and clicks in the last 30 days.
create or replace function stratos.refresh_account_engagement(p_tenant uuid default null) returns int
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if not stratos.is_service() then raise exception 'service only' using errcode = '42501'; end if;
  with scores as (
    select a.id,
      least(100,
        5  * (select count(*) from stratos.interactions i where i.account_id = a.id and i.direction = 'inbound'
               and i.occurred_at > now() - interval '30 days')
      + 3  * (select count(*) from stratos.interactions i where i.account_id = a.id and i.direction = 'outbound'
               and i.channel = 'call' and i.answered and i.occurred_at > now() - interval '30 days')
      + 10 * (select count(*) from stratos.activities m where m.account_id = a.id and m.type = 'meeting'
               and m.meeting_status = 'completed' and m.starts_at > now() - interval '30 days')
      + 1  * (select count(*) from stratos.notes n where n.account_id = a.id and n.created_at > now() - interval '30 days')
      + 1  * (select count(*) from stratos.email_messages e where e.account_id = a.id and e.first_opened_at > now() - interval '30 days')
      + 3  * (select count(*) from stratos.email_messages e where e.account_id = a.id and e.first_clicked_at > now() - interval '30 days')
      ) as score
    from stratos.accounts a where p_tenant is null or a.tenant_id = p_tenant
  )
  update stratos.accounts a set engagement_score = s.score from scores s
  where a.id = s.id and a.engagement_score is distinct from s.score;
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------------------------------------------------------------------------
-- Housekeeping triggers
-- ---------------------------------------------------------------------------

do $$
declare t text;
begin
  foreach t in array array['mailboxes', 'campaigns', 'email_messages'] loop
    execute format('create trigger %I before update on stratos.%I for each row execute function stratos.touch_updated_at()',
      t || '_touch', t);
  end loop;
  foreach t in array array['mailboxes', 'email_suppressions', 'campaigns', 'campaign_recipients', 'email_messages',
    'email_events'] loop
    execute format('create trigger %I before insert on stratos.%I for each row execute function stratos.stamp_tenant()',
      t || '_stamp_tenant', t);
  end loop;
  foreach t in array array['mailboxes', 'campaigns', 'campaign_recipients', 'email_messages'] loop
    execute format('create trigger %I before update on stratos.%I for each row execute function stratos.freeze_tenant()',
      t || '_freeze_tenant', t);
  end loop;
  foreach t in array array['campaigns'] loop
    execute format('create trigger %I before insert on stratos.%I for each row execute function stratos.stamp_creator()',
      t || '_stamp_creator', t);
  end loop;
  foreach t in array array['mailboxes', 'campaigns', 'email_suppressions'] loop
    execute format('create trigger zz_audit after insert or update or delete on stratos.%I
                    for each row execute function stratos.audit_row()', t);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Row level security and grants
-- ---------------------------------------------------------------------------

do $$
declare t text;
begin
  foreach t in array array['mailboxes', 'email_suppressions', 'campaigns', 'campaign_recipients', 'email_messages',
    'email_events'] loop
    execute format('alter table stratos.%I enable row level security', t);
    execute format($p$create policy "%1$s: tenant read" on stratos.%1$I for select to stratos_app
      using (tenant_id = stratos.current_tenant_id())$p$, t);
  end loop;
end $$;

-- Mailboxes: connect your own; admins also manage shared ones.
create policy "mailboxes: own or admin insert" on stratos.mailboxes for insert to stratos_app
  with check (tenant_id = stratos.current_tenant_id() and stratos.can_write()
              and (user_id = stratos.current_user_id() or (stratos.is_tenant_admin())));
create policy "mailboxes: own or admin update" on stratos.mailboxes for update to stratos_app
  using (tenant_id = stratos.current_tenant_id() and (user_id = stratos.current_user_id() or stratos.is_tenant_admin()))
  with check (tenant_id = stratos.current_tenant_id());
create policy "mailboxes: own or admin delete" on stratos.mailboxes for delete to stratos_app
  using (tenant_id = stratos.current_tenant_id() and (user_id = stratos.current_user_id() or stratos.is_tenant_admin()));

create policy "campaigns: writers insert" on stratos.campaigns for insert to stratos_app
  with check (tenant_id = stratos.current_tenant_id() and stratos.can_write());
create policy "campaigns: writers update" on stratos.campaigns for update to stratos_app
  using (tenant_id = stratos.current_tenant_id() and stratos.can_write())
  with check (tenant_id = stratos.current_tenant_id());
create policy "campaigns: admin delete drafts" on stratos.campaigns for delete to stratos_app
  using (tenant_id = stratos.current_tenant_id() and stratos.is_tenant_admin() and status in ('draft', 'cancelled'));

create policy "email_suppressions: admin add" on stratos.email_suppressions for insert to stratos_app
  with check (tenant_id = stratos.current_tenant_id() and stratos.is_tenant_admin() and reason = 'manual');

-- Writers may cancel a queued email they can see (e.g. an unsent scheduled one).
create policy "email_messages: writers cancel" on stratos.email_messages for update to stratos_app
  using (tenant_id = stratos.current_tenant_id() and stratos.can_write() and status = 'queued')
  with check (tenant_id = stratos.current_tenant_id() and status in ('queued', 'cancelled'));

grant select (id, tenant_id, user_id, provider, from_address, display_name, config, status, daily_send_limit,
  sent_today, sent_today_date, last_synced_at, last_error, created_at, updated_at) on stratos.mailboxes to stratos_app;
grant insert (user_id, provider, from_address, display_name, config, daily_send_limit) on stratos.mailboxes to stratos_app;
grant update (display_name, config, status, daily_send_limit) on stratos.mailboxes to stratos_app;
grant delete on stratos.mailboxes to stratos_app;
grant select on stratos.email_suppressions, stratos.campaign_recipients, stratos.email_messages, stratos.email_events,
  stratos.campaigns to stratos_app;
grant insert (email_hash, reason) on stratos.email_suppressions to stratos_app;
grant insert (name, description, audience, segment, mailbox_id, from_name, reply_to, subject, preheader, body_html,
  body_text, budget, currency, attribution_window_days, scheduled_at, owner_id) on stratos.campaigns to stratos_app;
grant update (name, description, status, audience, segment, mailbox_id, from_name, reply_to, subject, preheader,
  body_html, body_text, budget, currency, attribution_window_days, scheduled_at, owner_id) on stratos.campaigns to stratos_app;
grant delete on stratos.campaigns to stratos_app;
grant update (status) on stratos.email_messages to stratos_app;
grant update (subject) on stratos.cadence_steps to stratos_app;
grant insert (subject) on stratos.cadence_steps to stratos_app;
grant select on stratos.campaign_metrics to stratos_app;

-- A campaign's status moves forward only through the worker, except draft <-> scheduled, pause and cancel.
create function stratos.guard_campaign_status() returns trigger
language plpgsql as $$
begin
  if stratos.is_service() or new.status = old.status then return new; end if;
  if (old.status, new.status) in (('draft', 'scheduled'), ('scheduled', 'draft'), ('sending', 'paused'),
                                  ('paused', 'sending'), ('draft', 'cancelled'), ('scheduled', 'cancelled'),
                                  ('paused', 'cancelled')) then
    return new;
  end if;
  raise exception 'A campaign cannot go from % to %', old.status, new.status using errcode = '42501';
end $$;
create trigger campaigns_guard_status before update of status on stratos.campaigns
  for each row execute function stratos.guard_campaign_status();

grant execute on function stratos.email_hash(text), stratos.queue_email(uuid, text[], text, text, text, uuid, uuid, uuid,
  uuid, text[], text[], timestamptz), stratos.build_campaign_audience(uuid), stratos.cadence_stop_reason(uuid)
  to stratos_app;
revoke execute on all functions in schema stratos from public;
