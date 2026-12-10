-- Phase 2, part 3: no-code automations ("if this, then that"), configurable dashboards with their widget views,
-- and the Ask StratOS tool-call audit extended to the new records.
--
-- Automations run in Postgres, like the cadence stop rules: triggers on the source tables write an event to an
-- outbox (only when the tenant has an active automation for that event), and a service-path cron calls
-- stratos.process_automation_events(), which matches automations by jsonb containment on the event payload and
-- performs the actions. Each automation runs in its own sub-transaction, so one failing rule never blocks others,
-- and events raised by an automation's own actions carry a depth that stops loops after 3 hops.

-- ---------------------------------------------------------------------------
-- Automations
-- ---------------------------------------------------------------------------

create function stratos.automation_trigger_types() returns text[]
language sql immutable as $$
  select array['lead_created', 'opportunity_stage_changed', 'campaign_link_clicked', 'call_sentiment_negative',
               'document_uploaded']
$$;

create function stratos.automation_actions_valid(p_actions jsonb) returns boolean
language sql immutable as $$
  select jsonb_typeof(p_actions) = 'array'
     and jsonb_array_length(p_actions) between 1 and 10
     and not exists (
       select 1 from jsonb_array_elements(p_actions) a
       where a ->> 'type' is null
          or a ->> 'type' not in ('create_task', 'send_notification', 'enroll_in_cadence', 'update_health_score',
                                  'move_opportunity_stage'))
$$;

create table stratos.automations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references stratos.tenants (id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  description text,
  active boolean not null default true,
  trigger_type text not null check (trigger_type = any (stratos.automation_trigger_types())),
  -- Filter: the event payload must contain this object, e.g. {"to_stage_key": "negotiation"},
  -- {"campaign_id": "..."}, {"category": "nda"}, {"source": "website_form"}. {} matches every event.
  trigger_config jsonb not null default '{}' check (jsonb_typeof(trigger_config) = 'object'),
  -- Ordered list. Each: {"type": ..., ...params}
  --   create_task             {"title", "due_in_hours": 24, "priority": "high", "assign_to": "owner" | <user id>}
  --   send_notification       {"title", "body", "to": "owner" | "admins" | <user id>}
  --   enroll_in_cadence       {"cadence_id"}
  --   update_health_score     {"delta": -10} or {"set": 40}
  --   move_opportunity_stage  {"stage_key": "negotiation"}
  actions jsonb not null check (stratos.automation_actions_valid(actions)),
  last_run_at timestamptz,
  run_count int not null default 0,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id)
);
create index automations_tenant_trigger_idx on stratos.automations (tenant_id, trigger_type) where active;

create table stratos.automation_events (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references stratos.tenants (id) on delete cascade,
  type text not null check (type = any (stratos.automation_trigger_types())),
  entity text not null,
  entity_id uuid not null,
  payload jsonb not null default '{}',
  depth smallint not null default 0,
  created_at timestamptz not null default now(),
  locked_until timestamptz,
  processed_at timestamptz
);
create index automation_events_pending_idx on stratos.automation_events (created_at) where processed_at is null;

create table stratos.automation_runs (
  id bigint generated always as identity primary key,
  tenant_id uuid not null,
  automation_id uuid not null,
  event_id bigint not null references stratos.automation_events (id) on delete cascade,
  status text not null check (status in ('done', 'failed')),
  result jsonb not null default '[]',
  error text,
  ran_at timestamptz not null default now(),
  unique (automation_id, event_id),
  foreign key (automation_id, tenant_id) references stratos.automations (id, tenant_id) on delete cascade
);
create index automation_runs_automation_idx on stratos.automation_runs (automation_id, ran_at desc);

-- Writes an event to the outbox, but only if some active automation listens for it, and never past depth 3.
create function stratos.emit_automation_event(p_tenant uuid, p_type text, p_entity text, p_entity_id uuid, p_payload jsonb)
returns void
language plpgsql security definer set search_path = '' as $$
declare v_depth int := coalesce(nullif(current_setting('stratos.automation_depth', true), '')::int, 0);
begin
  if v_depth >= 3 then return; end if;
  if not exists (select 1 from stratos.automations a where a.tenant_id = p_tenant and a.trigger_type = p_type and a.active) then
    return;
  end if;
  insert into stratos.automation_events (tenant_id, type, entity, entity_id, payload, depth)
  values (p_tenant, p_type, p_entity, p_entity_id, jsonb_strip_nulls(p_payload), v_depth);
