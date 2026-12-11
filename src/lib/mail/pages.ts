import { escapeHtml } from "@/lib/mail/text";

/** Minimal standalone pages for the public tracking endpoints (people reach them from an email, not the app). */
export function page(title: string, inner: string, status = 200) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f8fafc;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a}
main{max-width:420px;margin:24px;padding:32px;background:#fff;border:1px solid #e2e8f0;border-radius:16px;text-align:center}
h1{font-size:20px;margin:0 0 12px}p{color:#475569;line-height:1.5}button{margin-top:12px;padding:10px 20px;border:0;border-radius:10px;background:#7a2edb;color:#fff;font-size:15px;cursor:pointer}</style>
</head><body><main>${inner}</main></body></html>`, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
  });
}

export const notice = (title: string, message: string, status = 200) =>
  page(title, `<h1>${escapeHtml(title)}</h1><p>${message}</p>`, status);
