"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { actionError } from "@/lib/api";
import { runJob, isJobName } from "@/lib/jobs";
import { connectSmtp } from "@/lib/mail/connect";
import { smtpMailboxInput } from "@/lib/mail/schema";
import { requireMember } from "@/lib/tenant";

/** Server actions behind Settings > Mailboxes and jobs. The JSON API offers the same. */

export type FormState = { error?: string; saved?: number };
export type JobState = { error?: string; result?: Record<string, unknown>; at?: number };

const fields = (form: FormData) => Object.fromEntries([...form].filter(([k]) => !k.startsWith("$")));

export async function connectSmtpAction(_prev: FormState, form: FormData): Promise<FormState> {
  try {
    const me = await requireMember({ write: true });
    await connectSmtp(me, smtpMailboxInput.parse(fields(form)));
  } catch (err) {
    return { error: actionError(err) };
  }
  revalidatePath("/settings/email");
  return { saved: Date.now() };
}

export async function mailboxAction(mailboxId: string, op: "disable" | "enable" | "delete"): Promise<void> {
  if (!z.uuid().safeParse(mailboxId).success) return;
  const me = await requireMember({ write: true });
  await me.db((db) => op === "delete"
    ? db.query("delete from stratos.mailboxes where id = $1", [mailboxId])
    : db.query("update stratos.mailboxes set status = $2 where id = $1", [mailboxId, op === "enable" ? "active" : "disabled"]));
  revalidatePath("/settings/email");
}

export async function setLimitAction(mailboxId: string, _prev: FormState, form: FormData): Promise<FormState> {
  try {
    const me = await requireMember({ write: true });
    const limit = z.coerce.number().int().min(1, "At least 1").max(5000, "At most 5,000").parse(form.get("daily_send_limit"));
    await me.db((db) => db.query("update stratos.mailboxes set daily_send_limit = $2 where id = $1", [mailboxId, limit]));
  } catch (err) {
    return { error: actionError(err) };
  }
  revalidatePath("/settings/email");
  return { saved: Date.now() };
}

/** "Run now": the same work the cron jobs do. Admins only. */
export async function runJobAction(job: string): Promise<JobState> {
  try {
    await requireMember({ admin: true });
    if (job !== "all" && !isJobName(job)) return { error: "Unknown job" };
    const result = await runJob(job as Parameters<typeof runJob>[0]);
    revalidatePath("/settings/email");
    revalidatePath("/campaigns");
    return { result, at: Date.now() };
  } catch (err) {
    return { error: actionError(err) };
  }
}
