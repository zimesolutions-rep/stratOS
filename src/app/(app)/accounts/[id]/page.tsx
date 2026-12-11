import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { ActionForm } from "@/components/ActionForm";
import { IconPin } from "@/components/Icons";
import { PageHeader } from "@/components/PageHeader";
import { DealStatusBadge, LifecycleBadge } from "@/components/crm/Badges";
import { ConsentBadge } from "@/components/leads/Badges";
import {
  accountTimeline, documentAccessLog, getAccount, getAccountSummary, listActivities, listContacts, listDocuments,
  listMembers, listNotes, listOpportunities, listOpportunityStages,
} from "@/lib/crm/repo";
import { date, dateTime, money } from "@/lib/format";
import { getMe } from "@/lib/tenant";
import {
  addActivityAction, addContactAction, addNoteAction, addOpportunityAction, completeTaskAction, makePrimaryAction,
  moveOpportunityAction, pinNoteAction,
} from "../actions";
import { DocumentVault } from "./DocumentVault";

export const metadata = { title: "Account" };

const KIND_LABEL: Record<string, string> = {
  call: "Call", whatsapp: "WhatsApp", sms: "SMS", email: "Email", chat: "Chat", note: "Note", meeting: "Meeting",
  task: "Task", ticket: "Ticket",
};

/**
 * Account page for Step 3: enough to work with accounts, deals, notes, tasks and the document vault. The full
 * Customer 360 layout (tabs, Kanban, campaigns) comes in Step 5.
 */
