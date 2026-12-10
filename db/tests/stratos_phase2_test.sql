-- StratOS Phase 2 checks: accounts, contacts, opportunities, conversion, activities, notes, document vault,
-- email tracking, reply / unsubscribe-aware cadences, campaigns and attribution, automations, dashboards.
-- Runs after stratos_rls_test.sql in the same scratch database, with its own users and workspaces.
\set ON_ERROR_STOP 1

insert into "user" (id, name, email, "emailVerified") values
  ('p-a-owner', 'PA Owner', 'owner@pa.test', true),
  ('p-a-rep', 'PA Rep', 'rep@pa.test', true),
  ('p-a-rep2', 'PA Rep Two', 'rep2@pa.test', true),
  ('p-a-viewer', 'PA Viewer', 'viewer@pa.test', true),
  ('p-b-owner', 'PB Owner', 'owner@pb.test', true);

create function pg_temp.as_user(p_user text, p_tenant uuid default null) returns void language plpgsql as $$
begin
  perform set_config('app.user_id', p_user, true);
  perform set_config('app.tenant_id', coalesce(p_tenant::text, ''), true);
  execute 'set local role stratos_app';
end $$;
create function pg_temp.expect(ok boolean, msg text) returns void language plpgsql as $$
begin if not coalesce(ok, false) then raise exception 'FAILED: %', msg; end if; end $$;
create function pg_temp.fails(p_sql text, msg text) returns void language plpgsql as $$
begin
  begin execute p_sql; exception when others then return; end;
  raise exception 'FAILED (should have been refused): %', msg;
end $$;
grant execute on function pg_temp.expect(boolean, text), pg_temp.fails(text, text) to stratos_app;

-- Workspaces. Existing workspaces were back-filled with opportunity stages; new ones are seeded.
select pg_temp.expect((select count(*) from stratos.opportunity_stages s join stratos.tenants t on t.id = s.tenant_id
                       where t.slug = 'acme') = 5, 'existing workspace got default opportunity stages');
begin;
select pg_temp.as_user('p-a-owner');
create temp table pa as select stratos.create_tenant('PA', 'pa-works', 'it_consulting_saas') as id;
commit;
begin;
select pg_temp.as_user('p-b-owner');
create temp table pb as select stratos.create_tenant('PB', 'pb-works', 'tech_support') as id;
commit;
grant select on pa, pb to stratos_app;
insert into stratos.tenant_members (tenant_id, user_id, role)
  select id, 'p-a-rep', 'sales_rep'::stratos.member_role from pa union all
  select id, 'p-a-rep2', 'sales_rep' from pa union all
  select id, 'p-a-viewer', 'viewer' from pa;
select pg_temp.expect((select count(*) from stratos.opportunity_stages where tenant_id = (select id from pa)) = 5,
                      'new workspace seeded with 5 opportunity stages');

-- ---------------------------------------------------------------------------
-- Lead -> account + contact + opportunity
-- ---------------------------------------------------------------------------
begin;
select pg_temp.as_user('p-a-rep', (select id from pa));
insert into stratos.leads (full_name, email, phone, company, source, consent_status, contract_value, owner_id)
  values ('Priya Shah', 'priya@globex.test', '+919800000101', 'Globex', 'website_form', 'granted', 500000, 'p-a-rep');
insert into stratos.interactions (lead_id, channel, direction, answered, duration_seconds, actor_id)
  select id, 'call', 'outbound', true, 120, 'p-a-rep' from stratos.leads where email = 'priya@globex.test';
insert into stratos.lead_cadence_state (lead_id, cadence_id)
  select l.id, c.id from stratos.leads l, stratos.cadences c where l.email = 'priya@globex.test';
create temp table conv as
  select * from stratos.convert_lead((select id from stratos.leads where email = 'priya@globex.test'));
commit;
grant select on conv to stratos_app;

begin;
select pg_temp.as_user('p-a-rep', (select id from pa));
select pg_temp.expect((select domain = 'globex.test' and name = 'Globex' and source_lead_id is not null
                       from stratos.accounts where id = (select account_id from conv)), 'account created from the email domain');
