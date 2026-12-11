import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { PageHeader } from "@/components/PageHeader";
import { ConsentBadge, LeadStatusBadge, ScoreBar, SourceLabel } from "@/components/leads/Badges";
import { dateTime, money } from "@/lib/format";
import { getLead, listStages, scoreHistory } from "@/lib/leads/repo";
import { ActionForm } from "@/components/ActionForm";
import { listOpportunityStages } from "@/lib/crm/repo";
import { CONSENT_LABEL, CONSENT_STATUSES, SETTABLE_LEAD_STATUSES } from "@/lib/stratos/types";
import { convertLeadAction } from "../../accounts/actions";
import { getMe } from "@/lib/tenant";
import { updateLeadAction } from "../actions";
import { LeadDetails } from "./LeadDetails";

export const metadata = { title: "Lead" };

const RULE_LABEL: Record<string, string> = {
  call_answered: "Picked up a call", call_missed: "Missed a call", inbound_reply: "Replied",
  sentiment_positive: "Positive call", sentiment_neutral: "Neutral call", sentiment_negative: "Negative call",
  inactivity_48h: "No activity for 48 hours", re_enquiry: "Enquired again", stage_floor: "Moved to a new stage",
};

export default async function LeadPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) notFound();
  const me = await getMe();
  const [lead, stages, history, oppStages] = await me.db(async (db) =>
    [await getLead(db, id), await listStages(db), await scoreHistory(db, id), await listOpportunityStages(db)] as const);
  if (!lead) notFound();
  const update = updateLeadAction.bind(null, lead.id);
  const converted = lead.status === "converted";
  const canConvert = me.canWrite && !converted && lead.consent_status !== "erasure_requested";
  const stage = stages.find((s) => s.id === lead.stage_id);

  return (
    <>
      <PageHeader eyebrow={lead.company ?? "Lead"} title={lead.full_name || lead.email || lead.phone || "Lead"}
        description={<span className="inline-flex flex-wrap items-center gap-3"><LeadStatusBadge status={lead.status} /><ConsentBadge status={lead.consent_status} /><SourceLabel source={lead.source} /></span>} />

      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <div className="space-y-6">
          <LeadDetails id={lead.id} currency={lead.currency} canEdit={me.canWrite && lead.consent_status !== "erasure_requested"}
            lead={{ full_name: lead.full_name, email: lead.email, phone: lead.phone, company: lead.company,
                    job_title: lead.job_title, contract_value: lead.contract_value }}
            rows={[
              ["Email", lead.email], ["Phone", lead.phone], ["Company", lead.company], ["Job title", lead.job_title],
              ["Deal value", money(lead.contract_value, lead.currency)], ["Stage", stage?.name],
              ["Created", dateTime(lead.created_at)], ["Last activity", dateTime(lead.last_activity_at)],
            ]} />

          <section className="card">
            <h2 className="h2">Score history</h2>
            <div className="mb-4 flex items-center gap-3 text-sm text-ink-2">
              <ScoreBar value={lead.conversion_probability} /> <span>started at {Math.round(lead.baseline_probability)}% from the lead source</span>
            </div>
            {history.length === 0 ? <p className="text-sm text-ink-3">No changes yet. Calls, replies and inactivity move the score.</p> : (
              <table className="table">
                <thead><tr><th>When</th><th>Why</th><th>Change</th><th>Score</th></tr></thead>
                <tbody>
                  {history.map((h) => (
                    <tr key={h.id}>
                      <td className="whitespace-nowrap text-xs">{dateTime(h.created_at)}</td>
                      <td>{RULE_LABEL[h.rule_key] ?? h.rule_key}</td>
                      <td className={h.delta >= 0 ? "text-ok" : "text-bad"}>{h.delta > 0 ? "+" : ""}{h.delta}</td>
                      <td>{Math.round(h.score_after)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </div>

        {(me.canWrite || converted) && (
          <aside className="space-y-6">
            {converted && (
              <section className="card space-y-3">
                <h2 className="h2 !mb-0">Converted</h2>
                <p className="text-sm text-ink-2">Became a customer record on {dateTime(lead.converted_at)}. Its calls, messages and notes show on the account too.</p>
                {lead.converted_account_id && <Link href={`/accounts/${lead.converted_account_id}`} className="btn w-full">Open account</Link>}
              </section>
            )}

            {canConvert && (
              <section className="card">
                <h2 className="h2">Convert to account</h2>
                <p className="mb-4 text-xs text-ink-3">
                  Creates the account (or reuses one with the same email domain or company name), adds this person as a
                  contact and opens a deal. Follow-up cadences stop; the lead&apos;s history stays.
                </p>
                <ActionForm action={convertLeadAction.bind(null, lead.id)} submit="Convert" pendingLabel="Converting…" buttonClass="btn w-full">
                  <div>
                    <label className="label" htmlFor="account_name">Account name</label>
                    <input id="account_name" name="account_name" className="input" maxLength={200} defaultValue={lead.company ?? ""}
                      placeholder="Company name" />
                  </div>
                  <label className="flex items-center gap-2 text-sm text-ink-2">
                    <input type="checkbox" name="create_opportunity" defaultChecked /> Open a deal
                  </label>
                  <div>
                    <label className="label" htmlFor="opportunity_name">Deal name</label>
                    <input id="opportunity_name" name="opportunity_name" className="input" maxLength={200}
                      placeholder={`${lead.company || lead.full_name || "New"} opportunity`} />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="label" htmlFor="amount">Value ({lead.currency})</label>
                      <input id="amount" name="amount" type="number" min="0" step="any" className="input" defaultValue={lead.contract_value ?? ""} />
                    </div>
                    <div>
                      <label className="label" htmlFor="conv_stage">Deal stage</label>
                      <select id="conv_stage" name="stage_id" className="input" defaultValue="">
                        <option value="">First stage</option>
                        {oppStages.filter((s) => !s.is_won && !s.is_lost).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                      </select>
                    </div>
                  </div>
                  <div>
                    <label className="label" htmlFor="expected_close_date">Expected close</label>
                    <input id="expected_close_date" name="expected_close_date" type="date" className="input" />
                  </div>
                </ActionForm>
              </section>
            )}

            {me.canWrite && !converted && <form key={`${lead.stage_id}-${lead.status}`} action={update} className="card space-y-4">
              <h2 className="h2 !mb-0">Pipeline</h2>
              <div>
                <label className="label" htmlFor="stage_id">Stage</label>
                <select id="stage_id" name="stage_id" className="input" defaultValue={lead.stage_id ?? ""}>
                  {stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="status">Status</label>
                <select id="status" name="status" className="input" defaultValue={lead.status}>
                  {SETTABLE_LEAD_STATUSES.map((s) => <option key={s} value={s}>{s[0].toUpperCase() + s.slice(1)}</option>)}
                </select>
                <p className="hint">Unsubscribed, won, lost and archived stop every follow-up cadence.</p>
              </div>
              <button className="btn-secondary w-full">Save</button>
            </form>}

            {me.canWrite && <form key={lead.consent_status} action={update} className="card space-y-4">
              <h2 className="h2 !mb-0">Consent and data</h2>
              <p className="text-xs text-ink-3">
                {lead.consent_updated_at ? `Last changed ${dateTime(lead.consent_updated_at)}.` : "No consent recorded yet."}
                {" "}Withdrawing consent stops all messages. Requesting erasure also deletes this lead and its history permanently within 30 days.
              </p>
              <select name="consent_status" className="input" defaultValue={lead.consent_status} aria-label="Consent">
                {CONSENT_STATUSES.map((c) => <option key={c} value={c}>{CONSENT_LABEL[c]}</option>)}
              </select>
              <button className="btn-secondary w-full">Update consent</button>
            </form>}

            {me.isAdmin && <Link href={`/settings/activity?lead=${lead.id}`} className="btn-secondary w-full">View activity log</Link>}
          </aside>
        )}
      </div>
    </>
  );
}
