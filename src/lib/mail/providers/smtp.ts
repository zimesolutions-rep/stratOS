import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import nodemailer from "nodemailer";
import { stripQuoted } from "@/lib/mail/text";
import { ReauthError, type InboundMail, type SmtpConfig } from "@/lib/mail/types";

/**
 * Any mailbox with SMTP (sending) and IMAP (reply sync): Zoho, GoDaddy, cPanel hosts, Google Workspace or
 * Microsoft 365 with an app password. Connections are opened per run and closed again (serverless).
 */

function transport(c: SmtpConfig, password: string) {
  return nodemailer.createTransport({
    host: c.smtp_host,
    port: c.smtp_port,
    secure: c.smtp_secure,
    requireTLS: !c.smtp_secure,
    auth: { user: c.username, pass: password },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
}

const isAuthError = (err: unknown) => {
  const e = err as { code?: string; responseCode?: number; authenticationFailed?: boolean };
  return e?.code === "EAUTH" || e?.responseCode === 535 || e?.authenticationFailed === true;
};

function imap(c: SmtpConfig, password: string) {
  return new ImapFlow({
    host: c.imap_host!,
    port: c.imap_port ?? 993,
    secure: c.imap_secure ?? true,
    auth: { user: c.username, pass: password },
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  });
}

/** Checks the SMTP login (and IMAP, when set) before the mailbox is saved. Throws a readable message. */
export async function verifySmtp(c: SmtpConfig, password: string): Promise<void> {
  try {
    await transport(c, password).verify();
  } catch (err) {
    throw new Error(isAuthError(err) ? "The SMTP server refused the username or password"
      : `Couldn't reach the SMTP server: ${(err as Error).message}`);
  }
  if (c.imap_host) {
    const client = imap(c, password);
    try {
      await client.connect();
    } catch (err) {
      throw new Error(isAuthError(err) ? "The IMAP server refused the username or password"
        : `Couldn't reach the IMAP server: ${(err as Error).message}`);
    } finally {
      await client.logout().catch(() => {});
    }
  }
}

export async function smtpSend(c: SmtpConfig, password: string, envelope: { from: string; to: string[] }, raw: Buffer) {
  try {
    const info = await transport(c, password).sendMail({ envelope, raw });
    return { providerMessageId: info.messageId ?? null };
  } catch (err) {
    if (isAuthError(err)) throw new ReauthError("The SMTP server refused the stored password");
    throw err;
  }
}

/**
 * New INBOX messages after the cursor ("<uidValidity>:<lastUid>"). The first run starts at messages received since
 * `firstSince`, so connecting an old inbox doesn't replay years of mail.
 */
export async function imapInbox(c: SmtpConfig, password: string, cursor: string | null, firstSince: Date, max = 50)
  : Promise<{ mails: InboundMail[]; cursor: string }> {
  const client = imap(c, password);
  try {
    await client.connect();
  } catch (err) {
    if (isAuthError(err)) throw new ReauthError("The IMAP server refused the stored password");
    throw err;
  }
  const lock = await client.getMailboxLock("INBOX");
  try {
    const box = client.mailbox;
    const validity = box ? String(box.uidValidity) : "0";
    const [curValidity, curUid] = (cursor ?? "").split(":");
    let uids: number[];
    if (cursor && curValidity === validity) {
      uids = (await client.search({ uid: `${Number(curUid) + 1}:*` }, { uid: true })) || [];
      uids = uids.filter((u) => u > Number(curUid));
    } else {
      uids = (await client.search({ since: firstSince }, { uid: true })) || [];
    }
    uids.sort((a, b) => a - b);
    uids = uids.slice(0, max);
    let last = cursor && curValidity === validity ? Number(curUid) : 0;
    const mails: InboundMail[] = [];
    if (uids.length) {
      for await (const msg of client.fetch(uids.join(","), { uid: true, source: true, internalDate: true }, { uid: true })) {
        last = Math.max(last, msg.uid);
        if (!msg.source) continue;
        const p = await simpleParser(msg.source.subarray(0, 2_000_000));
        const from = p.from?.value?.[0]?.address?.toLowerCase() ?? "";
        const text = p.text ?? "";
        const refs = Array.isArray(p.references) ? p.references : p.references ? [p.references] : [];
        const received = p.date ?? (msg.internalDate instanceof Date ? msg.internalDate : new Date());
        mails.push({
          from,
          subject: p.subject ?? null,
          text: stripQuoted(text),
          fullText: msg.source.subarray(0, 200_000).toString("utf8"),
          messageId: p.messageId ?? `<imap-${validity}-${msg.uid}@${c.imap_host}>`,
          inReplyTo: p.inReplyTo ?? null,
          references: refs,
          threadRef: null,
          receivedAt: received.toISOString(),
          providerMessageId: `${validity}:${msg.uid}`,
        });
      }
    }
    return { mails, cursor: `${validity}:${last}` };
  } finally {
    lock.release();
    await client.logout().catch(() => {});
  }
}
