// Carrying a fork's PR (src/item/carry.ts): a push GitHub refuses for good on the author's fork, for work a person started or
// approved, moves that work to a pull request of AutoCraft's own that keeps the author's commits, and closes the carried PR.
import assert from "node:assert/strict";
import { test } from "node:test";
import { carryEndedKey, itemId, type Facts, type ItemEvent, type ItemKey, type ItemRow, type Question } from "../src/item/contract.ts";
import { questionLine, yesText } from "../src/item/line.ts";
import type { RunEnd, Task, TaskSpec } from "../src/task/contract.ts";
import { EFFECT_BACKOFF_MS, type Effect, type EffectRow } from "../src/effects/contract.ts";
import type { Db } from "../src/db/index.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { next } from "../src/item/next.ts";
import { loadFacts, ownEdges, reviewFacts } from "../src/item/facts.ts";
import { writeCarry, type CarryDeps, type CarryGithub } from "../src/item/carry.ts";
import { ensureItemRow, loadItemRow, writeItemRow } from "../src/data/item/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { connectDb } from "./helpers/raw-db.ts";

const T0 = "2026-12-01T10:00:00.000Z";
const REPO = "app";
const HEAD = "a".repeat(40);
const key = (n: number): ItemKey => ({ repo: REPO, number: n });
const mira = { login: "mira", at: T0, via: "github" as const };
/** Mira's start or approval given at HEAD (By.head). */
const miraAt = { ...mira, head: HEAD };

function rowOf(n: number, patch: Partial<ItemRow> = {}): ItemRow {
  return {
    item: key(n), kind: "pr", state: "working", goal: null, fullReview: false, started: null, approved: null, acceptedHead: HEAD, seenHead: HEAD, weight: 5,
    parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null, triesSince: null, wait: null,
    parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 0, updatedAt: T0, ...patch,
  };
}

