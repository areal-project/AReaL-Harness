import { CreationOutbox, creationPrefix, nextDraft } from "./outbox.ts";

function assert(value: unknown): asserts value {
  if (!value) throw Error("Unexpected creation outbox state");
}

const creation = { scope: "host/principal/project", creationCommandId: "create" };
const other = { ...creation, scope: "other" };
const later = { ...creation, creationCommandId: "later" };
const second = { id: "row-2", text: "2", draftRevision: 4 };
const third = { id: "row-3", text: "3", draftRevision: 6 };

// A remount shares the original batch. Neither an unrelated scope nor a late receipt can consume it.
{
  const batch = new CreationOutbox(creation);
  assert(!batch.enqueue(other, second) && !batch.enqueue(later, second));
  assert(batch.enqueue(creation, second));
  assert(!batch.enqueue(creation, { ...second, id: "duplicate-revision" }));
  assert(batch.enqueue(creation, third));
  assert(!batch.enqueue(creation, third));
  assert(batch.rows[0].context.draftRevision === 4 && batch.rows[1].context.draftRevision === 6);
  assert(nextDraft(batch.rows)?.text === "2");
  assert(!batch.handoff(other, 9) && !batch.handoff(later, 9));
  const rows = batch.handoff(creation, 9);
  assert(rows?.length === 2 && rows[0].id === "row-2" && rows[1].id === "row-3");
  assert(rows.every(row => !("draftRevision" in row.context)));
  assert(rows.every(row => row.context.revision === 9 && row.creationCommandId === "create" && !row.requestId));
  assert(!batch.handoff(creation, 9) && !batch.enqueue(creation, second));
}

{
  const batch = new CreationOutbox(creation);
  assert(batch.enqueue(creation, second) && batch.enqueue(creation, third));
  assert(!batch.discard(other, second.id) && !batch.discard(later, second.id));
  assert(batch.discard(creation, second.id) && !batch.discard(creation, second.id));
  const rows = batch.handoff(creation, 1);
  assert(rows?.length === 1 && rows[0].id === third.id && !batch.discard(creation, third.id));
}

for (const reason of ["stop", "rejected", "cancelled"]) {
  const batch = new CreationOutbox(creation);
  batch.enqueue(creation, second);
  batch.fail(other, reason);
  assert(nextDraft(batch.rows));
  batch.fail(creation, reason);
  assert(!nextDraft(batch.rows) && batch.rows[0].reason === reason && batch.rows[0].text === "2");
  assert(!batch.enqueue(creation, third) && !batch.handoff(later, 1));
  assert(!batch.handoff(creation, 1));
}

for (const accepted of [false, true]) {
  const batch = new CreationOutbox(creation);
  batch.enqueue(creation, second);
  batch.freeze(creation);
  assert(!nextDraft(batch.rows) && !batch.enqueue(creation, third));
  assert(!batch.handoff(creation, 1) && !batch.handoff(later, 1, true));
  if (accepted) {
    assert(batch.handoff(creation, 1, true)?.[0].status === "waiting");
    assert(!batch.handoff(creation, 1, true));
  } else {
    batch.fail(creation, "rejected");
    assert(batch.rows[0].status === "failed" && !batch.handoff(creation, 1, true));
  }
}

{
  const batch = new CreationOutbox(creation);
  batch.enqueue(creation, second);
  batch.enqueue(creation, third);
  const rows = batch.handoff(creation, 1)!;
  assert(creationPrefix(rows, 1).map(row => row.text).join() === "2,3");
  assert(!creationPrefix(rows, 2).length);
  for (const status of ["unknown", "active"] as const)
    assert(!creationPrefix([{ ...rows[0], status }, rows[1]], 1).length);
  const ordinary = { ...rows[0], creationCommandId: undefined };
  assert(!creationPrefix([ordinary, ...rows], 1).length);
  assert(creationPrefix([rows[0], ordinary, rows[1]], 1).length === 1);
}