export default async function AccountPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) notFound();
  const me = await getMe();
  const data = await me.db(async (db) => {
    const account = await getAccount(db, id);
    if (!account) return null;
    return {
      account,
      summary: await getAccountSummary(db, id),
      contacts: await listContacts(db, { accountId: id }),
      opportunities: await listOpportunities(db, { accountId: id }),
      stages: await listOpportunityStages(db),
      notes: await listNotes(db, { accountId: id, limit: 30 }),
      tasks: await listActivities(db, { accountId: id, type: "task", limit: 30 }),
      timeline: await accountTimeline(db, id, { limit: 30 }),
      documents: await listDocuments(db, { accountId: id, includeDeleted: me.isAdmin }),
      log: me.isAdmin ? await documentAccessLog(db, { accountId: id, limit: 50 }) : [],
      members: await listMembers(db),
    };
  });
  if (!data) notFound();
  const { account, summary, contacts, opportunities, stages, notes, tasks, timeline, documents, log, members } = data;
  const stageName = new Map(stages.map((s) => [s.id, s.name]));
  const memberName = new Map(members.map((m) => [m.user_id, m.name]));
  const w = me.canWrite;

  return (
    <>
      <PageHeader eyebrow="Account" title={account.name}
        description={<span className="inline-flex flex-wrap items-center gap-3"><LifecycleBadge stage={account.lifecycle_stage} />
          {account.domain && <span className="text-xs text-ink-3">{account.domain}</span>}
          {account.owner_id && <span className="text-xs text-ink-3">Owner: {memberName.get(account.owner_id) ?? "—"}</span>}</span>} />

      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Won revenue" value={money(summary?.won_revenue ?? 0, account.currency)} />
        <Stat label="Open pipeline" value={money(summary?.open_pipeline ?? 0, account.currency)}
          sub={`${money(summary?.weighted_pipeline ?? 0, account.currency)} weighted`} />
        <Stat label="Health" value={`${Math.round(account.health_score)} / 100`} />
        <Stat label="Engagement" value={`${Math.round(account.engagement_score)} / 100`} sub={`Last activity ${dateTime(account.last_activity_at)}`} />
      </div>

      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <div className="space-y-6">
          <section className="card">
            <h2 className="h2">Deals</h2>
            {opportunities.length === 0 ? <p className="text-sm text-ink-3">No deals yet.</p> : (
              <div className="overflow-x-auto">
                <table className="table">
                  <thead><tr><th>Deal</th><th>Stage</th><th>Value</th><th>Probability</th><th>Close</th></tr></thead>
                  <tbody>
                    {opportunities.map((o) => (
                      <tr key={o.id}>
                        <td className="font-semibold text-ink">{o.name}<div><DealStatusBadge status={o.status} /></div></td>
                        <td>
                          {w ? (
                            <form action={moveOpportunityAction.bind(null, account.id, o.id)} className="flex items-center gap-2">
                              <select name="stage_id" defaultValue={o.stage_id} className="input !py-1 text-xs" aria-label="Stage">
                                {stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                              </select>
                              <button className="btn-ghost text-xs">Move</button>
                            </form>
                          ) : stageName.get(o.stage_id)}
                        </td>
                        <td className="whitespace-nowrap">{money(o.amount, o.currency)}</td>
                        <td>{Math.round(o.probability)}%</td>
                        <td className="whitespace-nowrap text-xs">{date(o.expected_close_date)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {w && (
              <details className="mt-4">
                <summary className="cursor-pointer text-sm font-semibold text-brand">Add a deal</summary>
                <ActionForm action={addOpportunityAction.bind(null, account.id)} submit="Add deal" className="mt-3 grid gap-3 sm:grid-cols-2">
                  <div className="sm:col-span-2">
                    <label className="label" htmlFor="opp_name">Name</label>
                    <input id="opp_name" name="name" className="input" required maxLength={200} />
                  </div>
                  <div>
                    <label className="label" htmlFor="opp_amount">Value ({account.currency})</label>
                    <input id="opp_amount" name="amount" type="number" min="0" step="any" className="input" />
                  </div>
                  <div>
                    <label className="label" htmlFor="opp_close">Expected close</label>
                    <input id="opp_close" name="expected_close_date" type="date" className="input" />
                  </div>
                  <div>
                    <label className="label" htmlFor="opp_contact">Main contact</label>
                    <select id="opp_contact" name="primary_contact_id" className="input" defaultValue="">
                      <option value="">None</option>
                      {contacts.map((c) => <option key={c.id} value={c.id}>{c.full_name || c.email || c.phone}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="label" htmlFor="opp_stage">Stage</label>
                    <select id="opp_stage" name="stage_id" className="input" defaultValue="">
                      <option value="">First stage</option>
                      {stages.filter((s) => !s.is_won && !s.is_lost).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                    </select>
                  </div>
                </ActionForm>
              </details>
            )}
          </section>

          <DocumentVault accountId={account.id} canWrite={w} isAdmin={me.isAdmin}
            documents={documents} log={log} opportunities={opportunities.map((o) => ({ id: o.id, name: o.name }))} />

          <section className="card">
            <h2 className="h2">Notes</h2>
            {w && (
              <ActionForm action={addNoteAction.bind(null, account.id)} submit="Add note" className="mb-5 space-y-3">
                <textarea name="body_md" className="input min-h-24" required maxLength={50000} aria-label="Note"
                  placeholder="Write a note. Markdown works." />
                <div className="flex flex-wrap items-center gap-4 text-sm text-ink-2">
                  {members.length > 1 && (
                    <label className="flex items-center gap-2">Notify
                      <select name="mentions" multiple className="input !py-1 text-xs" aria-label="Mention members">
                        {members.filter((m) => m.user_id !== me.userId).map((m) => <option key={m.user_id} value={m.user_id}>{m.name}</option>)}
                      </select>
                    </label>
                  )}
                  <label className="flex items-center gap-2"><input type="checkbox" name="pinned" /> Pin to top</label>
                </div>
              </ActionForm>
            )}
            {notes.length === 0 ? <p className="text-sm text-ink-3">No notes yet.</p> : (
              <ul className="space-y-3">
                {notes.map((n) => (
                  <li key={n.id} className={`rounded-xl border p-3 ${n.pinned ? "border-brand/40 bg-brand-soft/40" : "border-line"}`}>
                    <div className="mb-1 flex items-center justify-between gap-2 text-xs text-ink-3">
                      <span>{n.author_name ?? "Someone"} · {dateTime(n.created_at)}{n.edited_at ? " · edited" : ""}</span>
                      {w && (
                        <form action={pinNoteAction.bind(null, account.id, n.id, !n.pinned)}>
                          <button className="btn-ghost !px-2 !py-1 text-xs" title={n.pinned ? "Unpin" : "Pin"}>
                            <IconPin width={14} height={14} /> {n.pinned ? "Unpin" : "Pin"}
                          </button>
                        </form>
                      )}
                    </div>
                    <p className="whitespace-pre-wrap text-sm text-ink">{n.body_md}</p>
                    {n.mentions.length > 0 && (
                      <p className="mt-1 text-xs text-ink-3">Mentioned: {n.mentions.map((u) => memberName.get(u) ?? "member").join(", ")}</p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="card">
            <h2 className="h2">Timeline</h2>
            {timeline.length === 0 ? <p className="text-sm text-ink-3">Nothing yet. Calls, messages, notes, meetings and tickets appear here.</p> : (
              <ul className="space-y-2 text-sm">
                {timeline.map((t) => (
                  <li key={`${t.source}-${t.source_id}`} className="flex gap-3">
                    <span className="w-36 shrink-0 text-xs text-ink-3">{dateTime(t.at)}</span>
                    <span className="w-20 shrink-0 text-xs font-semibold text-ink-2">{KIND_LABEL[t.kind] ?? t.kind}</span>
                    <span className="min-w-0 text-ink">{t.summary ?? "—"}{t.actor_name && <span className="text-xs text-ink-3"> · {t.actor_name}</span>}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <aside className="space-y-6">
          <section className="card">
            <h2 className="h2">Contacts</h2>
            {contacts.length === 0 ? <p className="text-sm text-ink-3">No contacts yet.</p> : (
              <ul className="space-y-3">
                {contacts.map((c) => (
                  <li key={c.id} className="text-sm">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-ink">{c.full_name || c.email || c.phone}</span>
                      {c.is_primary ? <span className="text-xs font-semibold text-brand">Primary</span> : w && (
                        <form action={makePrimaryAction.bind(null, account.id, c.id)}><button className="btn-ghost !px-2 !py-0.5 text-xs">Make primary</button></form>
                      )}
                    </div>
                    <div className="text-xs text-ink-3">{[c.job_title, c.email, c.phone].filter(Boolean).join(" · ") || "—"}</div>
                    <div className="mt-1"><ConsentBadge status={c.consent_status} /></div>
                  </li>
                ))}
              </ul>
            )}
            {w && (
              <details className="mt-4">
                <summary className="cursor-pointer text-sm font-semibold text-brand">Add a contact</summary>
                <ActionForm action={addContactAction.bind(null, account.id)} submit="Add contact" className="mt-3 space-y-3">
                  <input name="full_name" className="input" placeholder="Name" maxLength={160} aria-label="Name" />
                  <input name="email" type="email" className="input" placeholder="Email" aria-label="Email" />
                  <input name="phone" type="tel" className="input" placeholder="Phone" aria-label="Phone" />
                  <input name="job_title" className="input" placeholder="Job title" maxLength={120} aria-label="Job title" />
                </ActionForm>
              </details>
            )}
          </section>

          <section className="card">
            <h2 className="h2">Tasks</h2>
            {tasks.length === 0 ? <p className="text-sm text-ink-3">No tasks.</p> : (
              <ul className="space-y-2">
                {tasks.map((t) => (
                  <li key={t.id} className="flex items-start gap-2 text-sm">
                    {w ? (
                      <form action={completeTaskAction.bind(null, account.id, t.id, !t.completed_at)}>
                        <button className={`mt-0.5 h-4 w-4 rounded border ${t.completed_at ? "border-ok bg-ok" : "border-line-strong"}`}
                          aria-label={t.completed_at ? "Mark not done" : "Mark done"} />
                      </form>
                    ) : <span className={`mt-0.5 h-4 w-4 rounded border ${t.completed_at ? "border-ok bg-ok" : "border-line-strong"}`} />}
                    <div className={t.completed_at ? "text-ink-3 line-through" : "text-ink"}>
                      {t.title}
                      <div className="text-xs text-ink-3 no-underline">{t.due_at ? `Due ${dateTime(t.due_at)}` : "No due date"} · {t.priority} · {t.owner_name ?? "Unassigned"}</div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {w && (
              <details className="mt-4">
                <summary className="cursor-pointer text-sm font-semibold text-brand">Add a task</summary>
                <ActionForm action={addActivityAction.bind(null, account.id)} submit="Add task" className="mt-3 space-y-3">
                  <input type="hidden" name="type" value="task" />
                  <input name="title" className="input" placeholder="What needs doing?" required maxLength={300} aria-label="Task" />
                  <div className="grid grid-cols-2 gap-2">
                    <input name="due_at" type="datetime-local" className="input" aria-label="Due" />
                    <select name="priority" className="input" defaultValue="medium" aria-label="Priority">
                      <option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option>
                    </select>
                  </div>
                  <select name="owner_id" className="input" defaultValue={me.userId} aria-label="Assignee">
                    {members.map((m) => <option key={m.user_id} value={m.user_id}>{m.name}</option>)}
                  </select>
                </ActionForm>
              </details>
            )}
          </section>

          {account.source_lead_id && (
            <Link href={`/leads/${account.source_lead_id}`} className="btn-secondary w-full">Open the original lead</Link>
          )}
        </aside>
      </div>
    </>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="card !p-4">
      <div className="text-xs text-ink-3">{label}</div>
      <div className="mt-1 text-xl font-semibold text-ink">{value}</div>
      {sub && <div className="mt-0.5 text-xs text-ink-3">{sub}</div>}
    </div>
  );
}
