# StratOS

Work OS and AI CRM for digitally native businesses, sold white-label on a single subscription. One codebase, many
tenants (workspaces); each tenant's leads, calls, cadences and tickets are kept apart by Postgres row level security.

| Layer | Choice |
|---|---|
| App | Next.js 15 (App Router) on Vercel, Tailwind CSS v4, TypeScript, zod |
| Database | **Neon** Postgres via `pg`, raw SQL migrations, access enforced by row level security |
| Sign-in | **Better Auth** magic link; its tables live in the same database |
| Email | Resend behind an `EmailSender` interface (`EMAIL_PROVIDER=console` for local dev) |

Conventions follow the sister apps **DealGuard** and **myHR**: same shell, design tokens, fonts, `asUser`-style
transactions, API error shape and SQL test style. No ORM and no component library: components are hand-built Tailwind.

## What is built (Step 1)

- Schema for all five steps: tenants and members, industry templates, pipeline stages, scoring rules, leads, score
  history, interactions, tickets, cadences and steps, enrolment state, dispatch log, erasure requests, inbound
  webhook endpoints, AI usage metering and the AI tool-call audit (`db/migrations/0002_stratos_core.sql`).
- Onboarding: name, address, industry, data protection laws, region. `stratos.create_tenant()` makes you the owner and
  seeds stages, a starter cadence and scoring weights for the industry.
- Leads list (sorted by conversion probability), new lead form (phones saved as E.164), lead page with stage, status,
  consent and score history, pipeline board with weighted value, dashboard, read-only settings.
- Workspace switcher for people in more than one workspace.
- `src/lib/pii/mask.ts`: masking for logs and AI calls (email, phone, Aadhaar, PAN, UPI, IBAN, card, SSN, URL tokens;
  dates of birth and MRNs in strict / HIPAA mode).

## Lead sources and scoring (Step 2)

- `POST /api/v1/webhooks/inbound/website?t=<key>`: JSON or form data from any website form (CORS open, honeypot field
  `website`). `/google`: Google Ads lead form webhook, authenticated by `google_key`. `/meta`: Facebook and Instagram
  Lead Ads, signed by Meta (`X-Hub-Signature-256`); the lead is fetched from the Graph API and routed by page id.
- Admins connect sources at Settings > Lead sources; the key is shown once and only its hash is stored. A source can
  start a follow-up cadence, which only happens for people who gave consent and never for Google test leads.
- A form from someone already in the workspace (same email or phone) is added to their lead and scores
  "Enquires again" instead of making a duplicate. Meta and Google retries are de-duplicated by lead id.
- Starting scores per channel and the event points are editable at Settings > Lead scoring.
- `GET /api/cron/decay` (Vercel Cron, daily, `Authorization: Bearer $CRON_SECRET`) takes points off leads idle for
  48 hours. Google Business Profile has no lead webhook any more, so Google leads come from Ads lead forms.

Next: TeleCMI and call sentiment (Step 3), the cadence worker (Step 4) and
the AI sidebar (Step 5). The plan is in the project's "StratOS build plan" doc.

## Phase 2 schema: B2B lifecycle (migrations 0006 to 0009)

Steps 1 and 3 are built (schema, then the core records API below); email sending, campaigns and the full screens come next.

- **0007 Accounts and opportunities.** Accounts (domain, billing, owner, health and engagement scores), contacts,
  per-tenant opportunity stages (Discovery, Proposal sent, Negotiation, Closed won, Closed lost) with stage history,
  `stratos.convert_lead()` (lead to account + primary contact + opportunity), activities (meeting, task, email),
  Markdown notes with @mentions and pinning, in-app notifications, and the account document vault. Interactions and
  tickets can now belong to a contact or account. Views `account_summary` and `account_timeline` feed Customer 360.
- **Document vault.** Files go to Vercel Private Blob under `stratos-vault/{tenant_id}/{account_id}/`. Users cannot
  read `storage_key`; the app gets it only from `stratos.document_access()`, which checks access, caps signed URLs at
  15 minutes and writes `document_access_log` (append-only, admins read) in the same transaction.
- **0008 Email, campaigns, cadences.** Connected mailboxes (SMTP, Gmail, Microsoft; secrets encrypted, never readable
  by the app role), `email_messages`, `email_events`, a hashed tenant-wide suppression list, campaigns with recipients
  and the `campaign_metrics` view (delivery, open, CTR, unsubscribe, attributed pipeline and ROI). Tracking ids in
  `/api/v1/track/{open,click,unsubscribe}/[id]` are `email_messages.id`; clicks redirect only to links stored on the
  message. Cadences now enrol contacts too; `cadence_status` reads `STOPPED_REPLIED` / `STOPPED_UNSUBSCRIBED` etc.
  `stratos.record_inbound_email()` matches replies by Message-ID or thread and stops cadences; opt-out wording
  unsubscribes.
