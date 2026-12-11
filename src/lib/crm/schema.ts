import { z } from "zod";
import { CONSENT_STATUSES } from "@/lib/stratos/types";
import { toE164 } from "@/lib/leads/phone";

/** Inputs for accounts, contacts, opportunities, activities, notes and documents (Phase 2, migration 0007). */

/** Blank means "clear it" (null); a key that was not sent stays undefined so a PATCH leaves it alone. */
const blank = <T, R>(fn: (v: T) => R) => (v: T | undefined): R | undefined => (v === undefined ? undefined : fn(v));
const text = (max: number) => z.string().trim().max(max).transform((v) => (v ? v : null));
const optText = (max: number) => z.union([z.null(), text(max)]).optional();
const optUuid = z.union([z.literal(""), z.null(), z.uuid()]).optional().transform(blank((v) => v || null));
const optUser = z.union([z.literal(""), z.null(), z.string().min(1)]).optional().transform(blank((v) => v || null));
const optNumber = z.union([z.literal(""), z.null(), z.coerce.number().nonnegative("Can't be negative")]).optional()
  .transform(blank((v) => (v === "" || v == null ? null : v)));
const optDate = z.union([z.literal(""), z.null(), z.iso.date()]).optional().transform(blank((v) => v || null));
const optDateTime = z.union([z.literal(""), z.null(), z.coerce.date()]).optional()
  .transform(blank((v) => (v ? (v as Date).toISOString() : null)));
const currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Use a 3-letter currency code");
const email = z.union([z.literal(""), z.null(), z.email("Enter a valid email")]).optional()
  .transform(blank((v) => (v ? v.toLowerCase() : null)));
const phone = z.union([z.null(), z.string()]).optional().transform((v, ctx) => {
  if (v === undefined) return undefined;
  if (!v?.trim()) return null;
  const e164 = toE164(v);
  if (!e164) ctx.addIssue({ code: "custom", message: "Enter a valid phone number" });
  return e164;
});
const jsonObject = z.record(z.string(), z.unknown());

/** Removes keys that were not sent, so a PATCH only touches what it names. */
const defined = <T extends Record<string, unknown>>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

export const LIFECYCLE_STAGES = ["prospect", "customer", "churned", "partner"] as const;

const accountFields = {
  name: z.string().trim().min(1, "Give the account a name").max(200),
  domain: optText(253),
  industry: optText(120),
  website: optText(300),
  employee_count: z.union([z.literal(""), z.null(), z.coerce.number().int().nonnegative()]).optional()
    .transform(blank((v) => (v === "" || v == null ? null : v))),
  annual_revenue: optNumber,
  billing_email: email,
  billing_address: jsonObject.optional(),
  tax_id: optText(60),
  currency: currency.optional(),
  owner_id: optUser,
  lifecycle_stage: z.enum(LIFECYCLE_STAGES).optional(),
  health_score: z.coerce.number().min(0).max(100).optional(),
  contains_phi: z.coerce.boolean().optional(),
  custom_fields: jsonObject.optional(),
  external_refs: jsonObject.optional(),
};
export const accountInput = z.object(accountFields);
export type AccountInput = z.output<typeof accountInput>;
export const accountPatch = z.object(accountFields).partial().transform(defined);
export type AccountPatch = z.output<typeof accountPatch>;

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

const contactFields = {
  account_id: optUuid,
  full_name: optText(160),
  email,
  phone,
  job_title: optText(120),
  owner_id: optUser,
  consent_status: z.enum(CONSENT_STATUSES).optional(),
  contains_phi: z.coerce.boolean().optional(),
  custom_fields: jsonObject.optional(),
  external_refs: jsonObject.optional(),
};
const hasIdentity = (v: { full_name?: string | null; email?: string | null; phone?: string | null }) =>
  Boolean(v.full_name || v.email || v.phone);
export const contactInput = z.object(contactFields)
  .refine(hasIdentity, { message: "Give at least a name, an email or a phone number" });
export type ContactInput = z.output<typeof contactInput>;
export const contactPatch = z.object(contactFields).partial().transform(defined);
export type ContactPatch = z.output<typeof contactPatch>;

// ---------------------------------------------------------------------------
// Opportunities
// ---------------------------------------------------------------------------

const opportunityFields = {
  account_id: z.uuid("Pick an account"),
  primary_contact_id: optUuid,
  name: z.string().trim().min(1, "Give the opportunity a name").max(200),
  stage_id: optUuid,
  amount: optNumber,
  currency: currency.optional(),
  probability: z.union([z.literal(""), z.coerce.number().min(0).max(100)]).optional()
    .transform((v) => (v === "" ? undefined : v)),
  expected_close_date: optDate,
  lost_reason: optText(500),
  next_step: optText(500),
  description: optText(5000),
  owner_id: optUser,
  board_position: z.coerce.number().optional(),
  custom_fields: jsonObject.optional(),
};
export const opportunityInput = z.object(opportunityFields);
export type OpportunityInput = z.output<typeof opportunityInput>;
export const opportunityPatch = z.object(opportunityFields).partial().transform(defined);
export type OpportunityPatch = z.output<typeof opportunityPatch>;

