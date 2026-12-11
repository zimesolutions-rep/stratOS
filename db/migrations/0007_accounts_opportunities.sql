-- Phase 2, part 1: B2B entities. Accounts, contacts, opportunity stages, opportunities (with stage history), lead
-- conversion, activities (meetings, tasks, emails), notes with @mentions and pinning, in-app notifications, the
-- account document vault with its access log, and the Customer 360 views.
--
-- Same rules as 0002: tenant_id is stamped from the session and frozen, children use composite (id, tenant_id)
-- foreign keys so nothing can point into another tenant, RLS on every table, column grants keep computed fields
-- (scores, clocks, storage keys) out of users' hands, and every table is wired into the audit log.
--
-- Integration points for the later EHR and case-management modules: accounts.external_refs and
-- contacts.external_refs ({"ehr": {"system": "...", "patient_id": "..."}, "case_mgmt": {...}}), GIN-indexed, so a
-- module can link its records without a schema change here. Clients that keep their own EHR leave them empty.

-- ---------------------------------------------------------------------------
-- Accounts
-- ---------------------------------------------------------------------------

create table stratos.accounts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references stratos.tenants (id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  -- Lower-case host without scheme or "www." (normalised by trigger). Unique per tenant; used to match leads.
  domain text check (domain is null or domain ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'),
  industry text,
  website text,
  employee_count int check (employee_count is null or employee_count >= 0),
  annual_revenue numeric(16, 2) check (annual_revenue is null or annual_revenue >= 0),
  billing_email text check (billing_email is null or billing_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  -- {line1, line2, city, state, postal_code, country}
  billing_address jsonb not null default '{}',
  tax_id text,                         -- GSTIN, VAT, EIN ...
  currency text not null default 'INR' check (currency ~ '^[A-Z]{3}$'),
  owner_id text references public."user" (id) on delete set null,
  lifecycle_stage text not null default 'prospect' check (lifecycle_stage in ('prospect', 'customer', 'churned', 'partner')),
  -- Health: set by people or by the "Update Account Health Score" automation; every change is audited.
  health_score numeric(5, 2) not null default 50 check (health_score between 0 and 100),
  -- Engagement: computed by stratos.refresh_account_engagement() from recent replies, meetings, opens and clicks.
  engagement_score numeric(5, 2) not null default 0 check (engagement_score between 0 and 100),
  last_activity_at timestamptz,
  source_lead_id uuid,
  contains_phi boolean not null default false,
  custom_fields jsonb not null default '{}',
  external_refs jsonb not null default '{}',
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id),
  foreign key (source_lead_id, tenant_id) references stratos.leads (id, tenant_id) on delete set null (source_lead_id)
);
create unique index accounts_domain_uidx on stratos.accounts (tenant_id, domain) where domain is not null;
create index accounts_tenant_name_idx on stratos.accounts (tenant_id, lower(name));
create index accounts_tenant_owner_idx on stratos.accounts (tenant_id, owner_id);
create index accounts_external_refs_idx on stratos.accounts using gin (external_refs);

create function stratos.normalize_account() returns trigger
language plpgsql as $$
begin
  new.domain := nullif(regexp_replace(regexp_replace(lower(trim(new.domain)), '^[a-z]+://', ''), '^www\.|/.*$', '', 'g'), '');
  return new;
end $$;
create trigger accounts_normalize before insert or update of domain on stratos.accounts
  for each row execute function stratos.normalize_account();

-- ---------------------------------------------------------------------------
-- Contacts (people at an account; a converted lead becomes one)
-- ---------------------------------------------------------------------------

create table stratos.contacts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references stratos.tenants (id) on delete cascade,
  account_id uuid,
  full_name text,
  email text check (email is null or email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  phone text check (phone is null or phone ~ '^\+[1-9][0-9]{6,14}$'),
  job_title text,
  is_primary boolean not null default false,
  owner_id text references public."user" (id) on delete set null,
  consent_status stratos.consent_status not null default 'unknown',
  consent_updated_at timestamptz,
  consent_evidence jsonb not null default '{}',
  -- Email opt-out and hard bounce. Set by the unsubscribe link, opt-out replies and bounce webhooks (0008).
  email_unsubscribed_at timestamptz,
  email_bounced_at timestamptz,
  last_activity_at timestamptz not null default now(),
  last_inbound_at timestamptz,
  source_lead_id uuid,
  contains_phi boolean not null default false,
  custom_fields jsonb not null default '{}',
  external_refs jsonb not null default '{}',
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id),
  foreign key (account_id, tenant_id) references stratos.accounts (id, tenant_id) on delete set null (account_id),
  foreign key (source_lead_id, tenant_id) references stratos.leads (id, tenant_id) on delete set null (source_lead_id),
  check (email is not null or phone is not null or full_name is not null)
);
create unique index contacts_one_primary_uidx on stratos.contacts (account_id) where is_primary;
create index contacts_account_idx on stratos.contacts (tenant_id, account_id);
create index contacts_tenant_email_idx on stratos.contacts (tenant_id, lower(email));
create index contacts_tenant_phone_idx on stratos.contacts (tenant_id, phone);
create index contacts_external_refs_idx on stratos.contacts using gin (external_refs);

-- ---------------------------------------------------------------------------
-- Opportunity stages (separate from the lead pipeline, which keeps its scoring floors)
-- ---------------------------------------------------------------------------

create table stratos.opportunity_stages (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references stratos.tenants (id) on delete cascade,
  key text not null check (key ~ '^[a-z0-9_]+$'),
  name text not null check (length(trim(name)) > 0),
  position int not null,
  probability numeric(5, 2) not null default 0 check (probability between 0 and 100),
  is_won boolean not null default false,
  is_lost boolean not null default false,
  created_at timestamptz not null default now(),
  unique (tenant_id, key),
  unique (id, tenant_id),
  check (not (is_won and is_lost))
);
create index opportunity_stages_tenant_idx on stratos.opportunity_stages (tenant_id, position);

alter table stratos.industry_templates add column opportunity_stages jsonb not null default
  '[{"key":"discovery","name":"Discovery","probability":10},
    {"key":"proposal_sent","name":"Proposal sent","probability":40},
    {"key":"negotiation","name":"Negotiation","probability":70},
    {"key":"closed_won","name":"Closed won","probability":100,"is_won":true},
    {"key":"closed_lost","name":"Closed lost","probability":0,"is_lost":true}]';

