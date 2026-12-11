import MailComposer from "nodemailer/lib/mail-composer";
import { env } from "@/lib/env";
import { escapeHtml, htmlToText } from "@/lib/mail/text";

/**
 * Turns a queued email into the exact MIME we send: personalisation, our own tracking (pixel, rewritten links,
 * unsubscribe link and RFC 8058 one-click headers on bulk mail) and a stable Message-ID for reply matching.
 * Tracking URLs carry the email_messages id of this one recipient's copy, so no per-contact platform is involved.
 */

export const trackUrl = {
  open: (id: string) => `${env.trackingBaseUrl()}/api/v1/track/open/${id}`,
  click: (id: string, url: string) => `${env.trackingBaseUrl()}/api/v1/track/click/${id}?url=${encodeURIComponent(url)}`,
  unsubscribe: (id: string) => `${env.trackingBaseUrl()}/api/v1/track/unsubscribe/${id}`,
};

export type RenderVars = {
  first_name?: string | null;
  last_name?: string | null;
  full_name?: string | null;
  company?: string | null;
  email?: string | null;
  rep_name?: string | null;
};

export type RenderInput = {
  id: string;
  kind: "one_to_one" | "campaign" | "cadence" | "reply";
  fromAddress: string;
  fromName: string | null;
  replyTo: string | null;
  to: string[];
  cc: string[];
  subject: string | null;
  preheader?: string | null;
  html: string | null;
  text: string | null;
  trackOpens: boolean;
  inReplyTo?: string | null;
  references?: string[];
  vars: RenderVars;
};

export type Rendered = { mime: Buffer; messageIdHeader: string; trackedLinks: string[]; html: string; text: string };

const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/** Fills {{first_name}}, {{company}}, … ; unknown or empty values become the fallback after "|" or nothing. */
export function personalise(template: string, vars: RenderVars, html: boolean): string {
  return template.replace(/\{\{\s*([a-z_]+)\s*(?:\|\s*([^}]*))?\}\}/g, (all, key: string, fallback?: string) => {
    if (key === "unsubscribe_url") return all; // filled per message below
    const v = (vars as Record<string, string | null | undefined>)[key];
    const out = v && v.trim() ? v.trim() : (fallback ?? "").trim();
    return html ? escapeHtml(out) : out;
  });
}

export function firstName(full: string | null | undefined): string | null {
  const f = full?.trim().split(/\s+/)[0];
  return f ? f.charAt(0).toUpperCase() + f.slice(1) : null;
}

/** Rewrites http(s) links in <a href> to the click endpoint and returns the original URLs (the click allow-list). */
export function rewriteLinks(html: string, id: string): { html: string; links: string[] } {
  const links = new Set<string>();
  const out = html.replace(/(<a\b[^>]*?\bhref\s*=\s*)(["'])(.*?)\2/gi, (all, pre: string, q: string, raw: string) => {
    const url = decode(raw.trim());
    if (!/^https?:\/\//i.test(url) || url.startsWith(env.trackingBaseUrl())) return all;
    links.add(url);
    return `${pre}${q}${escapeHtml(trackUrl.click(id, url))}${q}`;
  });
  return { html: out, links: [...links] };
}

const domainOf = (address: string) => address.split("@")[1]?.toLowerCase() || "stratos.local";

export async function render(m: RenderInput): Promise<Rendered> {
  const bulk = m.kind === "campaign" || m.kind === "cadence";
  const unsub = trackUrl.unsubscribe(m.id);
  const subject = personalise(m.subject ?? "", m.vars, false) || "(no subject)";

  let html = m.html ? personalise(m.html, m.vars, true) : null;
  let text = m.text ? personalise(m.text, m.vars, false) : null;
  if (!html && text) html = `<div style="white-space:pre-wrap">${escapeHtml(text)}</div>`;
  html = (html ?? "").replace(/\{\{\s*unsubscribe_url\s*\}\}/g, escapeHtml(unsub));
  if (text) text = text.replace(/\{\{\s*unsubscribe_url\s*\}\}/g, unsub);

  const { html: linked, links } = rewriteLinks(html, m.id);
  html = linked;
  if (bulk && !m.html?.includes("{{unsubscribe_url}}")) {
    html += `\n<p style="margin-top:24px;font-size:12px;color:#64748b">Don't want these emails? <a href="${escapeHtml(unsub)}" style="color:#64748b">Unsubscribe</a>.</p>`;
  }
  if (m.preheader) {
    html = `<div style="display:none;max-height:0;overflow:hidden">${escapeHtml(personalise(m.preheader, m.vars, false))}</div>\n${html}`;
  }
  if (m.trackOpens) html += `\n<img src="${escapeHtml(trackUrl.open(m.id))}" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px">`;
  const fullHtml = `<!doctype html><html><head><meta charset="utf-8"></head><body style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#0f172a">${html}</body></html>`;

  if (!text) text = htmlToText(html.replace(/<img\b[^>]*>/gi, ""));
  else if (bulk && !m.text?.includes("{{unsubscribe_url}}")) text += `\n\nUnsubscribe: ${unsub}`;

  const messageIdHeader = `<${m.id}@${domainOf(m.fromAddress)}>`;
  const headers: Record<string, string> = { "X-StratOS-Id": m.id };
  if (bulk) {
    headers["List-Unsubscribe"] = `<${unsub}>, <mailto:${m.fromAddress}?subject=unsubscribe>`;
    headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
  }
  if (m.kind === "campaign") headers["Precedence"] = "bulk";

  const mime = new MailComposer({
    from: m.fromName ? { name: m.fromName, address: m.fromAddress } : m.fromAddress,
    to: m.to,
    cc: m.cc.length ? m.cc : undefined,
    replyTo: m.replyTo ?? undefined,
    subject,
    html: fullHtml,
    text,
    messageId: messageIdHeader,
    inReplyTo: m.inReplyTo ?? undefined,
    references: m.references?.length ? m.references : undefined,
    headers,
  }).compile();

  const raw = await new Promise<Buffer>((resolve, reject) => mime.build((err, buf) => (err ? reject(err) : resolve(buf))));
  return { mime: raw, messageIdHeader, trackedLinks: links, html: fullHtml, text };
}
