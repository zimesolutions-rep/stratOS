import { ApiError, ok } from "@/lib/api";
import { isJobName, runJob } from "@/lib/jobs";
import { route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

export const maxDuration = 60;

/**
 * POST /api/v1/jobs/:job  Admins: "Run now" for send | sync | cadences | automations | engagement | all. The same work
 * Vercel Cron does on schedule (only daily on the Hobby plan). Runs for up to about 45 seconds.
 */
export const POST = route<{ job: string }>(async (_req, p) => {
  await requireMember({ admin: true });
  if (p.job !== "all" && !isJobName(p.job)) throw new ApiError(404, "not_found", "Unknown job");
  return ok(await runJob(p.job as Parameters<typeof runJob>[0]));
});