select pg_temp.expect((select is_primary and email = 'priya@globex.test' and consent_status = 'granted'
                       from stratos.contacts where id = (select contact_id from conv)), 'primary contact carries consent');
select pg_temp.expect((select o.probability = 10 and o.status = 'open' and o.amount = 500000 and s.key = 'discovery'
                       from stratos.opportunities o join stratos.opportunity_stages s on s.id = o.stage_id
                       where o.id = (select opportunity_id from conv)), 'opportunity opens in Discovery at 10%');
select pg_temp.expect((select status = 'converted' and converted_account_id = (select account_id from conv)
                       from stratos.leads where email = 'priya@globex.test'), 'lead marked converted and linked');
select pg_temp.expect((select cadence_status = 'STOPPED_CLOSED' from stratos.lead_cadence_state s
                       join stratos.leads l on l.id = s.lead_id where l.email = 'priya@globex.test'),
                      'converting stops the lead''s cadence');
select pg_temp.fails($$select stratos.convert_lead((select id from stratos.leads where email = 'priya@globex.test'))$$,
                     'a lead converts only once');
select pg_temp.fails($$update stratos.accounts set engagement_score = 99$$, 'engagement score is computed, not writable');
select pg_temp.fails($$insert into stratos.accounts (tenant_id, name) values ((select id from pb), 'x')$$,
                     'tenant_id is not writable');
-- A second lead from the same company joins the existing account.
insert into stratos.leads (full_name, email, company, source, consent_status)
  values ('Ravi Kumar', 'ravi@globex.test', 'Globex Ltd', 'referral', 'granted');
select pg_temp.fails($$update stratos.leads set status = 'converted' where email = 'ravi@globex.test'$$,
                     'status converted only through convert_lead');
select pg_temp.expect((select account_id = (select account_id from conv) and opportunity_id is null
                       from stratos.convert_lead((select id from stratos.leads where email = 'ravi@globex.test'),
                                                 p_create_opportunity => false)), 'domain match reuses the account');
select pg_temp.expect((select count(*) from stratos.contacts where account_id = (select account_id from conv) and is_primary) = 1,
                      'still one primary contact');
-- Free-mail addresses never become an account domain.
insert into stratos.leads (full_name, email, company, source) values ('Solo Founder', 'solo@gmail.com', 'Solo Labs', 'manual');
create temp table solo as select * from stratos.convert_lead((select id from stratos.leads where email = 'solo@gmail.com'));
select pg_temp.expect((select a.domain is null and a.name = 'Solo Labs' from solo c
                       join stratos.accounts a on a.id = c.account_id), 'free-mail domain ignored');
commit;

-- Isolation: other tenants, forged tenant ids and viewers.
begin;
select pg_temp.as_user('p-b-owner', (select id from pb));
select pg_temp.expect((select count(*) from stratos.accounts) + (select count(*) from stratos.contacts)
                      + (select count(*) from stratos.opportunities) + (select count(*) from stratos.account_summary)
                      + (select count(*) from stratos.account_timeline) = 0, 'tenant B sees no tenant A B2B data');
select pg_temp.fails($$select stratos.convert_lead((select lead_id from (select (select id from stratos.leads limit 0) as lead_id) x))$$,
                     'nothing to convert');
commit;
begin;
select pg_temp.as_user('p-b-owner', (select id from pa));
select pg_temp.expect((select count(*) from stratos.accounts) = 0, 'forged tenant id sees no accounts');
select pg_temp.fails($$insert into stratos.accounts (name) values ('intruder')$$, 'forged tenant id cannot insert');
commit;
begin;
select pg_temp.as_user('p-a-viewer', (select id from pa));
select pg_temp.expect((select count(*) from stratos.accounts) = 2, 'viewer reads accounts');
select pg_temp.fails($$insert into stratos.accounts (name) values ('nope')$$, 'viewer cannot create accounts');
select pg_temp.fails($$insert into stratos.notes (account_id, body_md) select id, 'x' from stratos.accounts limit 1$$,
                     'viewer cannot write notes');
commit;
-- Tenant B's owner cannot convert tenant A's lead even knowing its id.
create temp table a_lead as select id from stratos.leads where email = 'solo@gmail.com';
grant select on a_lead to stratos_app;
begin;
select pg_temp.as_user('p-b-owner', (select id from pb));
select pg_temp.fails($$select stratos.convert_lead((select id from a_lead))$$, 'cross-tenant conversion refused');
commit;

