import Link from "next/link";
import { ActionForm } from "@/components/ActionForm";
import { IconSearch } from "@/components/Icons";
import { PageHeader } from "@/components/PageHeader";
import { LifecycleBadge } from "@/components/crm/Badges";
import { listAccounts } from "@/lib/crm/repo";
import { dateTime, money } from "@/lib/format";
import { getMe } from "@/lib/tenant";
import { createAccountAction } from "./actions";

export const metadata = { title: "Accounts" };

export default async function AccountsPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const { q } = await searchParams;
  const me = await getMe();
  const accounts = await me.db((db) => listAccounts(db, { q }));

  return (
    <>
      <PageHeader eyebrow="Sales" title="Accounts"
        description="Companies you sell to. Converting a lead creates one, or add one here." />
      <div className="mb-4 flex flex-wrap items-start gap-4">
        <form className="flex max-w-md flex-1 items-center gap-2" role="search">
          <div className="relative flex-1">
            <IconSearch className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-3" />
            <input name="q" defaultValue={q} className="input !pl-10" placeholder="Search name or domain" aria-label="Search accounts" />
          </div>
          <button className="btn-secondary">Search</button>
        </form>
        {me.canWrite && (
          <details className="card !p-4 w-full sm:w-auto sm:min-w-80">
            <summary className="cursor-pointer text-sm font-semibold text-ink">New account</summary>
            <ActionForm action={createAccountAction} submit="Create account" className="mt-4 space-y-3">
              <div>
                <label className="label" htmlFor="name">Name</label>
                <input id="name" name="name" className="input" required maxLength={200} />
              </div>
              <div>
                <label className="label" htmlFor="domain">Website domain</label>
                <input id="domain" name="domain" className="input" placeholder="acme.com" maxLength={253} />
                <p className="hint">Used to match new leads from the same company.</p>
              </div>
              <div>
                <label className="label" htmlFor="industry">Industry</label>
                <input id="industry" name="industry" className="input" maxLength={120} />
              </div>
            </ActionForm>
          </details>
        )}
      </div>

      <div className="card overflow-x-auto !p-0">
        {accounts.length === 0 ? (
          <p className="p-6 text-sm text-ink-3">{q ? "No accounts match that search." : "No accounts yet. Convert a lead or add one."}</p>
        ) : (
          <table className="table">
            <thead>
              <tr><th>Account</th><th>Stage</th><th>Won</th><th>Open pipeline</th><th>Deals</th><th>Contacts</th><th>Last activity</th></tr>
            </thead>
            <tbody>
              {accounts.map((a) => (
                <tr key={a.account_id}>
                  <td>
                    <Link href={`/accounts/${a.account_id}`} className="font-semibold text-ink hover:text-brand">{a.name}</Link>
                    <div className="text-xs text-ink-3">{a.domain ?? "—"}</div>
                  </td>
                  <td><LifecycleBadge stage={a.lifecycle_stage} /></td>
                  <td className="whitespace-nowrap">{money(a.won_revenue, a.currency, true)}</td>
                  <td className="whitespace-nowrap">{money(a.open_pipeline, a.currency, true)}</td>
                  <td>{a.open_opportunities}</td>
                  <td>{a.contacts}</td>
                  <td className="whitespace-nowrap text-xs">{dateTime(a.last_activity_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
