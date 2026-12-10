// The implementation PR starts with its issue's intent (design 2.8): `implement and merge` gives it goal merge with a full
// review approved by the same person, `implement` gives it goal review; once, and never over intent a person gave the PR.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db } from "../src/db/index.ts";
import type { By, Facts, ItemKey, ItemRow } from "../src/item/contract.ts";
import { ensureItemRow, eventLines, loadItemRow, writeItemRow } from "../src/data/item/index.ts";
import { handLate, handOver, prText } from "../src/task/kinds/implement.ts";
import { reviewFacts } from "../src/item/facts.ts";
import { applyIntent, type ReduceDeps } from "../src/item/reduce.ts";
import type { RunEnd, Task } from "../src/task/contract.ts";
import { connectDb } from "./helpers/raw-db.ts";

const T0 = "2026-11-29T10:00:00.000Z";
const T1 = "2026-11-29T11:00:00.000Z";
const REPO = "app";
const ISSUE: ItemKey = { repo: REPO, number: 5 };
const PR: ItemKey = { repo: REPO, number: 9 };
const mira: By = { login: "mira", at: T0, via: "github" };
const ola: By = { login: "ola", at: "2026-11-29T10:30:00.000Z", via: "discord" };

// The PR's facts as far as the reducer reads them for a command, and a next() that leaves a started PR waiting for a runner.
const reduce: Partial<ReduceDeps> = {
  loadFacts: async (db, item) => {
    const row = await loadItemRow(db, item);
    return row && ({ kind: "pr", item, row, github: { head: "c".repeat(40), author: "autocraft" }, question: null, live: { pushing: null, readOnly: [] }, redMain: null, review: reviewFacts(row, "c".repeat(40), [], []), merge: { inFlight: null } } as unknown as Facts);
  },
  next: (f) => (f.row.goal === null
    ? { type: "done", state: "idle", why: "no goal" }
    : { type: "wait", wait: { kind: "runner", ref: "login:ola", since: T1, detail: { task: "review" } }, effects: [], why: "a review waits for a runner" }),
};

async function world(issue: Partial<ItemRow>): Promise<Db> {
  const db = await connectDb(":memory:");
  await db.run(db.k.insertInto("items").values([
    { repo: REPO, number: ISSUE.number, kind: "issue", state: "OPEN", title: "Export to PNG", author: "rae", created_at: T0, updated_at: T0 },
    { repo: REPO, number: PR.number, kind: "pr", state: "OPEN", title: "Add PNG export", author: "autocraft", created_at: T1, updated_at: T1, head_oid: "c".repeat(40) },
  ]));
  const row = await ensureItemRow(db, ISSUE, "issue", T0);
  assert.ok(await writeItemRow(db, { ...row, state: "working", ...issue }, row.version));
  return db;
}

test("an approved issue's PR gets goal merge with a full review, approved by the issue's approver, once", async () => {
  const db = await world({ goal: "merge", started: mira, approved: ola, weight: 8 });
  try {
    await handOver(db, ISSUE, PR.number, T1, { reduce });
    const pr = await loadItemRow(db, PR);
    assert.equal(pr?.goal, "merge");
    assert.equal(pr?.fullReview, true);
    assert.equal(pr?.approved?.login, ola.login);
    assert.equal(pr?.weight, 8);
    const lines = (await eventLines(db, PR)).length;
    await handOver(db, ISSUE, PR.number, T1, { reduce });
    assert.equal((await eventLines(db, PR)).length, lines, "the second hand-over changes nothing");
  } finally {
    await db.close();
  }
});

test("an issue started with implement gives its PR goal review, started by the same person and not approved", async () => {
  const db = await world({ goal: "implement", started: mira, approved: null });
  try {
    await handOver(db, ISSUE, PR.number, T1, { reduce });
    const pr = await loadItemRow(db, PR);
    assert.equal(pr?.goal, "review");
    assert.equal(pr?.started?.login, mira.login);
    assert.equal(pr?.approved, null);
  } finally {
    await db.close();
  }
});