-- ---------------------------------------------------------------------------
-- Opportunity stages, history, win
-- ---------------------------------------------------------------------------
begin;
select pg_temp.as_user('p-a-rep', (select id from pa));
update stratos.opportunities set stage_id = (select id from stratos.opportunity_stages where key = 'negotiation')
  where id = (select opportunity_id from conv);
select pg_temp.expect((select probability = 70 and weighted_amount = 350000 from stratos.opportunities
                       where id = (select opportunity_id from conv)), 'stage move takes the stage probability');
update stratos.opportunities set probability = 60 where id = (select opportunity_id from conv);
select pg_temp.expect((select probability = 60 from stratos.opportunities where id = (select opportunity_id from conv)),
                      'rep can override probability');
select pg_temp.expect((select count(*) from stratos.opportunity_stage_history where opportunity_id = (select opportunity_id from conv)) = 2,
                      'stage history: create + move');
delete from stratos.opportunities;
select pg_temp.expect((select count(*) from stratos.opportunities) = 2, 'reps cannot delete opportunities (RLS: admins only)');
commit;

-- ---------------------------------------------------------------------------
-- Activities and notes
-- ---------------------------------------------------------------------------
begin;
select pg_temp.as_user('p-a-rep', (select id from pa));
select pg_temp.fails($$insert into stratos.activities (type, opportunity_id, title) select 'meeting', opportunity_id, 'Demo' from conv$$,
                     'a meeting needs start and end');
select pg_temp.fails($$insert into stratos.activities (type, title) values ('task', 'Orphan')$$, 'an activity needs a record');
insert into stratos.activities (type, opportunity_id, title, starts_at, ends_at, meeting_url, attendees)
  select 'meeting', opportunity_id, 'Pricing call', now() + interval '1 day', now() + interval '1 day 30 minutes',
         'https://meet.example.test/abc', jsonb_build_array(jsonb_build_object('contact_id', contact_id)) from conv;
insert into stratos.activities (type, opportunity_id, title, due_at) select 'task', opportunity_id, 'Send proposal', now() + interval '2 days' from conv;
select pg_temp.expect((select account_id = (select account_id from conv) and meeting_status = 'scheduled'
                       from stratos.activities where title = 'Pricing call'), 'meeting linked to the account through the opportunity');
select pg_temp.expect((select priority = 'medium' and owner_id = 'p-a-rep' from stratos.activities where title = 'Send proposal'),
                      'task defaults: medium priority, assigned to creator');
update stratos.activities set completed_at = now() where title = 'Send proposal';
select pg_temp.expect((select completed_by = 'p-a-rep' from stratos.activities where title = 'Send proposal'), 'completion stamped');

insert into stratos.notes (account_id, body_md, mentions)
  select account_id, '**Budget approved.** @PA Owner please review', array['p-a-owner', 'p-b-owner'] from conv;
select pg_temp.expect((select mentions = array['p-a-owner'] from stratos.notes), 'non-member mention dropped');
select pg_temp.expect((select count(*) from stratos.notifications) = 0, 'rep cannot read the owner''s notifications');
select stratos.set_note_pinned((select id from stratos.notes), true);
select pg_temp.expect((select pinned and pinned_by = 'p-a-rep' from stratos.notes), 'note pinned');
commit;
begin;
select pg_temp.as_user('p-a-owner', (select id from pa));
select pg_temp.expect((select count(*) from stratos.notifications where kind = 'mention') = 1, 'mentioned owner notified');
update stratos.notifications set read_at = now();
commit;
begin;
select pg_temp.as_user('p-a-rep2', (select id from pa));
update stratos.notes set body_md = 'rewritten';
select pg_temp.expect((select body_md <> 'rewritten' from stratos.notes), 'only the author or an admin edits a note');
select pg_temp.expect((select count(*) from stratos.account_timeline where account_id = (select account_id from conv)
                       and kind in ('call', 'note', 'meeting', 'task')) = 4,
                      '360 timeline: lead''s call, note, meeting and task');
