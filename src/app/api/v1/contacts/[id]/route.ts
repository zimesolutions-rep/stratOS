import { ok } from "@/lib/api";
import { getContact, listActivities, listNotes, updateContact } from "@/lib/crm/repo";
import { contactPatch } from "@/lib/crm/schema";
import { body, id, notFound, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

type P = { id: string };

export const GET = route<P>(async (_req, p) => {
  const contactId = id(p.id, "Contact");
  const me = await requireMember();
  const data = await me.db(async (db) => {
    const contact = await getContact(db, contactId);
    return contact && { contact, activities: await listActivities(db, { contactId }), notes: await listNotes(db, { contactId }) };
  });
  return data ? ok(data) : notFound("Contact");
});

/**
 * PATCH /api/v1/contacts/:id  Details, account, owner and consent. Setting consent_status to "erasure_requested"
 * stops all messages and queues the contact for permanent deletion; after that the contact can't be edited.
 */
export const PATCH = route<P>(async (req, p) => {
  const contactId = id(p.id, "Contact");
  const me = await requireMember({ write: true });
  const patch = await body(req, contactPatch);
  const contact = await me.db(async (db) => ((await updateContact(db, contactId, patch, me.userId)) ? getContact(db, contactId) : null));
  return contact ? ok(contact) : notFound("Contact");
});
