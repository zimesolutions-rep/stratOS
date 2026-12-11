// Step 4 end to end against a scratch database and a local SMTP sink (see db/tests/mail.sh): mailbox secrets,
// campaign audience and launch, the send queue, tracking, reply / opt-out / bounce handling, cadences and jobs.
import { SMTPServer } from "smtp-server";
import { simpleParser } from "mailparser";
import { asService, asTenantUser } from "@/lib/db";
import { createAccount, createContact } from "@/lib/crm/repo";
import { accountInput, contactInput } from "@/lib/crm/schema";
import { createLead } from "@/lib/leads/repo";
import { runJob } from "@/lib/jobs";
import { openSecret, sealSecret } from "@/lib/mail/crypto";
import { storeSecret, upsertMailbox, loadServiceMailbox } from "@/lib/mail/mailboxes";
import { newOAuthState, readOAuthState } from "@/lib/mail/oauth-state";
import { verifySmtp } from "@/lib/mail/providers/smtp";
import { render, rewriteLinks } from "@/lib/mail/render";
import * as repo from "@/lib/mail/repo";
import { campaignInput, emailInput } from "@/lib/mail/schema";
import { runCadences } from "@/lib/mail/cadence";
import { runSendQueue } from "@/lib/mail/send";
import { bounceType, handleInbound, isAutoReply, isBounce, type SyncResult } from "@/lib/mail/sync";
import { stripQuoted, textToHtml } from "@/lib/mail/text";
import { recordEvent } from "@/lib/mail/track";
import type { InboundMail } from "@/lib/mail/types";

const T = process.env.TENANT!;
const as = <X>(u: string, fn: Parameters<typeof asTenantUser<X>>[2]) => asTenantUser(u, T, fn);
const expect = (c: unknown, m: string) => { if (!c) throw new Error("FAILED: " + m); console.log("ok -", m); };
async function refuses(p: Promise<unknown>, m: string) { try { await p; } catch { console.log("ok - refused:", m); return; } throw new Error("FAILED (not refused): " + m); }
const soon = () => Date.now() + 20_000;
const human = (url: string, method = "GET") => new Request(url, { method, headers: { "user-agent": "Mozilla/5.0 (Macintosh) AppleWebKit Safari", "x-real-ip": "203.0.113.9" } });
const svc = <X>(sql: string, params: unknown[] = []) => asService(async (db) => (await db.query(sql, params)).rows as X[]);
const inbound = (p: Partial<InboundMail>): InboundMail => ({
  from: "", subject: "Re: hello", text: "", fullText: "", messageId: `<in-${Math.random()}@ext.test>`, inReplyTo: null, references: [],
  threadRef: null, receivedAt: new Date().toISOString(), providerMessageId: null, ...p,
});