create function stratos.seed_opportunity_stages(p_tenant uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  insert into stratos.opportunity_stages (tenant_id, key, name, position, probability, is_won, is_lost)
  select p_tenant, s ->> 'key', s ->> 'name', ord::int, coalesce((s ->> 'probability')::numeric, 0),
         coalesce((s ->> 'is_won')::boolean, false), coalesce((s ->> 'is_lost')::boolean, false)
  from stratos.industry_templates tpl
  join stratos.tenants t on t.industry = tpl.industry and t.id = p_tenant
  cross join lateral jsonb_array_elements(tpl.opportunity_stages) with ordinality as x(s, ord)
  on conflict (tenant_id, key) do nothing;
end $$;

-- seed_tenant (0002) plus opportunity stages for new workspaces.
create or replace function stratos.seed_tenant(p_tenant uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_tpl stratos.industry_templates;
  v_cad jsonb;
  v_cad_id uuid;
begin
  select tpl.* into v_tpl from stratos.industry_templates tpl
  join stratos.tenants t on t.industry = tpl.industry where t.id = p_tenant;
  if not found then raise exception 'No template for this tenant''s industry'; end if;

  insert into stratos.pipeline_stages (tenant_id, key, name, position, probability, is_won, is_lost)
  select p_tenant, s ->> 'key', s ->> 'name', ord::int, coalesce((s ->> 'probability')::numeric, 0),
         coalesce((s ->> 'is_won')::boolean, false), coalesce((s ->> 'is_lost')::boolean, false)
  from jsonb_array_elements(v_tpl.stages) with ordinality as x(s, ord)
  on conflict (tenant_id, key) do nothing;

  insert into stratos.scoring_rules (tenant_id, rule_key, value)
  select p_tenant, k, v::numeric from jsonb_each_text(v_tpl.scoring) as x(k, v)
  on conflict (tenant_id, rule_key) do nothing;

  for v_cad in select * from jsonb_array_elements(v_tpl.cadences) loop
    insert into stratos.cadences (tenant_id, key, name, description)
    values (p_tenant, v_cad ->> 'key', v_cad ->> 'name', v_cad ->> 'description')
    on conflict (tenant_id, key) do nothing
    returning id into v_cad_id;
    if v_cad_id is not null then
      insert into stratos.cadence_steps (tenant_id, cadence_id, position, channel, delay_minutes, template_name, body)
      select p_tenant, v_cad_id, ord::int, (st ->> 'channel')::stratos.step_channel,
             coalesce((st ->> 'delay_minutes')::int, 0), st ->> 'template_name', st ->> 'body'
      from jsonb_array_elements(v_cad -> 'steps') with ordinality as y(st, ord);
    end if;
  end loop;

  perform stratos.seed_opportunity_stages(p_tenant);
end $$;

-- Existing workspaces get the default stages too.
select stratos.seed_opportunity_stages(id) from stratos.tenants;

-- ---------------------------------------------------------------------------
-- Opportunities
-- ---------------------------------------------------------------------------

create table stratos.opportunities (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references stratos.tenants (id) on delete cascade,
  account_id uuid not null,
  primary_contact_id uuid,
  name text not null check (length(trim(name)) > 0),
  stage_id uuid not null,
  -- Derived from the stage by trigger: open / won / lost.
  status text not null default 'open' check (status in ('open', 'won', 'lost')),
  amount numeric(14, 2) check (amount is null or amount >= 0),
  currency text not null default 'INR' check (currency ~ '^[A-Z]{3}$'),
  -- Defaults to the stage's probability on create and on each stage move; a rep may override it in between.
  probability numeric(5, 2) not null check (probability between 0 and 100),
  weighted_amount numeric(14, 2) generated always as (coalesce(amount, 0) * probability / 100) stored,
  expected_close_date date,
  closed_at timestamptz,
  lost_reason text,
  next_step text,
  description text,
  owner_id text references public."user" (id) on delete set null,
  source_lead_id uuid,
  lead_source stratos.lead_source,
  campaign_id uuid,                    -- attributed campaign (foreign key added in 0008)
  board_position double precision not null default 0, -- order within a Kanban column
  stage_changed_at timestamptz not null default now(),
  custom_fields jsonb not null default '{}',
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id),
  foreign key (account_id, tenant_id) references stratos.accounts (id, tenant_id) on delete cascade,
  foreign key (primary_contact_id, tenant_id) references stratos.contacts (id, tenant_id) on delete set null (primary_contact_id),
  foreign key (stage_id, tenant_id) references stratos.opportunity_stages (id, tenant_id),
  foreign key (source_lead_id, tenant_id) references stratos.leads (id, tenant_id) on delete set null (source_lead_id),
  check ((status = 'open') = (closed_at is null))
);
create index opportunities_account_idx on stratos.opportunities (tenant_id, account_id);
create index opportunities_board_idx on stratos.opportunities (tenant_id, stage_id, board_position);
create index opportunities_owner_idx on stratos.opportunities (tenant_id, owner_id, status);
create index opportunities_close_idx on stratos.opportunities (tenant_id, expected_close_date) where status = 'open';

-- Every stage move, for the funnel, forecast and win-rate widgets and the "stage changed" automation trigger.
create table stratos.opportunity_stage_history (
  id bigint generated always as identity primary key,
  tenant_id uuid not null,
  opportunity_id uuid not null,
  from_stage_id uuid,
  to_stage_id uuid not null,
  amount numeric(14, 2),
  probability numeric(5, 2),
  changed_by text,
  changed_at timestamptz not null default now(),
  foreign key (opportunity_id, tenant_id) references stratos.opportunities (id, tenant_id) on delete cascade
);
create index opportunity_stage_history_opp_idx on stratos.opportunity_stage_history (opportunity_id, changed_at);
create index opportunity_stage_history_tenant_idx on stratos.opportunity_stage_history (tenant_id, changed_at);

create function stratos.before_opportunity() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_stage stratos.opportunity_stages;
begin
  if tg_op = 'INSERT' or new.stage_id is distinct from old.stage_id then
    select * into v_stage from stratos.opportunity_stages where id = new.stage_id;
    new.stage_changed_at := now();
    if v_stage.is_won then
      new.status := 'won'; new.probability := 100; new.closed_at := coalesce(new.closed_at, now());
    elsif v_stage.is_lost then
      new.status := 'lost'; new.probability := 0; new.closed_at := coalesce(new.closed_at, now());
    else
      new.status := 'open'; new.closed_at := null;
      -- Take the stage's probability unless the same statement sets one explicitly.
      if tg_op = 'INSERT' then
        new.probability := coalesce(new.probability, v_stage.probability);
      elsif new.probability is not distinct from old.probability then
        new.probability := v_stage.probability;
      end if;
    end if;
  end if;
  return new;
end $$;
create trigger opportunities_stage before insert or update on stratos.opportunities
  for each row execute function stratos.before_opportunity();

create function stratos.after_opportunity() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' or new.stage_id is distinct from old.stage_id then
    insert into stratos.opportunity_stage_history (tenant_id, opportunity_id, from_stage_id, to_stage_id, amount, probability, changed_by)
    values (new.tenant_id, new.id, case when tg_op = 'UPDATE' then old.stage_id end, new.stage_id, new.amount,
            new.probability, stratos.current_user_id());
  end if;
  -- A first win turns a prospect into a customer.
  if new.status = 'won' and (tg_op = 'INSERT' or old.status <> 'won') then
    update stratos.accounts set lifecycle_stage = 'customer'
    where id = new.account_id and lifecycle_stage = 'prospect';
  end if;
  update stratos.accounts set last_activity_at = greatest(coalesce(last_activity_at, now()), now())
  where id = new.account_id;
  return null;
end $$;
create trigger opportunities_after after insert or update of stage_id, status on stratos.opportunities
  for each row execute function stratos.after_opportunity();

-- ---------------------------------------------------------------------------
-- Leads: conversion links. A converted lead keeps its history; the 360 view reads it through these columns.
-- ---------------------------------------------------------------------------

alter table stratos.leads
  add column converted_at timestamptz,
  add column converted_account_id uuid,
  add column converted_contact_id uuid,
  add column converted_opportunity_id uuid,
  add foreign key (converted_account_id, tenant_id) references stratos.accounts (id, tenant_id) on delete set null (converted_account_id),
  add foreign key (converted_contact_id, tenant_id) references stratos.contacts (id, tenant_id) on delete set null (converted_contact_id),
  add foreign key (converted_opportunity_id, tenant_id) references stratos.opportunities (id, tenant_id) on delete set null (converted_opportunity_id),
  -- Only stratos.convert_lead() can mark a lead converted (users cannot write converted_at).
  add constraint leads_converted_check check ((status = 'converted') = (converted_at is not null));
create index leads_converted_account_idx on stratos.leads (converted_account_id) where converted_account_id is not null;

-- 0002's after_lead_change, plus: a converted lead's cadences stop like a closed one.
create or replace function stratos.after_lead_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.conversion_probability is distinct from old.conversion_probability and new.stage_id is distinct from old.stage_id then
    insert into stratos.score_events (tenant_id, lead_id, rule_key, delta, score_before, score_after)
    values (new.tenant_id, new.id, 'stage_floor', new.conversion_probability - old.conversion_probability,
            old.conversion_probability, new.conversion_probability);
  end if;
  if new.consent_status in ('withdrawn', 'erasure_requested') and old.consent_status is distinct from new.consent_status then
    perform stratos.stop_cadences(new.id, 'consent_withdrawn');
  elsif new.status = 'unsubscribed' and old.status is distinct from new.status then
    perform stratos.stop_cadences(new.id, 'unsubscribed');
  elsif new.status in ('won', 'lost', 'archived', 'converted') and old.status is distinct from new.status then
    perform stratos.stop_cadences(new.id, 'lead_closed');
  end if;
  if new.consent_status = 'erasure_requested' and old.consent_status is distinct from new.consent_status then
    insert into stratos.erasure_requests (tenant_id, lead_id, subject_hash, requested_by)
    values (new.tenant_id, new.id,
            encode(sha256(convert_to(coalesce(lower(new.email), '') || '|' || coalesce(new.phone, ''), 'UTF8')), 'hex'),
            stratos.current_user_id());
  end if;
  return null;
end $$;

-- Free-mail domains never identify a company.
create function stratos.is_freemail(p_domain text) returns boolean
language sql immutable as $$
  select p_domain = any (array['gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'outlook.com', 'hotmail.com',
    'live.com', 'msn.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'rediffmail.com',
    'zoho.com', 'yandex.com', 'gmx.com', 'mail.com'])
$$;

-- Converts a qualified lead into an account (matched by id, email domain or name, else created), a contact at that
-- account (matched by email, else created; primary if the account has none) and, optionally, an opportunity in the
-- first open stage. The lead is marked 'converted' (its cadences stop) and linked to all three.
create function stratos.convert_lead(
  p_lead uuid,
  p_account_id uuid default null,
  p_account_name text default null,
  p_create_opportunity boolean default true,
  p_opportunity_name text default null,
  p_amount numeric default null,
  p_stage_id uuid default null,
  p_expected_close date default null
) returns table (account_id uuid, contact_id uuid, opportunity_id uuid)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  v_lead stratos.leads;
  v_account uuid;
  v_contact uuid;
  v_opp uuid;
  v_domain text;
  v_stage uuid;
  v_owner text;
begin
  select * into v_lead from stratos.leads l where l.id = p_lead for update;
  if not found or (not stratos.is_service() and (v_lead.tenant_id is distinct from stratos.current_tenant_id()
                                                 or not stratos.can_write())) then
    raise exception 'Lead not found' using errcode = '42501';
  end if;
  if v_lead.status = 'converted' then raise exception 'Lead is already converted' using errcode = '23505'; end if;
  if v_lead.consent_status = 'erasure_requested' then
    raise exception 'Lead has an erasure request' using errcode = '42501';
  end if;
  v_owner := coalesce(v_lead.owner_id, stratos.current_user_id());

  -- Account
  if p_account_id is not null then
    select a.id into v_account from stratos.accounts a where a.id = p_account_id and a.tenant_id = v_lead.tenant_id;
    if v_account is null then raise exception 'Account not found' using errcode = '42501'; end if;
  else
    v_domain := lower(split_part(v_lead.email, '@', 2));
    if v_domain <> '' and not stratos.is_freemail(v_domain) then
      select a.id into v_account from stratos.accounts a where a.tenant_id = v_lead.tenant_id and a.domain = v_domain;
    else
      v_domain := null;
    end if;
    if v_account is null and coalesce(p_account_name, v_lead.company) is not null then
      select a.id into v_account from stratos.accounts a
      where a.tenant_id = v_lead.tenant_id and lower(a.name) = lower(trim(coalesce(p_account_name, v_lead.company)))
      order by a.created_at limit 1;
    end if;
    if v_account is null then
      insert into stratos.accounts (tenant_id, name, domain, currency, owner_id, source_lead_id, contains_phi, created_by)
      values (v_lead.tenant_id, trim(coalesce(p_account_name, v_lead.company, v_lead.full_name, v_domain, 'New account')),
              v_domain, v_lead.currency, v_owner, v_lead.id, v_lead.contains_phi, stratos.current_user_id())
      returning id into v_account;
    end if;
  end if;

  -- Contact
  if v_lead.email is not null then
    select c.id into v_contact from stratos.contacts c
    where c.tenant_id = v_lead.tenant_id and c.account_id = v_account and lower(c.email) = lower(v_lead.email) limit 1;
  end if;
  if v_contact is null then
    insert into stratos.contacts (tenant_id, account_id, full_name, email, phone, job_title, is_primary, owner_id,
      consent_status, consent_evidence, source_lead_id, contains_phi, custom_fields, created_by)
    values (v_lead.tenant_id, v_account, v_lead.full_name, v_lead.email, v_lead.phone, v_lead.job_title,
      not exists (select 1 from stratos.contacts c where c.account_id = v_account and c.is_primary),
      v_owner, v_lead.consent_status, v_lead.consent_evidence, v_lead.id, v_lead.contains_phi, v_lead.custom_fields,
      stratos.current_user_id())
    returning id into v_contact;
  end if;

  -- Opportunity
  if p_create_opportunity then
    if p_stage_id is not null then
      select s.id into v_stage from stratos.opportunity_stages s where s.id = p_stage_id and s.tenant_id = v_lead.tenant_id;
    end if;
    if v_stage is null then
      select s.id into v_stage from stratos.opportunity_stages s
      where s.tenant_id = v_lead.tenant_id and not s.is_won and not s.is_lost order by s.position limit 1;
    end if;
    insert into stratos.opportunities (tenant_id, account_id, primary_contact_id, name, stage_id, amount, currency,
      expected_close_date, owner_id, source_lead_id, lead_source, created_by)
    values (v_lead.tenant_id, v_account, v_contact,
      coalesce(p_opportunity_name, trim(coalesce(p_account_name, v_lead.company, v_lead.full_name, 'New')) || ' opportunity'),
      v_stage, coalesce(p_amount, v_lead.contract_value), v_lead.currency, p_expected_close, v_owner, v_lead.id,
      v_lead.source, stratos.current_user_id())
    returning id into v_opp;
  end if;

  update stratos.leads l set status = 'converted', converted_at = now(), converted_account_id = v_account,
    converted_contact_id = v_contact, converted_opportunity_id = v_opp
  where l.id = v_lead.id;

  return query select v_account, v_contact, v_opp;
end $$;

-- ---------------------------------------------------------------------------
-- Shared: fill account_id from the opportunity, contact or converted lead so the 360 view sees the row.
-- ---------------------------------------------------------------------------

create function stratos.fill_account_link() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v jsonb := to_jsonb(new); v_account uuid;
begin
  if v ->> 'account_id' is not null then return new; end if;
  if v ->> 'opportunity_id' is not null then
    select account_id into v_account from stratos.opportunities where id = (v ->> 'opportunity_id')::uuid;
  end if;
  if v_account is null and v ->> 'contact_id' is not null then
    select account_id into v_account from stratos.contacts where id = (v ->> 'contact_id')::uuid;
  end if;
  if v_account is null and v ->> 'lead_id' is not null then
    select converted_account_id into v_account from stratos.leads where id = (v ->> 'lead_id')::uuid;
  end if;
  if v_account is not null then
    new := jsonb_populate_record(new, jsonb_build_object('account_id', v_account));
  end if;
  return new;
end $$;

-- Any timeline event counts as account activity.
create function stratos.touch_account_activity() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v jsonb := to_jsonb(new);
begin
  if v ->> 'account_id' is not null then
    update stratos.accounts set last_activity_at = greatest(coalesce(last_activity_at, '-infinity'),
      coalesce((v ->> 'occurred_at')::timestamptz, now()))
    where id = (v ->> 'account_id')::uuid;
  end if;
  return null;
end $$;

-- ---------------------------------------------------------------------------
-- Interactions and tickets can now belong to a contact or account as well as a lead.
-- ---------------------------------------------------------------------------

alter table stratos.interactions
  alter column lead_id drop not null,
  add column contact_id uuid,
  add column account_id uuid,
  add column opportunity_id uuid,
  add foreign key (contact_id, tenant_id) references stratos.contacts (id, tenant_id) on delete cascade,
  add foreign key (account_id, tenant_id) references stratos.accounts (id, tenant_id) on delete cascade,
  add foreign key (opportunity_id, tenant_id) references stratos.opportunities (id, tenant_id) on delete set null (opportunity_id),
  add constraint interactions_subject_check check (num_nonnulls(lead_id, contact_id, account_id) >= 1);
create index interactions_contact_idx on stratos.interactions (contact_id, occurred_at desc) where contact_id is not null;
create index interactions_account_idx on stratos.interactions (account_id, occurred_at desc) where account_id is not null;
create trigger interactions_fill_account before insert on stratos.interactions
  for each row execute function stratos.fill_account_link();
create trigger interactions_touch_account after insert on stratos.interactions
  for each row execute function stratos.touch_account_activity();

alter table stratos.tickets
  add column contact_id uuid,
  add column account_id uuid,
  add foreign key (contact_id, tenant_id) references stratos.contacts (id, tenant_id) on delete set null (contact_id),
  add foreign key (account_id, tenant_id) references stratos.accounts (id, tenant_id) on delete cascade;
create index tickets_account_idx on stratos.tickets (account_id) where account_id is not null;
create index tickets_contact_open_idx on stratos.tickets (contact_id) where status in ('open', 'pending');
create trigger tickets_fill_account before insert or update of lead_id, contact_id on stratos.tickets
  for each row execute function stratos.fill_account_link();

grant insert (contact_id, account_id, opportunity_id) on stratos.interactions to stratos_app;
grant insert (contact_id, account_id), update (contact_id, account_id) on stratos.tickets to stratos_app;

-- ---------------------------------------------------------------------------
-- Activities: meetings, tasks and 1-to-1 emails, linked to a lead, account and/or opportunity.
-- ---------------------------------------------------------------------------

create table stratos.activities (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references stratos.tenants (id) on delete cascade,
  type text not null check (type in ('meeting', 'task', 'email')),
  lead_id uuid,
  contact_id uuid,
  account_id uuid,
  opportunity_id uuid,
  title text not null check (length(trim(title)) > 0),
  description text,
  owner_id text references public."user" (id) on delete set null, -- assignee (task) or organiser (meeting)
  -- Task
  due_at timestamptz,
  priority text check (priority in ('low', 'medium', 'high')),
  completed_at timestamptz,
  completed_by text,
  -- Meeting
  starts_at timestamptz,
  ends_at timestamptz,
  location text,
  meeting_url text check (meeting_url is null or meeting_url ~* '^https://'),
  meeting_status text check (meeting_status in ('scheduled', 'completed', 'cancelled', 'no_show')),
  -- [{"user_id": "..."} | {"contact_id": "..."} | {"email": "...", "name": "..."}]
  attendees jsonb not null default '[]' check (jsonb_typeof(attendees) = 'array'),
  calendar_ref text,                   -- Google / Microsoft event id once synced
  -- Email: the message it sent (foreign key added in 0008)
  email_message_id uuid,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id),
  foreign key (lead_id, tenant_id) references stratos.leads (id, tenant_id) on delete cascade,
  foreign key (contact_id, tenant_id) references stratos.contacts (id, tenant_id) on delete set null (contact_id),
  foreign key (account_id, tenant_id) references stratos.accounts (id, tenant_id) on delete cascade,
  foreign key (opportunity_id, tenant_id) references stratos.opportunities (id, tenant_id) on delete cascade,
  check (num_nonnulls(lead_id, account_id, opportunity_id) >= 1),
  check (type <> 'task' or priority is not null),
  check (type <> 'meeting' or (starts_at is not null and ends_at is not null and ends_at > starts_at
                               and meeting_status is not null))
);
create index activities_account_idx on stratos.activities (account_id, created_at desc) where account_id is not null;
create index activities_lead_idx on stratos.activities (lead_id, created_at desc) where lead_id is not null;
create index activities_opportunity_idx on stratos.activities (opportunity_id, created_at desc) where opportunity_id is not null;
create index activities_open_tasks_idx on stratos.activities (tenant_id, owner_id, due_at)
  where type = 'task' and completed_at is null;
