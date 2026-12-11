import { createHmac } from "node:crypto";
import { BlobError, BlobNotFoundError, head, issueSignedToken, presignUrl } from "@vercel/blob";
import { env } from "@/lib/env";

/**
 * Vercel Private Blob for the account document vault. The store is never public: a browser only ever gets a
 * presigned URL scoped to one pathname and one operation, valid for minutes. Credentials come from the store
 * connection (BLOB_STORE_ID with Vercel OIDC on deployments, or BLOB_READ_WRITE_TOKEN).
 */

/** How long a view or download link works. The database refuses anything over 15 minutes. */
export const SIGNED_URL_TTL_MS = 10 * 60 * 1000;
/** Storage calls from the server give up after this, so a stuck call shows an error instead of spinning forever. */
const STORAGE_TIMEOUT_MS = 20_000;
const timeout = () => AbortSignal.timeout(STORAGE_TIMEOUT_MS);
/** The SDK retries network failures for a long time and doesn't always stop on abort, so race it as well. */
function withTimeout<T>(p: Promise<T>): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(
    () => reject(new BlobError(`no answer from Vercel Blob within ${STORAGE_TIMEOUT_MS / 1000} seconds`)), STORAGE_TIMEOUT_MS))]);
}

/** How long the browser has to start an upload after asking for it. */
export const UPLOAD_TTL_MS = 15 * 60 * 1000;

/**
 * The blob pathname for a document. Mirrors stratos.before_document() (migration 0007), which writes the same
 * value to storage_key; the app role can't read storage_key, so the upload route rebuilds it from the row.
 */
export function storageKey(d: { tenant_id: string; account_id: string; id: string; file_name: string }) {
  return `stratos-vault/${d.tenant_id}/${d.account_id}/${d.id}/${d.file_name.replace(/[^A-Za-z0-9._-]+/g, "_")}`;
}

/** Token for one presigned PUT of exactly this pathname, type and size. */
export async function uploadToken(pathname: string, mimeType: string, sizeBytes: number) {
  return withTimeout(issueSignedToken({
    pathname,
    operations: ["put"],
    validUntil: Date.now() + UPLOAD_TTL_MS,
    allowedContentTypes: [mimeType],
    maximumSizeInBytes: sizeBytes,
    abortSignal: timeout(),
  }));
}

/** A short-lived GET link to one private blob. `download` makes the browser save it instead of opening it. */
export async function signedGetUrl(pathname: string, expiresAt: Date, opts: { download?: boolean } = {}) {
  const validUntil = expiresAt.getTime();
  const token = await withTimeout(issueSignedToken({ pathname, operations: ["get"], validUntil, abortSignal: timeout() }));
  const { presignedUrl } = await presignUrl(token, { operation: "get", pathname, access: "private", validUntil, useCache: false });
  if (!opts.download) return presignedUrl;
  const url = new URL(presignedUrl);
  url.searchParams.set("download", "1");
  return url.toString();
}

/** The stored blob's size, or null if nothing was uploaded to that pathname. */
export async function blobSize(pathname: string): Promise<number | null> {
  try {
    return (await withTimeout(head(pathname, { abortSignal: timeout() }))).size;
  } catch (err) {
    if (err instanceof BlobNotFoundError) return null;
    throw err;
  }
}

/** Client details for the access log: a keyed hash of the IP (never the IP itself) and the browser string. */
export function requestContext(req: Request) {
  const ip = req.headers.get("x-real-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
  return {
    ipHash: ip ? createHmac("sha256", env.authSecret()).update(ip).digest("hex") : null,
    userAgent: req.headers.get("user-agent")?.slice(0, 300) ?? null,
  };
}
