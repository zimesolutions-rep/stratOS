"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { actionError } from "@/lib/api";
import {
  convertLead, createAccount, createActivity, createContact, createNote, createOpportunity, setNotePinned, setPrimaryContact,
  updateActivity, updateOpportunity,
} from "@/lib/crm/repo";
import { accountInput, activityInput, contactInput, convertLeadInput, noteInput, opportunityInput } from "@/lib/crm/schema";
import { requireMember } from "@/lib/tenant";

/** Server actions behind the account screens and the lead page's Convert card. The JSON API offers the same. */

export type FormState = { error?: string; saved?: number };

const fields = (form: FormData) => Object.fromEntries([...form].filter(([k]) => !k.startsWith("$")));
const isId = (v: string) => z.uuid().safeParse(v).success;

export async function createAccountAction(_prev: FormState, form: FormData): Promise<FormState> {
  let id: string;
  try {
    const me = await requireMember({ write: true });
    const input = accountInput.parse(fields(form));
    id = await me.db((db) => createAccount(db, input, me.userId));
  } catch (err) {
    return { error: actionError(err) };
  }
  revalidatePath("/accounts");
  redirect(`/accounts/${id}`);
}

export async function convertLeadAction(leadId: string, _prev: FormState, form: FormData): Promise<FormState> {
  if (!isId(leadId)) return { error: "Lead not found" };
  let accountId: string;
  try {
    const me = await requireMember({ write: true });
    const input = convertLeadInput.parse({ ...fields(form), create_opportunity: form.get("create_opportunity") ?? "off" });
    accountId = (await me.db((db) => convertLead(db, leadId, input))).account_id;
  } catch (err) {
    return { error: actionError(err) };
  }
  revalidatePath(`/leads/${leadId}`);
  revalidatePath("/leads");
  revalidatePath("/accounts");
  redirect(`/accounts/${accountId}`);
}

/** Runs a write for one account page and refreshes it; errors come back as form state. */
async function onAccount(accountId: string, fn: (me: Awaited<ReturnType<typeof requireMember>>) => Promise<unknown>): Promise<FormState> {
  if (!isId(accountId)) return { error: "Account not found" };
  try {
    const me = await requireMember({ write: true });
    await fn(me);
  } catch (err) {
    return { error: actionError(err) };
  }
  revalidatePath(`/accounts/${accountId}`);
  return { saved: Date.now() };
}

export async function addContactAction(accountId: string, _prev: FormState, form: FormData) {
  return onAccount(accountId, (me) => {
    const input = contactInput.parse({ ...fields(form), account_id: accountId });
    return me.db((db) => createContact(db, input, me.userId));
  });
}

export async function makePrimaryAction(accountId: string, contactId: string) {
  if (!isId(contactId)) return;
  await onAccount(accountId, (me) => me.db((db) => setPrimaryContact(db, contactId)));
}

export async function addOpportunityAction(accountId: string, _prev: FormState, form: FormData) {
  return onAccount(accountId, (me) => {
    const input = opportunityInput.parse({ ...fields(form), account_id: accountId });
    return me.db((db) => createOpportunity(db, input, me.userId));
  });
}

export async function moveOpportunityAction(accountId: string, opportunityId: string, form: FormData) {
  const stageId = String(form.get("stage_id") ?? "");
  if (!isId(opportunityId) || !isId(stageId)) return;
  await onAccount(accountId, (me) => me.db((db) => updateOpportunity(db, opportunityId, { stage_id: stageId })));
  revalidatePath("/pipeline");
}

export async function addNoteAction(accountId: string, _prev: FormState, form: FormData) {
  return onAccount(accountId, (me) => {
    const input = noteInput.parse({
      account_id: accountId, body_md: form.get("body_md"), mentions: form.getAll("mentions").map(String),
      pinned: form.get("pinned") === "on",
    });
    return me.db((db) => createNote(db, input));
  });
}

export async function pinNoteAction(accountId: string, noteId: string, pinned: boolean) {
  if (!isId(noteId)) return;
  await onAccount(accountId, (me) => me.db((db) => setNotePinned(db, noteId, pinned)));
}

export async function addActivityAction(accountId: string, _prev: FormState, form: FormData) {
  return onAccount(accountId, (me) => {
    const input = activityInput.parse({ ...fields(form), account_id: accountId });
    return me.db((db) => createActivity(db, input));
  });
}

export async function completeTaskAction(accountId: string, activityId: string, done: boolean) {
  if (!isId(activityId)) return;
  await onAccount(accountId, (me) => me.db((db) => updateActivity(db, activityId, { completed: done })));
}