create index activities_meetings_idx on stratos.activities (tenant_id, starts_at) where type = 'meeting';

create function stratos.before_activity() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.type = 'meeting' and new.meeting_status is null then new.meeting_status := 'scheduled'; end if;
  if new.type = 'task' and new.priority is null then new.priority := 'medium'; end if;
  if tg_op = 'INSERT' and new.owner_id is null and not stratos.is_service() then
    new.owner_id := stratos.current_user_id();
  end if;
  -- The completion toggle stamps who and when.
  if (tg_op = 'INSERT' and new.completed_at is not null)
     or (tg_op = 'UPDATE' and new.completed_at is not null and old.completed_at is null) then
    new.completed_by := stratos.current_user_id();
  elsif new.completed_at is null then
    new.completed_by := null;
  end if;
  return new;
end $$;
create trigger activities_zz_defaults before insert or update on stratos.activities
  for each row execute function stratos.before_activity();
create trigger activities_fill_account before insert or update of lead_id, contact_id, opportunity_id on stratos.activities
  for each row execute function stratos.fill_account_link();
create trigger activities_touch_account after insert on stratos.activities
  for each row execute function stratos.touch_account_activity();

-- ---------------------------------------------------------------------------
-- Notes: Markdown, @mentions, pinning
-- ---------------------------------------------------------------------------