(async () => {
  // ---- Pure helpers ---------------------------------------------------------------------------------------------
  const sealed = sealSecret("hunter2", "11111111-1111-4111-8111-111111111111");
  expect(openSecret(sealed, "11111111-1111-4111-8111-111111111111") === "hunter2", "secret round trip");
  expect(!sealed.toString("utf8").includes("hunter2"), "secret is not stored in clear");
  let tampered = false;
  try { openSecret(sealed, "22222222-2222-4222-8222-222222222222"); } catch { tampered = true; }
  expect(tampered, "a secret copied to another mailbox doesn't open");

  expect(stripQuoted("Stop\n\nOn Mon, 1 Dec 2026 at 10:00, Ann <a@b.c> wrote:\n> old text") === "Stop", "Gmail quote stripped");
  expect(stripQuoted("Sounds good\r\n\r\nFrom: Ann\r\nSent: Monday\r\nTo: Bob\r\nSubject: x\r\nold") === "Sounds good", "Outlook quote stripped");
  expect(isAutoReply(inbound({ subject: "Automatic reply: hello" })) && isAutoReply(inbound({ fullText: "Auto-Submitted: auto-replied\n" })), "auto replies detected");
  expect(isBounce(inbound({ from: "mailer-daemon@googlemail.com" })) && !isBounce(inbound({ from: "ann@x.test" })), "bounces detected");
  expect(bounceType("Status: 5.1.1 user unknown") === "hard" && bounceType("Status: 4.2.2 mailbox full") === "soft", "hard and soft bounces");
  const rl = rewriteLinks(textToHtml("See https://example.com/a?x=1&y=2 and mailto:z@z.z"), "33333333-3333-4333-8333-333333333333");
  expect(rl.links.length === 1 && rl.links[0] === "https://example.com/a?x=1&y=2" && rl.html.includes("/api/v1/track/click/"), "links rewritten with the original URL kept");

  const r = await render({
    id: "44444444-4444-4444-8444-444444444444", kind: "campaign", fromAddress: "rep@acme.test", fromName: "Ravi", replyTo: null,
    to: ["a@x.test"], cc: [], subject: "Hi {{first_name|there}} at {{company}}", html: textToHtml("Hello {{ first_name }} <b>\nhttps://acme.test/p"),
    text: null, trackOpens: true, vars: { first_name: "Ann", company: "Globex & Co" },
  });
  const mime = r.mime.toString("utf8");
  expect(mime.includes("List-Unsubscribe-Post: List-Unsubscribe=One-Click") && mime.includes("/api/v1/track/unsubscribe/44444444"), "one-click unsubscribe headers");
  expect(mime.includes("Message-ID: <44444444-4444-4444-8444-444444444444@acme.test>"), "stable Message-ID on the sender's domain");
  const parsed = await simpleParser(r.mime);
  expect(parsed.subject === "Hi Ann at Globex & Co", "subject personalised");
  expect(String(parsed.html).includes("Hello Ann &lt;b&gt;") && String(parsed.html).includes("/api/v1/track/open/"), "body personalised, HTML escaped, pixel added");
  expect(r.trackedLinks.length === 1 && !(parsed.text ?? "").includes("track/open"), "text part has no pixel");

  const st = newOAuthState("u2", T, false);
  expect(readOAuthState(st.state, st.nonce)?.u === "u2", "OAuth state verifies with its cookie");
  expect(readOAuthState(st.state, "other") === null && readOAuthState(st.state.replace(/.$/, "x"), st.nonce) === null, "OAuth state refuses wrong cookie or tampering");

  // ---- Local SMTP sink --------------------------------------------------------------------------------------------
  const inbox: { to: string[]; raw: Buffer }[] = [];
  const server = new SMTPServer({
    authOptional: false, disabledCommands: [], logger: false,
    onAuth: (auth, _s, cb) => (auth.password === "pw" ? cb(null, { user: auth.username }) : cb(new Error("bad login"))),
    onData: (stream, session, cb) => {
      const chunks: Buffer[] = [];
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("end", () => { inbox.push({ to: session.envelope.rcptTo.map((x) => x.address), raw: Buffer.concat(chunks) }); cb(); });
    },
  });
  await new Promise<void>((res) => server.listen(2526, "127.0.0.1", res));
  const smtp = { smtp_host: "127.0.0.1", smtp_port: 2526, smtp_secure: false, username: "rep@acme.test", imap_host: null, imap_port: null, imap_secure: null };
  await verifySmtp(smtp, "pw");
  console.log("ok - SMTP login checked");
  await refuses(verifySmtp(smtp, "wrong"), "wrong SMTP password");

  // ---- Mailbox ----------------------------------------------------------------------------------------------------
  const boxId = await as("u2", (db) => upsertMailbox(db, { userId: "u2", provider: "smtp", fromAddress: "Rep@Acme.test", displayName: "Ravi Rep", config: smtp }));
  await asService((db) => storeSecret(db, boxId, T, "pw"));
  expect((await asService((db) => loadServiceMailbox(db, boxId)))?.secret === "pw", "password stored encrypted and readable by the service path");
  await refuses(as("u2", (db) => db.query("select secret_ciphertext from stratos.mailboxes")), "members can't read the secret column");
  await refuses(as("u3", (db) => upsertMailbox(db, { userId: "u3", provider: "smtp", fromAddress: "v@acme.test", displayName: null, config: smtp })), "viewer can't connect a mailbox");
  expect((await as("u3", (db) => repo.listEmails(db, { accountId: "55555555-5555-4555-8555-555555555555" }))).length === 0, "viewer can list (nothing)");

  // ---- Campaign ---------------------------------------------------------------------------------------------------
  const acc = await as("u2", (db) => createAccount(db, accountInput.parse({ name: "Globex", domain: "globex.test" }), "u2"));
  await as("u2", (db) => createContact(db, contactInput.parse({ account_id: acc, full_name: "ann lee", email: "a@x.test", consent_status: "granted" }), "u2"));
  const cb = await as("u2", (db) => createContact(db, contactInput.parse({ account_id: acc, full_name: "Bob", email: "b@x.test" }), "u2"));
  await as("u2", (db) => createContact(db, contactInput.parse({ account_id: acc, full_name: "Cy", email: "c@x.test", consent_status: "withdrawn" }), "u2"));

  const campId = await as("u2", (db) => repo.createCampaign(db, campaignInput.parse({
    name: "Launch", audience: "contacts", segment: { contacts: { account_ids: [acc] }, allow_unknown_consent: true }, mailbox_id: boxId,
    subject: "Hi {{first_name}}", body_text: "Read https://acme.test/launch", body_html: textToHtml("Read https://acme.test/launch"),
  }), "u2"));
  const aud = await as("u2", (db) => repo.buildAudience(db, campId));
  expect(aud.pending === 2 && aud.skipped === 1, "audience: 2 to send, withdrawn consent skipped");
  await refuses(as("u2", (db) => repo.setCampaignStatus(db, "66666666-6666-4666-8666-666666666666", "scheduled", null).then((x) => { if (!x) throw new Error("none"); })), "unknown campaign");
  await as("u2", (db) => repo.setCampaignStatus(db, campId, "scheduled", null));
  const sent1 = await runSendQueue(soon());
  expect(sent1.campaigns_started === 1 && sent1.sent === 2, `campaign launched and 2 emails sent (${JSON.stringify(sent1)})`);
  expect(inbox.length === 2 && inbox.every((m) => m.raw.toString().includes("List-Unsubscribe")), "both reached the SMTP server with unsubscribe headers");
  const toAnn = await simpleParser(inbox.find((m) => m.to.includes("a@x.test"))!.raw);
  expect(toAnn.subject === "Hi Ann", "first name personalised from the contact");
  const msgs = await svc<{ id: string; to_addresses: string[]; message_id_header: string; tracked_links: string[] }>(
    "select id, to_addresses, message_id_header, tracked_links from stratos.email_messages where campaign_id = $1", [campId]);
  const mA = msgs.find((m) => m.to_addresses[0] === "a@x.test")!;
  const mB = msgs.find((m) => m.to_addresses[0] === "b@x.test")!;
  expect(mA.tracked_links[0] === "https://acme.test/launch", "tracked links stored for the click allow-list");

  // ---- Tracking ---------------------------------------------------------------------------------------------------
  await recordEvent(new Request("http://t/x", { headers: { "user-agent": "Microsoft SafeLinks scanner" } }), mA.id, "open");
  let m = (await as("u2", (db) => repo.getCampaign(db, campId)))!;
  expect(m.opened === 0, "scanner open not counted");
  await recordEvent(human("http://t/x"), mA.id, "open");
  expect(await recordEvent(human("http://t/x"), mA.id, "click", "https://acme.test/launch") === "https://acme.test/launch", "click redirects to the email's link");
  expect(await recordEvent(human("http://t/x"), mA.id, "click", "https://evil.test/") === null, "click to a URL not in the email is refused");
  m = (await as("u2", (db) => repo.getCampaign(db, campId)))!;
  expect(m.opened === 1 && m.clicked === 1 && m.click_through_rate === 50, "open and click counted, CTR 50%");

  // ---- Replies: "stop" from Bob, Ann unsubscribes by link ------------------------------------------------------------
  const sync: SyncResult = { mailboxes: 0, replies: 0, bounces: 0, ignored: 0, errors: 0 };
  await handleInbound(boxId, T, "rep@acme.test", inbound({ from: "b@x.test", subject: "Automatic reply: away", inReplyTo: mB.message_id_header }), sync);
  expect(sync.ignored === 1 && sync.replies === 0, "out-of-office ignored");
  await handleInbound(boxId, T, "rep@acme.test", inbound({ from: "b@x.test", text: "Please unsubscribe me", inReplyTo: mB.message_id_header }), sync);
  expect(sync.replies === 1, "reply matched by In-Reply-To");
  const bob = (await svc<{ email_unsubscribed_at: string | null }>("select email_unsubscribed_at from stratos.contacts where id = $1", [cb]))[0];
  expect(bob.email_unsubscribed_at, "opt-out wording unsubscribed Bob everywhere");
  await refuses(as("u2", (db) => repo.queueEmail(db, emailInput.parse({ mailbox_id: boxId, to: ["b@x.test"], subject: "x", body_text: "y", account_id: acc }))), "can't email an unsubscribed address");
  await recordEvent(human("http://t/x", "POST"), mA.id, "unsubscribe");
  m = (await as("u2", (db) => repo.getCampaign(db, campId)))!;
  expect(m.replied === 1 && m.unsubscribed === 1, "campaign shows 1 reply and 1 unsubscribe");
  expect(sent1.campaigns_finished === 1 && m.status === "sent" && m.completed_at, "campaign marked sent once every email went out");

  // ---- 1-to-1 email and a bounce --------------------------------------------------------------------------------------
  const one = await as("u2", (db) => repo.queueEmail(db, emailInput.parse({ mailbox_id: boxId, to: ["dee@x.test"], subject: "Proposal", body_text: "Attached.", account_id: acc })));
  expect((await as("u2", (db) => repo.listEmails(db, { accountId: acc }))).some((e) => e.id === one && e.status === "queued"), "1-to-1 email queued on the account");
  await runSendQueue(soon());
  const raw1 = inbox.find((x) => x.to.includes("dee@x.test"))!.raw.toString();
  expect(!raw1.includes("List-Unsubscribe") && raw1.toLowerCase().includes(`x-stratos-id: ${one}`), "1-to-1 email has no bulk headers");
  await handleInbound(boxId, T, "rep@acme.test", inbound({ from: "mailer-daemon@mx.test", subject: "Undelivered Mail Returned to Sender",
    fullText: `Final-Recipient: rfc822; dee@x.test\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 no such user\n\nX-StratOS-Id: ${one}\n` }), sync);
  const bounced = (await as("u2", (db) => repo.getEmail(db, one)))!;
  expect(sync.bounces === 1 && bounced.status === "bounced" && bounced.bounce_type === "hard", "bounce matched by our header, hard");
  expect((await as("u2", (db) => repo.suppressionStatus(db, "dee@x.test")))?.reason === "bounced", "bounced address suppressed");

  // ---- Cadence: email step, then a reply stops it -------------------------------------------------------------------
  const [cad] = await svc<{ id: string }>("insert into stratos.cadences (tenant_id, name) values ($1, 'Onboarding') returning id", [T]);
  await svc(`insert into stratos.cadence_steps (tenant_id, cadence_id, position, channel, delay_minutes, subject, body, send_window_start, send_window_end)
             values ($1, $2, 1, 'email', 0, 'Welcome {{first_name}}', 'Hi {{first_name}}, welcome aboard.', 0, 24),
                    ($1, $2, 2, 'call_task', 60, null, 'Check in', 0, 24)`, [T, cad.id]);
  const cd = await as("u2", (db) => createContact(db, contactInput.parse({ account_id: acc, full_name: "Dana", email: "dana@x.test", consent_status: "granted" }), "u2"));
  const enr = await as("u2", (db) => repo.enrol(db, { cadence_id: cad.id, contact_id: cd })) as { id: string; cadence_status: string };
  expect(enr.cadence_status === "ACTIVE", "contact enrolled");
  await refuses(as("u2", (db) => repo.enrol(db, { cadence_id: cad.id, contact_id: cd })), "can't enrol twice");
  const cr = await runCadences(soon());
  expect(cr.emails_queued === 1, "cadence queued its email step");
  await runSendQueue(soon());
  expect(inbox.some((x) => x.to.includes("dana@x.test")), "cadence email sent");
  await handleInbound(boxId, T, "rep@acme.test", inbound({ from: "dana@x.test", text: "Thanks, let's talk Tuesday" }), sync);
  const after = (await as("u2", (db) => repo.listEnrolments(db, { contactId: cd })))[0] as { cadence_status: string };
  expect(after.cadence_status === "STOPPED_REPLIED", "reply (matched by sender address) stopped the cadence");
  await svc("update stratos.lead_cadence_state set next_run_at = now() where contact_id = $1", [cd]);
  expect((await runCadences(soon())).emails_queued === 0, "stopped cadence sends nothing more");

  // ---- Automations and the job runner ---------------------------------------------------------------------------------
  await as("u1", (db) => repo.createAutomation(db, { name: "New lead alert", trigger_type: "lead_created", actions: [{ type: "send_notification", title: "New lead", to: "admins" }] }));
  await refuses(as("u2", (db) => repo.createAutomation(db, { name: "x", trigger_type: "lead_created", actions: [{ type: "send_notification", title: "x" }] })), "only admins build automations");
  await as("u2", (db) => createLead(db, { full_name: "Lee", email: "lee@x.test", phone: null, company: null, job_title: null, source: "manual", stage_id: null, contract_value: null, consent_status: "granted" }, "u2"));
  const all = await runJob("all", 20_000) as Record<string, { ok: boolean; runs?: number }>;
  expect(Object.values(all).every((j) => j.ok) && all.automations.runs === 1, "Run everything: all jobs ok, automation ran once");
  const notes = await svc("select 1 from stratos.notifications where tenant_id = $1 and kind = 'automation'", [T]);
  expect(notes.length >= 1, "automation notified the admins");

  server.close();
  console.log("All StratOS step 4 mail checks passed");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
