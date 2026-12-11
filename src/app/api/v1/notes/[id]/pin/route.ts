import { z } from "zod";
import { ok } from "@/lib/api";
import { getNote, setNotePinned } from "@/lib/crm/repo";
import { body, id, notFound, route } from "@/lib/route";
import { requireMember } from "@/lib/tenant";

/** POST /api/v1/notes/:id/pin { "pinned": true|false }  Any writer can pin or unpin a note. */
export const POST = route<{ id: string }>(async (req, p) => {
  const noteId = id(p.id, "Note");
  const me = await requireMember({ write: true });
  const { pinned } = await body(req, z.object({ pinned: z.boolean() }));
  const note = await me.db(async (db) => { await setNotePinned(db, noteId, pinned); return getNote(db, noteId); });
  return note ? ok(note) : notFound("Note");
});
