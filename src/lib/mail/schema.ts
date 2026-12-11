import { z } from "zod";
import { LEAD_SOURCES, LEAD_STATUSES } from "@/lib/stratos/types";

/** Inputs for mailboxes, 1-to-1 email, campaigns, cadence enrolment, suppressions and automations (step 4). */

const blank = <T, R>(fn: (v: T) => R) => (v: T | undefined): R | undefined => (v === undefined ? undefined : fn(v));
const text = (max: number) => z.string().trim().max(max).transform((v) => (v ? v : null));
const optText = (max: number) => z.union([z.null(), text(max)]).optional();
const optUuid = z.union([z.literal(""), z.null(), z.uuid()]).optional().transform(blank((v) => v || null));
const email = z.email("Enter a valid email").transform((v) => v.toLowerCase());
const optEmail = z.union([z.literal(""), z.null(), email]).optional().transform(blank((v) => v || null));
const defined = <T extends Record<string, unknown>>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
const bool = z.union([z.boolean(), z.enum(["true", "false", "on", "1", "0", ""])])
  .transform((v) => v === true || v === "true" || v === "on" || v === "1");

// ---------------------------------------------------------------------------
// Mailboxes
// ---------------------------------------------------------------------------

export const smtpMailboxInput = z.object({
  from_address: email,
  display_name: optText(120),
  shared: bool.optional().default(false),            // admins: a workspace mailbox with no single owner
  smtp_host: z.string().trim().min(3, "Enter the SMTP server").max(200),
  smtp_port: z.coerce.number().int().min(1).max(65535).default(587),
  smtp_secure: bool.optional().default(false),
  username: z.string().trim().min(1, "Enter the username").max(200),
  password: z.string().min(1, "Enter the password").max(500),
  imap_host: z.union([z.literal(""), z.null(), z.string().trim().min(3).max(200)]).optional().transform((v) => v || null),
  imap_port: z.union([z.literal(""), z.null(), z.coerce.number().int().min(1).max(65535)]).optional()
    .transform((v) => (v === "" || v == null ? null : v)),
  daily_send_limit: z.coerce.number().int().min(1).max(5000).optional(),
});
export type SmtpMailboxInput = z.output<typeof smtpMailboxInput>;

export const mailboxPatch = z.object({
  display_name: optText(120),
  daily_send_limit: z.coerce.number().int().min(1).max(5000).optional(),
  status: z.enum(["active", "disabled"]).optional(),
}).transform(defined);

// ---------------------------------------------------------------------------
// 1-to-1 email
// ---------------------------------------------------------------------------

export const emailInput = z.object({
  mailbox_id: z.uuid("Pick a mailbox"),
  to: z.array(email).min(1, "Add a recipient").max(20),
  cc: z.array(email).max(20).default([]),
  subject: z.string().trim().min(1, "Add a subject").max(300),
  body_html: z.string().max(200_000).optional(),
  body_text: z.string().max(100_000).optional(),
  lead_id: optUuid, contact_id: optUuid, account_id: optUuid, opportunity_id: optUuid,
  scheduled_at: z.union([z.literal(""), z.null(), z.coerce.date()]).optional()
    .transform((v) => (v ? (v as Date).toISOString() : null)),
}).refine((v) => v.body_html?.trim() || v.body_text?.trim(), { message: "Write a message", path: ["body_text"] })
  .refine((v) => v.lead_id || v.contact_id || v.account_id || v.opportunity_id,
    { message: "Link the email to a lead, contact, account or deal", path: ["account_id"] });
export type EmailInput = z.output<typeof emailInput>;

// ---------------------------------------------------------------------------
// Campaigns
// ---------------------------------------------------------------------------

export const CAMPAIGN_STATUSES = ["draft", "scheduled", "sending", "paused", "sent", "cancelled"] as const;
export const CAMPAIGN_AUDIENCES = ["leads", "contacts", "mixed"] as const;

