"use client";

import { uploadPresigned } from "@vercel/blob/client";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { IconFile, IconUpload } from "@/components/Icons";
import { CATEGORY_LABEL, fileSize } from "@/components/crm/Badges";
import type { DocumentAccessEntry, VaultDocument } from "@/lib/crm/types";

const MAX_BYTES = 100 * 1024 * 1024;
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const HASH_LIMIT = 50 * 1024 * 1024; // hash files up to 50 MB in the browser for the integrity record

type ApiResult<T> = { ok: true; data: T } | { ok: false; error: { message: string } };

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...init?.headers } });
  const json = (await res.json().catch(() => null)) as ApiResult<T> | null;
  if (!json?.ok) throw new Error(json && !json.ok ? json.error.message : `Request failed (${res.status})`);
  return json.data;
}

async function sha256(file: File) {
  if (file.size > HASH_LIMIT || !crypto?.subtle) return undefined;
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const ACTION_LABEL: Record<string, string> = {
  upload: "Uploaded", view: "Viewed", download: "Downloaded", update: "Edited", delete: "Deleted", restore: "Restored",
};

/**
 * The account's document vault. Files go straight from the browser to Vercel Private Blob (three steps: register,
 * upload with a presigned URL, confirm). Opening a file asks the server for a 10-minute signed link, which is
 * logged before it is issued.
 */
export function DocumentVault({ accountId, documents, log, opportunities, canWrite, isAdmin }: {
  accountId: string; documents: VaultDocument[]; log: DocumentAccessEntry[]; opportunities: { id: string; name: string }[];
  canWrite: boolean; isAdmin: boolean;
}) {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const [category, setCategory] = useState("other");
  const [opportunityId, setOpportunityId] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);

  const live = documents.filter((d) => d.status === "ready");
  const deleted = documents.filter((d) => d.status === "deleted");

  async function upload() {
    const file = fileRef.current?.files?.[0];
    if (!file) return setError("Choose a file first");
    if (file.size > MAX_BYTES) return setError("Files can be at most 100 MB");
    setError(null);
    setBusy("upload");
    setProgress(0);
    try {
      const created = await api<{ document_id: string; pathname: string; content_type: string }>("/api/v1/documents", {
        method: "POST",
        body: JSON.stringify({
          account_id: accountId, category, opportunity_id: opportunityId || null, file_name: file.name,
          mime_type: file.type || "application/octet-stream", size_bytes: file.size,
        }),
      });
      await uploadPresigned(created.pathname, file, {
        access: "private", handleUploadUrl: "/api/v1/documents/upload", clientPayload: created.document_id,
        contentType: created.content_type, multipart: file.size > 20 * 1024 * 1024,
        onUploadProgress: (e) => setProgress(Math.round(e.percentage)),
        // The SDK retries a blocked or dropped connection indefinitely; give up after 10 minutes with a message.
        abortSignal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      }).catch((err: unknown) => {
        if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError" || /abort/i.test(err.message))) {
          throw new Error("The upload didn't finish in 10 minutes. Check your connection and try again.");
        }
        throw err;
      });
      await api(`/api/v1/documents/${created.document_id}/confirm`, {
        method: "POST", body: JSON.stringify({ sha256: await sha256(file) }),
      });
      if (fileRef.current) fileRef.current.value = "";
      router.refresh();
    } catch (err) {
      console.error("[vault] upload failed", err);
      setError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setBusy(null);
      setProgress(null);
    }
  }

  async function open(id: string, action: "view" | "download") {
    setError(null);
    setBusy(id);
    // Open the tab first so pop-up blockers allow it, then point it at the signed link.
    const tab = action === "view" ? window.open("about:blank", "_blank") : null;
    try {
      const { url } = await api<{ url: string }>(`/api/v1/documents/${id}/access`, { method: "POST", body: JSON.stringify({ action }) });
      if (tab) tab.location.href = url;
      else window.location.href = url;
      router.refresh();
    } catch (err) {
      tab?.close();
      setError(err instanceof Error ? err.message : "Couldn't open the file");
    } finally {
      setBusy(null);
    }
  }

  async function remove(id: string) {
    setError(null);
    setBusy(id);
    try {
      await api(`/api/v1/documents/${id}`, { method: "DELETE" });
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't delete the file");
    } finally {
      setBusy(null);
    }
  }

  async function restore(id: string) {
    setBusy(id);
    try {
      await api(`/api/v1/documents/${id}/restore`, { method: "POST" });
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't restore the file");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card">
      <h2 className="h2">Documents</h2>
      <p className="mb-4 text-xs text-ink-3">
        Stored privately. Links to open a file last 10 minutes, and every upload, view, download and delete is logged.
      </p>

      {canWrite && (
        <div className="mb-5 grid gap-3 rounded-xl border border-dashed border-line-strong p-3 sm:grid-cols-[1fr_auto_auto_auto] sm:items-end">
          <div>
            <label className="label" htmlFor="vault_file">File</label>
            <input id="vault_file" ref={fileRef} type="file" className="input !py-1.5 text-sm"
              accept=".pdf,.png,.jpg,.jpeg,.webp,.gif,.txt,.csv,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.zip,.rtf" />
          </div>
          <div>
            <label className="label" htmlFor="vault_category">Type</label>
            <select id="vault_category" className="input" value={category} onChange={(e) => setCategory(e.target.value)}>
              {Object.entries(CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
          {opportunities.length > 0 ? (
            <div>
              <label className="label" htmlFor="vault_deal">Deal</label>
              <select id="vault_deal" className="input" value={opportunityId} onChange={(e) => setOpportunityId(e.target.value)}>
                <option value="">None</option>
                {opportunities.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>
            </div>
          ) : <span />}
          <button type="button" className="btn" onClick={upload} disabled={busy !== null}>
            <IconUpload /> {busy === "upload" ? (progress ? `Uploading ${progress}%` : "Uploading…") : "Upload"}
          </button>
        </div>
      )}
      {error && <p className="field-error mb-3" role="alert">{error}</p>}

      {live.length === 0 ? <p className="text-sm text-ink-3">No documents yet.</p> : (
        <ul className="divide-y divide-line">
          {live.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center gap-3 py-2.5 text-sm">
              <IconFile className="text-ink-3" />
              <div className="min-w-0 flex-1">
                <div className="truncate font-semibold text-ink">{d.title}</div>
                <div className="text-xs text-ink-3">
                  {CATEGORY_LABEL[d.category] ?? d.category} · {fileSize(d.size_bytes)} · {d.uploaded_by_name ?? "Someone"} ·{" "}
                  {new Date(d.created_at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}
                  {d.version > 1 && ` · v${d.version}`}
                </div>
              </div>
              <div className="flex gap-1">
                <button type="button" className="btn-ghost !px-2 !py-1 text-xs" disabled={busy !== null} onClick={() => open(d.id, "view")}>View</button>
                <button type="button" className="btn-ghost !px-2 !py-1 text-xs" disabled={busy !== null} onClick={() => open(d.id, "download")}>Download</button>
                {canWrite && <button type="button" className="btn-ghost !px-2 !py-1 text-xs text-bad" disabled={busy !== null} onClick={() => remove(d.id)}>Delete</button>}
              </div>
            </li>
          ))}
        </ul>
      )}

      {isAdmin && deleted.length > 0 && (
        <details className="mt-4">
          <summary className="cursor-pointer text-sm font-semibold text-ink-2">Deleted ({deleted.length})</summary>
          <ul className="mt-2 divide-y divide-line">
            {deleted.map((d) => (
              <li key={d.id} className="flex items-center justify-between gap-3 py-2 text-sm text-ink-3">
                <span className="truncate">{d.title}</span>
                <button type="button" className="btn-ghost !px-2 !py-1 text-xs" disabled={busy !== null} onClick={() => restore(d.id)}>Restore</button>
              </li>
            ))}
          </ul>
        </details>
      )}

      {isAdmin && (
        <details className="mt-4">
          <summary className="cursor-pointer text-sm font-semibold text-ink-2">Access log (admins only)</summary>
          {log.length === 0 ? <p className="mt-2 text-sm text-ink-3">No access yet.</p> : (
            <div className="mt-2 overflow-x-auto">
              <table className="table">
                <thead><tr><th>When (UTC)</th><th>Who</th><th>Did</th><th>File</th></tr></thead>
                <tbody>
                  {log.map((l) => (
                    <tr key={l.id}>
                      <td className="whitespace-nowrap text-xs">{new Date(l.at).toISOString().replace("T", " ").slice(0, 16)}</td>
                      <td>{l.user_name ?? "System"}</td>
                      <td>{ACTION_LABEL[l.action] ?? l.action}</td>
                      <td className="truncate">{l.document_title ?? l.file_name ?? "Removed file"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </details>
      )}
    </section>
  );
}