- **0009 Automations, dashboards, Ask StratOS.** Event outbox filled by triggers (lead created, opportunity stage
  changed, campaign link clicked, negative call sentiment, document uploaded), `automations` matched by payload
  containment and run by `stratos.process_automation_events()` (cron, loop guard at depth 3). Dashboards with widget
  views `dash_pipeline_funnel`, `dash_revenue_forecast`, `dash_rep_activity_30d`, `dash_lead_source_conversion`.
  `ai_tool_calls` now records account, opportunity and contact ids.

## Core records API (Phase 2, Step 3)

JSON routes under `/api/v1`, signed-in members only, every call inside the member's workspace (RLS applies). Answers
are `{ ok: true, data }` or `{ ok: false, error: { code, message } }`. Viewers can read and open files; writing needs
a non-viewer role; deletes of accounts and deals, the access log and restoring files need an admin.

| Route | Methods | What it does |
| --- | --- | --- |
| `/accounts` | GET, POST | List (q, lifecycle, owner_id) with won revenue and open pipeline; create |
| `/accounts/:id` | GET, PATCH, DELETE | Account with summary, contacts and deals; edit; delete (admin) |
| `/accounts/:id/timeline` | GET | Calls, messages, notes, meetings, tasks, tickets, incl. converted leads |
| `/accounts/:id/documents`, `/accounts/:id/document-log` | GET | The vault; its access log (admin) |
| `/contacts`, `/contacts/:id`, `/contacts/:id/primary` | GET, POST, PATCH | Contacts; first one per account is primary |
| `/opportunity-stages`, `/opportunities`, `/opportunities/:id` | GET, POST, PATCH, DELETE | Deals; PATCH `stage_id` + `board_position` moves a card |
| `/leads/:id/convert` | POST | Lead to account (matched by domain or name) + contact + optional deal |
| `/activities`, `/activities/:id` | GET, POST, PATCH, DELETE | Meetings, tasks (`completed: true`), 1-to-1 email drafts |
| `/notes`, `/notes/:id`, `/notes/:id/pin` | GET, POST, PATCH, DELETE | Markdown notes; `mentions` notify members; author or admin edits |
| `/notifications`, `/notifications/read`, `/members` | GET, POST | The user's own inbox; member list for pickers |
| `/documents`, `/documents/upload`, `/documents/:id/confirm` | POST | Upload in 3 steps: register, presigned PUT, confirm |
| `/documents/:id`, `/documents/:id/access`, `/documents/:id/restore`, `/documents/:id/log` | GET, PATCH, DELETE, POST | Details; 10-minute signed view or download link (logged first); bin and restore |

Uploads go from the browser straight to Vercel Private Blob with `uploadPresigned()`: the server only hands out a PUT
for the exact pathname, type and size of a pending document the same user registered, and `/confirm` checks the
stored size before the file goes live. Screens: `/accounts`, `/accounts/[id]` and the Convert card on a lead.

## Native email, cadences and jobs (Phase 2, Step 4)

No per-contact email platform: every email goes out through the workspace's own mailbox (Microsoft 365 through
Microsoft Graph, or any SMTP server with IMAP for replies), and opens, clicks and unsubscribes are tracked on our own
domain (`TRACKING_BASE_URL`). Mailbox passwords and refresh tokens are AES-256-GCM encrypted with
`STRATOS_ENCRYPTION_KEY` and only the service path can read them.

| Route (under `/api/v1`) | Methods | What it does |
| --- | --- | --- |
| `/mailboxes`, `/mailboxes/:id` | GET, POST, PATCH, DELETE | Connected mailboxes; POST connects SMTP/IMAP after checking the login |
| `/mailboxes/oauth/microsoft/start`, `.../callback` | GET | Connect an Outlook / Microsoft 365 mailbox |
| `/emails`, `/emails/:id`, `/emails/:id/cancel` | GET, POST | 1-to-1 email linked to a record (queued, tracked, logged as an activity) |
| `/campaigns`, `/campaigns/:id` | GET, POST, PATCH, DELETE | Campaigns with delivery, open, CTR, unsubscribe and ROI numbers |
| `/campaigns/:id/audience`, `/campaigns/:id/status`, `/campaigns/:id/recipients` | GET, POST | Build the recipient list; launch, pause, resume, cancel; who got it |
| `/cadences`, `/cadences/enrolments` | GET, POST | Cadences; enrol a lead or contact; status (ACTIVE, STOPPED_REPLIED, ...) |
| `/suppressions` | GET, POST | Opt-out counts, check one address; add one (admin) |
| `/automations`, `/automations/:id`, `/automations/:id/runs` | GET, POST, PATCH, DELETE | "When this happens, do that" rules (admin) |
| `/jobs/:job` | POST | Run now (admin): `cadences`, `send`, `sync`, `automations`, `engagement` or `all` |
| `/track/open/:id`, `/track/click/:id`, `/track/unsubscribe/:id` | GET, POST | Public tracking: pixel, safe redirect, unsubscribe page and RFC 8058 one-click |