select pg_temp.expect((select pinned from stratos.account_timeline where kind = 'note'), 'pinned note flagged on the timeline');
commit;

-- ---------------------------------------------------------------------------
-- Document vault
-- ---------------------------------------------------------------------------
begin;
select pg_temp.as_user('p-a-rep', (select id from pa));
create temp table up as select * from stratos.create_document_upload((select account_id from conv), 'nda', 'Mutual NDA',
  'Globex NDA (signed).pdf', 'application/pdf', 20480);
select pg_temp.expect((select storage_key like 'stratos-vault/' || (select id from pa) || '/' || (select account_id from conv) || '/%'
                       and storage_key like '%Globex_NDA_signed_.pdf' from up), 'key under stratos-vault/{tenant}/{account}/');
select pg_temp.fails($$select storage_key from stratos.account_documents$$, 'users cannot read storage keys directly');
select pg_temp.fails($$select stratos.document_access((select document_id from up), 'view')$$, 'pending upload cannot be viewed');
select stratos.confirm_document_upload((select document_id from up), repeat('a', 64), 'iphash', 'Mozilla/5.0');
select pg_temp.expect(stratos.document_access((select document_id from up), 'download', now() + interval '5 minutes', 'iphash', 'UA')
                      = (select storage_key from up), 'download returns the key for signing');
select pg_temp.fails($$select stratos.document_access((select document_id from up), 'view', now() + interval '2 hours')$$,
                     'signed URLs live at most 15 minutes');
select pg_temp.expect((select count(*) from stratos.document_access_log) = 0, 'reps cannot read the access log');
select pg_temp.expect((select count(*) from stratos.account_documents where search @@ plainto_tsquery('simple', 'nda')) = 1,
                      'documents are searchable by title and category');
commit;
grant select on up to stratos_app;
begin;
select pg_temp.as_user('p-a-viewer', (select id from pa));
select pg_temp.expect(stratos.document_access((select document_id from up), 'view') is not null, 'viewer can view');
select pg_temp.fails($$select stratos.document_access((select document_id from up), 'delete')$$, 'viewer cannot delete');
commit;
begin;
select pg_temp.as_user('p-b-owner', (select id from pb));
select pg_temp.fails($$select stratos.document_access((select document_id from up), 'view')$$, 'other tenant cannot open the file');
commit;
begin;
select pg_temp.as_user('p-a-rep', (select id from pa));
select stratos.document_access((select document_id from up), 'delete');
select pg_temp.expect((select count(*) from stratos.account_documents) = 0, 'deleted document hidden from reps');
commit;
begin;
select pg_temp.as_user('p-a-owner', (select id from pa));
select pg_temp.expect((select count(*) from stratos.account_documents where status = 'deleted') = 1, 'admin sees deleted document');
select pg_temp.expect((select array_agg(action order by id) from stratos.document_access_log)
                      = array['upload', 'download', 'view', 'delete'], 'every access logged in order');
select pg_temp.fails($$update stratos.document_access_log set action = 'view'$$, 'access log is append-only');
commit;

-- ---------------------------------------------------------------------------
-- Email: mailbox, 1-to-1 send, reply detection on a contact cadence
-- ---------------------------------------------------------------------------
begin;
select pg_temp.as_user('p-a-rep', (select id from pa));
insert into stratos.mailboxes (user_id, provider, from_address, display_name) values ('p-a-rep', 'gmail', 'rep@pa.test', 'PA Rep');
select pg_temp.fails($$insert into stratos.mailboxes (user_id, provider, from_address) values ('p-a-rep2', 'smtp', 'rep2@pa.test')$$,
                     'cannot connect a mailbox for someone else');
select pg_temp.fails($$select secret_ciphertext from stratos.mailboxes$$, 'mailbox secrets are not readable');
insert into stratos.lead_cadence_state (contact_id, cadence_id, mailbox_id)
  select (select contact_id from conv), c.id, m.id from stratos.cadences c, stratos.mailboxes m;
select pg_temp.expect((select cadence_status = 'ACTIVE' from stratos.lead_cadence_state where contact_id is not null),
                      'contact enrolled in the cadence');
