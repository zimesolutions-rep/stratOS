/* eslint-disable @next/next/no-html-link-for-pages -- the Microsoft connect links must be full page loads (they redirect to Microsoft) */
import { PageHeader } from "@/components/PageHeader";
import { ActionForm } from "@/components/ActionForm";
import { env } from "@/lib/env";
import { dateTime } from "@/lib/format";
import { listMailboxes } from "@/lib/mail/mailboxes";
import { getMe } from "@/lib/tenant";
import { connectSmtpAction, mailboxAction, setLimitAction } from "./actions";
import { JobsPanel } from "./JobsPanel";

export const metadata = { title: "Mailboxes and jobs" };
export const maxDuration = 60; // "Run now" and SMTP checks run as server actions of this page

const PROVIDER = { microsoft: "Microsoft 365", smtp: "SMTP / IMAP", gmail: "Gmail" } as const;
const STATUS = { active: "Connected", needs_reauth: "Reconnect needed", disabled: "Paused" } as const;

export default async function EmailSettingsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const me = await getMe();
  const sp = await searchParams;
  const boxes = await me.db((db) => listMailboxes(db, me.userId));
  const microsoft = env.microsoftConfigured();
  const own = (b: { user_id: string | null }) => b.user_id === me.userId || me.isAdmin;

  return (
    <>
      <PageHeader eyebrow="Email" title="Mailboxes and jobs"
        description="StratOS sends from your own mailbox and reads replies from it, so nothing goes through a third-party email platform." />

      {sp.connected && <p className="card mb-4 !py-3 text-sm text-ink" role="status">Connected {sp.connected}. Replies to StratOS emails will now stop cadences automatically.</p>}
      {sp.error && <p className="card mb-4 !py-3 text-sm field-error" role="alert">{sp.error}</p>}

      <div className="grid gap-6 lg:grid-cols-2">
        <section className="card lg:col-span-2">
          <h2 className="h2">Connected mailboxes</h2>
          {boxes.length === 0 ? (
            <p className="text-sm text-ink-3">No mailbox yet. Connect one below to send campaigns, cadence emails and 1-to-1 email.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="table">
                <thead><tr><th>Address</th><th>Type</th><th>Status</th><th>Sent today</th><th>Replies checked</th><th></th></tr></thead>
                <tbody>
                  {boxes.map((b) => (
                    <tr key={b.id}>
                      <td>
                        <div className="font-medium text-ink">{b.display_name ? `${b.display_name} · ` : ""}{b.from_address}</div>
                        <div className="text-xs text-ink-3">{b.user_id === null ? "Shared with the workspace" : b.user_id === me.userId ? "Yours" : "A teammate's"}</div>
                        {b.last_error && <div className="mt-1 text-xs field-error">{b.last_error}</div>}
                      </td>
                      <td>{PROVIDER[b.provider]}</td>
                      <td>{STATUS[b.status]}</td>
                      <td>
                        {own(b) ? (
                          <ActionForm action={setLimitAction.bind(null, b.id)} submit="Save" pendingLabel="…" className="flex items-center gap-1" buttonClass="btn-ghost !px-2 !py-1 text-xs">
                            <span className="text-sm">{b.sent_today_date === new Date().toISOString().slice(0, 10) ? b.sent_today : 0} /</span>
                            <input name="daily_send_limit" type="number" min={1} max={5000} defaultValue={b.daily_send_limit} className="input !w-20 !py-1 text-sm" aria-label="Daily limit" />
                          </ActionForm>
                        ) : `${b.sent_today} / ${b.daily_send_limit}`}
                      </td>
                      <td className="text-sm">{b.provider === "smtp" && !b.config.imap_host ? "Off (no IMAP)" : b.last_synced_at ? dateTime(b.last_synced_at) : "Not yet"}</td>
                      <td>
                        {own(b) && (
                          <div className="flex flex-wrap justify-end gap-1">
                            {b.status === "needs_reauth" && b.provider === "microsoft" && (
                              <a className="btn-secondary !px-3 !py-1 text-xs" href={`/api/v1/mailboxes/oauth/microsoft/start${b.user_id === null ? "?shared=1" : ""}`}>Reconnect</a>
                            )}
                            <form action={mailboxAction.bind(null, b.id, b.status === "disabled" ? "enable" : "disable")}>
                              <button className="btn-ghost !px-3 !py-1 text-xs">{b.status === "disabled" ? "Resume" : "Pause"}</button>
                            </form>
                            <form action={mailboxAction.bind(null, b.id, "delete")}>
                              <button className="btn-ghost !px-3 !py-1 text-xs">Disconnect</button>
                            </form>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {me.canWrite && (
          <section className="card">
            <h2 className="h2">Microsoft 365 or Outlook</h2>
            <p className="mb-4 text-sm text-ink-3">Sign in with Microsoft. StratOS asks to send mail as you and to read your inbox for replies and bounces. You can remove access any time.</p>
            {microsoft ? (
              <div className="flex flex-wrap gap-2">
                <a className="btn" href="/api/v1/mailboxes/oauth/microsoft/start">Connect my mailbox</a>
                {me.isAdmin && <a className="btn-secondary" href="/api/v1/mailboxes/oauth/microsoft/start?shared=1">Connect a shared mailbox</a>}
              </div>
            ) : (
              <p className="hint">Microsoft sign-in isn&apos;t set up yet: add MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET in Vercel.</p>
            )}
          </section>
        )}

        {me.canWrite && (
          <section className="card">
            <h2 className="h2">Any other mailbox (SMTP and IMAP)</h2>
            <details>
              <summary className="cursor-pointer text-sm font-semibold text-ink">Enter server details</summary>
              <ActionForm action={connectSmtpAction} submit="Check and connect" pendingLabel="Checking the login…" className="mt-4 grid gap-3 sm:grid-cols-2">
                <div className="sm:col-span-2"><label className="label" htmlFor="from_address">Email address</label><input id="from_address" name="from_address" type="email" className="input" required /></div>
                <div className="sm:col-span-2"><label className="label" htmlFor="display_name">Sender name</label><input id="display_name" name="display_name" className="input" placeholder={me.name} /></div>
                <div><label className="label" htmlFor="smtp_host">SMTP server</label><input id="smtp_host" name="smtp_host" className="input" placeholder="smtp.zoho.in" required /></div>
                <div><label className="label" htmlFor="smtp_port">SMTP port</label><input id="smtp_port" name="smtp_port" type="number" className="input" defaultValue={587} required /><p className="hint">587 (STARTTLS) or 465 (TLS)</p></div>
                <div><label className="label" htmlFor="username">Username</label><input id="username" name="username" className="input" autoComplete="off" required /></div>
                <div><label className="label" htmlFor="password">Password or app password</label><input id="password" name="password" type="password" className="input" autoComplete="new-password" required /></div>
                <div><label className="label" htmlFor="imap_host">IMAP server (for replies)</label><input id="imap_host" name="imap_host" className="input" placeholder="imap.zoho.in" /></div>
                <div><label className="label" htmlFor="imap_port">IMAP port</label><input id="imap_port" name="imap_port" type="number" className="input" defaultValue={993} /></div>
                {me.isAdmin && (
                  <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" name="shared" /> Shared workspace mailbox</label>
                )}
                <p className="hint sm:col-span-2">The password is checked, then stored encrypted. Without IMAP, replies can&apos;t stop cadences automatically.</p>
              </ActionForm>
            </details>
          </section>
        )}

        {me.isAdmin && (
          <section className="card lg:col-span-2">
            <h2 className="h2">Background jobs</h2>
            <p className="mb-4 text-sm text-ink-3">
              These run on a schedule. On the current Vercel plan that is once a day (9 AM India time), so use Run now to send
              campaigns, queue cadence emails, check replies and run automations straight away.
            </p>
            <JobsPanel />
          </section>
        )}
      </div>
    </>
  );
}
