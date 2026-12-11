// Exercises src/lib/crm/repo.ts as real workspace members against a scratch database (see db/tests/repo.sh).
import { asService, asTenantUser } from "@/lib/db";
import * as r from "@/lib/crm/repo";
import * as s from "@/lib/crm/schema";
import { storageKey } from "@/lib/vault/blob";
import { createLead } from "@/lib/leads/repo";

const T = process.env.TENANT!;
const as = <X>(u: string, fn: Parameters<typeof asTenantUser<X>>[2]) => asTenantUser(u, T, fn);
const expect = (c: unknown, m: string) => { if (!c) throw new Error("FAILED: " + m); console.log("ok -", m); };
async function refuses(p: Promise<unknown>, m: string) { try { await p; } catch { console.log("ok - refused:", m); return; } throw new Error("FAILED (not refused): " + m); }

(async () => {
  // Schema: PATCH keeps unsent keys undefined
  const pp = s.opportunityPatch.parse({ stage_id: "8c1a3f5e-1b2c-4d3e-9f00-000000000001" });
  expect(Object.keys(pp).length === 1, "opportunity patch keeps only sent keys");
  expect(s.accountPatch.parse({ owner_id: "" }).owner_id === null, "blank owner clears it");

  const accId = await as("u1", async (db) => r.createAccount(db, s.accountInput.parse({ name: "Globex", domain: "https://www.Globex.com/about" }), "u1"));
  const acc = await as("u1", (db) => r.getAccount(db, accId));
  expect(acc?.domain === "globex.com" && acc.owner_id === "u1" && acc.currency.length === 3, "account created, domain normalised, owner defaulted");
  expect(await as("u1", (db) => r.updateAccount(db, accId, s.accountPatch.parse({ industry: "Manufacturing", health_score: 72 }))), "account updated");
  expect((await as("u1", (db) => r.getAccount(db, accId)))?.owner_id === "u1", "patch left owner alone");
  expect((await as("u1", (db) => r.listAccounts(db, { q: "glob" }))).length === 1, "account search");

  const c1 = await as("u2", (db) => r.createContact(db, s.contactInput.parse({ account_id: accId, full_name: "Hank", email: "hank@globex.com", phone: "98765 43210" }), "u2"));
  const c2 = await as("u2", (db) => r.createContact(db, s.contactInput.parse({ account_id: accId, full_name: "Marge", consent_status: "granted" }), "u2"));
  let contacts = await as("u2", (db) => r.listContacts(db, { accountId: accId }));
  expect(contacts.find((c) => c.id === c1)?.is_primary && !contacts.find((c) => c.id === c2)?.is_primary, "first contact is primary");
  await as("u2", (db) => r.setPrimaryContact(db, c2));
  contacts = await as("u2", (db) => r.listContacts(db, { accountId: accId }));
  expect(contacts.find((c) => c.id === c2)?.is_primary && !contacts.find((c) => c.id === c1)?.is_primary, "primary switched");
  expect(await as("u2", (db) => r.updateContact(db, c1, s.contactPatch.parse({ job_title: "CTO" }), "u2")), "contact updated");
  await refuses(as("u3", (db) => r.createContact(db, s.contactInput.parse({ account_id: accId, full_name: "X" }), "u3")), "viewer can't add contact");

  const stages = await as("u1", r.listOpportunityStages);
  expect(stages.length === 5, "5 deal stages");
  const oppId = await as("u2", (db) => r.createOpportunity(db, s.opportunityInput.parse({ account_id: accId, name: "Big deal", amount: "100000" }), "u2"));
  let opp = await as("u2", (db) => r.getOpportunity(db, oppId));
  expect(opp?.stage_id === stages[0].id && opp.probability === 10 && opp.weighted_amount === 10000 && opp.account_name === "Globex", "deal starts in first stage at 10%");
  await as("u2", (db) => r.updateOpportunity(db, oppId, s.opportunityPatch.parse({ stage_id: stages[2].id, board_position: 3 })));
  opp = await as("u2", (db) => r.getOpportunity(db, oppId));
  expect(opp?.probability === 70 && opp.board_position === 3, "moved to Negotiation, 70%");
  await as("u2", (db) => r.updateOpportunity(db, oppId, { stage_id: stages.find((x) => x.is_won)!.id }));
  opp = await as("u2", (db) => r.getOpportunity(db, oppId));
  expect(opp?.status === "won" && opp.closed_at, "won closes it");
  expect((await as("u2", (db) => r.getAccount(db, accId)))?.lifecycle_stage === "customer", "account became a customer");
  expect((await as("u2", (db) => r.stageHistory(db, oppId))).length === 3, "3 stage moves recorded");
  const sum = await as("u2", (db) => r.getAccountSummary(db, accId));
  expect(sum?.won_revenue === 100000 && sum.contacts === 2, "summary: won revenue and contacts");
  await refuses(as("u2", async (db) => { if (!(await r.deleteOpportunity(db, oppId))) throw new Error("0 rows"); }), "rep can't delete a deal");

  // Lead conversion
  const leadId = await as("u2", (db) => createLead(db, { full_name: "Pat", email: "pat@initech.io", phone: null, company: "Initech", job_title: "VP", source: "manual", stage_id: null, contract_value: 5000, consent_status: "granted" }, "u2"));
  const conv = await as("u2", (db) => r.convertLead(db, leadId, s.convertLeadInput.parse({ opportunity_name: "Initech pilot" })));
  expect(conv.account_id && conv.contact_id && conv.opportunity_id, "lead converted");
  const iniOpp = await as("u2", (db) => r.getOpportunity(db, conv.opportunity_id!));
  expect(iniOpp?.amount === 5000 && iniOpp.name === "Initech pilot", "deal took the lead value");
  await refuses(as("u2", (db) => r.convertLead(db, leadId, s.convertLeadInput.parse({}))), "can't convert twice");
  const lead2 = await as("u2", (db) => createLead(db, { full_name: "Sam", email: "sam@initech.io", phone: null, company: null, job_title: null, source: "manual", stage_id: null, contract_value: null, consent_status: "unknown" }, "u2"));
  const conv2 = await as("u2", (db) => r.convertLead(db, lead2, s.convertLeadInput.parse({ create_opportunity: false })));
  expect(conv2.account_id === conv.account_id && conv2.opportunity_id === null, "second lead matched the same account by domain, no deal");

  // Activities
  const taskId = await as("u2", (db) => r.createActivity(db, s.activityInput.parse({ type: "task", title: "Send proposal", opportunity_id: conv.opportunity_id, due_at: "2026-12-20T10:00" })));
  let task = await as("u2", (db) => r.getActivity(db, taskId));
  expect(task?.account_id === conv.account_id && task.priority === "medium" && task.owner_id === "u2" && task.owner_name === "Ravi Rep", "task linked to account via deal, defaults");
  await as("u2", (db) => r.updateActivity(db, taskId, s.activityPatch.parse({ completed: true })));
  task = await as("u2", (db) => r.getActivity(db, taskId));
  expect(task?.completed_at && task.completed_by === "u2", "task completed");
  const doneAt = task!.completed_at;
  await as("u2", (db) => r.updateActivity(db, taskId, s.activityPatch.parse({ completed: true, title: "Send proposal v2" })));
  expect((await as("u2", (db) => r.getActivity(db, taskId)))?.completed_at === doneAt, "re-saving keeps first completion time");
  await as("u2", (db) => r.createActivity(db, s.activityInput.parse({ type: "meeting", title: "Kickoff", account_id: accId, starts_at: "2026-12-15T09:00:00Z", ends_at: "2026-12-15T10:00:00Z", attendees: [{ contact_id: c1 }, { email: "boss@globex.com" }], meeting_url: "https://meet.example.com/x" })));
  expect((await as("u1", (db) => r.listActivities(db, { accountId: accId }))).length === 1, "meeting listed");
  expect((await as("u2", (db) => r.listActivities(db, { openTasks: true, ownerId: "u2" }))).length === 0, "no open tasks left");
  expect(!s.activityInput.safeParse({ type: "meeting", title: "x", account_id: accId }).success, "meeting needs times");

  // Notes
  const noteId = await as("u2", (db) => r.createNote(db, s.noteInput.parse({ account_id: accId, body_md: "**Call** went well @Uma", mentions: ["u1", "nobody"] })));
  let note = await as("u2", (db) => r.getNote(db, noteId));
  expect(note?.author_id === "u2" && note.mentions.length === 1 && note.author_name === "Ravi Rep", "note with valid mention only");
  const notes1 = await as("u1", (db) => r.listNotifications(db, { unreadOnly: true }));
  expect(notes1.length === 1 && notes1[0].link === `/accounts/${accId}` && notes1[0].actor_name === "Ravi Rep", "mention notified Uma");
  expect((await as("u2", (db) => r.listNotifications(db))).length === 0, "Ravi sees no one else's notifications");
  expect((await as("u1", (db) => r.markNotificationsRead(db, "all"))) === 1, "marked read");
  await as("u3", async (db) => { if ((await r.markNotificationsRead(db, "all")) !== 0) throw new Error("x"); });
  await as("u1", (db) => r.setNotePinned(db, noteId, true));
  expect((await as("u1", (db) => r.listNotes(db, { accountId: accId })))[0].pinned, "pinned");
  expect(!(await as("u1", async (db) => r.updateNote(db, noteId, { body_md: "edited by admin" }))) === false, "admin can edit");
  const n2 = await as("u1", (db) => r.createNote(db, s.noteInput.parse({ account_id: accId, body_md: "Owner note" })));
  expect(!(await as("u2", (db) => r.updateNote(db, n2, { body_md: "hijack" }))), "rep can't edit someone else's note");
  note = await as("u1", (db) => r.getNote(db, noteId));
  expect(note?.edited_at, "edit stamped");

  // Documents
  const up = await as("u2", (db) => r.createDocumentUpload(db, { account_id: accId, category: "contract", title: "MSA", file_name: "Globex MSA (final).pdf", mime_type: "application/pdf", size_bytes: 1234, tags: ["legal"], contains_phi: false }));
  const doc = await as("u2", (db) => r.getDocument(db, up.document_id));
  expect(doc && storageKey(doc) === up.storage_key, "app rebuilds the same storage key: " + up.storage_key);
  expect((await as("u2", (db) => r.listDocuments(db, { accountId: accId }))).length === 0, "pending upload not listed");
  await refuses(as("u2", (db) => r.documentAccess(db, up.document_id, "view", { ipHash: null, userAgent: null })), "pending can't be opened");
  await as("u2", (db) => r.confirmDocumentUpload(db, up.document_id, { sha256: "a".repeat(64), ipHash: "h", userAgent: "ua" }));
  expect((await as("u3", (db) => r.listDocuments(db, { accountId: accId, q: "msa" }))).length === 1, "viewer finds it by search");
  const exp = new Date(Date.now() + 10 * 60 * 1000);
  const key = await as("u3", (db) => r.documentAccess(db, up.document_id, "view", { expiresAt: exp, ipHash: "h", userAgent: "ua" }));
  expect(key === up.storage_key, "viewer view returns key and logs");
  await refuses(as("u3", (db) => r.documentAccess(db, up.document_id, "view", { expiresAt: new Date(Date.now() + 20 * 60 * 1000), ipHash: null, userAgent: null })), "links over 15 minutes");
  await refuses(as("u3", (db) => r.documentAccess(db, up.document_id, "delete", { ipHash: null, userAgent: null })), "viewer can't delete");
  await refuses(as("u2", (db) => r.documentAccessLog(db, { accountId: accId }).then((l) => { if (!l.length) throw new Error("empty"); })), "rep can't read the access log");
  await as("u2", (db) => r.documentAccess(db, up.document_id, "delete", { ipHash: null, userAgent: null }));
  expect((await as("u2", (db) => r.listDocuments(db, { accountId: accId, includeDeleted: true }))).length === 0, "rep doesn't see deleted file");
  expect((await as("u1", (db) => r.listDocuments(db, { accountId: accId, includeDeleted: true })))[0]?.status === "deleted", "admin sees it in the bin");
  await as("u1", (db) => r.documentAccess(db, up.document_id, "restore", { ipHash: null, userAgent: null }));
  const log = await as("u1", (db) => r.documentAccessLog(db, { accountId: accId }));
  expect(log.map((l) => l.action).join(",") === "restore,delete,view,upload" && log[1].user_name === "Ravi Rep" && log[2].user_name === "Vee Viewer", "access log: " + log.map((l) => l.action).join(","));
  expect(await as("u2", (db) => r.updateDocument(db, up.document_id, s.documentPatch.parse({ title: "MSA 2027", tags: ["legal", "signed"] }))), "doc metadata edited");

  // Timeline, members, isolation
  const tl = await as("u1", (db) => r.accountTimeline(db, accId));
  expect(tl[0].kind === "note" && tl[0].pinned && tl.some((t) => t.kind === "meeting"), "timeline: pinned note first, meeting present");
  expect((await as("u1", r.listMembers)).map((m) => m.name).join("|") === "Ravi Rep|Uma Owner|Vee Viewer", "members with names");
  const other = await asService(async (db) => (await db.query<{ id: string }>(`insert into stratos.tenants (name, slug, industry) values ('Other','other','tech_support') returning id`)).rows[0].id);
  await asService((db) => db.query(`insert into stratos.tenant_members (tenant_id,user_id,role) values ($1,'u2','owner')`, [other]));
  const isolated = await asTenantUser("u2", other, async (db) => [await r.listAccounts(db), await r.getAccount(db, accId), await r.listDocuments(db, {}), await r.listNotes(db, { accountId: accId })] as const);
  expect(isolated[0].length === 0 && isolated[1] === null && isolated[2].length === 0 && isolated[3].length === 0, "other workspace sees nothing");
  await refuses(asTenantUser("u2", other, (db) => r.documentAccess(db, up.document_id, "view", { ipHash: null, userAgent: null })), "cross-workspace document access");
  expect(await as("u1", (db) => r.deleteAccount(db, accId)), "admin deletes account");
  console.log("\nAll CRM repo smoke checks passed");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
