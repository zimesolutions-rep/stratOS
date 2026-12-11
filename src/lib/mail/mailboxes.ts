import { ApiError } from "@/lib/api";
import type { Db } from "@/lib/db";
import { openSecret, sealSecret } from "@/lib/mail/crypto";
import type { Mailbox } from "@/lib/mail/types";

const COLUMNS = `id, user_id, provider, from_address, display_name, config, status, daily_send_limit, sent_today,
  sent_today_date, last_synced_at, last_error, created_at`;

/** Signed-in path (RLS): the workspace's mailboxes, own first. */
export async function listMailboxes(db: Db, userId: string): Promise<Mailbox[]> {
  return (await db.query<Mailbox>(
    `select ${COLUMNS} from stratos.mailboxes order by (user_id = $1) desc nulls last, created_at`, [userId])).rows;
}

export async function getMailbox(db: Db, id: string): Promise<Mailbox | null> {
  return (await db.query<Mailbox>(`select ${COLUMNS} from stratos.mailboxes where id = $1`, [id])).rows[0] ?? null;
}

/**
 * Signed-in path: create the mailbox row (RLS checks the caller may), or reuse the caller's existing row for the
 * same address (reconnect). Returns the id; the secret is written afterwards on the service path.
 */
export async function upsertMailbox(db: Db, m: {
  userId: string | null; provider: Mailbox["provider"]; fromAddress: string; displayName: string | null;
  config: Record<string, unknown>; dailySendLimit?: number;
}): Promise<string> {
  const existing = (await db.query<{ id: string; provider: string }>(
    "select id, provider from stratos.mailboxes where lower(from_address) = lower($1)", [m.fromAddress])).rows[0];
  if (existing) {
    if (existing.provider !== m.provider) {
      throw new ApiError(409, "mailbox_taken", `This address is already connected through ${existing.provider}. Disconnect it first.`);
    }
    const r = await db.query<{ id: string }>(
      `update stratos.mailboxes set display_name = coalesce($2, display_name), config = $3, status = 'active'
        where id = $1 returning id`, [existing.id, m.displayName, JSON.stringify(m.config)]);
    if (!r.rows[0]) throw new ApiError(409, "mailbox_taken", "A teammate already connected this address");
    return existing.id;
  }
  return (await db.query<{ id: string }>(
    `insert into stratos.mailboxes (user_id, provider, from_address, display_name, config, daily_send_limit)
     values ($1, $2, lower($3), $4, $5, $6) returning id`,
    [m.userId, m.provider, m.fromAddress, m.displayName, JSON.stringify(m.config), m.dailySendLimit ?? 300])).rows[0].id;
}

/** Service path: seal and store the password or refresh token. */
export async function storeSecret(db: Db, mailboxId: string, tenantId: string, secret: string) {
  await db.query(
    `update stratos.mailboxes set secret_ciphertext = $3, status = 'active', last_error = null
      where id = $1 and tenant_id = $2`, [mailboxId, tenantId, sealSecret(secret, mailboxId)]);
}

export type ServiceMailbox = Mailbox & { tenant_id: string; secret: string | null; sync_cursor: string | null };

/** Service path: a mailbox with its secret opened. */
export async function loadServiceMailbox(db: Db, id: string): Promise<ServiceMailbox | null> {
  const row = (await db.query<Mailbox & { tenant_id: string; secret_ciphertext: Buffer | null; sync_cursor: string | null }>(
    `select ${COLUMNS}, tenant_id, secret_ciphertext, sync_cursor from stratos.mailboxes where id = $1`, [id])).rows[0];
  if (!row) return null;
  const { secret_ciphertext, ...rest } = row;
  return { ...rest, secret: secret_ciphertext ? openSecret(secret_ciphertext, id) : null };
}

/** Service path: record a provider failure; `reauth` flags the mailbox so the owner reconnects it. */
export async function markMailboxError(db: Db, id: string, error: string, reauth = false) {
  await db.query(
    `update stratos.mailboxes set last_error = left($2, 500),
       status = case when $3 then 'needs_reauth' else status end where id = $1`, [id, error, reauth]);
}
