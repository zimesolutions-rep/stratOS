"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { actionError } from "@/lib/api";
import { buildAudience, createCampaign, setCampaignStatus, updateCampaign } from "@/lib/mail/repo";
import { campaignInput, campaignPatch } from "@/lib/mail/schema";
import { textToHtml } from "@/lib/mail/text";
import { requireMember } from "@/lib/tenant";

/** Server actions behind the basic campaign screens (the builder in step 5 replaces these forms). JSON API: /api/v1/campaigns. */

export type FormState = { error?: string; saved?: number; note?: string };

/** The form's fields as the API's campaign shape: segment from the pickers, the message as text plus simple HTML. */
function fromForm(form: FormData) {
  const list = (k: string) => form.getAll(k).map(String).filter(Boolean);
  const audience = String(form.get("audience") || "contacts");
  const accounts = list("account_ids");
  const sources = list("sources");
  const segment: Record<string, unknown> = { allow_unknown_consent: form.get("allow_unknown_consent") === "on" };
  if (audience !== "leads" && accounts.length) segment.contacts = { account_ids: accounts };
  if (audience !== "contacts" && sources.length) segment.leads = { sources };
  const text = String(form.get("body_text") ?? "");
  return {
    name: form.get("name"), description: form.get("description") || null, audience, segment,
    mailbox_id: form.get("mailbox_id") || null, from_name: form.get("from_name") || null,
    reply_to: form.get("reply_to") || null, subject: form.get("subject") || null, preheader: form.get("preheader") || null,
    body_text: text || null, body_html: text.trim() ? textToHtml(text) : null,
    budget: form.get("budget") || 0,
  };
}

export async function createCampaignAction(_prev: FormState, form: FormData): Promise<FormState> {
  let id: string;
  try {
    const me = await requireMember({ write: true });
    const input = campaignInput.parse(fromForm(form));
    id = await me.db(async (db) => {
      const cid = await createCampaign(db, input, me.userId);
      await buildAudience(db, cid);
      return cid;
    });
  } catch (err) {
    return { error: actionError(err) };
  }
  revalidatePath("/campaigns");
  redirect(`/campaigns/${id}`);
}

export async function updateCampaignAction(id: string, _prev: FormState, form: FormData): Promise<FormState> {
  if (!z.uuid().safeParse(id).success) return { error: "Campaign not found" };
  try {
    const me = await requireMember({ write: true });
    const patch = campaignPatch.parse(fromForm(form));
    await me.db(async (db) => {
      await updateCampaign(db, id, patch);
      await buildAudience(db, id);
    });
  } catch (err) {
    return { error: actionError(err) };
  }
  revalidatePath(`/campaigns/${id}`);
  return { saved: Date.now() };
}

export async function campaignStatusAction(id: string, status: "scheduled" | "draft" | "paused" | "sending" | "cancelled"): Promise<FormState> {
  if (!z.uuid().safeParse(id).success) return { error: "Campaign not found" };
  try {
    const me = await requireMember({ write: true });
    await me.db((db) => setCampaignStatus(db, id, status, null));
  } catch (err) {
    return { error: actionError(err) };
  }
  revalidatePath(`/campaigns/${id}`);
  revalidatePath("/campaigns");
  return { saved: Date.now() };
}
