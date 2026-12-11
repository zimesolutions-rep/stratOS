-- Phase 2 enum values. Kept in their own migration because Postgres will not let a transaction use an enum value it
-- added itself; scripts/migrate.mjs commits each file separately, so 0007+ can use these.

-- A lead that was converted into an account + contact + opportunity. It leaves the lead pipeline and its cadences stop.
alter type stratos.lead_status add value if not exists 'converted' after 'won';

-- Email-specific stop reasons for cadences (hard bounce, spam complaint).
alter type stratos.stop_reason add value if not exists 'email_bounced' after 'unsubscribed';
