import { asService } from "@/lib/db";
import { textToHtml } from "@/lib/mail/text";

/**
 * Cadence runner (service path) for the steps StratOS can carry out today: email steps are queued through the
 * person's mailbox (the send queue then sends them with tracking and unsubscribe headers) and call steps become a
 * task for the owner. WhatsApp and SMS steps wait for their channel and are left untouched.
 *
 * Before each step, stratos.cadence_stop_reason() decides whether the person may still be contacted: a reply, an
 * unsubscribe, a bounce, an open ticket, negative sentiment or a closed lead stops the cadence instead.
 * Steps only go out inside their send window, in the workspace's time zone.
 */

type Due = {
  state_id: string; tenant_id: string; lead_id: string | null; contact_id: string | null; step: number;
  channel: "email" | "call_task"; subject: string | null; body: string | null; cadence_name: string;
  in_window: boolean; next_window: string; mailbox_id: string | null; email: string | null; full_name: string | null;
  owner_id: string | null; account_id: string | null; stop_reason: string | null;
};

export type CadenceResult = { emails_queued: number; tasks_created: number; stopped: number; deferred: number; failed: number };

export async function runCadences(deadline: number): Promise<CadenceResult> {
  const out: CadenceResult = { emails_queued: 0, tasks_created: 0, stopped: 0, deferred: 0, failed: 0 };
  while (Date.now() < deadline) {
    const batch = await asService(async (db) => (await db.query<Due>(
      `with due as (
         select s.id from stratos.lead_cadence_state s
           join stratos.cadences c on c.id = s.cadence_id and c.active
           join stratos.cadence_steps st on st.cadence_id = s.cadence_id and st.position = s.next_step
          where s.cadence_active and s.completed_at is null and s.next_run_at <= now()
            and (s.locked_until is null or s.locked_until < now())
            and st.channel in ('email', 'call_task')
          order by s.next_run_at limit 25
          for update of s skip locked),
       leased as (
         update stratos.lead_cadence_state s set locked_until = now() + interval '5 minutes'
           from due where s.id = due.id
         returning s.*)
       select s.id as state_id, s.tenant_id, s.lead_id, s.contact_id, s.next_step as step, st.channel::text as channel,
              st.subject, st.body, c.name as cadence_name,
              extract(hour from now() at time zone t.timezone) >= st.send_window_start
                and extract(hour from now() at time zone t.timezone) < st.send_window_end as in_window,
              ((date_trunc('day', now() at time zone t.timezone)
                + case when extract(hour from now() at time zone t.timezone) >= st.send_window_end then interval '1 day'
                       else interval '0' end
                + make_interval(hours => st.send_window_start::int)) at time zone t.timezone) as next_window,
              coalesce(s.mailbox_id,
                (select b.id from stratos.mailboxes b
                  where b.tenant_id = s.tenant_id and b.status = 'active'
                  order by (b.user_id = coalesce(ct.owner_id, l.owner_id)) desc nulls last, (b.user_id is null) desc, b.created_at
                  limit 1)) as mailbox_id,
              coalesce(ct.email, l.email) as email, coalesce(ct.full_name, l.full_name) as full_name,
              coalesce(ct.owner_id, l.owner_id) as owner_id, coalesce(ct.account_id, l.converted_account_id) as account_id,
              stratos.cadence_stop_reason(s.id)::text as stop_reason
         from leased s
         join stratos.cadences c on c.id = s.cadence_id
         join stratos.cadence_steps st on st.cadence_id = s.cadence_id and st.position = s.next_step
         join stratos.tenants t on t.id = s.tenant_id
         left join stratos.leads l on l.id = s.lead_id
         left join stratos.contacts ct on ct.id = s.contact_id`)).rows);
    if (!batch.length) break;

    for (const d of batch) {
      try {
        await asService(async (db) => {
          if (d.stop_reason) {
            await db.query("select stratos.record_dispatch($1, $2, 'skipped', null, null, $3::stratos.stop_reason)",
              [d.state_id, d.step, d.stop_reason]);
            out.stopped++;
            return;
          }
          if (!d.in_window) {
            await db.query("update stratos.lead_cadence_state set next_run_at = $2, locked_until = null where id = $1",
              [d.state_id, d.next_window]);
            out.deferred++;
            return;
          }
          if (d.channel === "call_task") {
            if (!d.lead_id && !d.account_id) {
              await db.query("select stratos.record_dispatch($1, $2, 'failed', null, 'Contact has no account for the task')", [d.state_id, d.step]);
              out.failed++;
              return;
            }
            await db.query(
              `insert into stratos.activities (tenant_id, type, lead_id, contact_id, account_id, title, description, owner_id,
                                               priority, due_at)
               values ($1, 'task', $2, $3, $4, $5, $6, $7, 'high', now() + interval '4 hours')`,
              [d.tenant_id, d.lead_id, d.contact_id, d.account_id, `Call ${d.full_name ?? d.email ?? "contact"}`,
               `${d.cadence_name}, step ${d.step}${d.body ? `\n\n${d.body}` : ""}`, d.owner_id]);
            await db.query("select stratos.record_dispatch($1, $2, 'sent')", [d.state_id, d.step]);
            out.tasks_created++;
            return;
          }
          if (!d.email) {
            await db.query("select stratos.record_dispatch($1, $2, 'skipped', null, 'No email address', 'manual_pause')", [d.state_id, d.step]);
            out.stopped++;
            return;
          }
          if (!d.mailbox_id) {
            await db.query("select stratos.record_dispatch($1, $2, 'failed', null, 'No mailbox connected in this workspace')", [d.state_id, d.step]);
            out.failed++;
            return;
          }
          // Follow-ups thread under the previous email of this enrolment, like a person replying to themselves.
          const prev = (await db.query<{ message_id_header: string; subject: string | null; references_headers: string[] }>(
            `select message_id_header, subject, references_headers from stratos.email_messages
              where cadence_state_id = $1 and direction = 'outbound' and message_id_header is not null
              order by sent_at desc nulls last limit 1`, [d.state_id])).rows[0];
          const subject = d.subject?.trim() || (prev?.subject ? (/^re:/i.test(prev.subject) ? prev.subject : `Re: ${prev.subject}`) : d.cadence_name);
          const body = d.body ?? "";
          const msg = (await db.query<{ id: string }>(
            `insert into stratos.email_messages (tenant_id, mailbox_id, direction, kind, lead_id, contact_id, account_id,
               cadence_state_id, cadence_step, from_address, to_addresses, subject, body_html, body_text, in_reply_to,
               references_headers, created_by)
             select $1, b.id, 'outbound', 'cadence', $3, $4, $5, $6, $7, b.from_address, array[lower($8)], $9, $10, $11, $12,
                    $13, $14
               from stratos.mailboxes b where b.id = $2
             returning id`,
            [d.tenant_id, d.mailbox_id, d.lead_id, d.contact_id, d.account_id, d.state_id, d.step, d.email, subject,
             textToHtml(body), body, prev?.message_id_header ?? null,
             prev ? [...prev.references_headers, prev.message_id_header].slice(-20) : [], d.owner_id])).rows[0];
          await db.query("select stratos.record_dispatch($1, $2, 'sent', $3)", [d.state_id, d.step, msg.id]);
          out.emails_queued++;
        });
      } catch (err) {
        out.failed++;
        console.error("[cadence] step failed", d.state_id, (err as Error).message);
        await asService((db) => db.query("select stratos.record_dispatch($1, $2, 'failed', null, $3)",
          [d.state_id, d.step, (err as Error).message.slice(0, 500)])).catch(() => {});
      }
    }
  }
  return out;
}
