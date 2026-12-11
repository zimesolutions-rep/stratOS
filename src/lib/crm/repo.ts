import type { Db } from "@/lib/db";
import type {
  AccountInput, AccountPatch, ActivityInput, ActivityPatch, ContactInput, ContactPatch, ConvertLeadInput, DocumentPatch,
  NoteInput, NotePatch, OpportunityInput, OpportunityPatch,
} from "./schema";
import type {
  Account, AccountSummary, Activity, Contact, DocumentAccessEntry, Member, Note, Notification, Opportunity,
  OpportunityStage, StageMove, TimelineItem, VaultDocument,
} from "./types";

/**
 * Data access for Phase 2 records. Every function runs under asTenantUser, so row-level security limits it to the
 * current workspace and column grants refuse any column not listed here. tenant_id, created_by, author_id, status
 * and the other derived columns are set by database triggers, never from input.
 */

const JSON_COLS = new Set(["billing_address", "custom_fields", "external_refs", "attendees"]);

/** Builds "col = $n" pairs from a patch, keeping only whitelisted columns. */
function setClause(patch: Record<string, unknown>, allowed: readonly string[], start = 2) {
  const cols = Object.keys(patch).filter((k) => allowed.includes(k));
  return {
    sql: cols.map((c, i) => `${c} = $${start + i}`).join(", "),
    values: cols.map((c) => (JSON_COLS.has(c) ? JSON.stringify(patch[c]) : patch[c])),
  };
}

async function updateRow(db: Db, table: string, id: string, patch: Record<string, unknown>, allowed: readonly string[]) {
  const { sql, values } = setClause(patch, allowed);
  if (!sql) return (await db.query(`select 1 from stratos.${table} where id = $1`, [id])).rowCount! > 0;
  const { rowCount } = await db.query(`update stratos.${table} set ${sql} where id = $1`, [id, ...values]);
  return (rowCount ?? 0) > 0;
}

const like = (q?: string | null) => (q?.trim() ? `%${q.trim().toLowerCase()}%` : null);

// ---------------------------------------------------------------------------
// Members (owner pickers and @mentions)
// ---------------------------------------------------------------------------