test("a PR a person already started keeps its own intent", async () => {
  const db = await world({ goal: "merge", started: mira, approved: mira });
  try {
    const own = await ensureItemRow(db, PR, "pr", T1);
    const wait = { kind: "runner" as const, ref: "login:ola" as const, since: T1, detail: { task: "review" as const } };
    assert.ok(await writeItemRow(db, { ...own, state: "waiting", wait, goal: "review", started: ola }, own.version));
    await handOver(db, ISSUE, PR.number, T1, { reduce });
    const pr = await loadItemRow(db, PR);
    assert.equal(pr?.goal, "review");
    assert.equal(pr?.approved, null);
  } finally {
    await db.close();
  }
});

test("instructions that came while the implementation ran go to its PR as planned parts, once; the parts it was given do not", async () => {
  const given = { n: 1, title: "Export at 2x scale", source: "person" as const, blocking: false, state: "planned" as const };
  const late = { n: 2, title: "Keep the alpha channel", source: "person" as const, blocking: false, state: "planned" as const };
  const planned = (row: ItemRow | null) => (row?.parts ?? []).filter((p) => p.state === "planned" && p.source === "person").map((p) => p.title);
  const db = await world({ goal: "merge", started: mira, approved: ola, parts: [given, late] });
  try {
    assert.deepEqual(await handOver(db, ISSUE, PR.number, T1, { reduce, given: [1] }), [2]);
    const pr = await loadItemRow(db, PR);
    assert.equal(pr?.goal, "merge", "the PR still takes the issue's intent in the same event");
    assert.deepEqual(planned(pr), [late.title]);
    const lines = (await eventLines(db, PR)).length;
    await handOver(db, ISSUE, PR.number, T1, { reduce, given: [1] });
    assert.equal((await eventLines(db, PR)).length, lines, "the second hand-over changes nothing");
    assert.deepEqual(planned(await loadItemRow(db, PR)), [late.title]);
  } finally {
    await db.close();
  }
  const unknown = await world({ goal: "merge", started: mira, approved: ola, parts: [given, late] });
  try {
    assert.deepEqual(await handOver(unknown, ISSUE, PR.number, T1, { reduce }), [], "a run that did not record what it was given hands nothing");
    assert.deepEqual(planned(await loadItemRow(unknown, PR)), []);
  } finally {
    await unknown.close();
  }
  const kept = await world({ goal: "merge", started: mira, approved: mira, parts: [given, late] });
  try {
    const own = await ensureItemRow(kept, PR, "pr", T1);
    const wait = { kind: "runner" as const, ref: "login:ola" as const, since: T1, detail: { task: "review" as const } };
    assert.ok(await writeItemRow(kept, { ...own, state: "waiting", wait, goal: "review", started: ola }, own.version));
    assert.deepEqual(await handOver(kept, ISSUE, PR.number, T1, { reduce, given: [1] }), [2]);
    const pr = await loadItemRow(kept, PR);
    assert.deepEqual([pr?.goal, pr?.approved], ["review", null], "a PR a person started keeps its own intent");
    assert.deepEqual(planned(pr), [late.title], "and still gets the instructions");
  } finally {
    await kept.close();
  }
});

test("the run's end hands the PR the instructions that came after the push's hand-over, and only those", async () => {
  const part = (n: number, title: string) => ({ n, title, source: "person" as const, blocking: false, state: "planned" as const });
  const planned = (row: ItemRow | null) => (row?.parts ?? []).filter((p) => p.state === "planned" && p.source === "person").map((p) => p.title);
  const db = await world({ goal: "merge", started: mira, approved: ola, parts: [part(1, "Export at 2x scale"), part(2, "Keep the alpha channel")] });
  try {
    const handed = await handOver(db, ISSUE, PR.number, T1, { reduce, given: [1] });
    const issue = await loadItemRow(db, ISSUE);
    assert.ok(issue && await writeItemRow(db, { ...issue, parts: [...issue.parts, part(3, "Name the file after the layer")] }, issue.version));
    const end: RunEnd = { end: "outcome", outcome: "pushed", pushedHead: "abc0001", result: { summary: "Add PNG export", openedPr: PR.number, fixedParts: [1], handedParts: handed } };
    const ended = await handLate(db, ISSUE, end, T1, { reduce });
    assert.ok(ended.end === "outcome" && ended.outcome === "pushed");
    assert.deepEqual(ended.result.handedParts, [2, 3]);
    assert.deepEqual(planned(await loadItemRow(db, PR)), ["Keep the alpha channel", "Name the file after the layer"]);
    const lines = (await eventLines(db, PR)).length;
    assert.equal(await handLate(db, ISSUE, ended, T1, { reduce }), ended, "nothing came since: the end is as it was");
    assert.equal((await eventLines(db, PR)).length, lines);
    const unknown: RunEnd = { end: "outcome", outcome: "pushed", pushedHead: "abc0001", result: { summary: "Add PNG export", openedPr: PR.number } };
    assert.equal(await handLate(db, ISSUE, unknown, T1, { reduce }), unknown, "a run that did not record what it was given hands nothing");
  } finally {
    await db.close();
  }
});