create temp table m1 as select stratos.queue_email((select id from stratos.mailboxes), array['priya@globex.test'],
  'Proposal for Globex', '<p>Hi Priya, <a href="https://pa.test/proposal">proposal</a></p>', null,
  null, (select contact_id from conv), null, (select opportunity_id from conv), '{}', array['https://pa.test/proposal']) as id;
select pg_temp.expect((select type = 'email' and email_message_id = (select id from m1) from stratos.activities where type = 'email'),
                      'composer logs an email activity');
select pg_temp.fails($$select stratos.record_email_event((select id from m1), 'open')$$, 'tracking is service only');
select pg_temp.fails($$select stratos.process_automation_events()$$, 'automation runner is service only');
commit;

-- Worker sends it.
select pg_temp.expect((select count(*) from stratos.claim_queued_emails(10)) = 1, 'queued email claimed');
select stratos.mark_email_sent((select id from m1), '<m1@pa.test>', 'gmail-1', 'thread-1');
select pg_temp.expect((select status = 'sent' and interaction_id is not null and account_id = (select account_id from conv)
                       from stratos.email_messages where id = (select id from m1)), 'sent and on the timeline');
-- Click tracking only redirects to links that were in the email.
select pg_temp.expect(stratos.record_email_event((select id from m1), 'click', 'https://pa.test/proposal') = 'https://pa.test/proposal',
                      'known link redirects');
select pg_temp.expect(stratos.record_email_event((select id from m1), 'click', 'https://evil.test/') is null, 'no open redirect');
select stratos.record_email_event((select id from m1), 'open', null, null, 'Apple', true);
select pg_temp.expect((select click_count = 1 and open_count = 0 and first_opened_at is not null from stratos.email_messages
                       where id = (select id from m1)), 'bot open not counted; click implies open');
-- The prospect replies in the thread: the contact's cadence stops immediately.
select pg_temp.expect(stratos.record_inbound_email((select id from stratos.mailboxes where from_address = 'rep@pa.test'),
  'Priya@Globex.test', 'Re: Proposal for Globex', 'Looks good, let''s talk Tuesday.', '<r1@globex.test>', '<m1@pa.test>') is not null,
  'reply matched to the thread');
select pg_temp.expect((select cadence_status = 'STOPPED_REPLIED' from stratos.lead_cadence_state where contact_id = (select contact_id from conv)),
                      'reply stops the contact cadence (STOPPED_REPLIED)');
select pg_temp.expect((select replied_at is not null from stratos.email_messages where id = (select id from m1)), 'reply stamped');
select pg_temp.expect(stratos.record_inbound_email((select id from stratos.mailboxes where from_address = 'rep@pa.test'),
  'priya@globex.test', 'Re: Proposal', 'dup', '<r1@globex.test>') is not null
  and (select count(*) from stratos.email_messages where direction = 'inbound') = 1, 'reply recorded once');
select pg_temp.expect(stratos.record_inbound_email((select id from stratos.mailboxes where from_address = 'rep@pa.test'),
  'stranger@nowhere.test', 'Hello', 'Hi', '<x1@nowhere.test>') is null, 'unknown senders are ignored');

-- ---------------------------------------------------------------------------
-- Campaign: audience, sending, tracking, unsubscribe, attribution
-- ---------------------------------------------------------------------------
begin;
select pg_temp.as_user('p-a-rep', (select id from pa));
insert into stratos.leads (full_name, email, source, consent_status) values
  ('Lena', 'lena@initech.test', 'website_form', 'granted'),
  ('Nora', 'nora@hooli.test', 'website_form', 'unknown');
insert into stratos.contacts (account_id, full_name, email, consent_status)
  select account_id, 'Chen', 'chen@globex.test', 'granted' from conv;
insert into stratos.lead_cadence_state (lead_id, cadence_id)
  select l.id, c.id from stratos.leads l, stratos.cadences c where l.email = 'lena@initech.test';
insert into stratos.campaigns (name, audience, subject, body_html, budget, mailbox_id)
  select 'Q1 launch', 'mixed', 'New in Q1', '<p>Hello</p>', 1000, id from stratos.mailboxes;
select stratos.build_campaign_audience((select id from stratos.campaigns));
select pg_temp.expect((select count(*) filter (where status = 'pending') = 4 and count(*) filter (where skip_reason = 'no_consent') = 2
                       from stratos.campaign_recipients), 'audience: 4 consented (1 lead, 3 contacts), 2 skipped for consent');
