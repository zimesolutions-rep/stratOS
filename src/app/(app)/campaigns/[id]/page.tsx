import { notFound } from "next/navigation";
import { z } from "zod";
import { ActionForm } from "@/components/ActionForm";
import { PageHeader } from "@/components/PageHeader";
import { dateTime, money } from "@/lib/format";
import { listMailboxes } from "@/lib/mail/mailboxes";
import { getCampaign, listRecipients } from "@/lib/mail/repo";
import { getMe } from "@/lib/tenant";
import { campaignStatusAction, updateCampaignAction } from "../actions";
import { CampaignFields } from "../CampaignFields";

export const metadata = { title: "Campaign" };

const STATUS: Record<string, string> = {
  draft: "Draft", scheduled: "Scheduled: starts on the next send run", sending: "Sending", paused: "Paused", sent: "Sent", cancelled: "Cancelled",
};
const SKIP: Record<string, string> = { no_consent: "No consent", suppressed: "Unsubscribed or bounced", unsubscribed: "Unsubscribed", duplicate: "Duplicate" };
const pct = (v: number | null) => (v == null ? "–" : `${v}%`);

type Recipient = { id: string; email: string; status: string; skip_reason: string | null; sent_at: string | null; opened_at: string | null;
  clicked_at: string | null; replied_at: string | null; unsubscribed_at: string | null; bounced_at: string | null };

export default async function CampaignPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) notFound();
  const me = await getMe();
  const data = await me.db(async (db) => {
    const c = await getCampaign(db, id);
    if (!c) return null;
    return {
      c,
      recipients: (await listRecipients(db, id, { limit: 300 })) as Recipient[],
      mailboxes: await listMailboxes(db, me.userId),
      accounts: (await db.query<{ id: string; name: string }>("select id, name from stratos.accounts order by name limit 500")).rows,
    };
  });
  if (!data) notFound();
  const { c, recipients, mailboxes, accounts } = data;
  const editable = me.canWrite && (c.status === "draft" || c.status === "scheduled");
  const action = (s: "scheduled" | "draft" | "paused" | "sending" | "cancelled", label: string, cls = "btn-secondary") => (
    <ActionForm action={campaignStatusAction.bind(null, c.id, s)} submit={label} pendingLabel="…" className="" buttonClass={cls}>{null}</ActionForm>
  );

  const stats: [string, string | number, string?][] = [
    ["Recipients", c.recipients, `${c.skipped} skipped`], ["Sent", c.sent, `${c.bounced} bounced`],
    ["Opened", c.opened, pct(c.open_rate)], ["Clicked", c.clicked, pct(c.click_through_rate)],
    ["Replied", c.replied], ["Unsubscribed", c.unsubscribed, pct(c.unsubscribe_rate)],
    ["Deals", c.attributed_opportunities, money(c.attributed_pipeline, c.currency, true)],
    ["Won", money(c.attributed_won_revenue, c.currency, true), c.roi_percent == null ? undefined : `ROI ${c.roi_percent}%`],
  ];

  return (
    <>
      <PageHeader eyebrow="Campaign" title={c.name}
        description={`${STATUS[c.status] ?? c.status}${c.started_at ? ` · started ${dateTime(c.started_at)}` : ""}${c.completed_at ? ` · finished ${dateTime(c.completed_at)}` : ""}`}
        actions={me.canWrite ? (
          <>
            {c.status === "draft" && action("scheduled", `Launch to ${c.pending} ${c.pending === 1 ? "person" : "people"}`, "btn")}
            {c.status === "scheduled" && action("draft", "Unschedule")}
            {c.status === "sending" && action("paused", "Pause")}
            {c.status === "paused" && action("sending", "Resume", "btn")}
            {["draft", "scheduled", "paused"].includes(c.status) && action("cancelled", "Cancel campaign", "btn-ghost")}
          </>
        ) : null} />

      <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {stats.map(([k, v, sub]) => (
          <div key={k} className="card !p-4"><div className="text-xs text-ink-3">{k}</div><div className="text-xl font-semibold text-ink">{v}</div>{sub && <div className="text-xs text-ink-3">{sub}</div>}</div>
        ))}
      </div>
      {c.status === "scheduled" && <p className="card mb-6 !py-3 text-sm text-ink-2">Scheduled. Emails go out on the next send run; an admin can start it now from Mailboxes and jobs &gt; Run everything.</p>}

      <div className="grid gap-6 lg:grid-cols-5">
        <section className="card overflow-x-auto lg:col-span-3 !p-0">
          <h2 className="h2 px-6 pt-6">Recipients</h2>
          {recipients.length === 0 ? <p className="px-6 pb-6 text-sm text-ink-3">Nobody matches yet. Check the audience and consent settings.</p> : (
            <table className="table">
              <thead><tr><th>Email</th><th>Status</th><th>Activity</th></tr></thead>
              <tbody>{recipients.map((r) => (
                <tr key={r.id}>
                  <td className="text-sm">{r.email}</td>
                  <td className="text-sm">{r.status}{r.skip_reason ? ` · ${SKIP[r.skip_reason] ?? r.skip_reason}` : ""}</td>
                  <td className="text-xs text-ink-3">{[r.opened_at && "opened", r.clicked_at && "clicked", r.replied_at && "replied",
                    r.unsubscribed_at && "unsubscribed", r.bounced_at && "bounced"].filter(Boolean).join(", ") || (r.sent_at ? "sent" : "")}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </section>
        <section className="card lg:col-span-2">
          <h2 className="h2">{editable ? "Edit" : "Message"}</h2>
          {editable ? (
            <ActionForm action={updateCampaignAction.bind(null, c.id)} submit="Save and rebuild recipients" className="grid gap-4" buttonClass="btn justify-self-start">
              <CampaignFields c={c} mailboxes={mailboxes} accounts={accounts} />
            </ActionForm>
          ) : (
            <div className="space-y-2 text-sm">
              <div><span className="text-ink-3">Subject: </span>{c.subject}</div>
              <pre className="whitespace-pre-wrap font-sans text-ink-2">{c.body_text}</pre>
            </div>
          )}
        </section>
      </div>
    </>
  );
}
