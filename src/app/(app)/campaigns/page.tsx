import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { dateTime, money } from "@/lib/format";
import { listCampaigns } from "@/lib/mail/repo";
import { getMe } from "@/lib/tenant";

export const metadata = { title: "Campaigns" };

const STATUS: Record<string, string> = {
  draft: "Draft", scheduled: "Scheduled", sending: "Sending", paused: "Paused", sent: "Sent", cancelled: "Cancelled",
};
const pct = (v: number | null) => (v == null ? "–" : `${v}%`);

/** Basic list; the campaign builder and ROI dashboard come in step 5. */
export default async function CampaignsPage() {
  const me = await getMe();
  const rows = await me.db((db) => listCampaigns(db));
  return (
    <>
      <PageHeader eyebrow="Email" title="Campaigns" description="Sent from your own mailbox, with opens, clicks, replies and unsubscribes tracked on our own domain."
        actions={me.canWrite ? <Link href="/campaigns/new" className="btn">New campaign</Link> : null} />
      <div className="card overflow-x-auto !p-0">
        {rows.length === 0 ? (
          <p className="p-6 text-sm text-ink-3">No campaigns yet.</p>
        ) : (
          <table className="table">
            <thead><tr><th>Campaign</th><th>Status</th><th>Recipients</th><th>Sent</th><th>Opened</th><th>Clicked</th><th>Replied</th><th>Unsubscribed</th><th>Pipeline</th></tr></thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c.id}>
                  <td><Link href={`/campaigns/${c.id}`} className="font-medium text-brand hover:underline">{c.name}</Link>
                    <div className="text-xs text-ink-3">{c.started_at ? `Started ${dateTime(c.started_at)}` : `Created ${dateTime(c.created_at)}`}</div></td>
                  <td>{STATUS[c.status] ?? c.status}</td>
                  <td>{c.recipients}</td>
                  <td>{c.sent}</td>
                  <td>{c.opened} <span className="text-xs text-ink-3">{pct(c.open_rate)}</span></td>
                  <td>{c.clicked} <span className="text-xs text-ink-3">{pct(c.click_through_rate)}</span></td>
                  <td>{c.replied}</td>
                  <td>{c.unsubscribed} <span className="text-xs text-ink-3">{pct(c.unsubscribe_rate)}</span></td>
                  <td>{money(c.attributed_pipeline, c.currency, true)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