select pg_temp.expect((select count(*) from stratos.campaign_recipients r join stratos.leads l on l.id = r.lead_id
                       where l.status = 'converted') = 0, 'converted leads are reached as contacts, not twice');
select pg_temp.fails($$update stratos.campaigns set status = 'sent'$$, 'campaigns cannot jump to sent');
update stratos.campaigns set status = 'scheduled';
commit;

select pg_temp.expect(stratos.launch_campaign((select id from stratos.campaigns where name = 'Q1 launch')) = 4, 'four emails queued');
select stratos.mark_email_sent(m.id, '<c-' || m.id || '@pa.test>') from stratos.email_messages m where m.kind = 'campaign';
create temp table lena_msg as select m.id from stratos.email_messages m join stratos.leads l on l.id = m.lead_id
  where l.email = 'lena@initech.test' and m.kind = 'campaign';
create temp table chen_msg as select m.id from stratos.email_messages m join stratos.contacts c on c.id = m.contact_id
  where c.email = 'chen@globex.test' and m.kind = 'campaign';
create temp table priya_msg as select m.id from stratos.email_messages m join stratos.contacts c on c.id = m.contact_id
  where c.email = 'priya@globex.test' and m.kind = 'campaign';
select stratos.record_email_event((select id from lena_msg), 'open');
select stratos.record_email_event((select id from lena_msg), 'unsubscribe');
select pg_temp.expect((select status = 'unsubscribed' from stratos.leads where email = 'lena@initech.test'), 'unsubscribe marks the lead');
select pg_temp.expect((select cadence_status = 'STOPPED_UNSUBSCRIBED' from stratos.lead_cadence_state s join stratos.leads l on l.id = s.lead_id
                       where l.email = 'lena@initech.test'), 'unsubscribe stops the cadence (STOPPED_UNSUBSCRIBED)');
select pg_temp.expect(stratos.is_suppressed((select id from pa), 'LENA@initech.test') = 'unsubscribed', 'address suppressed tenant-wide');
select pg_temp.expect(stratos.is_suppressed((select id from pb), 'lena@initech.test') is null, 'suppression is per tenant');
select stratos.record_email_event((select id from chen_msg), 'bounce', null, null, null, false, 'hard', '550 no such user');
select pg_temp.expect((select email_bounced_at is not null from stratos.contacts where email = 'chen@globex.test'), 'hard bounce marks the contact');
select stratos.record_email_event((select id from priya_msg), 'open');
select stratos.record_email_event((select id from priya_msg), 'click', null); -- unknown link: ignored

begin;
select pg_temp.as_user('p-a-rep', (select id from pa));
select pg_temp.fails($$select stratos.queue_email((select id from stratos.mailboxes), array['lena@initech.test'], 'Hi', '<p>x</p>',
                       null, (select id from stratos.leads where email = 'lena@initech.test'))$$, 'cannot email an unsubscribed address');
select pg_temp.expect((select recipients = 4 and sent = 4 and bounced = 1 and delivered = 3 and opened = 2 and unsubscribed = 1
                       and delivery_rate = 75 and open_rate = 66.67 and unsubscribe_rate = 33.33
                       from stratos.campaign_metrics), 'campaign metrics add up');
commit;

-- Priya clicks a real link in the campaign; a new opportunity for her is credited to it.
update stratos.email_messages set tracked_links = array['https://pa.test/q1'] where id = (select id from priya_msg);
select stratos.record_email_event((select id from priya_msg), 'click', 'https://pa.test/q1');
begin;
select pg_temp.as_user('p-a-rep', (select id from pa));
insert into stratos.opportunities (account_id, primary_contact_id, name, stage_id, amount)
  select account_id, contact_id, 'Globex expansion', (select id from stratos.opportunity_stages where key = 'proposal_sent'), 200000 from conv;
select pg_temp.expect((select campaign_id = (select id from stratos.campaigns) from stratos.opportunities where name = 'Globex expansion'),
                      'opportunity attributed to the clicked campaign');
update stratos.opportunities set stage_id = (select id from stratos.opportunity_stages where key = 'closed_won')
  where name = 'Globex expansion';