export async function listMembers(db: Db): Promise<Member[]> {
  return (await db.query<Member>(
    `select m.user_id, coalesce(m.display_name, stratos.member_name(m.user_id), 'Member') as name, m.role
       from stratos.tenant_members m
      where m.tenant_id = stratos.current_tenant_id() and m.active
      order by 2`)).rows;
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

const ACCOUNT_COLS = `a.id, a.name, a.domain, a.industry, a.website, a.employee_count, a.annual_revenue, a.billing_email,
  a.billing_address, a.tax_id, a.currency, a.owner_id, a.lifecycle_stage, a.health_score, a.engagement_score,
  a.last_activity_at, a.source_lead_id, a.contains_phi, a.custom_fields, a.external_refs, a.created_at, a.updated_at`;
const ACCOUNT_WRITABLE = ["name", "domain", "industry", "website", "employee_count", "annual_revenue", "billing_email",
  "billing_address", "tax_id", "currency", "owner_id", "lifecycle_stage", "health_score", "contains_phi", "custom_fields",
  "external_refs"] as const;

export async function listAccounts(db: Db, opts: { q?: string; lifecycle?: string; ownerId?: string; limit?: number } = {}) {
  return (await db.query<AccountSummary>(
    `select s.* from stratos.account_summary s
      where ($1::text is null or lower(s.name || ' ' || coalesce(s.domain, '')) like $1)
        and ($2::text is null or s.lifecycle_stage = $2)
        and ($3::text is null or s.owner_id = $3)
      order by s.last_activity_at desc nulls last, s.name
      limit $4`,
    [like(opts.q), opts.lifecycle ?? null, opts.ownerId ?? null, Math.min(opts.limit ?? 200, 500)])).rows;
}

export async function getAccount(db: Db, id: string): Promise<Account | null> {
  return (await db.query<Account>(`select ${ACCOUNT_COLS} from stratos.accounts a where a.id = $1`, [id])).rows[0] ?? null;
}

export async function getAccountSummary(db: Db, id: string): Promise<AccountSummary | null> {
  return (await db.query<AccountSummary>(`select * from stratos.account_summary where account_id = $1`, [id])).rows[0] ?? null;
}

export async function createAccount(db: Db, input: AccountInput, ownerId: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into stratos.accounts (name, domain, industry, website, employee_count, annual_revenue, billing_email,
       billing_address, tax_id, currency, owner_id, lifecycle_stage, health_score, contains_phi, custom_fields, external_refs)
     values ($1, $2, $3, $4, $5, $6, $7, coalesce($8::jsonb, '{}'), $9,
       coalesce($10, (select default_currency from stratos.tenants where id = stratos.current_tenant_id()), 'INR'),
       coalesce($11, $17), coalesce($12, 'prospect'), coalesce($13, 50), coalesce($14, false),
       coalesce($15::jsonb, '{}'), coalesce($16::jsonb, '{}'))
     returning id`,
    [input.name, input.domain ?? null, input.industry ?? null, input.website ?? null, input.employee_count ?? null,
     input.annual_revenue ?? null, input.billing_email ?? null, json(input.billing_address), input.tax_id ?? null,
     input.currency ?? null, input.owner_id ?? null, input.lifecycle_stage ?? null, input.health_score ?? null,
     input.contains_phi ?? null, json(input.custom_fields), json(input.external_refs), ownerId]);
  return rows[0].id;
}

export const updateAccount = (db: Db, id: string, patch: AccountPatch) => updateRow(db, "accounts", id, patch, ACCOUNT_WRITABLE);

export async function deleteAccount(db: Db, id: string) {
  return ((await db.query(`delete from stratos.accounts where id = $1`, [id])).rowCount ?? 0) > 0;
}

export async function accountTimeline(db: Db, id: string, opts: { before?: string; limit?: number } = {}) {
  return (await db.query<TimelineItem>(
    `select t.at, t.kind, t.source, t.source_id, t.direction, t.summary, t.sentiment, t.actor_id,
            stratos.member_name(t.actor_id) as actor_name, t.lead_id, t.contact_id, t.opportunity_id, t.pinned
       from stratos.account_timeline t
      where t.account_id = $1 and ($2::timestamptz is null or t.at < $2)
      order by t.pinned desc, t.at desc
      limit $3`, [id, opts.before ?? null, Math.min(opts.limit ?? 50, 200)])).rows;
}

const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

const CONTACT_COLS = `c.id, c.account_id, c.full_name, c.email, c.phone, c.job_title, c.is_primary, c.owner_id,
  c.consent_status, c.consent_updated_at, c.email_unsubscribed_at, c.email_bounced_at, c.last_activity_at,
  c.last_inbound_at, c.source_lead_id, c.contains_phi, c.custom_fields, c.external_refs, c.created_at`;
const CONTACT_WRITABLE = ["account_id", "full_name", "email", "phone", "job_title", "owner_id", "consent_status",
  "contains_phi", "custom_fields", "external_refs"] as const;

export async function listContacts(db: Db, opts: { accountId?: string; q?: string; limit?: number } = {}) {
  return (await db.query<Contact>(
    `select ${CONTACT_COLS} from stratos.contacts c
      where ($1::uuid is null or c.account_id = $1)
        and ($2::text is null or lower(coalesce(c.full_name, '') || ' ' || coalesce(c.email, '')) like $2)
        and c.consent_status <> 'erasure_requested'
      order by c.is_primary desc, c.full_name nulls last
      limit $3`, [opts.accountId ?? null, like(opts.q), Math.min(opts.limit ?? 200, 500)])).rows;
}

export async function getContact(db: Db, id: string): Promise<Contact | null> {
  return (await db.query<Contact>(`select ${CONTACT_COLS} from stratos.contacts c where c.id = $1`, [id])).rows[0] ?? null;
}

export async function createContact(db: Db, input: ContactInput, ownerId: string): Promise<string> {
  const evidence = input.consent_status === "granted"
    ? { source: "manual_entry", recorded_by: ownerId, at: new Date().toISOString() } : {};
  const { rows } = await db.query<{ id: string }>(
    `insert into stratos.contacts (account_id, full_name, email, phone, job_title, owner_id, consent_status,
       consent_evidence, contains_phi, custom_fields, external_refs)
     values ($1, $2, $3, $4, $5, coalesce($6, $12), coalesce($7::stratos.consent_status, 'unknown'), $8,
       coalesce($9, false), coalesce($10::jsonb, '{}'), coalesce($11::jsonb, '{}'))
     returning id`,
    [input.account_id ?? null, input.full_name ?? null, input.email ?? null, input.phone ?? null, input.job_title ?? null,
     input.owner_id ?? null, input.consent_status ?? null, evidence, input.contains_phi ?? null,
     json(input.custom_fields), json(input.external_refs), ownerId]);
  // The first contact of an account becomes its primary.
  if (input.account_id) {
    await db.query(
      `select stratos.set_primary_contact($1)
        where not exists (select 1 from stratos.contacts where account_id = $2 and is_primary)`, [rows[0].id, input.account_id]);
  }
  return rows[0].id;
}

/** Contact details stay editable until erasure is requested; consent changes are stamped and audited by triggers. */
export async function updateContact(db: Db, id: string, patch: ContactPatch, userId: string) {
  const p: Record<string, unknown> = { ...patch };
  if (patch.consent_status === "granted") {
    p.consent_evidence = { source: "manual_entry", recorded_by: userId, at: new Date().toISOString() };
  }
  const { sql, values } = setClause(p, [...CONTACT_WRITABLE, "consent_evidence"]);
  if (!sql) return (await db.query(`select 1 from stratos.contacts where id = $1`, [id])).rowCount! > 0;
  const { rowCount } = await db.query(
    `update stratos.contacts set ${sql} where id = $1 and consent_status <> 'erasure_requested'`, [id, ...values]);
  return (rowCount ?? 0) > 0;
}

export async function setPrimaryContact(db: Db, id: string) {
  await db.query(`select stratos.set_primary_contact($1)`, [id]);
}

// ---------------------------------------------------------------------------
// Opportunities
// ---------------------------------------------------------------------------

export async function listOpportunityStages(db: Db): Promise<OpportunityStage[]> {
  return (await db.query<OpportunityStage>(
    `select id, key, name, position, probability, is_won, is_lost from stratos.opportunity_stages order by position`)).rows;
}

const OPP_COLS = `o.id, o.account_id, a.name as account_name, o.primary_contact_id, o.name, o.stage_id, o.status, o.amount,
  o.currency, o.probability, o.weighted_amount, o.expected_close_date, o.closed_at, o.lost_reason, o.next_step,
  o.description, o.owner_id, o.source_lead_id, o.lead_source, o.campaign_id, o.board_position, o.stage_changed_at,
  o.custom_fields, o.created_at, o.updated_at`;
const OPP_WRITABLE = ["account_id", "primary_contact_id", "name", "stage_id", "amount", "currency", "probability",
  "expected_close_date", "lost_reason", "next_step", "description", "owner_id", "board_position", "custom_fields"] as const;

export async function listOpportunities(db: Db, opts: {
  accountId?: string; stageId?: string; status?: string; ownerId?: string; q?: string; limit?: number;
} = {}) {
  return (await db.query<Opportunity>(
    `select ${OPP_COLS} from stratos.opportunities o join stratos.accounts a on a.id = o.account_id
      where ($1::uuid is null or o.account_id = $1) and ($2::uuid is null or o.stage_id = $2)
        and ($3::text is null or o.status = $3) and ($4::text is null or o.owner_id = $4)
        and ($5::text is null or lower(o.name || ' ' || a.name) like $5)
      order by o.status = 'open' desc, o.board_position, o.expected_close_date nulls last, o.created_at desc
      limit $6`,
    [opts.accountId ?? null, opts.stageId ?? null, opts.status ?? null, opts.ownerId ?? null, like(opts.q),
     Math.min(opts.limit ?? 300, 1000)])).rows;
}

export async function getOpportunity(db: Db, id: string): Promise<Opportunity | null> {
  return (await db.query<Opportunity>(
    `select ${OPP_COLS} from stratos.opportunities o join stratos.accounts a on a.id = o.account_id where o.id = $1`,
    [id])).rows[0] ?? null;
}

export async function stageHistory(db: Db, id: string): Promise<StageMove[]> {
  return (await db.query<StageMove>(
    `select h.id, h.from_stage_id, h.to_stage_id, h.amount, h.probability, h.changed_by,
            stratos.member_name(h.changed_by) as changed_by_name, h.changed_at
       from stratos.opportunity_stage_history h where h.opportunity_id = $1 order by h.changed_at desc`, [id])).rows;
}

/** The stage's probability, status and closed date are filled by the before_opportunity trigger. */
export async function createOpportunity(db: Db, input: OpportunityInput, ownerId: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into stratos.opportunities (account_id, primary_contact_id, name, stage_id, amount, currency, probability,
       expected_close_date, lost_reason, next_step, description, owner_id, board_position, custom_fields)
     values ($1, $2, $3,
       coalesce($4, (select id from stratos.opportunity_stages where not is_won and not is_lost order by position limit 1)),
       $5, coalesce($6, (select currency from stratos.accounts where id = $1), 'INR'), $7, $8, $9, $10, $11,
       coalesce($12, $15), coalesce($13, 0), coalesce($14::jsonb, '{}'))
     returning id`,
    [input.account_id, input.primary_contact_id ?? null, input.name, input.stage_id ?? null, input.amount ?? null,
     input.currency ?? null, input.probability ?? null, input.expected_close_date ?? null, input.lost_reason ?? null,
     input.next_step ?? null, input.description ?? null, input.owner_id ?? null, input.board_position ?? null,
     json(input.custom_fields), ownerId]);
  return rows[0].id;
}

