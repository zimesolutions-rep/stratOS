import type { ConsentStatus, LeadSource, MemberRole } from "@/lib/stratos/types";

/** Row shapes for Phase 2 records (migration 0007). */

export type Member = { user_id: string; name: string; role: MemberRole };

export type Lifecycle = "prospect" | "customer" | "churned" | "partner";

export type Account = {
  id: string; name: string; domain: string | null; industry: string | null; website: string | null;
  employee_count: number | null; annual_revenue: number | null; billing_email: string | null;
  billing_address: Record<string, string>; tax_id: string | null; currency: string; owner_id: string | null;
  lifecycle_stage: Lifecycle; health_score: number; engagement_score: number; last_activity_at: string | null;
  source_lead_id: string | null; contains_phi: boolean; custom_fields: Record<string, unknown>;
  external_refs: Record<string, unknown>; created_at: string; updated_at: string;
};

export type AccountSummary = {
  account_id: string; name: string; domain: string | null; lifecycle_stage: Lifecycle; owner_id: string | null;
  health_score: number; engagement_score: number; last_activity_at: string | null; currency: string;
  won_revenue: number; open_pipeline: number; weighted_pipeline: number; open_opportunities: number;
  other_currency_opportunities: number; contacts: number; open_tickets: number;
};

export type Contact = {
  id: string; account_id: string | null; full_name: string | null; email: string | null; phone: string | null;
  job_title: string | null; is_primary: boolean; owner_id: string | null; consent_status: ConsentStatus;
  consent_updated_at: string | null; email_unsubscribed_at: string | null; email_bounced_at: string | null;
  last_activity_at: string; last_inbound_at: string | null; source_lead_id: string | null; contains_phi: boolean;
  custom_fields: Record<string, unknown>; external_refs: Record<string, unknown>; created_at: string;
};

export type OpportunityStage = {
  id: string; key: string; name: string; position: number; probability: number; is_won: boolean; is_lost: boolean;
};

export type Opportunity = {
  id: string; account_id: string; account_name: string; primary_contact_id: string | null; name: string; stage_id: string;
  status: "open" | "won" | "lost"; amount: number | null; currency: string; probability: number; weighted_amount: number;
  expected_close_date: string | null; closed_at: string | null; lost_reason: string | null; next_step: string | null;
  description: string | null; owner_id: string | null; source_lead_id: string | null; lead_source: LeadSource | null;
  campaign_id: string | null; board_position: number; stage_changed_at: string; custom_fields: Record<string, unknown>;
  created_at: string; updated_at: string;
};

export type StageMove = {
  id: number; from_stage_id: string | null; to_stage_id: string; amount: number | null; probability: number | null;
  changed_by: string | null; changed_by_name: string | null; changed_at: string;
};

export type Activity = {
  id: string; type: "meeting" | "task" | "email"; lead_id: string | null; contact_id: string | null;
  account_id: string | null; opportunity_id: string | null; title: string; description: string | null;
  owner_id: string | null; owner_name: string | null; due_at: string | null; priority: "low" | "medium" | "high" | null;
  completed_at: string | null; completed_by: string | null; starts_at: string | null; ends_at: string | null;
  location: string | null; meeting_url: string | null;
  meeting_status: "scheduled" | "completed" | "cancelled" | "no_show" | null; attendees: unknown[];
  email_message_id: string | null; created_by: string | null; created_at: string; updated_at: string;
};

export type Note = {
  id: string; lead_id: string | null; contact_id: string | null; account_id: string | null; opportunity_id: string | null;
  body_md: string; mentions: string[]; pinned: boolean; pinned_at: string | null; author_id: string | null;
  author_name: string | null; edited_at: string | null; created_at: string;
};

export type Notification = {
  id: string; kind: "mention" | "automation" | "assignment" | "system"; title: string; body: string | null;
  link: string | null; entity: string | null; entity_id: string | null; actor_id: string | null; actor_name: string | null;
  read_at: string | null; created_at: string;
};

export type TimelineItem = {
  at: string; kind: string; source: "interactions" | "notes" | "activities" | "tickets"; source_id: string;
  direction: string | null; summary: string | null; sentiment: string | null; actor_id: string | null;
  actor_name: string | null; lead_id: string | null; contact_id: string | null; opportunity_id: string | null; pinned: boolean;
};

export type VaultDocument = {
  id: string; account_id: string; opportunity_id: string | null; category: string; title: string; file_name: string;
  mime_type: string; size_bytes: number; sha256: string | null; version: number; supersedes_id: string | null;
  tags: string[]; contains_phi: boolean; status: "pending" | "ready" | "deleted"; uploaded_by: string | null;
  uploaded_by_name: string | null; created_at: string; updated_at: string; deleted_at: string | null;
};

export type DocumentAccessEntry = {
  id: number; document_id: string; document_title: string | null; file_name: string | null; account_id: string;
  user_id: string | null; user_name: string | null; action: "upload" | "view" | "download" | "update" | "delete" | "restore";
  at: string; url_expires_at: string | null; user_agent: string | null;
};