select pg_temp.expect((select attributed_opportunities = 1 and attributed_won_revenue = 200000 and roi_percent = 19900
                       from stratos.campaign_metrics), 'ROI from attributed won revenue vs budget');
select pg_temp.expect((select lifecycle_stage = 'customer' and won_revenue = 200000 and open_pipeline = 500000
                       from stratos.account_summary where account_id = (select account_id from conv)),
                      '360 header: won revenue, open pipeline, prospect became customer');
commit;

-- Opt-out wording in a reply unsubscribes.
select stratos.record_inbound_email((select id from stratos.mailboxes), 'priya@globex.test', 'Re: New in Q1',
  'Please unsubscribe me from these.', '<r2@globex.test>', '<c-' || (select id from priya_msg) || '@pa.test>');
select pg_temp.expect((select email_unsubscribed_at is not null from stratos.contacts where email = 'priya@globex.test'),
                      'opt-out reply unsubscribes the contact');
select pg_temp.expect(stratos.is_opt_out_reply('STOP') and not stratos.is_opt_out_reply('Can we stop by on Friday?'),
                      'opt-out detection is not fooled by ordinary words');

-- ---------------------------------------------------------------------------
-- Automations
-- ---------------------------------------------------------------------------
begin;
select pg_temp.as_user('p-a-rep', (select id from pa));
select pg_temp.fails($$insert into stratos.automations (name, trigger_type, actions) values ('x', 'lead_created', '[{"type":"create_task"}]')$$,
                     'only admins build automations');
commit;
begin;
select pg_temp.as_user('p-a-owner', (select id from pa));
select pg_temp.fails($$insert into stratos.automations (name, trigger_type, actions) values ('x', 'lead_created', '[{"type":"drop_tables"}]')$$,
                     'unknown action refused');
insert into stratos.automations (name, trigger_type, trigger_config, actions) values
  ('Negotiation playbook', 'opportunity_stage_changed', '{"to_stage_key": "negotiation"}',
   '[{"type": "create_task", "title": "Prepare commercial terms", "due_in_hours": 48, "priority": "high"},
     {"type": "send_notification", "title": "Deal in negotiation", "to": "owner"},
     {"type": "update_health_score", "delta": 5}]'),
  ('NDA uploaded', 'document_uploaded', '{"category": "nda"}',
   '[{"type": "send_notification", "title": "NDA uploaded", "to": "admins"}]'),
  -- Two rules that would bounce a deal between stages forever: the depth guard must stop them.
  ('Ping', 'opportunity_stage_changed', '{"to_stage_key": "discovery"}', '[{"type": "move_opportunity_stage", "stage_key": "proposal_sent"}]'),
  ('Pong', 'opportunity_stage_changed', '{"to_stage_key": "proposal_sent"}', '[{"type": "move_opportunity_stage", "stage_key": "discovery"}]');
commit;
begin;
select pg_temp.as_user('p-a-rep', (select id from pa));
insert into stratos.opportunities (account_id, name, stage_id, amount, owner_id)
  select account_id, 'Globex support', (select id from stratos.opportunity_stages where key = 'proposal_sent'), 10000, 'p-a-rep' from conv;
update stratos.opportunities set stage_id = (select id from stratos.opportunity_stages where key = 'negotiation') where name = 'Globex support';
select stratos.confirm_document_upload((select document_id from stratos.create_document_upload(
  (select account_id from conv), 'nda', 'NDA v2', 'nda2.pdf', 'application/pdf', 100)));
update stratos.opportunities set stage_id = (select id from stratos.opportunity_stages where key = 'discovery') where name = 'Globex support';
commit;
select pg_temp.expect((select count(*) from stratos.automation_events where processed_at is null) = 3, 'three events queued');
select pg_temp.expect(stratos.process_automation_events() = 3, 'three automation runs');
select pg_temp.expect((select priority = 'high' and owner_id = 'p-a-rep' and due_at > now() + interval '47 hours'
                       from stratos.activities where title = 'Prepare commercial terms'), 'task created for the deal owner');
select pg_temp.expect((select count(*) from stratos.notifications where kind = 'automation' and title = 'Deal in negotiation'
                       and user_id = 'p-a-rep') = 1, 'owner notified');