end $$;

-- Event sources ---------------------------------------------------------------

create function stratos.emit_lead_created() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform stratos.emit_automation_event(new.tenant_id, 'lead_created', 'leads', new.id, jsonb_build_object(
    'lead_id', new.id, 'source', new.source, 'owner_id', new.owner_id,
    'stage_key', (select key from stratos.pipeline_stages where id = new.stage_id)));
  return null;
end $$;
create trigger zz_automation_lead_created after insert on stratos.leads
  for each row execute function stratos.emit_lead_created();

create function stratos.emit_opportunity_stage_changed() returns trigger
language plpgsql security definer set search_path = '' as $$
declare o stratos.opportunities;
begin
  if new.from_stage_id is null then return null; end if; -- creation is not a stage change
  select * into o from stratos.opportunities where id = new.opportunity_id;
  perform stratos.emit_automation_event(new.tenant_id, 'opportunity_stage_changed', 'opportunities', new.opportunity_id,
    jsonb_build_object('opportunity_id', o.id, 'account_id', o.account_id, 'owner_id', o.owner_id, 'status', o.status,
      'contact_id', o.primary_contact_id,
      'from_stage_key', (select key from stratos.opportunity_stages where id = new.from_stage_id),
      'to_stage_key', (select key from stratos.opportunity_stages where id = new.to_stage_id)));
  return null;
end $$;
create trigger zz_automation_stage_changed after insert on stratos.opportunity_stage_history
  for each row execute function stratos.emit_opportunity_stage_changed();

create function stratos.emit_campaign_link_clicked() returns trigger
language plpgsql security definer set search_path = '' as $$
declare m stratos.email_messages;
begin
  if new.type <> 'click' or new.is_bot or new.campaign_id is null then return null; end if;
  select * into m from stratos.email_messages where id = new.email_message_id;
  perform stratos.emit_automation_event(new.tenant_id, 'campaign_link_clicked', 'campaigns', new.campaign_id,
    jsonb_build_object('campaign_id', new.campaign_id, 'email_message_id', m.id, 'lead_id', m.lead_id,
      'contact_id', m.contact_id, 'account_id', m.account_id, 'url', new.url,
      'owner_id', coalesce((select owner_id from stratos.leads where id = m.lead_id),
                           (select owner_id from stratos.contacts where id = m.contact_id))));
  return null;
end $$;
create trigger zz_automation_link_clicked after insert on stratos.email_events
  for each row execute function stratos.emit_campaign_link_clicked();

create function stratos.emit_call_sentiment_negative() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.channel <> 'call' or new.sentiment is distinct from 'negative'
     or (tg_op = 'UPDATE' and old.sentiment is not distinct from new.sentiment) then
    return null;
  end if;
  perform stratos.emit_automation_event(new.tenant_id, 'call_sentiment_negative', 'interactions', new.id,
    jsonb_build_object('interaction_id', new.id, 'lead_id', new.lead_id, 'contact_id', new.contact_id,
      'account_id', new.account_id, 'opportunity_id', new.opportunity_id,
      'owner_id', coalesce((select owner_id from stratos.leads where id = new.lead_id),
                           (select owner_id from stratos.accounts where id = new.account_id))));
  return null;
end $$;
create trigger zz_automation_negative_call after insert or update of sentiment on stratos.interactions
  for each row execute function stratos.emit_call_sentiment_negative();

create function stratos.emit_document_uploaded() returns trigger
language plpgsql security definer set search_path = '' as $$
declare d stratos.account_documents;
begin
  if new.action <> 'upload' then return null; end if;
  select * into d from stratos.account_documents where id = new.document_id;
  perform stratos.emit_automation_event(new.tenant_id, 'document_uploaded', 'account_documents', new.document_id,
    jsonb_build_object('document_id', d.id, 'account_id', d.account_id, 'opportunity_id', d.opportunity_id,
      'category', d.category, 'uploaded_by', d.uploaded_by,
      'owner_id', (select owner_id from stratos.accounts where id = d.account_id)));
  return null;