/** A fork PR at HEAD whose only live task is `task`, with AutoCraft writing as the GitHub App unless `o` says otherwise. */
function factsOf(row: ItemRow, task: Task | null, o: { app?: boolean; maintainerCanModify?: boolean; ownHead?: boolean } = {}): Facts {
  const live = task ? [task] : [];
  return {
    kind: "pr", item: row.item, row, now: T0, question: null, app: o.app ?? true,
    live: { pushing: task ? { task, claimed: true } : null, readOnly: [] },
    tries: {}, runner: {}, ownRunners: {}, pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: {
      state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", defaultHead: "b".repeat(40), author: "alice", authorActiveAt: null, fork: true,
      maintainerCanModify: o.maintainerCanModify ?? true, ownHead: o.ownHead ?? false,
    },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null,
    review: reviewFacts(row, HEAD, live, ownEdges([], live)),
    merge: { batch: null, place: null, mergeable: "conflicting", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  } as unknown as Facts;
}

const reply = { via: "github" as const };
/** A person's `update`, and the rework they asked after it. */
const update: Task = {
  id: 1, item: key(7), kind: "conflict", scope: null, pushes: true, instruction: null, trigger: { update: "u1", replyTo: reply }, requestedBy: mira, headAtStart: HEAD,
  state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
} as Task;
const rework: TaskSpec = { item: key(7), kind: "do", scope: "push", pushes: true, instruction: "rework it", trigger: { afterUpdate: "u1", replyTo: reply }, requestedBy: mira, headAtStart: HEAD };
const refused: RunEnd = {
  end: "outcome", outcome: "nothing-to-do",
  result: { summary: "Nothing was pushed", landing: { why: "fork-workflows", detail: "merging main brings in CI workflow changes (.github/workflows/ci.yml), which GitHub lets no app push to a fork" } },
};
const ended: ItemEvent = { item: key(7), at: T0, kind: "run-ended", taskId: 1, runId: 2 };

/** The carry writer's GitHub and event sink, recording what it did; events for another item are applied to that item's row. */
function writer(db: Db, o: { live?: string | null; changes?: string[]; open?: { number: number; head: string }[]; closeMoved?: boolean; closeFails?: boolean | string; onOpen?: () => Promise<void> } = {}) {
  const pushed: string[] = [];
  const opened: { head: string; body: string }[] = [];
  const closed: { item: ItemKey; head: string; text: string }[] = [];
  const closedOwn: { pr: ItemKey; text: string }[] = [];
  const sent: ItemEvent[] = [];
  let live = o.live === undefined ? HEAD : o.live;
  const url = (n: number) => `https://github.com/org/${REPO}/pull/${n}`;
  const github: CarryGithub = {
    liveHead: async () => live,
    authorChanges: async () => o.changes ?? ["src/ruler.ts"],
    openOn: async () => (o.open ?? []).map((p) => ({ pr: { number: p.number, url: url(p.number) }, head: p.head })),
    push: async (_db, c) => { pushed.push(c.head); },
    open: async (_db, c) => { opened.push(c); await o.onOpen?.(); return { number: 8, url: url(8) }; },
    mirror: async () => true,
    close: async (_db, item, head, text) => {
      if (o.closeMoved) return { moved: "the head moved" };
      if (o.closeFails) throw new Error(typeof o.closeFails === "string" ? o.closeFails : "GitHub refused the close (403)");
      closed.push({ item, head, text });
      return "closed";
    },
    closeOwn: async (_db, _item, pr, text) => { closedOwn.push({ pr, text }); },
  };
  const deps: CarryDeps = {
    github,
    send: async (_db, ev) => {
      sent.push(ev);
      if (ev.kind !== "carried" && ev.kind !== "carry-back") return;
      const row = await ensureItemRow(db, ev.item, "pr", T0);
      // The step's state is next()'s; a started row is working for the check constraints.
      const taken = applyIntent(row, ev, { facts: null }).row;
      assert.ok(await writeItemRow(db, { ...taken, state: taken.goal ? "working" : taken.state }, row.version));
    },
    applied: async (_db, item, k) => sent.some((e) => itemId(e.item) === itemId(item) && e.key === k),
    now: () => new Date(T0),
  };
  return { deps, pushed, opened, closed, closedOwn, sent, setLive: (head: string | null) => { live = head; } };
}

/** The outbox row of `e` on its first try, or after `tries` failed ones. */
const effectRow = (e: Effect, tries = 0): EffectRow => ({ id: 1, effect: e, state: "pending", tries, nextAt: T0, createdAt: T0, doneAt: null, error: null, result: null } as EffectRow);

/** A database with fork PR 7 at HEAD in the mirror and `row` as its item row. */
async function withPr(row: ItemRow, run: (db: Db) => Promise<void>): Promise<void> {
  const db = await connectDb(":memory:");
  try {
    const q = queryDb(db);
    await q.run(q.k.insertInto("main.items").values({
      repo: REPO, number: 7, kind: "pr", state: "OPEN", title: "Add a ruler", body: "Fixes #3", author: "alice", labels: "[]", assignees: "[]",
      head_ref: "ruler", head_oid: HEAD, head_repo: `alice/${REPO}`, base_ref: "main", maintainer_can_modify: 1,
    }));
    const base = await ensureItemRow(db, key(7), "pr", T0);
    assert.ok(await writeItemRow(db, { ...row, version: base.version }, base.version));
    await run(db);
  } finally {
    await db.close();
  }
}

/** The carry next() sends for `row`, or null when it sends none. */
function carrySend(row: ItemRow): Extract<Effect, { kind: "carry-pr" }> | null {
  const n = next(factsOf(row, null));
  return n.type === "wait" ? n.effects.find((e): e is Extract<Effect, { kind: "carry-pr" }> => e.kind === "carry-pr") ?? null : null;
}

/** PR 7 approved by a person at HEAD and carried there after its update was refused. */
function carriedRow(): ItemRow {
  const approved = rowOf(7, { goal: "merge", started: miraAt, approved: miraAt, requests: [rework] });
  const row = applyIntent(approved, ended, { facts: factsOf(approved, update), task: update, end: refused }).row;
  assert.ok(row.carry);
  return row;
}

test("a requested update a fork refuses for good carries an approved PR to one of AutoCraft's own; an unstarted PR is not carried", async () => {
  // Nobody started or approved the PR: the update's refusal is answered on it, and nothing is carried.
  const unstarted = rowOf(7, { requests: [rework] });
  const stays = applyIntent(unstarted, ended, { facts: factsOf(unstarted, update), task: update, end: refused });
  assert.equal(stays.row.carry, null, "an unstarted PR is not carried");
  assert.ok(stays.effects.some((e) => e.kind === "comment" && /not merged/.test(e.body)), "the refusal is answered on the PR");

  const approved = rowOf(7, { goal: "merge", started: miraAt, approved: miraAt, requests: [rework] });
  const carried = applyIntent(approved, ended, { facts: factsOf(approved, update), task: update, end: refused });
  assert.equal(carried.row.carry?.head, HEAD, "the approved PR is carried at the refused head");
  assert.deepEqual(carried.row.requests.map((s) => s.kind), ["conflict", "do"], "the refused update goes first, the rework after it");

  // next() sends the carry and names the wait.
  const n = next(factsOf(carried.row, null));
  assert.ok(n.type === "wait" && n.wait.kind === "github" && n.wait.detail.what === "carry");
  const send = n.effects.find((e): e is Extract<Effect, { kind: "carry-pr" }> => e.kind === "carry-pr");
  assert.ok(send && send.head === HEAD && !send.branch.includes("alice"), "one carry of the refused head, on a branch that names no person");

  // The writer opens the PR from the author's head unchanged, moves the work and closes the carried PR.
  const db = await connectDb(":memory:");
  try {
    const q = queryDb(db);
    await q.run(q.k.insertInto("main.items").values({
      repo: REPO, number: 7, kind: "pr", state: "OPEN", title: "Add a ruler", body: "Fixes #3", author: "alice", labels: "[]", assignees: "[]",
      head_ref: "ruler", head_oid: HEAD, head_repo: `alice/${REPO}`, base_ref: "main", maintainer_can_modify: 1,
    }));
    const base = await ensureItemRow(db, key(7), "pr", T0);
    assert.ok(await writeItemRow(db, { ...carried.row, version: base.version }, base.version));

    const w = writer(db);
    const out = await writeCarry(db, send, effectRow(send), w.deps);
    assert.deepEqual(out, { number: 8, url: `https://github.com/org/${REPO}/pull/8` });
    assert.deepEqual(w.pushed, [HEAD], "the new PR's branch is the author's head, so their commits are its ancestors");
    assert.equal(w.opened.length, 1);
    assert.match(w.opened[0]!.body, /^Carries #7 by @alice, whose commits it keeps\./);
    assert.match(w.opened[0]!.body, /Fixes #3/, "the carried PR's description comes along");
    assert.ok(w.closed.length === 1 && w.closed[0]!.head === HEAD && /#8/.test(w.closed[0]!.text), "the carried PR is closed at its carried head with a link to the new one");

    // The carrying PR takes the goal, the approval and the queued work.
    const taken = (await loadItemRow(db, key(8)))!;
    assert.equal(taken.goal, "merge");
    assert.equal(taken.approved?.login, "mira");
    assert.deepEqual(taken.requests.map((s) => [itemId(s.item), s.kind, s.trigger.update ?? s.trigger.afterUpdate]), [[itemId(key(8)), "conflict", "u1"], [itemId(key(8)), "do", "u1"]],
      "the update runs there first, and the rework waits for its merge");

    // On the carrying PR, whose GitHub author is AutoCraft, the author AutoCraft asks and waits for is the carried PR's.
    await db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES (?, 'op', ?, 1)").run(REPO, T0);
    await db.prepare("INSERT INTO repos (name, owner, default_branch) VALUES (?, 'org', 'main')").run(REPO);
    await q.run(q.k.insertInto("main.items").values({
      repo: REPO, number: 8, kind: "pr", state: "OPEN", title: "Add a ruler", body: "Carries #7", author: "app/autocraft", labels: "[]", assignees: "[]",
      head_ref: "autocraft/carry-7", head_oid: HEAD, head_repo: `org/${REPO}`, base_ref: "main", maintainer_can_modify: 1,
    }));
    assert.ok(await writeItemRow(db, taken, taken.version));
    const f = await loadFacts(db, key(8), T0);
    assert.ok(f?.kind === "pr");
    assert.equal(f.github.author, "alice", "ask author, author waits and the author's activity go to the carried PR's author");
  } finally {
    await db.close();
  }
});

test("no carry without a lasting refusal of a head a person accepted, on a fork PR AutoCraft did not open", () => {
  const approved = rowOf(7, { goal: "merge", started: miraAt, approved: miraAt, requests: [rework] });
  const end = (r: ItemRow, f: Facts, e: RunEnd = refused, task: Task = update) => applyIntent(r, ended, { facts: f, task, end: e });

  // A person approved at another head: the author's commits since were accepted by no person, though a `do` at the head moved
  // the head the person last wrote at.
  const before = "c".repeat(40);
  const unseen = { ...approved, started: { ...mira, head: before }, approved: { ...mira, head: before }, seenHead: HEAD };
  const other = end(unseen, factsOf(unseen, update));
  assert.equal(other.row.carry, null, "a head no person accepted is not carried");
  assert.ok(other.effects.some((e) => e.kind === "comment" && /A person must push this/.test(e.body)), "the refusal says a person must push it");
  // An approval at the head whose accepted head is another (author commits no review accepted yet) is not carried either.
  assert.equal(end({ ...approved, acceptedHead: before }, factsOf({ ...approved, acceptedHead: before }, update)).row.carry, null, "the accepted head must be the refused head");

  // A person's `merge` records the head they approved at; their later `do` at another head moves only seenHead.
  const cmd = (r: ItemRow, word: "merge" | "do", head: string) => applyIntent(r, { item: key(7), at: T0, key: `comment:${word}`, kind: "command", by: mira, head,
    commands: [word === "do" ? { word: "do", instructions: "rename it", form: "push" } : { word: "merge", fullReview: false }], text: word } as ItemEvent, { facts: factsOf(r, null) }).row;
  const merged = cmd(rowOf(7), "merge", HEAD);
  assert.equal(merged.approved?.head, HEAD, "the approval holds the head it was given at");
  const did = cmd({ ...merged, approved: { ...mira, head: before } }, "do", HEAD);
  assert.equal(did.approved?.head, before, "a do accepts no head");

  // A workflow refusal lasts only while AutoCraft writes as the GitHub App.
  assert.equal(end(approved, factsOf(approved, update, { app: false })).row.carry, null, "the legacy identity's workflow refusal is not carried");

  // A refused push on a fork that allows edits by maintainers (a rate limit, an expired token) is asked as before.
  const push: Task = { ...update, kind: "do", trigger: { replyTo: reply } } as Task;
  const deniedEnd: RunEnd = { end: "outcome", outcome: "failed", why: "Nothing was pushed", cannot: { rule: "cannot-push", detail: "GitHub refused the push (403)" } };
  const asked = end(approved, factsOf(approved, push), deniedEnd, push);
  assert.equal(asked.row.carry, null, "a fork that allows edits is not carried");
  assert.equal(asked.asks[0]?.kind, "cannot", "the refusal is asked");
  assert.ok(end(approved, factsOf(approved, push, { maintainerCanModify: false }), deniedEnd, push).row.carry, "a fork that allows no edits is carried");

  // A PR on the pipeline account's fork, or one that carries another, is never carried.
  assert.equal(end(approved, factsOf(approved, update, { ownHead: true })).row.carry, null, "AutoCraft's own fork PR is not carried");
  const carrying = { ...approved, carriedFrom: { item: key(5), author: "alice" } };
  assert.equal(end(carrying, factsOf(carrying, update)).row.carry, null, "a carrying PR is not carried again");
});

/** A ci-fix a person asked for on PR 7 at HEAD, and its end: GitHub refuses the push of the merged workflow files to the fork. */
const ciFix: Task = {
  id: 3, item: key(7), kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: { replyTo: reply }, requestedBy: mira, headAtStart: HEAD,
  state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: T0, endedAt: null,
} as Task;
const workflowsRefused: RunEnd = {
  end: "outcome", outcome: "failed", why: "Nothing was pushed",
  cannot: { rule: "fork-workflows", detail: "the merge with the default branch the session worked on brings in CI workflow changes, which GitHub lets no app push to a fork" },
};
const ciFixEnded: ItemEvent = { item: key(7), at: T0, kind: "run-ended", taskId: 3, runId: 4 };

test("a merge approved from Discord, which sends no head, carries the fork PR whose ci-fix push GitHub refuses for workflow changes", () => {
  // The approval comes from a surface that names no head the person saw: the head in the facts is the one it accepts.
  const fresh = rowOf(7, { acceptedHead: null, seenHead: null });
  const approve: ItemEvent = { item: key(7), at: T0, key: "discord:m1", kind: "command", by: { login: "mira", at: T0, via: "discord" }, commands: [{ word: "merge", fullReview: false }], text: "merge" };
  const approved = applyIntent(fresh, approve, { facts: factsOf(fresh, null) }).row;
  assert.equal(approved.acceptedHead, HEAD);

  const out = applyIntent(approved, ciFixEnded, { facts: factsOf(approved, ciFix), task: ciFix, end: workflowsRefused });
  assert.ok(!out.asks.some((a) => /A person must push this change/.test(a.text)), "nobody is asked to push it");
  assert.equal(out.row.carry?.head, HEAD, "the PR is carried at the refused head");
  assert.equal(out.row.requests[0]?.kind, "ci-fix", "the refused ci-fix runs again on the carrying PR first");
});

test("a merge from a surface that sends no head puts the head on the sender's own approval, not on an earlier approver's", () => {
  const before = "c".repeat(40);
  const row = rowOf(7, { goal: "merge", started: { ...mira, head: before }, approved: { ...mira, head: before } });
  const send = (login: string): ItemRow => applyIntent(row, { item: key(7), at: T0, key: `discord:${login}`, kind: "command", by: { login, at: T0, via: "discord" }, commands: [{ word: "merge", fullReview: false }], text: "merge" }, { facts: factsOf(row, null) }).row;
  assert.deepEqual([send("lee").approved?.login, send("lee").approved?.head], ["mira", before], "another person's merge leaves the earlier approval at the head they gave it");
  assert.deepEqual([send("mira").approved?.login, send("mira").approved?.head], ["mira", HEAD], "the approver's own merge records the head");
});

test("a yes to a refused push on a fork PR accepts the question's head and carries it; a head nobody accepted is not carried", () => {
  const before = "c".repeat(40);
  const lee = { login: "lee", at: T0, via: "discord" as const };
  // Approved at an older head; the commits since were accepted (a delta review), so HEAD is the accepted head but not the approval's.
  const row = rowOf(7, { goal: "merge", started: { ...mira, head: before }, approved: { ...mira, head: before } });
  const ended = applyIntent(row, ciFixEnded, { facts: factsOf(row, ciFix), task: ciFix, end: workflowsRefused });
  assert.equal(ended.row.carry, null, "the refusal alone carries no head the approval did not name");
  const ask = ended.asks[0];
  assert.ok(ask?.cause.kind === "cannot" && ask.cause.carry, "the question offers the carry");
  const asked = { id: 11, item: key(7), kind: ask.kind, text: ask.text, recommendation: ask.recommendation, options: [], cause: ask.cause, taskId: ciFix.id, askedAt: T0, inbox: [], state: "open" } as Question;
  assert.match(questionLine(asked), /Recommended: carry it to a pull request of AutoCraft's own/);

  const done = { ...ciFix, state: "done", outcome: "failed" } as Task;
  const answer = (r: ItemRow, f: Facts, q: Question = asked) =>
    applyIntent(r, { item: key(7), at: T0, key: "discord:yes", kind: "answer", by: lee, questionId: 11, text: "yes", commands: [{ word: "yes" }] }, { facts: { ...f, question: q, asker: done } as Facts, causeTask: done });
  const yes = (r: ItemRow, f: Facts): ItemRow => answer(r, f).row;
  const carried = yes(ended.row, factsOf(ended.row, null));
  assert.equal(carried.carry?.head, HEAD, "the yes carries the PR at the question's head");
  assert.deepEqual([carried.approved?.login, carried.approved?.head], ["lee", HEAD], "the approval names the person whose yes accepted the head, and that head");
  assert.equal(carried.requests[0]?.kind, "ci-fix", "the refused ci-fix runs again on the carrying PR");

  // A head that is not the accepted head (author commits nobody accepted) is not carried by a yes.
  const unaccepted = { ...ended.row, acceptedHead: before };
  const stays = yes(unaccepted, factsOf(unaccepted, null));
  assert.equal(stays.carry, null);
  assert.equal(stays.approved?.head, before, "the approval keeps its head");
  // Nor is a question whose head the PR has moved past.
  const moved = factsOf(ended.row, null);
  const past = answer(ended.row, { ...moved, github: { ...moved.github, head: "e".repeat(40) } } as Facts);
  assert.equal(past.row.carry, null);
  assert.equal(past.row.approved?.head, before);
  assert.match(past.line ?? "", /did not carry the pull request/, "the answer says why the offered carry did not happen");
  assert.match(answer(unaccepted, factsOf(unaccepted, null)).line ?? "", /did not carry the pull request/);

  // A question asked before the offer (no carry flag, nothing recommended) carries the same, and its yes line no longer says "nothing".
  const old = { ...asked, cause: { ...ask.cause, carry: undefined } } as Question;
  assert.equal(answer(ended.row, factsOf(ended.row, null), old).row.carry?.head, HEAD);
  assert.doesNotMatch(yesText(old), /^nothing$/);
  assert.match(yesText(asked), /carry it to a pull request/);
  assert.equal(answer(unaccepted, factsOf(unaccepted, null), old).line, "lee answered: Answered by lee.", "an old question that cannot carry says nothing more");
});

/** The ends of a ci-fix whose change could not go onto the fork's own head (CannotBlock `onHead`): it conflicts, or makes no difference. */
const onFork = "on the pull request's head aaaaaaaa, which is on the author's fork: the merge with the default branch the session worked on brings in CI workflow changes, which GitHub lets no app push to a fork";
const onHeadEnds: RunEnd[] = [
  { end: "outcome", outcome: "failed", why: "Nothing was pushed", cannot: { rule: "fork-workflows", detail: `the change does not apply cleanly ${onFork}; it conflicts in a.txt`, onHead: true } },
  { end: "outcome", outcome: "failed", why: "Nothing was pushed", cannot: { rule: "fork-workflows", detail: `the change makes no difference ${onFork}`, onHead: true } },
];
/** What a question about such an end says: no change of AutoCraft's is left, so a person brings the branch up to date and pushes. */
function saysNoChange(text: string, detail: string): void {
  assert.ok(text.includes(detail), "the question names why the change could not go onto the head");
  assert.match(text, /No AutoCraft change is waiting to be pushed/);
  assert.match(text, /merges or rebases the branch on the default branch, fixes the failure and pushes/);
  assert.doesNotMatch(text, /push this change/, "nobody is told to push a change they cannot see");
}

test("a ci-fix whose change cannot go onto the fork's own head asks a person to update the branch, not to push a change", () => {
  const before = "c".repeat(40);
  const detailOf = (e: RunEnd): string => (e.end === "outcome" && e.outcome === "failed" ? e.cannot!.detail : "");
  // Approved at an older head whose commits since nobody accepted: neither carried nor offered a carry.
  const plain = rowOf(7, { goal: "merge", started: { ...mira, head: before }, approved: { ...mira, head: before }, acceptedHead: before });
  for (const end of onHeadEnds) {
    const out = applyIntent(plain, ciFixEnded, { facts: factsOf(plain, ciFix), task: ciFix, end });
    assert.equal(out.row.carry, null);
    const ask = out.asks[0];
    assert.ok(ask?.kind === "cannot" && ask.cause.kind === "cannot" && !ask.cause.carry && ask.cause.onHead, "a plain cannot keeps the marker on its cause");
    saysNoChange(ask.text, detailOf(end));
  }
  const unmarked = applyIntent(plain, ciFixEnded, { facts: factsOf(plain, ciFix), task: ciFix, end: workflowsRefused }).asks[0];
  assert.match(unmarked?.text ?? "", /A person must push this change/, "a refused push of a change keeps its way out");

  // Approved at an older head, HEAD accepted since: the question offers the carry, and a yes carries with the marker.
  const offered = rowOf(7, { goal: "merge", started: { ...mira, head: before }, approved: { ...mira, head: before } });
  for (const end of onHeadEnds) {
    const ended = applyIntent(offered, ciFixEnded, { facts: factsOf(offered, ciFix), task: ciFix, end });
    const ask = ended.asks[0];
    assert.ok(ask?.cause.kind === "cannot" && ask.cause.carry && ask.cause.onHead, "the offer keeps the marker on its cause");
    assert.match(ask.text, /Answer yes to carry/);
    saysNoChange(ask.text, detailOf(end));
    const q = { id: 11, item: key(7), kind: ask.kind, text: ask.text, recommendation: ask.recommendation, options: [], cause: ask.cause, taskId: ciFix.id, askedAt: T0, inbox: [], state: "open" } as Question;
    const done = { ...ciFix, state: "done", outcome: "failed" } as Task;
    const f = factsOf(ended.row, null);
    const yes = applyIntent(ended.row, { item: key(7), at: T0, key: "discord:yes", kind: "answer", by: mira, questionId: 11, text: "yes", commands: [{ word: "yes" }] }, { facts: { ...f, question: q, asker: done } as Facts, causeTask: done }).row;
    assert.ok(yes.carry?.refusal.kind === "cannot" && yes.carry.refusal.onHead, "the carry the yes sends keeps the marker");
  }
});

test("a carried ci-fix whose change could not go onto the fork's own head is asked without a change to push when the carry ends", () => {
  const approved = rowOf(7, { goal: "merge", started: miraAt, approved: miraAt });
  for (const end of onHeadEnds) {
    const row: ItemRow = applyIntent(approved, ciFixEnded, { facts: factsOf(approved, ciFix), task: ciFix, end }).row;
    assert.ok(row.carry?.refusal.kind === "cannot" && row.carry.refusal.onHead, "the carry keeps the marker");
    const ev: ItemEvent = { item: key(7), at: T0, kind: "carry-ended", key: carryEndedKey(key(7), HEAD, row.carry.at), head: HEAD, since: row.carry.at, why: "refused" };
    const out = applyIntent(row, ev, { facts: factsOf(row, null) });
    const ask = out.asks[0];
    assert.ok(ask?.kind === "cannot" && ask.cause.kind === "cannot" && ask.cause.onHead, "the not-carried question keeps the marker on its cause");
    saysNoChange(ask.text, row.carry.refusal.detail);
    assert.match(ask.text, /It was not carried to a pull request of AutoCraft's own: refused/);
  }
});

test("a hold stops a carry, and a carry the writer refuses ends with the refusal answered and no wait left", async () => {
  const row = carriedRow();
  const by = { login: "mira", at: T0, via: "github" as const };
  const held = applyIntent(row, { item: key(7), at: T0, key: "comment:h1", kind: "command", by, commands: [{ word: "hold" }], text: "hold" }, { facts: factsOf(row, null) }).row;
  assert.equal(held.carry, null, "the hold clears the carry");
  assert.equal(carrySend(held), null, "a held PR sends no carry");
  assert.equal(carrySend({ ...row, parked: { kind: "hold", by: "mira", at: T0 } }), null, "nor does a parked one that still has its carry");

  // The writer of a carry sent before the hold ends it rather than opening anything.
  const send = carrySend(row)!;
  await withPr({ ...row, state: "parked", parked: { kind: "hold", by: "mira", at: T0 } }, async (db) => {
    const w = writer(db);
    const out = await writeCarry(db, send, effectRow(send), w.deps);
    assert.ok("skipped" in out && w.sent.some((e) => e.kind === "carry-ended"), "the carry ends");
    assert.equal(w.pushed.length + w.opened.length + w.closed.length, 0, "nothing is written on GitHub");
  });

  const refusals: { why: RegExp; o: Parameters<typeof writer>[1] }[] = [
    { why: /\.github\/workflows\/ci\.yml/, o: { changes: ["src/ruler.ts", ".github/workflows/ci.yml"] } },
    { why: /open pull request at another head \(#9\)/, o: { open: [{ number: 9, head: "d".repeat(40) }] } },
  ];
  for (const { why, o } of refusals) {
    await withPr(row, async (db) => {
      const w = writer(db, o);
      assert.ok("skipped" in (await writeCarry(db, send, effectRow(send), w.deps)));
      assert.equal(w.pushed.length + w.opened.length + w.closed.length, 0, "nothing is pushed, opened or closed");
      const ev = w.sent.find((e): e is Extract<ItemEvent, { kind: "carry-ended" }> => e.kind === "carry-ended");
      assert.ok(ev && why.test(ev.why), `the carry ends: ${ev?.why}`);
      // The carried PR answers the refused update as without a carry, and waits on nothing.
      const after = applyIntent(row, ev, { facts: factsOf(row, null) });
      assert.equal(after.row.carry?.off, ev.why, "the carry stays ended at its head");
      assert.deepEqual(after.row.requests, [], "the update put back for the carrying PR and the work after it are gone");
      assert.ok(after.effects.some((e) => e.kind === "comment" && /A person must push this/.test(e.body) && /not carried/.test(e.body)), "the refusal is answered with why it was not carried");
      const n2 = next(factsOf(after.row, null));
      assert.ok(!(n2.type === "wait" && n2.wait.kind === "github" && n2.wait.detail.what === "carry") && carrySend(after.row) === null, "no carry wait is left");
      assert.equal(applyIntent(after.row, ended, { facts: factsOf(after.row, update), task: update, end: refused }).row.carry?.off, ev.why, "the same head is not carried again");
    });
  }

  // The head moves before the carried PR is closed: it stays open, and the push's own event ends the carry.
  await withPr(row, async (db) => {
    const w = writer(db, { closeMoved: true });
    const out = await writeCarry(db, send, effectRow(send), w.deps);
    assert.ok("skipped" in out && w.closed.length === 0, "the carried PR is not closed");
    assert.ok(!w.sent.some((e) => e.kind === "carry-ended"));
    const moved = applyIntent(row, { item: key(7), at: T0, kind: "head-moved", head: "e".repeat(40), own: false, pusher: "alice" }, { facts: factsOf(row, null) });
    assert.equal(moved.row.carry, null);
  });
});

test("a carry of a head carried before has its own keys, and the end of the earlier carry leaves it", () => {
  const first = carriedRow();
  const firstSend = carrySend(first)!;
  // The first carry ended at HEAD; a hold and resume cleared it, and the update is refused there again later.
  const T1 = "2026-12-01T11:00:00.000Z";
  const cleared = { ...first, carry: null, requests: [rework] };
  const again = applyIntent(cleared, { ...ended, at: T1 }, { facts: factsOf(cleared, update), task: update, end: refused }).row;
  assert.equal(again.carry?.at, T1);
  const secondSend = carrySend(again)!;
  assert.notEqual(secondSend.key, firstSend.key, "the outbox sends the second carry, not the first one's done row");
  const endOf = (since: string): ItemEvent => ({ item: key(7), at: T1, kind: "carry-ended", key: carryEndedKey(key(7), HEAD, since), head: HEAD, since, why: "refused" });
  assert.notEqual(endOf(T0).key, endOf(T1).key, "each carry ends under its own event key");
  assert.equal(applyIntent(again, endOf(T0), { facts: factsOf(again, null) }).row.carry?.off, undefined, "the earlier carry's end leaves the later carry going");
  assert.equal(applyIntent(again, endOf(T1), { facts: factsOf(again, null) }).row.carry?.off, "refused", "its own end ends it");
});

test("a carrying PR that holds the work while the carried PR stays open is closed, and the work goes on in the carried PR", async () => {
  const row = carriedRow();
  const send = carrySend(row)!;
  // The author pushes after the carrying PR took the work: the carried PR is not closed, the carrying PR is.
  await withPr(row, async (db) => {
    const w = writer(db, { closeMoved: true, onOpen: async () => w.setLive("e".repeat(40)) });
    const out = await writeCarry(db, send, effectRow(send), w.deps);
    assert.ok("skipped" in out && w.closed.length === 0, "the carried PR stays open");
    assert.ok(w.sent.some((e) => e.kind === "carried"), "the carrying PR had taken the work");
    assert.deepEqual(w.closedOwn.map((c) => [c.pr.number, c.text]), [[8, "The author pushed again; the work goes on in #7."]]);
    const back = w.sent.find((e): e is Extract<ItemEvent, { kind: "carry-back" }> => e.kind === "carry-back");
    assert.ok(back && itemId(back.item) === itemId(key(7)));
    // The carried PR kept its own work through the carry: the moved work does not come back as a second copy.
    const kept = (await loadItemRow(db, key(7)))!;
    assert.equal(kept.approved?.login, "mira");
    assert.deepEqual(kept.requests.map((s) => s.kind), row.requests.map((s) => s.kind), "its requests are its own, not doubled");
    // A carried PR a person released, which holds the carry no more, gets nothing back.
    const released = applyIntent(rowOf(7, { state: "idle" }), back, { facts: null }).row;
    assert.equal(released.goal, null);
    assert.equal(released.approved, null);
    assert.deepEqual(released.requests, []);
  });

  // The close of the carried PR fails on the last try: the carrying PR closes too, and the outbox ends the carry.
  await withPr(row, async (db) => {
    const w = writer(db, { closeFails: true });
    await assert.rejects(writeCarry(db, send, effectRow(send, EFFECT_BACKOFF_MS.length), w.deps), /refused the close/);
    assert.equal(w.closedOwn.length, 1);
    assert.match(w.closedOwn[0]!.text, /^The work goes on in #7: the carry failed/);
  });
  // A rate limit on the last try counts no try, so the carrying PR stays open for the retry and is not closed as a failed carry.
  await withPr(row, async (db) => {
    const w = writer(db, { closeFails: "rate limit reserve: 120 points left, reserve 1000" });
    await assert.rejects(writeCarry(db, send, effectRow(send, EFFECT_BACKOFF_MS.length), w.deps), /rate limit reserve/);
    assert.equal(w.closedOwn.length, 0);
  });
  // An earlier try's failure is retried with the carrying PR left as it is.
  await withPr(row, async (db) => {
    const w = writer(db, { closeFails: true });
    await assert.rejects(writeCarry(db, send, effectRow(send), w.deps));
    assert.equal(w.closedOwn.length, 0);
  });
});

test("a hold while the carrying PR is opened, or a carry gone before a retry, closes the carrying PR that never took the work", async () => {
  const row = carriedRow();
  const send = carrySend(row)!;
  await withPr(row, async (db) => {
    const w = writer(db, {
      onOpen: async () => {
        const now = (await loadItemRow(db, key(7)))!;
        assert.ok(await writeItemRow(db, { ...now, state: "parked", parked: { kind: "hold", by: "mira", at: T0 }, carry: null, requests: [] }, now.version));
      },
    });
    const out = await writeCarry(db, send, effectRow(send), w.deps);
    assert.ok("skipped" in out);
    assert.ok(!w.sent.some((e) => e.kind === "carried"), "the held PR's work is not moved");
    assert.deepEqual(w.closedOwn.map((c) => [c.pr.number, c.text]), [[8, "AutoCraft did not carry #7: it is on hold."]]);
    assert.equal(w.closed.length, 0, "the carried PR stays open");
  });

  // A retry after the carry ended (released) finds the carrying PR an earlier try opened, which never took the work, and closes it.
  const released = { ...row, goal: null, started: null, approved: null, carry: null, requests: [], state: "idle" as const };
  await withPr(released, async (db) => {
    const w = writer(db, { open: [{ number: 8, head: HEAD }] });
    assert.ok("skipped" in (await writeCarry(db, send, effectRow(send, 1), w.deps)));
    assert.deepEqual(w.closedOwn.map((c) => c.pr.number), [8]);
    assert.match(w.closedOwn[0]!.text, /^AutoCraft did not carry #7: /);
    // The first try reads nothing on GitHub: no earlier try can have opened one.
    const first = writer(db, { open: [{ number: 8, head: HEAD }] });
    await writeCarry(db, send, effectRow(send), first.deps);
    assert.equal(first.closedOwn.length, 0);
  });
});

/** A person's command on PR 7's row in the database. */
async function personSays(db: Db, command: Extract<ItemEvent, { kind: "command" }>["commands"][number]): Promise<void> {
  const now = (await loadItemRow(db, key(7)))!;
  const said = applyIntent(now, { item: key(7), at: T0, key: `comment:${command.word}`, kind: "command", by: mira, commands: [command], text: command.word }, { facts: factsOf(now, null) }).row;
  assert.ok(await writeItemRow(db, { ...said, state: said.goal ? "working" : "idle" }, now.version));
}

test("a retry finds the carrying PR that took this carry at whatever head AutoCraft pushed since, and gives back only a carry the carried PR still holds", async () => {
  const row = carriedRow();
  const send = carrySend(row)!;
  const pushed = "f".repeat(40);
  /** The first try moves the work to PR 8 and fails to close PR 7; AutoCraft then pushes to PR 8. */
  const firstTry = async (db: Db, o: Parameters<typeof writer>[1] = {}) => {
    const opts: NonNullable<Parameters<typeof writer>[1]> = { ...o, closeFails: true };
    const w = writer(db, opts);
    await assert.rejects(writeCarry(db, send, effectRow(send), w.deps));
    assert.ok(w.sent.some((e) => e.kind === "carried"), "PR 8 took the work");
    opts.closeFails = false;
    opts.open = [{ number: 8, head: pushed }];
    return w;
  };

  // The carry goes on: the retry adopts PR 8 at its new head and closes the carried PR, rather than ending with both open.
  await withPr(row, async (db) => {
    const w = await firstTry(db);
    const out = await writeCarry(db, send, effectRow(send, 1), w.deps);
    assert.equal("number" in out && out.number, 8);
    assert.equal(w.closed.length, 1, "the carried PR is closed");
    assert.ok(!w.sent.some((e) => e.kind === "carry-ended"));
  });

  // A person releases PR 7 before the retry: PR 8 is closed at its new head, and the released work is not given back.
  await withPr(row, async (db) => {
    const w = await firstTry(db);
    await personSays(db, { word: "release" });
    assert.ok("skipped" in (await writeCarry(db, send, effectRow(send, 1), w.deps)));
    assert.deepEqual(w.closedOwn.map((c) => c.pr.number), [8]);
    assert.match(w.closedOwn[0]!.text, /^AutoCraft stopped carrying #7: /);
    assert.ok(!w.sent.some((e) => e.kind === "carry-back"), "nothing is given back");
    const after = (await loadItemRow(db, key(7)))!;
    assert.equal(after.goal, null, "the release stands");
  });

  // A person closes PR 7 before the retry: PR 8 does not go on alone with the approval.
  await withPr(row, async (db) => {
    const w = await firstTry(db);
    await personSays(db, { word: "close" });
    w.setLive(null);
    assert.ok("skipped" in (await writeCarry(db, send, effectRow(send, 1), w.deps)));
    assert.deepEqual(w.closedOwn.map((c) => [c.pr.number, c.text]), [[8, "#7 was closed, and the work it carried here stops with it."]]);
    assert.ok(!w.sent.some((e) => e.kind === "carry-back"));
  });
});
