import { ok } from "@/lib/api";
import { deleteNote, getNote, updateNote } from "@/lib/crm/repo";
import { notePatch } from "@/lib/crm/schema";
import { body, id, notFound, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

type P = { id: string };

/** PATCH /api/v1/notes/:id  Only the author or an admin can edit; anyone else gets 404. */
export const PATCH = route<P>(async (req, p) => {
  const noteId = id(p.id, "Note");
  const me = await requireMember({ write: true });
  const patch = await body(req, notePatch);
  const note = await me.db(async (db) => ((await updateNote(db, noteId, patch)) ? getNote(db, noteId) : null));
  return note ? ok(note) : notFound("Note");
});

export const DELETE = route<P>(async (_req, p) => {
  const noteId = id(p.id, "Note");
  const me = await requireMember({ write: true });
  return (await me.db((db) => deleteNote(db, noteId))) ? ok({ deleted: true }) : notFound("Note");
});