create table stratos.notes (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references stratos.tenants (id) on delete cascade,
  lead_id uuid,
  contact_id uuid,
  account_id uuid,
  opportunity_id uuid,
  body_md text not null check (length(trim(body_md)) between 1 and 50000),
  -- Better Auth user ids mentioned with @. Non-members are dropped by trigger; new mentions get a notification.
  mentions text[] not null default '{}',
  pinned boolean not null default false,
  pinned_at timestamptz,
  pinned_by text,
  author_id text references public."user" (id) on delete set null,
  edited_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id),
  foreign key (lead_id, tenant_id) references stratos.leads (id, tenant_id) on delete cascade,
  foreign key (contact_id, tenant_id) references stratos.contacts (id, tenant_id) on delete set null (contact_id),
  foreign key (account_id, tenant_id) references stratos.accounts (id, tenant_id) on delete cascade,
  foreign key (opportunity_id, tenant_id) references stratos.opportunities (id, tenant_id) on delete cascade,
  check (num_nonnulls(lead_id, account_id, opportunity_id) >= 1)
);
create index notes_account_idx on stratos.notes (account_id, pinned desc, created_at desc) where account_id is not null;
create index notes_lead_idx on stratos.notes (lead_id, created_at desc) where lead_id is not null;
create index notes_opportunity_idx on stratos.notes (opportunity_id, created_at desc) where opportunity_id is not null;
create index notes_mentions_idx on stratos.notes using gin (mentions);

