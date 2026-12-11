import type { Mailbox } from "@/lib/mail/types";
import type { Campaign } from "@/lib/mail/repo";
import { LEAD_SOURCES, SOURCE_LABEL } from "@/lib/stratos/types";

/** The campaign form's fields, shared by New and Edit. Segment: contacts of chosen accounts and/or leads by source. */
export function CampaignFields({ c, mailboxes, accounts }: {
  c?: Partial<Campaign>; mailboxes: Mailbox[]; accounts: { id: string; name: string }[];
}) {
  const seg = (c?.segment ?? {}) as { contacts?: { account_ids?: string[] }; leads?: { sources?: string[] }; allow_unknown_consent?: boolean };
  const active = mailboxes.filter((m) => m.status === "active");
  return (
    <>
      <div className="sm:col-span-2"><label className="label" htmlFor="name">Campaign name</label>
        <input id="name" name="name" className="input" required maxLength={200} defaultValue={c?.name} /></div>
      <div><label className="label" htmlFor="audience">Send to</label>
        <select id="audience" name="audience" className="input" defaultValue={c?.audience ?? "contacts"}>
          <option value="contacts">Account contacts</option><option value="leads">Leads</option><option value="mixed">Both</option>
        </select></div>
      <div><label className="label" htmlFor="mailbox_id">Send from</label>
        <select id="mailbox_id" name="mailbox_id" className="input" defaultValue={c?.mailbox_id ?? active[0]?.id ?? ""}>
          <option value="">Pick a mailbox</option>
          {active.map((m) => <option key={m.id} value={m.id}>{m.from_address}</option>)}
        </select>
        {active.length === 0 && <p className="hint">Connect a mailbox under Mailboxes and jobs first.</p>}</div>
      <div><label className="label" htmlFor="account_ids">Contacts of these accounts</label>
        <select id="account_ids" name="account_ids" multiple className="input !h-28" defaultValue={seg.contacts?.account_ids ?? []}>
          {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
        <p className="hint">None selected means every account. Cmd-click to pick several.</p></div>
      <div><label className="label" htmlFor="sources">Leads from these sources</label>
        <select id="sources" name="sources" multiple className="input !h-28" defaultValue={seg.leads?.sources ?? []}>
          {LEAD_SOURCES.map((s) => <option key={s} value={s}>{SOURCE_LABEL[s]}</option>)}
        </select>
        <p className="hint">None selected means all active leads.</p></div>
      <label className="flex items-start gap-2 text-sm sm:col-span-2">
        <input type="checkbox" name="allow_unknown_consent" defaultChecked={seg.allow_unknown_consent ?? false} className="mt-1" />
        <span>Include people whose consent is unknown (B2B legitimate interest, where your customers&apos; laws allow it). People who opted out are always skipped.</span>
      </label>
      <div><label className="label" htmlFor="from_name">Sender name</label>
        <input id="from_name" name="from_name" className="input" maxLength={120} defaultValue={c?.from_name ?? ""} /></div>
      <div><label className="label" htmlFor="reply_to">Reply-to (optional)</label>
        <input id="reply_to" name="reply_to" type="email" className="input" defaultValue={c?.reply_to ?? ""} /></div>
      <div className="sm:col-span-2"><label className="label" htmlFor="subject">Subject</label>
        <input id="subject" name="subject" className="input" maxLength={300} defaultValue={c?.subject ?? ""} placeholder="{{first_name}}, a quick idea for {{company}}" /></div>
      <div className="sm:col-span-2"><label className="label" htmlFor="preheader">Preview text (optional)</label>
        <input id="preheader" name="preheader" className="input" maxLength={200} defaultValue={c?.preheader ?? ""} /></div>
      <div className="sm:col-span-2"><label className="label" htmlFor="body_text">Message</label>
        <textarea id="body_text" name="body_text" rows={10} className="input" defaultValue={c?.body_text ?? ""}
          placeholder={"Hi {{first_name|there}},\n\n…\n\nBest,\n{{rep_name}}"} />
        <p className="hint">Placeholders: {"{{first_name}}"}, {"{{company}}"}, {"{{rep_name}}"}; add a fallback with {"{{first_name|there}}"}. Links are tracked. An unsubscribe link is added at the end.</p></div>
      <div><label className="label" htmlFor="budget">Budget (for ROI)</label>
        <input id="budget" name="budget" type="number" min={0} step="0.01" className="input" defaultValue={c?.budget ?? 0} /></div>
    </>
  );
}
