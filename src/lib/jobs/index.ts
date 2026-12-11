import { asService } from "@/lib/db";
import { runCadences } from "@/lib/mail/cadence";
import { runSendQueue } from "@/lib/mail/send";
import { runReplySync } from "@/lib/mail/sync";

/**
 * The background jobs behind native email, cadences and automations. Vercel Cron calls /api/cron/<job>; on the
 * Hobby plan that is once a day, so admins also get "Run now" (POST /api/v1/jobs/<job>). On Pro, change the
 * schedules in vercel.json (send and automations every minute, sync and cadences every 5 minutes).
 * Each job stops taking new work after its time budget, so it ends well inside the function's time limit.
 */
export const JOBS = {
  cadences: { label: "Cadence steps", run: (deadline: number) => runCadences(deadline) },
  send: { label: "Send queue and campaigns", run: (deadline: number) => runSendQueue(deadline) },
  sync: { label: "Reply and bounce sync", run: (deadline: number) => runReplySync(deadline) },
  automations: {
    label: "Automations",
    run: async () => ({ runs: await asService(async (db) =>
      (await db.query<{ n: number }>("select stratos.process_automation_events(500) as n")).rows[0].n) }),
  },
  engagement: {
    label: "Account engagement scores",
    run: async () => ({ accounts_updated: await asService(async (db) =>
      (await db.query<{ n: number }>("select stratos.refresh_account_engagement(null) as n")).rows[0].n) }),
  },
} as const;

export type JobName = keyof typeof JOBS;
export const JOB_NAMES = Object.keys(JOBS) as JobName[];
export const isJobName = (s: string): s is JobName => s in JOBS;

/** One job, or "all" in the order that makes a single click useful: queue steps, send, read replies, react. */
export async function runJob(name: JobName | "all", budgetMs = 45_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + budgetMs;
  const names: JobName[] = name === "all" ? ["cadences", "send", "sync", "automations", "engagement"] : [name];
  const out: Record<string, unknown> = {};
  for (const n of names) {
    const started = Date.now();
    try {
      // "all" shares the budget, keeping a slice for the jobs after this one.
      const left = names.length - names.indexOf(n);
      const own = name === "all" ? Math.min(deadline, started + (deadline - started) / left) : deadline;
      out[n] = { ok: true, ...(await JOBS[n].run(own)), ms: Date.now() - started };
    } catch (err) {
      console.error(`[jobs] ${n} failed`, (err as Error).message);
      out[n] = { ok: false, error: (err as Error).message, ms: Date.now() - started };
    }
  }
  return out;
}