// ---------------------------------------------------------------------------
// Lead conversion
// ---------------------------------------------------------------------------

export const convertLeadInput = z.object({
  account_id: optUuid,
  account_name: optText(200),
  create_opportunity: z.union([z.boolean(), z.enum(["on", "true", "false", "off"])]).optional()
    .transform((v) => v === undefined || v === true || v === "on" || v === "true"),
  opportunity_name: optText(200),
  amount: optNumber,
  stage_id: optUuid,
  expected_close_date: optDate,
});
export type ConvertLeadInput = z.output<typeof convertLeadInput>;

// ---------------------------------------------------------------------------
// Activities
// ---------------------------------------------------------------------------

export const ACTIVITY_TYPES = ["meeting", "task", "email"] as const;
export const PRIORITIES = ["low", "medium", "high"] as const;
export const MEETING_STATUSES = ["scheduled", "completed", "cancelled", "no_show"] as const;

const attendee = z.union([
  z.object({ user_id: z.string().min(1) }),
  z.object({ contact_id: z.uuid() }),
  z.object({ email: z.email(), name: z.string().max(160).optional() }),
]);

const activityFields = {
  lead_id: optUuid,
  contact_id: optUuid,
  account_id: optUuid,
  opportunity_id: optUuid,
  title: z.string().trim().min(1, "Give it a title").max(300),
  description: optText(10000),
  owner_id: optUser,
  due_at: optDateTime,
  priority: z.enum(PRIORITIES).optional(),
  completed: z.union([z.boolean(), z.enum(["on", "true", "false", "off"])]).optional()
    .transform((v) => (v === undefined ? undefined : v === true || v === "on" || v === "true")),
  starts_at: optDateTime,
  ends_at: optDateTime,
  location: optText(300),
  meeting_url: z.union([z.literal(""), z.null(), z.url({ protocol: /^https$/, message: "Use an https:// link" })]).optional()
    .transform(blank((v) => v || null)),
  meeting_status: z.enum(MEETING_STATUSES).optional(),
  attendees: z.array(attendee).max(100).optional(),
};
export const activityInput = z.object({ type: z.enum(ACTIVITY_TYPES), ...activityFields })
  .refine((v) => v.lead_id || v.account_id || v.opportunity_id || v.contact_id,
    { message: "Link it to a lead, contact, account or opportunity" })
  .refine((v) => v.type !== "meeting" || (v.starts_at && v.ends_at && v.ends_at > v.starts_at),
    { message: "A meeting needs a start and an end after it" });
export type ActivityInput = z.output<typeof activityInput>;
export const activityPatch = z.object(activityFields).omit({ lead_id: true }).partial().transform(defined);
export type ActivityPatch = z.output<typeof activityPatch>;

// ---------------------------------------------------------------------------
// Notes
// ---------------------------------------------------------------------------

export const noteInput = z.object({
  lead_id: optUuid,
  contact_id: optUuid,
  account_id: optUuid,
  opportunity_id: optUuid,
  body_md: z.string().trim().min(1, "Write something").max(50000),
  mentions: z.array(z.string().min(1)).max(50).default([]),
  pinned: z.boolean().default(false),
}).refine((v) => v.lead_id || v.account_id || v.opportunity_id || v.contact_id,
  { message: "Link the note to a lead, contact, account or opportunity" });
export type NoteInput = z.output<typeof noteInput>;
export const notePatch = z.object({
  body_md: z.string().trim().min(1).max(50000).optional(),
  mentions: z.array(z.string().min(1)).max(50).optional(),
});
export type NotePatch = z.output<typeof notePatch>;

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

export const DOCUMENT_CATEGORIES = ["nda", "proposal", "contract", "sow", "collateral", "invoice", "other"] as const;
export const MAX_DOCUMENT_BYTES = 100 * 1024 * 1024;
/** What the vault accepts: office documents, PDFs, images, text and archives. No HTML or scripts. */
export const DOCUMENT_TYPES = [
  "application/pdf", "image/png", "image/jpeg", "image/webp", "image/gif", "text/plain", "text/csv",
  "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint", "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.oasis.opendocument.text", "application/vnd.oasis.opendocument.spreadsheet",
  "application/zip", "application/rtf",
] as const;

export const documentUploadInput = z.object({
  account_id: z.uuid(),
  opportunity_id: optUuid,
  category: z.enum(DOCUMENT_CATEGORIES).default("other"),
  title: z.string().trim().max(200).optional(),
  file_name: z.string().trim().min(1).max(255),
  mime_type: z.enum(DOCUMENT_TYPES, { message: "That file type isn't allowed in the vault" }),
  size_bytes: z.number().int().positive().max(MAX_DOCUMENT_BYTES, "Files can be at most 100 MB"),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  supersedes_id: optUuid,
  contains_phi: z.boolean().default(false),
});
export type DocumentUploadInput = z.output<typeof documentUploadInput>;

export const documentPatch = z.object({
  opportunity_id: optUuid,
  category: z.enum(DOCUMENT_CATEGORIES).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  contains_phi: z.boolean().optional(),
}).transform(defined);
export type DocumentPatch = z.output<typeof documentPatch>;

export const documentConfirmInput = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
