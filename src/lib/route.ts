import { BlobError } from "@vercel/blob";
import { z } from "zod";
import { ApiError, fail } from "@/lib/api";

/** File storage failures say what went wrong (they hold no personal data), instead of a bare 500. */
export function storageError(err: unknown) {
  if (!(err instanceof BlobError)) return err;
  console.error("[vault] storage error", err.message);
  return new ApiError(502, "storage_error", `File storage error: ${err.message.replace(/^Vercel Blob: /, "")}`);
}

/** Wraps a route handler so every error comes back in the standard `{ ok: false, error }` shape. */
export function route<P extends Record<string, string> = Record<string, never>>(
  fn: (req: Request, params: P) => Promise<Response>,
) {
  return async (req: Request, ctx: { params: Promise<P> }) => {
    try {
      return await fn(req, await ctx.params);
    } catch (err) {
      return fail(storageError(err));
    }
  };
}

/** A path id; anything that isn't a UUID is simply "not found". */
export function id(value: string | undefined, what = "Record"): string {
  if (!value || !z.uuid().safeParse(value).success) throw new ApiError(404, "not_found", `${what} not found`);
  return value;
}

export function notFound(what = "Record"): never {
  throw new ApiError(404, "not_found", `${what} not found`);
}

/** Parses a JSON body with a schema; a missing or broken body is a 400. */
export async function body<S extends z.ZodType>(req: Request, schema: S): Promise<z.output<S>> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw new ApiError(400, "invalid_body", "Send a JSON body");
  }
  return schema.parse(raw);
}

/** Like body(), but an empty body counts as {}. */
export async function optionalBody<S extends z.ZodType>(req: Request, schema: S): Promise<z.output<S>> {
  const raw = await req.text();
  if (!raw.trim()) return schema.parse({});
  try {
    return schema.parse(JSON.parse(raw));
  } catch (err) {
    if (err instanceof SyntaxError) throw new ApiError(400, "invalid_body", "Send a JSON body");
    throw err;
  }
}

/** Query string helpers: blank values count as absent; ids must be UUIDs. */
export function query(req: Request) {
  const q = new URL(req.url).searchParams;
  const str = (k: string) => q.get(k)?.trim() || undefined;
  return {
    str,
    uuid: (k: string) => {
      const v = str(k);
      if (v && !z.uuid().safeParse(v).success) throw new ApiError(422, "invalid_value", `${k} must be a UUID`);
      return v;
    },
    int: (k: string) => {
      const v = str(k);
      const n = v ? Number.parseInt(v, 10) : undefined;
      return n !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;
    },
    bool: (k: string) => ["1", "true", "yes"].includes(str(k)?.toLowerCase() ?? ""),
  };
}