end $$;
create trigger zz_automation_document_uploaded after insert on stratos.document_access_log
  for each row execute function stratos.emit_document_uploaded();

-- Runner ------------------------------------------------------------------------

-- Performs one automation's actions for one event. Returns a summary of what it did.
create function stratos.run_automation_actions(a stratos.automations, e stratos.automation_events) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  act jsonb;
  v_result jsonb := '[]';
  v_user text;
  v_id uuid;
  v_stage uuid;
  p jsonb := e.payload;
begin
  for act in select * from jsonb_array_elements(a.actions) loop
    case act ->> 'type'
    when 'create_task' then
      v_user := case when coalesce(act ->> 'assign_to', 'owner') = 'owner' then p ->> 'owner_id' else act ->> 'assign_to' end;
      if v_user is not null and not exists (select 1 from stratos.tenant_members m
                                            where m.tenant_id = e.tenant_id and m.user_id = v_user and m.active) then
        v_user := null;
      end if;
      insert into stratos.activities (tenant_id, type, lead_id, contact_id, account_id, opportunity_id, title, description,
                                      owner_id, priority, due_at)
      values (e.tenant_id, 'task',
        (p ->> 'lead_id')::uuid, (p ->> 'contact_id')::uuid, (p ->> 'account_id')::uuid, (p ->> 'opportunity_id')::uuid,
        coalesce(act ->> 'title', 'Follow up'), 'Created by automation: ' || a.name, v_user,
        coalesce(act ->> 'priority', 'medium'),
        now() + make_interval(hours => coalesce((act ->> 'due_in_hours')::int, 24)))
      returning id into v_id;
      v_result := v_result || jsonb_build_object('type', 'create_task', 'activity_id', v_id);

    when 'send_notification' then
      insert into stratos.notifications (tenant_id, user_id, kind, title, body, link, entity, entity_id)
      select e.tenant_id, m.user_id, 'automation', coalesce(act ->> 'title', a.name), act ->> 'body',
             case e.entity when 'leads' then '/leads/' || e.entity_id
                           when 'opportunities' then '/opportunities/' || e.entity_id
                           when 'account_documents' then '/accounts/' || (p ->> 'account_id') || '/documents'
                           when 'campaigns' then '/campaigns/' || e.entity_id
                           else case when p ? 'account_id' then '/accounts/' || (p ->> 'account_id') end end,
             e.entity, e.entity_id
      from stratos.tenant_members m
      where m.tenant_id = e.tenant_id and m.active
        and case coalesce(act ->> 'to', 'owner')
              when 'owner' then m.user_id = p ->> 'owner_id'
              when 'admins' then m.role in ('owner', 'admin')
              else m.user_id = act ->> 'to' end;
      v_result := v_result || jsonb_build_object('type', 'send_notification');

    when 'enroll_in_cadence' then
      if p ->> 'contact_id' is not null then
        insert into stratos.lead_cadence_state (tenant_id, contact_id, cadence_id)
        select e.tenant_id, (p ->> 'contact_id')::uuid, c.id from stratos.cadences c
        where c.id = (act ->> 'cadence_id')::uuid and c.tenant_id = e.tenant_id and c.active
        on conflict do nothing returning id into v_id;
      elsif p ->> 'lead_id' is not null then
        insert into stratos.lead_cadence_state (tenant_id, lead_id, cadence_id)
        select e.tenant_id, (p ->> 'lead_id')::uuid, c.id from stratos.cadences c
        where c.id = (act ->> 'cadence_id')::uuid and c.tenant_id = e.tenant_id and c.active
        on conflict do nothing returning id into v_id;
      end if;
      v_result := v_result || jsonb_build_object('type', 'enroll_in_cadence', 'state_id', v_id);
      v_id := null;

    when 'update_health_score' then
      update stratos.accounts set health_score = greatest(0, least(100,
        coalesce((act ->> 'set')::numeric, health_score + coalesce((act ->> 'delta')::numeric, 0))))
      where id = (p ->> 'account_id')::uuid and tenant_id = e.tenant_id;
      v_result := v_result || jsonb_build_object('type', 'update_health_score', 'account_id', p ->> 'account_id');

    when 'move_opportunity_stage' then
      select id into v_stage from stratos.opportunity_stages where tenant_id = e.tenant_id and key = act ->> 'stage_key';
      if v_stage is null then raise exception 'Unknown stage %', act ->> 'stage_key'; end if;
      update stratos.opportunities set stage_id = v_stage
      where id = (p ->> 'opportunity_id')::uuid and tenant_id = e.tenant_id and stage_id <> v_stage;
      v_result := v_result || jsonb_build_object('type', 'move_opportunity_stage', 'stage_key', act ->> 'stage_key');
    end case;
  end loop;
  return v_result;
