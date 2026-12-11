import { redirect } from "next/navigation";
import { ActionForm } from "@/components/ActionForm";
import { PageHeader } from "@/components/PageHeader";
import { listMailboxes } from "@/lib/mail/mailboxes";
import { getMe } from "@/lib/tenant";
import { createCampaignAction } from "../actions";
import { CampaignFields } from "../CampaignFields";

export const metadata = { title: "New campaign" };

export default async function NewCampaignPage() {
  const me = await getMe();
  if (!me.canWrite) redirect("/campaigns");
  const [mailboxes, accounts] = await me.db(async (db) => [
    await listMailboxes(db, me.userId),
    (await db.query<{ id: string; name: string }>("select id, name from stratos.accounts order by name limit 500")).rows,
  ] as const);
  return (
    <>
      <PageHeader eyebrow="Email" title="New campaign" description="Saved as a draft. You check the recipient list before launching." />
      <section className="card max-w-3xl">
        <ActionForm action={createCampaignAction} submit="Save draft" className="grid gap-4 sm:grid-cols-2" buttonClass="btn justify-self-start sm:col-span-2">
          <CampaignFields mailboxes={mailboxes} accounts={accounts} />
        </ActionForm>
      </section>
    </>
  );
}