export const segmentInput = z.object({
  leads: z.object({
    sources: z.array(z.enum(LEAD_SOURCES)).min(1).optional(),
    stage_keys: z.array(z.string().regex(/^[a-z0-9_]+$/)).min(1).optional(),
    statuses: z.array(z.enum(LEAD_STATUSES)).min(1).optional(),
    min_score: z.number().min(0).max(100).optional(),
    owner_ids: z.array(z.string().min(1)).min(1).optional(),
  }).strict().optional(),
  contacts: z.object({
    account_ids: z.array(z.uuid()).min(1).optional(),
    lifecycle_stages: z.array(z.string().min(1)).min(1).optional(),
    industries: z.array(z.string().min(1)).min(1).optional(),
  }).strict().optional(),
  allow_unknown_consent: z.boolean().optional(),
}).strict();

const campaignFields = {
  name: z.string().trim().min(1, "Name the campaign").max(200),
  description: optText(2000),
  audience: z.enum(CAMPAIGN_AUDIENCES).optional(),
  segment: segmentInput.optional(),
  mailbox_id: optUuid,
  from_name: optText(120),
  reply_to: optEmail,
  subject: optText(300),
  preheader: optText(200),
  body_html: z.union([z.null(), z.string().max(500_000)]).optional(),
  body_text: z.union([z.null(), z.string().max(200_000)]).optional(),
  budget: z.coerce.number().min(0).optional(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
  attribution_window_days: z.coerce.number().int().min(1).max(365).optional(),
  owner_id: z.union([z.literal(""), z.null(), z.string().min(1)]).optional().transform(blank((v) => v || null)),
};
export const campaignInput = z.object(campaignFields).transform(defined);
export const campaignPatch = z.object(campaignFields).partial().transform(defined);
export type CampaignInput = Partial<z.output<typeof campaignInput>>;

export const campaignStatusInput = z.object({
  status: z.enum(["scheduled", "draft", "paused", "sending", "cancelled"]),
  scheduled_at: z.union([z.literal(""), z.null(), z.coerce.date()]).optional()
    .transform((v) => (v ? (v as Date).toISOString() : null)),
});

// ---------------------------------------------------------------------------
// Cadence enrolment, suppressions
// ---------------------------------------------------------------------------

export const enrolInput = z.object({
  cadence_id: z.uuid(),
  lead_id: optUuid,
  contact_id: optUuid,
  mailbox_id: optUuid,
}).refine((v) => Boolean(v.lead_id) !== Boolean(v.contact_id), { message: "Give a lead_id or a contact_id", path: ["contact_id"] });

export const suppressionInput = z.object({ email });

// ---------------------------------------------------------------------------
// Automations
// ---------------------------------------------------------------------------

export const AUTOMATION_TRIGGERS = ["lead_created", "opportunity_stage_changed", "campaign_link_clicked",
  "call_sentiment_negative", "document_uploaded"] as const;

const action = z.discriminatedUnion("type", [
  z.object({ type: z.literal("create_task"), title: z.string().trim().min(1).max(200),
    due_in_hours: z.number().int().min(0).max(24 * 90).optional(), priority: z.enum(["low", "medium", "high"]).optional(),
    assign_to: z.string().min(1).optional() }),
  z.object({ type: z.literal("send_notification"), title: z.string().trim().min(1).max(200), body: z.string().max(1000).optional(),
    to: z.string().min(1).optional() }),
  z.object({ type: z.literal("enroll_in_cadence"), cadence_id: z.uuid() }),
  z.object({ type: z.literal("update_health_score"), delta: z.number().min(-100).max(100).optional(),
    set: z.number().min(0).max(100).optional() }).refine((a) => (a.delta === undefined) !== (a.set === undefined),
    { message: "Give delta or set" }),
  z.object({ type: z.literal("move_opportunity_stage"), stage_key: z.string().regex(/^[a-z0-9_]+$/) }),
]);

const automationFields = {
  name: z.string().trim().min(1, "Name the automation").max(200),
  description: optText(2000),
  active: z.boolean().optional(),
  trigger_type: z.enum(AUTOMATION_TRIGGERS),
  trigger_config: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  actions: z.array(action).min(1).max(10),
};
export const automationInput = z.object(automationFields).transform(defined);
export const automationPatch = z.object(automationFields).partial().transform(defined);