Jobs (`src/lib/jobs`): cadences queue email steps and call tasks inside each step's send window; the send queue starts
due campaigns and sends; reply sync reads each inbox and calls `stratos.record_inbound_email()` (a reply stops the
person's cadences, opt-out wording or the unsubscribe link suppresses the address everywhere, bounces are matched by
our `X-StratOS-Id` header and suppressed when hard); automations and engagement scores run in Postgres. Vercel Cron
calls `/api/cron/all` daily (Hobby). On Pro, schedule `/api/cron/send` and `/api/cron/automations` every minute and
`/api/cron/sync` and `/api/cron/cadences` every 5 minutes. Screens: `/settings/email` (mailboxes, Run now) and basic
`/campaigns` pages. Tests: `npm run test:mail` (scratch database plus a local SMTP server).

## How tenancy and access work

The app connects as the database owner. Every signed-in request opens a transaction that runs
`set local role stratos_app` and sets `app.user_id` (the Better Auth user) and `app.tenant_id` (the workspace picked
in the UI, kept in the `stratos.tenant` cookie). `stratos.current_tenant_id()` returns that tenant **only if the user is
an active member of it**, so a forged cookie resolves to no tenant and every policy hides every row.

- `tenant_id` is stamped from the session by trigger and can never change. Child tables use composite foreign keys
  `(id, tenant_id)`, so no row can point into another tenant.
- Roles: owner, admin, sales_rep, support_agent, viewer. Viewers read only; owners and admins change settings.
- Users cannot write scores. `conversion_probability` moves only through `stratos.apply_score()` and triggers
  (calls, replies, sentiment, inactivity, stage floors), and every change is logged in `score_events`.
- Users cannot delete leads. Setting consent to "Erasure requested" stops all messages and queues an erasure request;
  the purge worker hard-deletes the lead and its history and keeps only a SHA-256 hash as proof.
- Cadence stop rules (open ticket, reply, negative sentiment, unsubscribe, consent withdrawn) live in Postgres, so no
  code path can message a lead who should not be messaged. Resolving the last open ticket resumes at the same step.
- Webhooks, cron workers and migrations use `asService()` (owner, no RLS) and must always filter by `tenant_id`.

## Setup

1. Create a Neon project. Copy the pooled connection string to `DATABASE_URL` and the direct one to
   `DATABASE_URL_UNPOOLED`.
2. `cp .env.example .env.local`, fill it in, `npm install`, `npm run db:migrate`.
3. Resend: verify your sending domain, create an API key, set `RESEND_API_KEY` and `EMAIL_FROM`.
4. Meta (for Lead Ads): in a Meta app with the `leads_retrieval` and `pages_manage_metadata` permissions, subscribe
   the Page webhook `leadgen` field to `<site>/api/v1/webhooks/inbound/meta` with `META_VERIFY_TOKEN`, and set
   `META_APP_SECRET` and a system user token in `META_SYSTEM_USER_TOKEN`.
5. Vercel: import the repo, add the variables from `.env.example`, deploy. `NEXT_PUBLIC_PRODUCT_NAME` sets the
   white-label name.
6. Open the app, sign in with your email, and create your workspace.

Local development: `EMAIL_PROVIDER=console` prints sign-in links in the terminal. `npm run dev`.

Database checks (any Postgres 15+): `PGHOST=... PGPORT=... PGUSER=postgres npm run test:db`. The app's CRM data layer
against a scratch database, as an owner, a rep and a viewer: `PGHOST=... PGPORT=... PGUSER=postgres npm run test:repo`.

## Directory map

```
db/
  migrations/0001_auth.sql          Better Auth tables
  migrations/0002_stratos_core.sql  StratOS schema, triggers, RLS, industry templates
  tests/run.sh, stratos_rls_test.sql
scripts/migrate.mjs                 npm run db:migrate
src/
  middleware.ts                     sign-in redirect (session cookie check)
  app/
    login, onboarding               sign-in and workspace setup
    (app)/dashboard, leads, leads/new, leads/[id], pipeline, settings
    (app)/accounts, accounts/[id]   accounts list and account page (deals, vault, notes, tasks, timeline)
    api/auth/[...all]               Better Auth endpoints
    api/v1/...                      JSON API (see "Core records API")
  components/shell, leads           shell, workspace switcher, badges and score bar
  lib/
    db.ts                           pg pool, asTenantUser() / asService()
    tenant.ts                       getMe() for pages, requireMember() for actions and routes
    leads/                          zod schema, E.164 phones, SQL repository
    crm/                            accounts, contacts, deals, activities, notes, documents: schema, types, SQL
    vault/blob.ts                   Vercel Private Blob: presigned uploads, 10-minute signed links
    route.ts                        route handler wrapper, id and body parsing
    stratos/types.ts                enums and labels mirrored from the migration
    pii/mask.ts                     PII masking
```
