import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Mailbox secrets (SMTP passwords, OAuth refresh tokens) are sealed with AES-256-GCM under STRATOS_ENCRYPTION_KEY
 * (32 random bytes, base64) before they reach the database. The mailbox id is bound in as associated data, so a
 * ciphertext copied onto another mailbox row fails to open. Layout: version (1) | iv (12) | tag (16) | ciphertext.
 */
const VERSION = 1;

function key(): Buffer {
  const raw = process.env.STRATOS_ENCRYPTION_KEY;
  if (!raw) throw new Error("Missing environment variable STRATOS_ENCRYPTION_KEY");
  const k = Buffer.from(raw, "base64");
  if (k.length !== 32) throw new Error("STRATOS_ENCRYPTION_KEY must be 32 bytes, base64 encoded (openssl rand -base64 32)");
  return k;
}

export function sealSecret(plain: string, mailboxId: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(mailboxId));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
}

export function openSecret(sealed: Buffer, mailboxId: string): string {
  if (sealed.length < 30 || sealed[0] !== VERSION) throw new Error("Unknown secret format");
  const decipher = createDecipheriv("aes-256-gcm", key(), sealed.subarray(1, 13));
  decipher.setAAD(Buffer.from(mailboxId));
  decipher.setAuthTag(sealed.subarray(13, 29));
  return Buffer.concat([decipher.update(sealed.subarray(29)), decipher.final()]).toString("utf8");
}