select pg_temp.expect((select count(*) from stratos.notifications where title = 'NDA uploaded') = 1, 'admins notified of the NDA');
select pg_temp.expect((select health_score = 55 from stratos.accounts where id = (select account_id from conv)), 'health score +5');
select stratos.process_automation_events();
select stratos.process_automation_events();
select stratos.process_automation_events();
select pg_temp.expect((select count(*) from stratos.automation_events where processed_at is null) = 0
                       and (select max(depth) from stratos.automation_events) = 2, 'ping-pong loop stops at depth 3');
select pg_temp.expect((select count(*) from stratos.automation_runs where status = 'failed') = 0, 'no failed runs');

-- ---------------------------------------------------------------------------
-- Dashboards
-- ---------------------------------------------------------------------------
begin;
select pg_temp.as_user('p-a-rep', (select id from pa));
select pg_temp.fails($$insert into stratos.dashboards (owner_id, name, layout) values ('p-a-rep', 'x', '[{"widget":"crypto_prices"}]')$$,
                     'unknown widget refused');
select pg_temp.fails($$insert into stratos.dashboards (name, layout) values ('Team', '[]')$$, 'reps cannot create shared dashboards');
insert into stratos.dashboards (owner_id, name, layout)
  values ('p-a-rep', 'My pipeline', '[{"widget":"pipeline_funnel","x":0,"y":0,"w":6,"h":4}]');
select pg_temp.expect((select sum(opportunities) from stratos.dash_pipeline_funnel) = (select count(*) from stratos.opportunities)
                      and (select count(*) from stratos.opportunities) = 4, 'funnel counts this tenant''s deals');
select pg_temp.expect((select closed_won from stratos.dash_revenue_forecast where closed_won > 0) = 200000, 'forecast shows closed won');
select pg_temp.expect((select name = 'PA Rep' and calls = 1 and tasks_completed = 1 from stratos.dash_rep_activity_30d
                       where user_id = 'p-a-rep'), 'rep leaderboard with teammate names');
select pg_temp.expect((select converted from stratos.dash_lead_source_conversion where source = 'website_form') = 1,
                      'lead source conversion');
commit;
begin;
select pg_temp.as_user('p-a-rep2', (select id from pa));
select pg_temp.expect((select count(*) from stratos.dashboards) = 0, 'personal dashboards are private');
commit;
begin;
select pg_temp.as_user('p-b-owner', (select id from pb));
select pg_temp.expect((select count(*) from stratos.dash_pipeline_funnel where opportunities > 0) = 0
                      and (select count(*) from stratos.campaign_metrics) = 0
                      and (select count(*) from stratos.dash_rep_activity_30d where user_id like 'p-a-%') = 0,
                      'tenant B dashboards see no tenant A data');
commit;

-- ---------------------------------------------------------------------------
-- Erasure: a contact on its own, and a lead together with the contact converted from it
-- ---------------------------------------------------------------------------
begin;
select pg_temp.as_user('p-a-rep', (select id from pa));
update stratos.contacts set consent_status = 'erasure_requested' where email = 'chen@globex.test';
select pg_temp.fails($$delete from stratos.contacts$$, 'users cannot delete contacts directly (no grant)');
update stratos.leads set consent_status = 'erasure_requested' where email = 'priya@globex.test';
commit;
select stratos.process_erasure(id) from stratos.erasure_requests where status = 'pending' and tenant_id = (select id from pa);
select pg_temp.expect((select count(*) from stratos.contacts where email in ('chen@globex.test', 'priya@globex.test')) = 0,
                      'contact and converted contact erased');
select pg_temp.expect((select count(*) from stratos.email_messages where lower(from_address) = 'priya@globex.test'
                       or 'priya@globex.test' = any (to_addresses)) = 0, 'their emails erased');
select pg_temp.expect((select count(*) from stratos.accounts where id = (select account_id from conv)) = 1, 'account kept');
select pg_temp.expect(stratos.is_suppressed((select id from pa), 'priya@globex.test') = 'unsubscribed',
                      'opt-out survives erasure as a hash');

\echo 'All StratOS Phase 2 checks passed'