-- In-app notifications: @mentions, automation "Send Internal Notification", assignments.
create table stratos.notifications (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references stratos.tenants (id) on delete cascade,
  user_id text not null references public."user" (id) on delete cascade,
  kind text not null check (kind in ('mention', 'automation', 'assignment', 'system')),
  title text not null,
  body text,
  link text check (link is null or link ~ '^/'), -- in-app path only
  entity text,
  entity_id uuid,
  actor_id text,
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index notifications_inbox_idx on stratos.notifications (user_id, tenant_id, created_at desc);
create index notifications_unread_idx on stratos.notifications (user_id, tenant_id) where read_at is null;

create function stratos.before_note() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if not stratos.is_service() then new.author_id := stratos.current_user_id(); end if;
  else
    if new.body_md is distinct from old.body_md then new.edited_at := now(); end if;
    new.author_id := old.author_id;
  end if;
  -- Keep only active members of this tenant, once each.
  new.mentions := coalesce((select array_agg(distinct m.user_id order by m.user_id) from stratos.tenant_members m
                            where m.tenant_id = new.tenant_id and m.active and m.user_id = any (new.mentions)), '{}');
  if new.pinned and (tg_op = 'INSERT' or not old.pinned) then
    new.pinned_at := now(); new.pinned_by := stratos.current_user_id();
  elsif not new.pinned then
    new.pinned_at := null; new.pinned_by := null;
  end if;
  return new;
end $$;
create trigger notes_zz_before before insert or update on stratos.notes
  for each row execute function stratos.before_note();
create trigger notes_fill_account before insert or update of lead_id, contact_id, opportunity_id on stratos.notes
  for each row execute function stratos.fill_account_link();
create trigger notes_touch_account after insert on stratos.notes
  for each row execute function stratos.touch_account_activity();

create function stratos.after_note() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into stratos.notifications (tenant_id, user_id, kind, title, link, entity, entity_id, actor_id)
  select new.tenant_id, u, 'mention', 'You were mentioned in a note',
         case when new.account_id is not null then '/accounts/' || new.account_id
              when new.opportunity_id is not null then '/opportunities/' || new.opportunity_id
              else '/leads/' || new.lead_id end,
         'notes', new.id, new.author_id
  from unnest(new.mentions) u
  where u is distinct from new.author_id
    and (tg_op = 'INSERT' or not (u = any (old.mentions)));
  return null;
end $$;
create trigger notes_after after insert or update of mentions on stratos.notes
  for each row execute function stratos.after_note();

-- Any writer may pin or unpin (editing the text stays with the author and admins).
create function stratos.set_note_pinned(p_note uuid, p_pinned boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not stratos.can_write() then raise exception 'Not allowed' using errcode = '42501'; end if;
  update stratos.notes set pinned = p_pinned where id = p_note and tenant_id = stratos.current_tenant_id();
end $$;

-- ---------------------------------------------------------------------------
-- Account document vault. Files live in Vercel Private Blob under stratos-vault/{tenant_id}/{account_id}/; the
-- app never chooses the path and users cannot read storage_key: the only way to get it is through
-- stratos.document_access(), which checks access and writes the access log in the same transaction, right before
-- the app signs a short-lived URL.
-- ---------------------------------------------------------------------------

create table stratos.account_documents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references stratos.tenants (id) on delete cascade,
  account_id uuid not null,
  opportunity_id uuid,
  category text not null check (category in ('nda', 'proposal', 'contract', 'sow', 'collateral', 'invoice', 'other')),
  title text not null check (length(trim(title)) > 0),
  file_name text not null check (length(file_name) between 1 and 255),
  mime_type text not null,
  size_bytes bigint not null check (size_bytes > 0 and size_bytes <= 104857600), -- 100 MB
  storage_provider text not null default 'vercel_blob' check (storage_provider in ('vercel_blob', 's3', 'r2')),
  storage_key text not null unique,
  sha256 text check (sha256 is null or sha256 ~ '^[0-9a-f]{64}$'),
  version int not null default 1 check (version >= 1),
  supersedes_id uuid,                  -- previous version of the same document
  tags text[] not null default '{}',
  contains_phi boolean not null default false,
  status text not null default 'pending' check (status in ('pending', 'ready', 'deleted')),
  search tsvector,
  uploaded_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  deleted_by text,
  unique (id, tenant_id),
  foreign key (account_id, tenant_id) references stratos.accounts (id, tenant_id) on delete cascade,
  foreign key (opportunity_id, tenant_id) references stratos.opportunities (id, tenant_id) on delete set null (opportunity_id),
  foreign key (supersedes_id, tenant_id) references stratos.account_documents (id, tenant_id) on delete set null (supersedes_id)
);
create index account_documents_account_idx on stratos.account_documents (tenant_id, account_id, category) where status <> 'deleted';
create index account_documents_search_idx on stratos.account_documents using gin (search);

create function stratos.before_document() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.storage_key := format('stratos-vault/%s/%s/%s/%s', new.tenant_id, new.account_id, new.id,
      regexp_replace(new.file_name, '[^A-Za-z0-9._-]+', '_', 'g'));
    if not stratos.is_service() then new.uploaded_by := stratos.current_user_id(); end if;
  elsif new.account_id is distinct from old.account_id or new.storage_key is distinct from old.storage_key then
    raise exception 'A document cannot move between accounts' using errcode = '42501';
  end if;
  new.search := to_tsvector('simple', coalesce(new.title, '') || ' ' || coalesce(new.file_name, '') || ' '
                                      || new.category || ' ' || coalesce(array_to_string(new.tags, ' '), ''));
  return new;
end $$;
create trigger account_documents_zz_before before insert or update on stratos.account_documents
  for each row execute function stratos.before_document();

-- Append-only access log: who viewed, downloaded, uploaded or deleted which file, when, from where.
create table stratos.document_access_log (
  id bigint generated always as identity primary key,
  tenant_id uuid not null,
  document_id uuid not null,           -- no foreign key: the log outlives the file
  account_id uuid not null,
  user_id text,                        -- null = service (automation, AI tool on the service path)
  action text not null check (action in ('upload', 'view', 'download', 'update', 'delete', 'restore')),
  at timestamptz not null default now(),
  ip_hash text,                        -- sha256 of the client IP, never the IP itself
  user_agent text,
  url_expires_at timestamptz           -- expiry of the signed URL handed out
);
create index document_access_log_doc_idx on stratos.document_access_log (tenant_id, document_id, at desc);
create index document_access_log_tenant_idx on stratos.document_access_log (tenant_id, at desc);
create trigger document_access_log_no_update before update on stratos.document_access_log
  for each row execute function stratos.audit_log_immutable();

-- Step 1 of an upload: the app sends metadata, gets back the id and the storage key to upload to.
create function stratos.create_document_upload(
  p_account uuid, p_category text, p_title text, p_file_name text, p_mime_type text, p_size_bytes bigint,
  p_opportunity uuid default null, p_tags text[] default '{}', p_supersedes uuid default null,
  p_contains_phi boolean default false
) returns table (document_id uuid, storage_key text)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare v_doc stratos.account_documents; v_version int := 1;
begin
  if not stratos.can_write() then raise exception 'Not allowed' using errcode = '42501'; end if;
  if not exists (select 1 from stratos.accounts a where a.id = p_account and a.tenant_id = stratos.current_tenant_id()) then
    raise exception 'Account not found' using errcode = '42501';
  end if;
  if p_supersedes is not null then
    select d.version + 1 into v_version from stratos.account_documents d
    where d.id = p_supersedes and d.account_id = p_account;
  end if;
  insert into stratos.account_documents (tenant_id, account_id, opportunity_id, category, title, file_name, mime_type,
    size_bytes, tags, supersedes_id, version, contains_phi)
  values (stratos.current_tenant_id(), p_account, p_opportunity, p_category, p_title, p_file_name, p_mime_type,
    p_size_bytes, coalesce(p_tags, '{}'), p_supersedes, coalesce(v_version, 1), p_contains_phi)
  returning * into v_doc;
  return query select v_doc.id, v_doc.storage_key;
end $$;

-- Step 2: after the blob upload succeeds the app confirms it (with the file's hash). Logs the upload.
create function stratos.confirm_document_upload(p_document uuid, p_sha256 text default null,
                                                p_ip_hash text default null, p_user_agent text default null)
returns void
language plpgsql security definer set search_path = '' as $$
declare v_doc stratos.account_documents;
begin
  if not stratos.can_write() then raise exception 'Not allowed' using errcode = '42501'; end if;
  update stratos.account_documents set status = 'ready', sha256 = p_sha256
  where id = p_document and tenant_id = stratos.current_tenant_id() and status = 'pending'
  returning * into v_doc;
  if not found then raise exception 'Document not found' using errcode = '42501'; end if;
  insert into stratos.document_access_log (tenant_id, document_id, account_id, user_id, action, ip_hash, user_agent)
  values (v_doc.tenant_id, v_doc.id, v_doc.account_id, stratos.current_user_id(), 'upload', p_ip_hash, left(p_user_agent, 300));
end $$;

-- Every view, download, delete or restore goes through here. Returns the storage key (null for delete) so the
-- app can sign a URL valid until p_expires_at; the access is logged first, in the same transaction.
create function stratos.document_access(p_document uuid, p_action text, p_expires_at timestamptz default null,
                                        p_ip_hash text default null, p_user_agent text default null)
returns text
language plpgsql security definer set search_path = '' as $$
declare v_doc stratos.account_documents;
begin
  if p_action not in ('view', 'download', 'delete', 'restore') then
    raise exception 'Unknown action %', p_action using errcode = '22023';
  end if;
  select * into v_doc from stratos.account_documents
  where id = p_document and (stratos.is_service() or tenant_id = stratos.current_tenant_id()) for update;
  if not found then raise exception 'Document not found' using errcode = '42501'; end if;
  if p_action in ('view', 'download') and v_doc.status <> 'ready' then
    raise exception 'Document not available' using errcode = '42501';
  end if;
  if p_action = 'delete' and not stratos.is_service() and not stratos.can_write() then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_action = 'restore' and not stratos.is_service() and not stratos.is_tenant_admin() then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_expires_at is not null and p_expires_at > now() + interval '15 minutes' then
    raise exception 'Signed URLs may live at most 15 minutes' using errcode = '22023';
  end if;

  insert into stratos.document_access_log (tenant_id, document_id, account_id, user_id, action, ip_hash, user_agent, url_expires_at)
  values (v_doc.tenant_id, v_doc.id, v_doc.account_id, stratos.current_user_id(), p_action, p_ip_hash,
          left(p_user_agent, 300), p_expires_at);

  if p_action = 'delete' then
    update stratos.account_documents set status = 'deleted', deleted_at = now(), deleted_by = stratos.current_user_id()
    where id = v_doc.id;
    return null;
  elsif p_action = 'restore' then
    update stratos.account_documents set status = 'ready', deleted_at = null, deleted_by = null where id = v_doc.id;
    return null;
  end if;
  return v_doc.storage_key;
end $$;

-- ---------------------------------------------------------------------------
-- Contacts: consent and erasure (same lifecycle as leads)
-- ---------------------------------------------------------------------------

alter table stratos.erasure_requests add column contact_id uuid;

create function stratos.on_contact_change() returns trigger
language plpgsql as $$
begin
  if tg_op = 'UPDATE' and new.consent_status is distinct from old.consent_status then
    new.consent_updated_at := now();
  end if;
  -- One primary contact per account: promoting one demotes the others.
  return new;
end $$;
create trigger contacts_consent_stamp before update on stratos.contacts
  for each row execute function stratos.on_contact_change();

create function stratos.after_contact_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.consent_status = 'erasure_requested' and old.consent_status is distinct from new.consent_status then
    insert into stratos.erasure_requests (tenant_id, contact_id, subject_hash, requested_by)
    values (new.tenant_id, new.id,
            encode(sha256(convert_to(coalesce(lower(new.email), '') || '|' || coalesce(new.phone, ''), 'UTF8')), 'hex'),
            stratos.current_user_id());
  end if;
  return null;
end $$;
create trigger contacts_after_change after update on stratos.contacts
  for each row execute function stratos.after_contact_change();

create function stratos.set_primary_contact(p_contact uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_account uuid;
begin
  if not stratos.can_write() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select account_id into v_account from stratos.contacts where id = p_contact and tenant_id = stratos.current_tenant_id();
  if v_account is null then raise exception 'Contact not found or has no account' using errcode = '42501'; end if;
  update stratos.contacts set is_primary = false where account_id = v_account and is_primary and id <> p_contact;
  update stratos.contacts set is_primary = true where id = p_contact;
end $$;

-- 0002's process_erasure, extended: a lead's erasure also erases the contacts converted from it; a contact can be
-- erased on its own.
create or replace function stratos.process_erasure(p_request uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_req stratos.erasure_requests;
begin
  if not stratos.is_service() then raise exception 'service only' using errcode = '42501'; end if;
  select * into v_req from stratos.erasure_requests where id = p_request and status = 'pending' for update skip locked;
  if not found then return; end if;
  if v_req.lead_id is not null then
    delete from stratos.contacts where tenant_id = v_req.tenant_id and source_lead_id = v_req.lead_id;
    -- Cascades to interactions, score_events, lead_cadence_state, cadence_dispatches, tickets, notes, activities.
    delete from stratos.leads where id = v_req.lead_id and tenant_id = v_req.tenant_id;
    update stratos.ai_tool_calls set args = '{}'::jsonb, result = '{}'::jsonb
    where tenant_id = v_req.tenant_id and lead_id = v_req.lead_id;
  end if;
  if v_req.contact_id is not null then
    delete from stratos.contacts where id = v_req.contact_id and tenant_id = v_req.tenant_id;
  end if;
  update stratos.erasure_requests set status = 'done', processed_at = now(), lead_id = null, contact_id = null
  where id = p_request;
end $$;

-- ---------------------------------------------------------------------------
-- Engagement score: replies, meetings and notes in the last 30 days (email opens and clicks join in 0008).
-- Service path, run by cron; cheap enough to run nightly for every account.
-- ---------------------------------------------------------------------------

create function stratos.refresh_account_engagement(p_tenant uuid default null) returns int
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
      ) as score
    from stratos.accounts a where p_tenant is null or a.tenant_id = p_tenant
  )
  update stratos.accounts a set engagement_score = s.score from scores s
  where a.id = s.id and a.engagement_score is distinct from s.score;
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------------------------------------------------------------------------
-- Customer 360 views. security_invoker, so the caller's RLS applies to every underlying table.
-- ---------------------------------------------------------------------------

create view stratos.account_summary with (security_invoker = true) as
select a.id as account_id, a.tenant_id, a.name, a.domain, a.lifecycle_stage, a.owner_id, a.health_score,
       a.engagement_score, a.last_activity_at, a.currency,
       coalesce(o.won_revenue, 0) as won_revenue,
       coalesce(o.open_pipeline, 0) as open_pipeline,
       coalesce(o.weighted_pipeline, 0) as weighted_pipeline,
       coalesce(o.open_count, 0) as open_opportunities,
       coalesce(o.other_currency_count, 0) as other_currency_opportunities,
       (select count(*) from stratos.contacts c where c.account_id = a.id) as contacts,
       (select count(*) from stratos.tickets t where t.account_id = a.id and t.status in ('open', 'pending')) as open_tickets
from stratos.accounts a
left join lateral (
  select sum(amount) filter (where status = 'won' and currency = a.currency) as won_revenue,
         sum(amount) filter (where status = 'open' and currency = a.currency) as open_pipeline,
         sum(weighted_amount) filter (where status = 'open' and currency = a.currency) as weighted_pipeline,
         count(*) filter (where status = 'open') as open_count,
         count(*) filter (where currency <> a.currency) as other_currency_count
  from stratos.opportunities where account_id = a.id
) o on true;

-- One chronological feed per account: calls (with AI sentiment), WhatsApp, SMS, email, chat, notes, meetings, tasks
-- and tickets, including the history of leads converted into this account.
create view stratos.account_timeline with (security_invoker = true) as
select coalesce(i.account_id, l.converted_account_id) as account_id, i.tenant_id, i.occurred_at as at,
       i.channel::text as kind, 'interactions'::text as source, i.id as source_id,
       i.direction::text as direction, coalesce(i.summary, left(i.body, 280)) as summary,
       i.sentiment::text as sentiment, i.actor_id, i.lead_id, i.contact_id, i.opportunity_id, false as pinned
from stratos.interactions i
left join stratos.leads l on l.id = i.lead_id
where coalesce(i.account_id, l.converted_account_id) is not null
union all
select coalesce(n.account_id, l.converted_account_id), n.tenant_id, n.created_at, 'note', 'notes', n.id, 'internal',
       left(n.body_md, 280), null, n.author_id, n.lead_id, n.contact_id, n.opportunity_id, n.pinned
from stratos.notes n
left join stratos.leads l on l.id = n.lead_id
where coalesce(n.account_id, l.converted_account_id) is not null
union all
select coalesce(x.account_id, l.converted_account_id), x.tenant_id,
       coalesce(x.starts_at, x.completed_at, x.created_at), x.type, 'activities', x.id, 'internal', x.title,
       null, x.owner_id, x.lead_id, x.contact_id, x.opportunity_id, false
from stratos.activities x
left join stratos.leads l on l.id = x.lead_id
where coalesce(x.account_id, l.converted_account_id) is not null
union all
select coalesce(t.account_id, l.converted_account_id), t.tenant_id, t.created_at, 'ticket', 'tickets', t.id, 'inbound',
       'T-' || t.number || ': ' || t.subject, null, t.assignee_id, t.lead_id, t.contact_id, null, false
from stratos.tickets t
left join stratos.leads l on l.id = t.lead_id
where coalesce(t.account_id, l.converted_account_id) is not null;

-- ---------------------------------------------------------------------------
-- Housekeeping triggers: updated_at, tenant stamping and freezing, creator, audit
-- ---------------------------------------------------------------------------

do $$
declare t text;
begin
  foreach t in array array['accounts', 'contacts', 'opportunities', 'activities', 'notes', 'account_documents'] loop
    execute format('create trigger %I before update on stratos.%I for each row execute function stratos.touch_updated_at()',
      t || '_touch', t);
  end loop;
  foreach t in array array['accounts', 'contacts', 'opportunity_stages', 'opportunities', 'opportunity_stage_history',
    'activities', 'notes', 'notifications', 'account_documents', 'document_access_log'] loop
    execute format('create trigger %I before insert on stratos.%I for each row execute function stratos.stamp_tenant()',
      t || '_stamp_tenant', t);
  end loop;
  foreach t in array array['accounts', 'contacts', 'opportunity_stages', 'opportunities', 'activities', 'notes',
    'notifications', 'account_documents'] loop
    execute format('create trigger %I before update on stratos.%I for each row execute function stratos.freeze_tenant()',
      t || '_freeze_tenant', t);
  end loop;
  foreach t in array array['accounts', 'contacts', 'opportunities', 'activities'] loop
    execute format('create trigger %I before insert on stratos.%I for each row execute function stratos.stamp_creator()',
      t || '_stamp_creator', t);
  end loop;
  foreach t in array array['accounts', 'contacts', 'opportunity_stages', 'opportunities', 'activities', 'notes',
    'account_documents'] loop
    execute format('create trigger zz_audit after insert or update or delete on stratos.%I
                    for each row execute function stratos.audit_row()', t);
  end loop;
end $$;

-- Personal and bulky fields: the audit log records only that they changed.
create or replace function stratos.audit_personal_fields() returns text[]
language sql immutable as $$
  select array['full_name', 'email', 'phone', 'body', 'transcript', 'summary', 'recording_url', 'consent_evidence',
               'custom_fields', 'source_meta', 'source_ref', 'subject', 'description', 'token_hash', 'token_prefix',
               'subject_hash', 'config', 'branding', 'error',
               -- Phase 2
               'body_md', 'body_html', 'body_text', 'billing_email', 'billing_address', 'tax_id', 'attendees',
               'external_refs', 'storage_key', 'sha256', 'search', 'meeting_url', 'location', 'secret_ciphertext',
               'sync_cursor', 'to_addresses', 'cc_addresses', 'from_address', 'segment', 'actions', 'conditions',
               'trigger_config', 'layout', 'lost_reason', 'next_step']
$$;

create or replace function stratos.audit_noise_fields() returns text[]
language sql immutable as $$
  select array['id', 'tenant_id', 'created_at', 'updated_at', 'created_by', 'conversion_probability',
               'baseline_probability', 'last_activity_at', 'last_inbound_at', 'last_decay_at', 'consent_updated_at',
               'next_step', 'next_run_at', 'locked_until', 'active_since', 'last_used_at', 'ai_status', 'ai_model',
               'ai_processed_at', 'due_by',
               -- Phase 2
               'engagement_score', 'weighted_amount', 'stage_changed_at', 'board_position', 'edited_at', 'pinned_at',
               'pinned_by', 'completed_by', 'cadence_status', 'last_synced_at', 'last_run_at', 'run_count']
$$;

-- ---------------------------------------------------------------------------
-- Row level security and grants
-- ---------------------------------------------------------------------------

do $$
declare t text;
begin
  foreach t in array array['accounts', 'contacts', 'opportunity_stages', 'opportunities', 'opportunity_stage_history',
    'activities', 'notes', 'notifications', 'account_documents', 'document_access_log'] loop
    execute format('alter table stratos.%I enable row level security', t);
  end loop;

  -- Settings: everyone reads, admins write.
  create policy "opportunity_stages: tenant read" on stratos.opportunity_stages for select to stratos_app
    using (tenant_id = stratos.current_tenant_id());
  create policy "opportunity_stages: admin write" on stratos.opportunity_stages for all to stratos_app
    using (tenant_id = stratos.current_tenant_id() and stratos.is_tenant_admin())
    with check (tenant_id = stratos.current_tenant_id() and stratos.is_tenant_admin());

  -- Working data: tenant reads, writers insert and update.
  foreach t in array array['accounts', 'contacts', 'opportunities', 'activities', 'notes', 'account_documents'] loop
    execute format($p$create policy "%1$s: tenant read" on stratos.%1$I for select to stratos_app
      using (tenant_id = stratos.current_tenant_id())$p$, t);
    execute format($p$create policy "%1$s: writers update" on stratos.%1$I for update to stratos_app
      using (tenant_id = stratos.current_tenant_id() and stratos.can_write())
      with check (tenant_id = stratos.current_tenant_id())$p$, t);
  end loop;
  -- Documents are inserted only through create_document_upload().
  foreach t in array array['accounts', 'contacts', 'opportunities', 'activities', 'notes'] loop
    execute format($p$create policy "%1$s: writers insert" on stratos.%1$I for insert to stratos_app
      with check (tenant_id = stratos.current_tenant_id() and stratos.can_write())$p$, t);
  end loop;
end $$;

-- Notes: only the author or an admin edits or deletes the text.
drop policy "notes: writers update" on stratos.notes;
create policy "notes: author or admin update" on stratos.notes for update to stratos_app
  using (tenant_id = stratos.current_tenant_id() and stratos.can_write()
         and (author_id = stratos.current_user_id() or stratos.is_tenant_admin()))
  with check (tenant_id = stratos.current_tenant_id());
create policy "notes: author or admin delete" on stratos.notes for delete to stratos_app
  using (tenant_id = stratos.current_tenant_id() and (author_id = stratos.current_user_id() or stratos.is_tenant_admin()));

-- Deletes: admins remove accounts and opportunities; writers remove activities. Contacts, like leads, are only
-- removed through erasure (consent_status = 'erasure_requested').
create policy "accounts: admin delete" on stratos.accounts for delete to stratos_app
  using (tenant_id = stratos.current_tenant_id() and stratos.is_tenant_admin());
create policy "opportunities: admin delete" on stratos.opportunities for delete to stratos_app
  using (tenant_id = stratos.current_tenant_id() and stratos.is_tenant_admin());
create policy "activities: writers delete" on stratos.activities for delete to stratos_app
  using (tenant_id = stratos.current_tenant_id() and stratos.can_write());

-- Deleted documents are visible to admins only (for restore).
drop policy "account_documents: tenant read" on stratos.account_documents;
create policy "account_documents: tenant read" on stratos.account_documents for select to stratos_app
  using (tenant_id = stratos.current_tenant_id() and (status <> 'deleted' or stratos.is_tenant_admin()));

-- Logs.
create policy "opportunity_stage_history: tenant read" on stratos.opportunity_stage_history for select to stratos_app
  using (tenant_id = stratos.current_tenant_id());
create policy "document_access_log: admin read" on stratos.document_access_log for select to stratos_app
  using (tenant_id = stratos.current_tenant_id() and stratos.is_tenant_admin());

-- Notifications: each person sees and marks read only their own.
create policy "notifications: own read" on stratos.notifications for select to stratos_app
  using (tenant_id = stratos.current_tenant_id() and user_id = stratos.current_user_id());
create policy "notifications: own mark read" on stratos.notifications for update to stratos_app
  using (tenant_id = stratos.current_tenant_id() and user_id = stratos.current_user_id())
  with check (tenant_id = stratos.current_tenant_id() and user_id = stratos.current_user_id());

grant select, insert, update, delete on stratos.opportunity_stages to stratos_app;
grant select on stratos.accounts, stratos.contacts, stratos.opportunities, stratos.activities, stratos.notes,
  stratos.opportunity_stage_history, stratos.document_access_log, stratos.notifications to stratos_app;
grant select, update (name, domain, industry, website, employee_count, annual_revenue, billing_email, billing_address,
  tax_id, currency, owner_id, lifecycle_stage, health_score, contains_phi, custom_fields, external_refs)
  on stratos.accounts to stratos_app;
grant insert (name, domain, industry, website, employee_count, annual_revenue, billing_email, billing_address,
  tax_id, currency, owner_id, lifecycle_stage, health_score, contains_phi, custom_fields, external_refs)
  on stratos.accounts to stratos_app;
grant insert (account_id, full_name, email, phone, job_title, owner_id, consent_status, consent_evidence,
  contains_phi, custom_fields, external_refs) on stratos.contacts to stratos_app;
grant update (account_id, full_name, email, phone, job_title, owner_id, consent_status, consent_evidence,
  contains_phi, custom_fields, external_refs) on stratos.contacts to stratos_app;
grant insert (account_id, primary_contact_id, name, stage_id, amount, currency, probability, expected_close_date,
  lost_reason, next_step, description, owner_id, lead_source, campaign_id, board_position, custom_fields)
  on stratos.opportunities to stratos_app;
grant update (account_id, primary_contact_id, name, stage_id, amount, currency, probability, expected_close_date,
  lost_reason, next_step, description, owner_id, campaign_id, board_position, custom_fields)
  on stratos.opportunities to stratos_app;
grant insert (type, lead_id, contact_id, account_id, opportunity_id, title, description, owner_id, due_at, priority,
  completed_at, starts_at, ends_at, location, meeting_url, meeting_status, attendees) on stratos.activities to stratos_app;
grant update (contact_id, account_id, opportunity_id, title, description, owner_id, due_at, priority, completed_at,
  starts_at, ends_at, location, meeting_url, meeting_status, attendees, calendar_ref) on stratos.activities to stratos_app;
grant insert (lead_id, contact_id, account_id, opportunity_id, body_md, mentions, pinned) on stratos.notes to stratos_app;
grant update (body_md, mentions) on stratos.notes to stratos_app;
grant update (read_at) on stratos.notifications to stratos_app;
-- Documents: every column but storage_key is readable; writers edit the descriptive fields.
grant select (id, tenant_id, account_id, opportunity_id, category, title, file_name, mime_type, size_bytes,
  storage_provider, sha256, version, supersedes_id, tags, contains_phi, status, search, uploaded_by, created_at, updated_at,
  deleted_at, deleted_by) on stratos.account_documents to stratos_app;
grant update (opportunity_id, category, title, tags, contains_phi) on stratos.account_documents to stratos_app;
grant delete on stratos.accounts, stratos.opportunities, stratos.activities, stratos.notes to stratos_app;
grant select on stratos.account_summary, stratos.account_timeline to stratos_app;

grant execute on function stratos.convert_lead(uuid, uuid, text, boolean, text, numeric, uuid, date),
  stratos.set_note_pinned(uuid, boolean), stratos.set_primary_contact(uuid),
  stratos.create_document_upload(uuid, text, text, text, text, bigint, uuid, text[], uuid, boolean),
  stratos.confirm_document_upload(uuid, text, text, text),
  stratos.document_access(uuid, text, timestamptz, text, text) to stratos_app;
-- New functions are executable by PUBLIC by default; only the grants above (and 0002's) stand.
revoke execute on all functions in schema stratos from public;
