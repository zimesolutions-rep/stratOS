import { createHmac } from "node:crypto";
import { z } from "zod";
import { asService } from "@/lib/db";
import { env } from "@/lib/env";

/**
 * Our own open / click / unsubscribe tracking (no per-contact email platform). The public endpoints call
 * stratos.record_email_event() on the service path; it only accepts outbound messages and, for clicks, only URLs
 * that were in that email (no open redirect).
 *
 * Security scanners (Microsoft Safe Links, Proofpoint, Mimecast, Barracuda) and link previewers fetch every link and
 * pixel automatically. Their hits are stored with is_bot = true and not counted. Gmail's image proxy and Apple Mail
 * fetch images on behalf of the reader, so those count as opens (Apple's count runs high; that's a known limit).
 */
const BOT_AGENT = /(bot\b|crawler|spider|slurp|preview|scanner|safelinks|proofpoint|mimecast|barracuda|forcepoint|symantec|trendmicro|sophos|fortiguard|urldefense|python-requests|python-urllib|curl\/|wget\/|go-http-client|okhttp|java\/|libwww|headlesschrome|phantomjs|facebookexternalhit|slackbot|linkedinbot|whatsapp|skypeuripreview|outlook-ios-linkpreview)/i;

export const isBotAgent = (ua: string | null) => !ua || BOT_AGENT.test(ua);

export const isUuid = (s: string | undefined): s is string => Boolean(s && z.uuid().safeParse(s).success);

function context(req: Request) {
  const ip = req.headers.get("x-real-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
  const ua = req.headers.get("user-agent")?.slice(0, 300) ?? null;
  return { ipHash: ip ? createHmac("sha256", env.authSecret()).update(ip).digest("hex") : null, ua };
}

/** Records the event; returns the redirect URL for clicks (null if it wasn't a link in that email). Never throws. */
export async function recordEvent(req: Request, messageId: string, type: "open" | "click" | "unsubscribe", url?: string | null,
  opts: { bot?: boolean } = {}): Promise<string | null> {
  const { ipHash, ua } = context(req);
  try {
    return await asService(async (db) => (await db.query<{ url: string | null }>(
      "select stratos.record_email_event($1, $2, $3, $4, $5, $6) as url",
      [messageId, type, url ?? null, ipHash, ua, opts.bot ?? (type !== "unsubscribe" && isBotAgent(ua))])).rows[0]?.url ?? null);
  } catch (err) {
    console.error(`[track] ${type} failed`, (err as Error).message);
    return null;
  }
}

/** The 43-byte transparent GIF. */
export const PIXEL = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