end $$;

-- Cron (service path): processes pending events. Returns the number of automation runs.
create function stratos.process_automation_events(p_limit int default 200) returns int
language plpgsql security definer set search_path = '' as $$
declare
  e stratos.automation_events;
  a stratos.automations;
  v_result jsonb;
  n int := 0;
begin
  if not stratos.is_service() then raise exception 'service only' using errcode = '42501'; end if;
  for e in
    select * from stratos.automation_events
    where processed_at is null and (locked_until is null or locked_until < now())
    order by id limit p_limit for update skip locked
  loop
    perform set_config('stratos.automation_depth', (e.depth + 1)::text, true);
    for a in
      select * from stratos.automations
      where tenant_id = e.tenant_id and trigger_type = e.type and active and e.payload @> trigger_config
        and not exists (select 1 from stratos.automation_runs r where r.automation_id = automations.id and r.event_id = e.id)
      order by created_at
    loop
      begin
        v_result := stratos.run_automation_actions(a, e);
        insert into stratos.automation_runs (tenant_id, automation_id, event_id, status, result)
        values (e.tenant_id, a.id, e.id, 'done', v_result);
      exception when others then
        insert into stratos.automation_runs (tenant_id, automation_id, event_id, status, error)
        values (e.tenant_id, a.id, e.id, 'failed', left(sqlerrm, 1000));
      end;
      update stratos.automations set last_run_at = now(), run_count = run_count + 1 where id = a.id;
      n := n + 1;
    end loop;
    update stratos.automation_events set processed_at = now() where id = e.id;
  end loop;
  perform set_config('stratos.automation_depth', '0', true);
  return n;
end $$;

-- ---------------------------------------------------------------------------
-- Dashboards
-- ---------------------------------------------------------------------------

create function stratos.dashboard_widgets() returns text[]
language sql immutable as $$
  select array['pipeline_funnel', 'revenue_forecast', 'campaign_roi_leaderboard', 'rep_activity_leaderboard',
               'lead_source_conversion', 'open_tasks', 'account_health']
$$;

create function stratos.dashboard_layout_valid(p_layout jsonb) returns boolean
language sql immutable as $$
  select jsonb_typeof(p_layout) = 'array'
     and jsonb_array_length(p_layout) <= 24
     and not exists (select 1 from jsonb_array_elements(p_layout) w
                     where not (w ->> 'widget' = any (stratos.dashboard_widgets())))
$$;

create table stratos.dashboards (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references stratos.tenants (id) on delete cascade,
  owner_id text references public."user" (id) on delete cascade, -- null = shared with the workspace (admins edit)
  name text not null check (length(trim(name)) > 0),
  is_default boolean not null default false,
  -- [{"widget": "pipeline_funnel", "x": 0, "y": 0, "w": 6, "h": 4, "config": {"owner_id": "...", "months": 6}}]
  layout jsonb not null default '[]' check (stratos.dashboard_layout_valid(layout)),
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, tenant_id)
);
create unique index dashboards_one_default_uidx on stratos.dashboards (tenant_id, coalesce(owner_id, '')) where is_default;

