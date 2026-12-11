import { NextResponse } from "next/server";
import { isCronRequest } from "@/lib/cron/auth";
import { isJobName, runJob } from "@/lib/jobs";

export const maxDuration = 60;

/** GET /api/cron/:job  Vercel Cron (Bearer CRON_SECRET). Schedules are in vercel.json. */
export async function GET(req: Request, ctx: { params: Promise<{ job: string }> }) {
  if (!isCronRequest(req)) return NextResponse.json({ ok: false, error: { code: "forbidden", message: "Cron only" } }, { status: 401 });
  const { job } = await ctx.params;
  if (job !== "all" && !isJobName(job)) return NextResponse.json({ ok: false, error: { code: "not_found", message: "Unknown job" } }, { status: 404 });
  return NextResponse.json({ ok: true, data: await runJob(job as Parameters<typeof runJob>[0], 50_000) });
}