export const updateOpportunity = (db: Db, id: string, patch: OpportunityPatch) =>
  updateRow(db, "opportunities", id, patch, OPP_WRITABLE);

export async function deleteOpportunity(db: Db, id: string) {
  return ((await db.query(`delete from stratos.opportunities where id = $1`, [id])).rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Lead conversion
// ---------------------------------------------------------------------------

export async function convertLead(db: Db, leadId: string, input: ConvertLeadInput) {
  return (await db.query<{ account_id: string; contact_id: string; opportunity_id: string | null }>(
    `select * from stratos.convert_lead($1, $2, $3, $4, $5, $6, $7, $8)`,
    [leadId, input.account_id ?? null, input.account_name ?? null, input.create_opportunity, input.opportunity_name ?? null,
     input.amount ?? null, input.stage_id ?? null, input.expected_close_date ?? null])).rows[0];
}

// ---------------------------------------------------------------------------
// Activities
// ---------------------------------------------------------------------------

const ACTIVITY_COLS = `x.id, x.type, x.lead_id, x.contact_id, x.account_id, x.opportunity_id, x.title, x.description,
  x.owner_id, stratos.member_name(x.owner_id) as owner_name, x.due_at, x.priority, x.completed_at, x.completed_by,
  x.starts_at, x.ends_at, x.location, x.meeting_url, x.meeting_status, x.attendees, x.email_message_id, x.created_by,
  x.created_at, x.updated_at`;
const ACTIVITY_WRITABLE = ["contact_id", "account_id", "opportunity_id", "title", "description", "owner_id", "due_at",
  "priority", "completed_at", "starts_at", "ends_at", "location", "meeting_url", "meeting_status", "attendees"] as const;

export async function listActivities(db: Db, opts: {
  accountId?: string; leadId?: string; opportunityId?: string; contactId?: string; type?: string;
  ownerId?: string; openTasks?: boolean; limit?: number;
} = {}) {
  return (await db.query<Activity>(
    `select ${ACTIVITY_COLS} from stratos.activities x
      where ($1::uuid is null or x.account_id = $1) and ($2::uuid is null or x.lead_id = $2)
        and ($3::uuid is null or x.opportunity_id = $3) and ($4::uuid is null or x.contact_id = $4)
        and ($5::text is null or x.type = $5) and ($6::text is null or x.owner_id = $6)
        and (not $7 or (x.type = 'task' and x.completed_at is null))
      order by case when $7 then x.due_at end nulls last, coalesce(x.starts_at, x.due_at, x.created_at) desc
      limit $8`,
    [opts.accountId ?? null, opts.leadId ?? null, opts.opportunityId ?? null, opts.contactId ?? null, opts.type ?? null,
     opts.ownerId ?? null, opts.openTasks ?? false, Math.min(opts.limit ?? 100, 500)])).rows;
}

export async function getActivity(db: Db, id: string): Promise<Activity | null> {
  return (await db.query<Activity>(`select ${ACTIVITY_COLS} from stratos.activities x where x.id = $1`, [id])).rows[0] ?? null;
}

/** 1-to-1 email activities are drafts here; sending them is Step 4 (mailboxes). */
export async function createActivity(db: Db, input: ActivityInput): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into stratos.activities (type, lead_id, contact_id, account_id, opportunity_id, title, description, owner_id,
       due_at, priority, completed_at, starts_at, ends_at, location, meeting_url, meeting_status, attendees)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, case when $11 then now() end, $12, $13, $14, $15, $16,
       coalesce($17::jsonb, '[]'))
     returning id`,
    [input.type, input.lead_id ?? null, input.contact_id ?? null, input.account_id ?? null, input.opportunity_id ?? null,
     input.title, input.description ?? null, input.owner_id ?? null, input.due_at ?? null, input.priority ?? null,
     input.completed ?? false, input.starts_at ?? null, input.ends_at ?? null, input.location ?? null,
     input.meeting_url ?? null, input.meeting_status ?? null, json(input.attendees)]);
  return rows[0].id;
}

export async function updateActivity(db: Db, id: string, patch: ActivityPatch) {
  const { completed, ...rest } = patch;
  const p: Record<string, unknown> = { ...rest };
  if (completed !== undefined) p.completed_at = completed ? new Date().toISOString() : null;
  // Keep the first completion time when a finished task is saved again.
  if (completed) {
    const cur = await getActivity(db, id);
    if (cur?.completed_at) p.completed_at = cur.completed_at;
  }
  return updateRow(db, "activities", id, p, ACTIVITY_WRITABLE);
}

export async function deleteActivity(db: Db, id: string) {
  return ((await db.query(`delete from stratos.activities where id = $1`, [id])).rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Notes and notifications
// ---------------------------------------------------------------------------

const NOTE_COLS = `n.id, n.lead_id, n.contact_id, n.account_id, n.opportunity_id, n.body_md, n.mentions, n.pinned, n.pinned_at,
  n.author_id, stratos.member_name(n.author_id) as author_name, n.edited_at, n.created_at`;

export async function listNotes(db: Db, opts: { accountId?: string; leadId?: string; opportunityId?: string; contactId?: string; limit?: number }) {
  return (await db.query<Note>(
    `select ${NOTE_COLS} from stratos.notes n
      where ($1::uuid is null or n.account_id = $1) and ($2::uuid is null or n.lead_id = $2)
        and ($3::uuid is null or n.opportunity_id = $3) and ($4::uuid is null or n.contact_id = $4)
      order by n.pinned desc, n.created_at desc limit $5`,
    [opts.accountId ?? null, opts.leadId ?? null, opts.opportunityId ?? null, opts.contactId ?? null,
     Math.min(opts.limit ?? 100, 500)])).rows;
}

export async function getNote(db: Db, id: string): Promise<Note | null> {
  return (await db.query<Note>(`select ${NOTE_COLS} from stratos.notes n where n.id = $1`, [id])).rows[0] ?? null;
}

/** Mentions are filtered to active members by trigger; each new mention gets a notification. */
export async function createNote(db: Db, input: NoteInput): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into stratos.notes (lead_id, contact_id, account_id, opportunity_id, body_md, mentions, pinned)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [input.lead_id ?? null, input.contact_id ?? null, input.account_id ?? null, input.opportunity_id ?? null,
     input.body_md, input.mentions, input.pinned]);
  return rows[0].id;
}

/** Only the author or an admin can edit (policy); returns false when the note isn't theirs. */
export const updateNote = (db: Db, id: string, patch: NotePatch) => updateRow(db, "notes", id, patch, ["body_md", "mentions"]);

export async function setNotePinned(db: Db, id: string, pinned: boolean) {
  await db.query(`select stratos.set_note_pinned($1, $2)`, [id, pinned]);
}

export async function deleteNote(db: Db, id: string) {
  return ((await db.query(`delete from stratos.notes where id = $1`, [id])).rowCount ?? 0) > 0;
}

export async function listNotifications(db: Db, opts: { unreadOnly?: boolean; limit?: number } = {}) {
  return (await db.query<Notification>(
    `select id, kind, title, body, link, entity, entity_id, actor_id, stratos.member_name(actor_id) as actor_name, read_at,
            created_at
       from stratos.notifications
      where (not $1 or read_at is null)
      order by created_at desc limit $2`, [opts.unreadOnly ?? false, Math.min(opts.limit ?? 50, 200)])).rows;
}

export async function markNotificationsRead(db: Db, ids: string[] | "all") {
  const { rowCount } = ids === "all"
    ? await db.query(`update stratos.notifications set read_at = now() where read_at is null`)
    : await db.query(`update stratos.notifications set read_at = now() where read_at is null and id = any ($1::uuid[])`, [ids]);
  return rowCount ?? 0;
}

// ---------------------------------------------------------------------------
// Document vault (metadata; the bytes live in Vercel Private Blob, see src/lib/vault)
// ---------------------------------------------------------------------------

const DOC_COLS = `d.id, d.account_id, d.opportunity_id, d.category, d.title, d.file_name, d.mime_type, d.size_bytes, d.sha256,
  d.version, d.supersedes_id, d.tags, d.contains_phi, d.status, d.uploaded_by, stratos.member_name(d.uploaded_by) as uploaded_by_name,
  d.created_at, d.updated_at, d.deleted_at`;

export async function listDocuments(db: Db, opts: { accountId?: string; opportunityId?: string; q?: string; includeDeleted?: boolean }) {
  return (await db.query<VaultDocument>(
    `select ${DOC_COLS} from stratos.account_documents d
      where ($1::uuid is null or d.account_id = $1) and ($2::uuid is null or d.opportunity_id = $2)
        and ($3::text is null or d.search @@ plainto_tsquery('simple', $3))
        and (d.status = 'ready' or ($4 and d.status = 'deleted'))
      order by d.created_at desc limit 500`,
    [opts.accountId ?? null, opts.opportunityId ?? null, opts.q?.trim() || null, opts.includeDeleted ?? false])).rows;
}

/** Includes pending rows (needed to finish an upload) but never storage_key, which the app role can't read. */
export async function getDocument(db: Db, id: string): Promise<(VaultDocument & { tenant_id: string }) | null> {
  return (await db.query<VaultDocument & { tenant_id: string }>(
    `select ${DOC_COLS}, d.tenant_id from stratos.account_documents d where d.id = $1`, [id])).rows[0] ?? null;
}

export async function createDocumentUpload(db: Db, input: {
  account_id: string; category: string; title: string; file_name: string; mime_type: string; size_bytes: number;
  opportunity_id?: string | null; tags: string[]; supersedes_id?: string | null; contains_phi: boolean;
}) {
  return (await db.query<{ document_id: string; storage_key: string }>(
    `select * from stratos.create_document_upload($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [input.account_id, input.category, input.title, input.file_name, input.mime_type, input.size_bytes,
     input.opportunity_id ?? null, input.tags, input.supersedes_id ?? null, input.contains_phi])).rows[0];
}