-- Widget views (security_invoker: the caller's RLS applies) -----------------------

create view stratos.dash_pipeline_funnel with (security_invoker = true) as
select s.tenant_id, s.id as stage_id, s.key, s.name, s.position, s.is_won, s.is_lost,
       count(o.id) as opportunities,
       coalesce(sum(o.amount), 0) as amount,
       coalesce(sum(o.weighted_amount), 0) as weighted_amount,
       -- Everything that ever reached this stage, for conversion between stages.
       (select count(distinct h.opportunity_id) from stratos.opportunity_stage_history h where h.to_stage_id = s.id) as ever_reached
from stratos.opportunity_stages s
left join stratos.opportunities o on o.stage_id = s.id
group by s.id;

create view stratos.dash_revenue_forecast with (security_invoker = true) as
select tenant_id, month, currency,
       sum(weighted) as weighted_forecast,
       sum(best_case) as best_case,
       sum(won) as closed_won
from (
  select tenant_id, date_trunc('month', expected_close_date)::date as month, currency,
         weighted_amount as weighted, coalesce(amount, 0) as best_case, 0::numeric as won
  from stratos.opportunities where status = 'open' and expected_close_date is not null
  union all
  select tenant_id, date_trunc('month', closed_at)::date, currency, 0, 0, coalesce(amount, 0)
  from stratos.opportunities where status = 'won'
) x
group by tenant_id, month, currency;

-- A teammate's name, only for members of the caller's current tenant (stratos_app cannot read the user table).
create function stratos.member_name(p_user text) returns text
language sql stable security definer set search_path = '' as $$
  select u.name from public."user" u
  join stratos.tenant_members m on m.user_id = u.id and m.tenant_id = stratos.current_tenant_id() and m.active
  where u.id = p_user
$$;

create view stratos.dash_rep_activity_30d with (security_invoker = true) as
select m.tenant_id, m.user_id, coalesce(m.display_name, stratos.member_name(m.user_id)) as name,
  (select count(*) from stratos.interactions i where i.actor_id = m.user_id and i.tenant_id = m.tenant_id
     and i.channel = 'call' and i.occurred_at > now() - interval '30 days') as calls,
  (select count(*) from stratos.email_messages e where e.created_by = m.user_id and e.tenant_id = m.tenant_id
     and e.kind = 'one_to_one' and e.sent_at > now() - interval '30 days') as emails_sent,
  (select count(*) from stratos.activities x where x.owner_id = m.user_id and x.tenant_id = m.tenant_id and x.type = 'meeting'
     and x.meeting_status = 'completed' and x.starts_at > now() - interval '30 days') as meetings_held,
  (select count(*) from stratos.activities x where x.completed_by = m.user_id and x.tenant_id = m.tenant_id and x.type = 'task'
     and x.completed_at > now() - interval '30 days') as tasks_completed,
  (select count(*) from stratos.notes n where n.author_id = m.user_id and n.tenant_id = m.tenant_id
     and n.created_at > now() - interval '30 days') as notes,
  (select count(*) from stratos.opportunities o where o.owner_id = m.user_id and o.tenant_id = m.tenant_id
     and o.status = 'won' and o.closed_at > now() - interval '30 days') as deals_won,
  (select coalesce(sum(o.amount), 0) from stratos.opportunities o where o.owner_id = m.user_id and o.tenant_id = m.tenant_id
     and o.status = 'won' and o.closed_at > now() - interval '30 days') as revenue_won
from stratos.tenant_members m
where m.active and m.tenant_id = stratos.current_tenant_id();

create view stratos.dash_lead_source_conversion with (security_invoker = true) as
select tenant_id, source,
       count(*) as leads,
       count(*) filter (where status = 'converted') as converted,
       count(*) filter (where status = 'won' or (status = 'converted' and exists (
         select 1 from stratos.opportunities o where o.source_lead_id = l.id and o.status = 'won'))) as won,
       round(100.0 * count(*) filter (where status in ('converted', 'won')) / nullif(count(*), 0), 2) as conversion_rate
from stratos.leads l
group by tenant_id, source;

-- ---------------------------------------------------------------------------
-- Ask StratOS: tool calls on the new records are audited like lead tools (arguments PII-masked by the app).
-- ---------------------------------------------------------------------------

alter table stratos.ai_tool_calls
  add column account_id uuid,
  add column opportunity_id uuid,
  add column contact_id uuid;
create index ai_tool_calls_account_idx on stratos.ai_tool_calls (account_id) where account_id is not null;

alter table stratos.ai_usage drop constraint if exists ai_usage_purpose_check;
alter table stratos.ai_usage add constraint ai_usage_purpose_check
  check (purpose in ('transcription', 'sentiment', 'chat', 'summary', 'agent', 'document_search'));

-- ---------------------------------------------------------------------------
-- Housekeeping, RLS, grants
-- ---------------------------------------------------------------------------

create trigger automations_touch before update on stratos.automations for each row execute function stratos.touch_updated_at();
create trigger dashboards_touch before update on stratos.dashboards for each row execute function stratos.touch_updated_at();
do $$
declare t text;
begin
  foreach t in array array['automations', 'automation_events', 'automation_runs', 'dashboards'] loop
    execute format('create trigger %I before insert on stratos.%I for each row execute function stratos.stamp_tenant()',
      t || '_stamp_tenant', t);
    execute format('alter table stratos.%I enable row level security', t);
  end loop;
  foreach t in array array['automations', 'dashboards'] loop
    execute format('create trigger %I before update on stratos.%I for each row execute function stratos.freeze_tenant()',
      t || '_freeze_tenant', t);
    execute format('create trigger %I before insert on stratos.%I for each row execute function stratos.stamp_creator()',
      t || '_stamp_creator', t);
    execute format('create trigger zz_audit after insert or update or delete on stratos.%I
                    for each row execute function stratos.audit_row()', t);
  end loop;
end $$;

-- Automations: everyone sees them, admins build them.
create policy "automations: tenant read" on stratos.automations for select to stratos_app
  using (tenant_id = stratos.current_tenant_id());
create policy "automations: admin write" on stratos.automations for all to stratos_app
  using (tenant_id = stratos.current_tenant_id() and stratos.is_tenant_admin())
  with check (tenant_id = stratos.current_tenant_id() and stratos.is_tenant_admin());
create policy "automation_runs: admin read" on stratos.automation_runs for select to stratos_app
  using (tenant_id = stratos.current_tenant_id() and stratos.is_tenant_admin());
create policy "automation_events: admin read" on stratos.automation_events for select to stratos_app
  using (tenant_id = stratos.current_tenant_id() and stratos.is_tenant_admin());

-- Dashboards: shared ones are visible to all and edited by admins; personal ones only by their owner.
create policy "dashboards: read shared or own" on stratos.dashboards for select to stratos_app
  using (tenant_id = stratos.current_tenant_id() and (owner_id is null or owner_id = stratos.current_user_id()));
create policy "dashboards: write own or admin shared" on stratos.dashboards for all to stratos_app
  using (tenant_id = stratos.current_tenant_id()
         and (owner_id = stratos.current_user_id() or (owner_id is null and stratos.is_tenant_admin())))
  with check (tenant_id = stratos.current_tenant_id()
              and (owner_id = stratos.current_user_id() or (owner_id is null and stratos.is_tenant_admin())));

grant select on stratos.automations, stratos.automation_runs, stratos.automation_events, stratos.dashboards to stratos_app;
grant insert (name, description, active, trigger_type, trigger_config, actions),
      update (name, description, active, trigger_type, trigger_config, actions) on stratos.automations to stratos_app;
grant delete on stratos.automations, stratos.dashboards to stratos_app;
grant insert (owner_id, name, is_default, layout), update (name, is_default, layout) on stratos.dashboards to stratos_app;
grant select on stratos.dash_pipeline_funnel, stratos.dash_revenue_forecast, stratos.dash_rep_activity_30d,
  stratos.dash_lead_source_conversion to stratos_app;
grant insert (account_id, opportunity_id, contact_id) on stratos.ai_tool_calls to stratos_app;

revoke execute on all functions in schema stratos from public;
grant execute on function stratos.automation_trigger_types(), stratos.automation_actions_valid(jsonb),
  stratos.dashboard_widgets(), stratos.dashboard_layout_valid(jsonb), stratos.member_name(text) to stratos_app;