test("the run's end hands the PR a new instruction even when a part the push handed was dropped since", async () => {
  const part = (n: number, title: string) => ({ n, title, source: "person" as const, blocking: false, state: "planned" as const });
  const planned = (row: ItemRow | null) => (row?.parts ?? []).filter((p) => p.state === "planned" && p.source === "person").map((p) => p.title);
  const db = await world({ goal: "merge", started: mira, approved: ola, parts: [part(1, "Export at 2x scale"), part(2, "Keep the alpha channel")] });
  try {
    const handed = await handOver(db, ISSUE, PR.number, T1, { reduce, given: [1] });
    assert.deepEqual(handed, [2]);
    const issue = await loadItemRow(db, ISSUE);
    assert.ok(issue);
    const parts = [...issue.parts.map((p) => (p.n === 2 ? { ...p, state: "dropped" as const } : p)), part(3, "Name the file after the layer")];
    assert.ok(await writeItemRow(db, { ...issue, parts }, issue.version));
    const end: RunEnd = { end: "outcome", outcome: "pushed", pushedHead: "abc0001", result: { summary: "Add PNG export", openedPr: PR.number, fixedParts: [1], handedParts: handed } };
    const ended = await handLate(db, ISSUE, end, T1, { reduce });
    assert.ok(ended.end === "outcome" && ended.outcome === "pushed");
    assert.deepEqual(ended.result.handedParts, [3], "the end names the part the PR now plans, not the dropped one");
    assert.ok(planned(await loadItemRow(db, PR)).includes("Name the file after the layer"));

    // The run's end marks the issue's parts.
    const task: Task = {
      id: 77, item: ISSUE, kind: "implement", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "fff0000",
      state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
    };
    const row = await loadItemRow(db, ISSUE);
    assert.ok(row);
    const after = applyIntent(row, { item: ISSUE, at: T1, kind: "run-ended", taskId: task.id, runId: 1 }, { facts: null, task, end: ended }).row;
    assert.equal(after.parts.find((p) => p.n === 3)?.handedTo, PR.number, "the issue shows the new part as handed to the PR");
    assert.equal(after.parts.find((p) => p.n === 2)?.handedTo, undefined, "the dropped part is not marked handed");
  } finally {
    await db.close();
  }
});

test("the PR of a data-loss follow-up names the class in its title and links the merged PR; any other PR reads as before", () => {
  const message = "Keep unsaved drafts on quit\n\nAsk before quitting.";
  const plain = prText({ number: 12, title: "Quit drops drafts" }, message);
  const found = prText({ number: 12, title: "Quit drops drafts" }, message, { merged: 7, class: "data-loss" });
  assert.ok(found.title.startsWith("Data loss:") && found.title.includes(plain.title), "the title gains the class");
  assert.ok(found.body.includes("Fixes #12."));
  assert.ok(found.body.split("\n").some((l) => /data loss/i.test(l) && l.includes("#7")), "a body line names the class and the merged PR");
  assert.ok(!/data loss|#7/i.test(plain.title + plain.body), "without a finding the text names neither");
  assert.equal(prText({ number: 12, title: "x" }, "Data loss: keep drafts", { merged: 7, class: "data-loss" }).title, "Data loss: keep drafts", "a title that has the class keeps it once");
});