export async function confirmDocumentUpload(db: Db, id: string, ctx: { sha256?: string | null; ipHash: string | null; userAgent: string | null }) {
  await db.query(`select stratos.confirm_document_upload($1, $2, $3, $4)`, [id, ctx.sha256 ?? null, ctx.ipHash, ctx.userAgent]);
}

/**
 * Logs the access and returns the storage key in one call (null for delete and restore). Callers sign a URL only
 * after this succeeds, inside the same transaction, so there is never a URL without a log row.
 */
export async function documentAccess(db: Db, id: string, action: "view" | "download" | "delete" | "restore",
  ctx: { expiresAt?: Date | null; ipHash: string | null; userAgent: string | null }) {
  return (await db.query<{ key: string | null }>(
    `select stratos.document_access($1, $2, $3, $4, $5) as key`,
    [id, action, ctx.expiresAt?.toISOString() ?? null, ctx.ipHash, ctx.userAgent])).rows[0]?.key ?? null;
}

export const updateDocument = (db: Db, id: string, patch: DocumentPatch) =>
  updateRow(db, "account_documents", id, patch, ["opportunity_id", "category", "title", "tags", "contains_phi"]);

/** Admins only (policy): who opened, downloaded, uploaded or deleted which file. */
export async function documentAccessLog(db: Db, opts: { accountId?: string; documentId?: string; limit?: number }) {
  return (await db.query<DocumentAccessEntry>(
    `select l.id, l.document_id, d.title as document_title, d.file_name, l.account_id, l.user_id,
            stratos.member_name(l.user_id) as user_name, l.action, l.at, l.url_expires_at, l.user_agent
       from stratos.document_access_log l
       left join stratos.account_documents d on d.id = l.document_id
      where ($1::uuid is null or l.account_id = $1) and ($2::uuid is null or l.document_id = $2)
      order by l.at desc limit $3`,
    [opts.accountId ?? null, opts.documentId ?? null, Math.min(opts.limit ?? 100, 500)])).rows;
}
