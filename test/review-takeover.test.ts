// The review takeover (src/task/takeover.ts): a writer's changes-requested review nobody acted on is made by AutoCraft. Its run
// reads the review, makes the changes through the gate with them as the push check's scope, proves each with places checked at
// the head, and the reducer dismisses the review at the pushed head with a message that mentions the reviewer, keeping the merge
// approval; the dismissal goes out through the audited write. A scope objection changes nothing and asks the maintainers, and so
// does a point left unproven. When next() starts a takeover, and how author activity moves it, is in test/item-next.test.ts.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadOwners } from "../src/owners.ts";
import { ensureItemRow, loadItemRow, writeItemRow } from "../src/data/item/index.ts";
import type { ItemRow } from "../src/item/contract.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { TAKEOVER_TRIGGER } from "../src/item/next.ts";
import type { Effect, EffectRow } from "../src/effects/contract.ts";
import { coreWriters } from "../src/effects/writers.ts";
import { ghDismissReview } from "../src/github/write.ts";
import type { Guarded, Live, LiveRead } from "../src/github/guard.ts";
import type { Querier } from "../src/mirror.ts";
import { NO_ROOM, type GateInput, type GateResult, type RunEnd, type SessionReport, type Task, type TaskRun } from "../src/task/contract.ts";
import { gateDeps } from "../src/task/gate.ts";
import { doKind } from "../src/task/kinds/do.ts";
import type { SessionDeps } from "../src/task/session.ts";
import { takeoverDeps, takeoverRun, treeAt, type TakeoverDeps } from "../src/task/takeover.ts";
import { pathsIn, PROOF_DIFF_CAP, PROOF_FILES_MAX, takeoverProofValue, takeoverRan, type TakeoverProofInput } from "../src/task/takeover-text.ts";
import { exec, Git, type Exec } from "../src/github/git.ts";
import { InfraError } from "../src/effects/infra.ts";
import { CancelledError, StoppedError } from "../src/agents/call.ts";
import { insertTask } from "../src/data/task/index.ts";
import type { ReviewText } from "../src/merge/changes-requested.ts";
import { testDatabase } from "./test-db.ts";

const item = { repo: "demo", number: 7 };
const HEAD = "1".repeat(40), PUSHED = "3".repeat(40), REVIEWED = "2".repeat(40);
const AT = "2026-11-20T09:00:00.000Z";
const MIRA = { login: "mira", at: "2026-11-19T09:00:00.000Z", via: "github" as const };
const DANA = { id: "PRR_dana", login: "dana", at: AT };
const POINTS = ["In src/table.rs, return None from row() for an empty table.", "Add a test of row() on an empty table."];

const task = (o: Partial<Task> = {}): Task => ({
  id: 31, item, kind: "do", scope: "push", pushes: true, instruction: "Make the changes dana requested in their standing review.",
  trigger: { ...TAKEOVER_TRIGGER, takeover: { reviews: [DANA], clock: AT } }, requestedBy: null,
  headAtStart: HEAD, state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null,
  createdAt: AT, endedAt: null, ...o,
});
const run: TaskRun = {
  id: 5, taskId: 31, try: 1, runner: { login: "mira", helper: null }, callId: null, workspaceId: null, claimedAt: AT,
  endedAt: null, end: null, gate: [], turns: 0, cost: 0, transcript: null,
};

/** dana's review as GitHub returns it live: still requesting changes, with one unresolved thread. */
const reviewText = (state = "CHANGES_REQUESTED"): ReviewText => ({
  id: DANA.id, login: "dana", state, body: "The guard returns the wrong row, and the new branch has no test.", commit: REVIEWED, at: AT,
  threads: [{ path: "src/table.rs", line: 88, outdated: false, comments: [{ author: "dana", body: "Return None here." }] }],
});

/** The world of one takeover: the readings, the tree at the head, and a session whose push the gate passes. */
function world(o: {
  verdicts?: { proven: boolean; evidence: { path: string; line: number }[] }[]; objection?: string; state?: string; proof?: Error | null; unnamed?: boolean;
  reply?: SessionReport; tree?: TakeoverDeps["tree"]; diff?: string; reviewed?: string;
} = {}) {
  const gates: GateInput[] = [], turns: string[] = [], proofs: TakeoverProofInput[] = [], trees: (string | null)[] = [];
  let classified = 0;
  const replies: SessionReport[] = [o.reply ?? { outcome: "pushed", summary: "Made both changes" }];
  const session: SessionDeps = {
    async turn(r) { turns.push(r.prompt); return { callId: String(turns.length), report: replies.shift()!, cost: 0 }; },
    taskState: async () => "running",
    workspace: {
      workspaceFor: async (_db, s, seed) => ({ id: String(s.id), repo: s.item.repo, head: seed.ref! }),
      placeInputs: async () => {},
      readChange: async () => ({ commit: PUSHED, diff: [{ path: "src/table.rs", status: "modified", patch: "diff --git a/src/table.rs b/src/table.rs\n" }] }),
      releaseWorkspace: async () => {},
    },
    async gate(_db, input): Promise<GateResult> { gates.push(input); return { pass: true, head: PUSHED, steps: [] }; },
    recordGate: async () => {},
    inputs: {
      item: async () => ({ title: "Guard empty rows", body: "Opening an empty sheet panics.", comments: [] }),
      parts: async () => [], question: async () => null, prDiff: async () => ({ ok: true, text: "diff\n" }), ciLogs: async () => [], ownerStatements: async () => [],
    },
  };
  const d: TakeoverDeps = {
    read: async () => [{ ...reviewText(o.state), ...(o.reviewed && { commit: o.reviewed }), ...(o.unnamed && { commit: null }) }],
    async classify(_db, _task, input) {
      classified++;
      assert.match(input.reviews[0]!.threads[0]!.comments[0]!.body, /Return None/, "the reading sees the reviewer's unresolved thread");
      return o.objection ? { kind: "objection", why: o.objection } : { kind: "changes", points: POINTS };
    },
    async prove(_db, _task, input) {
      proofs.push(input);
      if (o.proof === null) return null;
      if (o.proof) throw o.proof;
      return (o.verdicts ?? POINTS.map((_, i) => ({ proven: true, evidence: [{ path: i === 0 ? "src/table.rs" : "tests/table.rs", line: 12 }] }))).map((v) => ({ text: "", ...v }));
    },
    tree: o.tree ?? (async (_db, _task, from, head) => {
      trees.push(from);
      const lines = async (path: string) => (path === "src/table.rs" ? 120 : path === "tests/table.rs" ? 40 : null);
      return { diff: o.diff ?? `diff from ${from} to ${head}`, lines, text: async (path) => ((await lines(path)) === null ? null : `// ${path} at ${head}\n`) };
    }),
    session: takeoverDeps.session,
  };
  return { d, session, gates, turns, proofs, trees, classified: () => classified };
}

/** The row of an item a maintainer started and approved for merge. */
const approvedRow = (): ItemRow => ({
  item, kind: "pr", state: "working", goal: "merge", fullReview: false, started: MIRA, approved: MIRA,
  acceptedHead: HEAD, seenHead: null, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
  mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: AT,
});
const ended = (t: Task, end: RunEnd) => applyIntent(approvedRow(), { item, at: AT, kind: "run-ended", taskId: t.id, runId: run.id }, { facts: null, task: t, end });

test("a stale review is made, proven and dismissed at the pushed head, with the reviewer mentioned and the merge approval kept", async () => {
  loadOwners(() => ({ rows: [{ name: "demo", owner: "acme" }], home: "acme" }));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES ('demo', 'op', ?, 1)").run(AT);
  await db.prepare("INSERT INTO repos (name, owner, default_branch) VALUES ('demo', 'acme', 'main')").run();
  await db.prepare("INSERT INTO items (repo, number, kind, state, head_oid, author, title) VALUES ('demo', 7, 'pr', 'OPEN', ?, 'lee', 'Guard empty rows')").run(PUSHED);
  await db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();

  const w = world();
  const end = await takeoverRun(db, task(), run, doKind, { session: w.session, gate: gateDeps }, w.d);
  assert.ok(end.end === "outcome" && end.outcome === "pushed" && end.pushedHead === PUSHED);
  // The requested changes are the session's instructions and the push check's scope.
  assert.ok(w.gates.length === 1 && POINTS.every((p) => w.gates[0]!.scopeSentence.includes(p)), "the push check judges the change against the requested points");
  assert.ok(w.turns[0]!.includes(POINTS[0]!) && w.turns[0]!.includes("dana"), "the session is told the reviewer's points");
  assert.deepEqual(w.proofs.map((p) => p.head), [PUSHED], "the proof reads the pushed head");
  assert.ok(w.proofs[0]!.diff.includes(REVIEWED), "from the commit the review was made at");
  const tk = end.result.takeover!;
  assert.ok(tk.points.length === POINTS.length && tk.points.every((p) => p.proven));

  const it = ended(task(), end);
  assert.deepEqual(it.row.approved, MIRA, "the merge approval is kept");
  assert.equal(it.asks.length, 0);
  const dismiss = it.effects.filter((e): e is Extract<Effect, { kind: "dismiss-review" }> => e.kind === "dismiss-review");
  assert.equal(dismiss.length, 1);
  const e = dismiss[0]!;
  assert.equal(e.head, PUSHED);
  assert.equal(e.reviewId, DANA.id);
  assert.ok(e.body.includes("@dana") && e.body.includes(PUSHED), "the message mentions the reviewer and names the commit");
  assert.ok(POINTS.every((p) => e.body.includes(p)) && e.body.includes("src/table.rs:12") && e.body.includes("tests/table.rs:12"), "each point with where it was made");
  assert.ok(!it.effects.some((x) => x.kind === "comment"), "a takeover posts no reply of its own beside the dismissal");

  // The writer reads the reviews live, then dismisses the review through the audited write at that head.
  await ensureItemRow(db, item, "pr", AT);
  const row0 = (await loadItemRow(db, item))!;
  await writeItemRow(db, { ...row0, state: "working", goal: "merge", started: MIRA, approved: MIRA }, row0.version);
  const sent: Record<string, unknown>[] = [];
  const q = {
    async query(text: string, vars: Record<string, unknown>) {
      if (text.includes("dismissPullRequestReview")) { sent.push(vars); return { dismissPullRequestReview: { pullRequestReview: { state: "DISMISSED" } } }; }
      return { repository: { pullRequest: { latestOpinionatedReviews: { totalCount: 1, nodes: [{ id: DANA.id, author: { login: "dana" }, state: "CHANGES_REQUESTED", createdAt: AT, submittedAt: AT }] } } } };
    },
  } as unknown as Querier;
  let head = PUSHED;
  const live: Live = async () => ({ state: "OPEN", head, draft: false, mergeable: "MERGEABLE" });
  const writers = coreWriters({ querier: () => q, live: () => live });
  const row: EffectRow = { id: 9, effect: e, state: "pending", tries: 0, nextAt: AT, createdAt: AT, doneAt: null, error: null, result: null };
  const out = await writers["dismiss-review"]!(db, e, row);
  assert.deepEqual(out, { dismissed: DANA.id, reviewer: "dana", state: "DISMISSED" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.id, DANA.id);
  assert.ok(String(sent[0]!.message).includes("@dana"), "the bare mention survives the posted-text scrub");
  const audit = await db.prepare("SELECT details FROM audit WHERE action = 'core-dismiss-review'").all() as { details: string }[];
  assert.equal(audit.length, 1);
  assert.equal(JSON.parse(audit[0]!.details).head, PUSHED);

  // A head that moved since the proof dismisses nothing.
  head = "4".repeat(40);
  const moved = await writers["dismiss-review"]!(db, { ...e, key: "again" }, { ...row, id: 10 });
  assert.ok(typeof (moved as { skipped?: string }).skipped === "string");
  assert.equal(sent.length, 1);
  await t.close();
});

test("a scope objection changes nothing and asks the maintainers; an unproven point dismisses nothing and asks them too", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await db.prepare("INSERT INTO items (repo, number, kind, state, head_oid, author, title) VALUES ('demo', 7, 'pr', 'OPEN', ?, 'lee', 'Guard empty rows')").run(HEAD);

  // Objection: no session, no push, no effect; the question names the reviews it waits on.
  const o = world({ objection: "the review asks to split the pull request" });
  const obj = await takeoverRun(db, task(), run, doKind, { session: o.session, gate: gateDeps }, o.d);
  assert.ok(obj.end === "outcome" && obj.outcome === "needs-decision");
  assert.equal(o.turns.length + o.gates.length, 0, "no session ran");
  const asked = ended(task(), obj);
  assert.equal(asked.effects.filter((e) => e.kind === "dismiss-review").length, 0);
  const cause = asked.asks[0]?.cause;
  assert.ok(cause?.kind === "decision" && cause.rule === "review-objection" && cause.detail === DANA.id, JSON.stringify(cause));

  // One point whose place is not in the head's file: nothing is dismissed, and the maintainers are asked.
  const u = world({ verdicts: [{ proven: true, evidence: [{ path: "src/table.rs", line: 12 }] }, { proven: true, evidence: [{ path: "tests/table.rs", line: 400 }] }] });
  const unproven = await takeoverRun(db, task(), run, doKind, { session: u.session, gate: gateDeps }, u.d);
  assert.ok(unproven.end === "outcome" && unproven.outcome === "pushed");
  assert.deepEqual(unproven.result.takeover!.points.map((p) => p.proven), [true, false], "a cited line past the file's end proves nothing");
  const held = ended(task(), unproven);
  assert.equal(held.effects.filter((e) => e.kind === "dismiss-review").length, 0);
  const c = held.asks[0]?.cause;
  assert.ok(c?.kind === "decision" && c.rule === "takeover-unproven" && c.detail === DANA.id);
  assert.ok(held.asks[0]!.text.includes(POINTS[1]!), "the question names the unproven point");

  // A review that no longer requests changes when the run starts is not taken over.
  const gone = world({ state: "APPROVED" });
  const none = await takeoverRun(db, task(), run, doKind, { session: gone.session, gate: gateDeps }, gone.d);
  assert.ok(none.end === "outcome" && none.outcome === "nothing-to-do" && !none.result.takeover);
  assert.equal(gone.classified(), 0);
  await t.close();
});

test("a proof a busy runner stopped keeps the push and asks nothing; the proof alone runs again at that commit and dismisses the review", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await db.prepare("INSERT INTO items (repo, number, kind, state, head_oid, author, title) VALUES ('demo', 7, 'pr', 'OPEN', ?, 'lee', 'Guard empty rows')").run(PUSHED);
  const ENDED = "2026-11-20T10:00:00.000Z", LATER = "2026-11-20T10:30:00.000Z";

  // The session pushed; then no Task Runner took the proof's call.
  const busy = world({ proof: new InfraError("runner", `${NO_ROOM} no Task Runner took the call in time`) });
  const end = await takeoverRun(db, task(), run, doKind, { session: busy.session, gate: gateDeps }, busy.d);
  assert.ok(end.end === "outcome" && end.outcome === "pushed" && end.pushedHead === PUSHED, JSON.stringify(end));
  const tk = end.result.takeover!;
  assert.equal(tk.infra?.layer, "runner");
  assert.equal(tk.error, undefined, "a layer's failure is no proof that could not run");
  const it = ended(task(), end);
  assert.equal(it.row.acceptedHead, PUSHED, "the push is recorded");
  assert.equal(it.asks.length, 0, "nothing is asked");
  assert.equal(it.effects.filter((e) => e.kind === "dismiss-review").length, 0);

  // Next() sees the takeover as not run, with a proof-only retry at the pushed commit after the backoff.
  const first = { ...task(), state: "done" as const, outcome: "pushed" as const, result: end.result, pushedHead: PUSHED, endedAt: ENDED };
  const due = takeoverRan([first], [DANA], AT);
  assert.ok(!due.ran && due.proof?.commit === PUSHED && due.proof.taskId === first.id && due.proof.at > ENDED, JSON.stringify(due));
  assert.deepEqual(due.proof.points, POINTS);

  // The proof-only run: no reading of the reviews, no session and no gate; it proves the points at that commit.
  const retry = task({ id: 32, headAtStart: PUSHED, trigger: { ...TAKEOVER_TRIGGER, takeover: { reviews: [DANA], clock: AT, proof: { taskId: first.id, commit: PUSHED, points: due.proof.points } } } });
  const w = world();
  const proved = await takeoverRun(db, retry, run, doKind, { session: w.session, gate: gateDeps }, w.d);
  assert.equal(w.classified() + w.turns.length + w.gates.length, 0, "only the proof runs");
  assert.deepEqual(w.proofs.map((p) => p.head), [PUSHED]);
  assert.ok(proved.end === "outcome" && proved.outcome === "nothing-to-do" && proved.result.takeover!.points.every((p) => p.proven), JSON.stringify(proved));
  const done = ended(retry, proved);
  assert.equal(done.asks.length, 0);
  const dismiss = done.effects.filter((e): e is Extract<Effect, { kind: "dismiss-review" }> => e.kind === "dismiss-review");
  assert.ok(dismiss.length === 1 && dismiss[0]!.head === PUSHED && dismiss[0]!.reviewId === DANA.id, JSON.stringify(dismiss));
  const second = { ...retry, state: "done" as const, outcome: "nothing-to-do" as const, result: proved.result, endedAt: LATER };
  assert.ok(takeoverRan([first, second], [DANA], AT).ran, "the takeover has run once its proof went through");

  // A layer's failure in the proof-only run is the run's infra end, which the retry rule backs off and bounds.
  const again = world({ proof: new InfraError("runner", `${NO_ROOM} no Task Runner took the call in time`) });
  await assert.rejects(takeoverRun(db, retry, run, doKind, { session: again.session, gate: gateDeps }, again.d), InfraError);
  await t.close();
});

test("a proof whose reply gives no answer still asks the maintainers, with the push recorded and nothing dismissed", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await db.prepare("INSERT INTO items (repo, number, kind, state, head_oid, author, title) VALUES ('demo', 7, 'pr', 'OPEN', ?, 'lee', 'Guard empty rows')").run(PUSHED);
  const w = world({ proof: null });
  const end = await takeoverRun(db, task(), run, doKind, { session: w.session, gate: gateDeps }, w.d);
  assert.ok(end.end === "outcome" && end.outcome === "pushed" && end.pushedHead === PUSHED);
  assert.ok(end.result.takeover!.error && !end.result.takeover!.infra);
  const it = ended(task(), end);
  assert.equal(it.row.acceptedHead, PUSHED);
  assert.equal(it.effects.filter((e) => e.kind === "dismiss-review").length, 0);
  const c = it.asks[0]?.cause;
  assert.ok(c?.kind === "decision" && c.rule === "takeover-unproven" && c.detail === DANA.id, JSON.stringify(c));
  assert.match(it.asks[0]!.text, /could not run/);
  const first = { ...task(), state: "done" as const, outcome: "pushed" as const, result: end.result, endedAt: AT };
  assert.ok(takeoverRan([first], [DANA], AT).ran, "a proof with no answer is not run again");
  await t.close();
});

test("a stopped job leaves the proof to be run again; a retry of reviews that name no commit reads the PR's whole change, and says when it could not check", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await db.prepare("INSERT INTO items (repo, number, kind, state, head_oid, author, title) VALUES ('demo', 7, 'pr', 'OPEN', ?, 'lee', 'Guard empty rows')").run(PUSHED);
  const first = await insertTask(db, { ...task(), headAtStart: HEAD }, AT);
  const retry = task({ id: first.id + 1, headAtStart: PUSHED, trigger: { ...TAKEOVER_TRIGGER, takeover: { reviews: [DANA], clock: AT, proof: { taskId: first.id, commit: PUSHED, points: POINTS } } } });

  for (const stop of [new StoppedError("the pipeline was switched off"), new CancelledError("cancelled while waiting")]) {
    const w = world({ proof: stop });
    const end = await takeoverRun(db, task(), run, doKind, { session: w.session, gate: gateDeps }, w.d);
    assert.ok(end.end === "outcome" && end.outcome === "pushed" && end.result.takeover!.infra && end.result.takeover!.error === undefined, JSON.stringify(end));
    const again = world({ proof: stop });
    await assert.rejects(takeoverRun(db, retry, run, doKind, { session: again.session, gate: gateDeps }, again.d), (e) => e === stop);
  }

  const w = world({ unnamed: true, proof: null });
  const end = await takeoverRun(db, retry, run, doKind, { session: w.session, gate: gateDeps }, w.d);
  assert.deepEqual(w.trees, [null], "no reviewed commit: the pull request's whole change, not a diff from the takeover's start head");
  assert.ok(end.end === "outcome" && end.outcome === "nothing-to-do" && end.result.takeover!.error, JSON.stringify(end));
  assert.match(end.result.summary, /could not be checked/);
  await t.close();
});

test("a proof whose diff was cut reads the head's files the review names, and gets the session's reported places that the head has as claims", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await db.prepare("INSERT INTO items (repo, number, kind, state, head_oid, author, title) VALUES ('demo', 7, 'pr', 'OPEN', ?, 'lee', 'Guard empty rows')").run(PUSHED);
  const proofOf = async (w: ReturnType<typeof world>): Promise<TakeoverProofInput> => {
    await takeoverRun(db, task(), run, doKind, { session: w.session, gate: gateDeps }, w.d);
    return w.proofs[0]!;
  };

  const cut = await proofOf(world({ diff: `${"x".repeat(PROOF_DIFF_CAP)}\nthe rest` }));
  assert.ok(cut.files?.some((f) => f.path === "src/table.rs"), "the thread's file is read at the head when the diff is cut");
  assert.match(takeoverProofValue(cut), /"diffCut": true/);
  const whole = await proofOf(world());
  assert.ok(!whole.files?.length && !/diffCut/.test(takeoverProofValue(whole)), "a diff the prompt shows whole needs no files");

  const told = await proofOf(world({ reply: { outcome: "pushed", summary: "Fixed row() at src/table.rs:88 and tested it in tests/table.rs lines 400-410; notes.md:3 says why." } }));
  assert.deepEqual(told.claims, [{ path: "src/table.rs", line: 88 }], "only a reported place that is a line at the head is a claim");
  assert.deepEqual(told.files?.map((f) => f.path), ["src/table.rs"], "the claimed file is given to check the claim in");
  await t.close();
});

test("a cut diff gets the files the points name first, and the files past the cap are named; places and paths in dot-directories count", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await db.prepare("INSERT INTO items (repo, number, kind, state, head_oid, author, title) VALUES ('demo', 7, 'pr', 'OPEN', ?, 'lee', 'Guard empty rows')").run(PUSHED);
  try {
    const gone = Array.from({ length: 25 }, (_, i) => `doc/y${i}.md:${i + 1}`).join(", ");
    const docs = Array.from({ length: 22 }, (_, i) => `doc/x${i}.md:${i + 1}`).join(", ");
    const reply = { outcome: "pushed" as const, summary: `Touched ${gone}; fixed .github/workflows/ci.yml:5 and src/real.rs:3; also ${docs}.` };
    const tree: TakeoverDeps["tree"] = async (_db, _task, _from, head) => {
      const lines = async (path: string) => (/^(doc\/x\d+\.md|src\/real\.rs|\.github\/workflows\/ci\.yml|src\/table\.rs)$/.test(path) ? 100 : null);
      return { diff: `${"x".repeat(PROOF_DIFF_CAP)}\nthe rest`, lines, text: async (path) => ((await lines(path)) === null ? null : `// ${path} at ${head}\n`) };
    };
    const w = world({ reply, tree });
    await takeoverRun(db, task(), run, doKind, { session: w.session, gate: gateDeps }, w.d);
    const proof = w.proofs[0]!;
    assert.ok(proof.claims!.some((c) => c.path === "src/real.rs" && c.line === 3), "a place past the first 20 reported is still a claim");
    assert.ok(proof.claims!.some((c) => c.path === ".github/workflows/ci.yml" && c.line === 5), "a place in a dot-directory is a claim");
    assert.equal(proof.files![0]!.path, "src/table.rs", "the thread's file comes before the claimed files");
    assert.ok(proof.files!.length <= PROOF_FILES_MAX && proof.filesLeftOut!.length > 0, "the files cut by the number of files are named");
    assert.deepEqual(JSON.parse(takeoverProofValue(proof)).filesLeftOut, proof.filesLeftOut);
    assert.deepEqual(pathsIn("Fix .github/workflows/ci.yml, .gitignore and src/a.rs"), [".github/workflows/ci.yml", ".gitignore", "src/a.rs"]);
  } finally {
    await t.close();
  }
});

test("a review made before a large merge of the default branch is proven against the PR's own change and dismissed without a question", async () => {
  const root = mkdtempSync(join(tmpdir(), "takeover-tree-"));
  let t: Awaited<ReturnType<typeof testDatabase>> | undefined;
  try {
    // The fetches of the default branch read the local main; the commits are already in the clone.
    const local: Exec = async (cmd, args, opts) => {
      const i = args.indexOf("fetch"), m = /^\+refs\/heads\/main:(refs\/\S+)$/.exec(args.at(-1) ?? "");
      return cmd === "git" && i >= 0 && m ? await exec(cmd, [...args.slice(0, i), "update-ref", m[1]!, "refs/heads/main"], opts) : await exec(cmd, args, opts);
    };
    const g = new Git(local, root, "demo");
    await g.init();
    const data = (x: string): string => `data ${Buffer.byteLength(x)}\n${x}\n`;
    let mark = 0, at = 1_700_000_000;
    const commit = (ref: string, parents: number[], files: Record<string, string>): { mark: number; text: string } => {
      const m = ++mark;
      const text = [`commit ${ref}\nmark :${m}\ncommitter T <t@invalid> ${at++} +0000\n${data("c")}`, ...parents.map((p, i) => `${i ? "merge" : "from"} :${p}\n`),
        ...Object.entries(files).map(([path, c]) => `M 100644 inline ${path}\n${data(c)}`), "\n"].join("");
      return { mark: m, text };
    };
    const table = (fix: boolean, guard: string): string => Array.from({ length: 120 }, (_, i) =>
      i === 9 ? guard : i === 87 ? (fix ? "    if self.rows.is_empty() { return None; }" : "    if self.rows.is_empty() { return self.rows.first(); }") : `    // row ${i + 1}`).join("\n") + "\n";
    const mainFile = (n: number): string => Array.from({ length: 50 }, (_, i) => `main file ${n}, line ${i}: ${"m".repeat(40)}`).join("\n") + "\n";
    const stream: string[] = [];
    const add = (ref: string, parents: number[], files: Record<string, string>): number => { const c = commit(ref, parents, files); stream.push(c.text); return c.mark; };
    const base = add("refs/heads/main", [], { "src/table.rs": table(false, "// table") });
    const reviewed = add("refs/heads/pr", [base], { "src/table.rs": table(false, "// table, with rows") });
    const mainFiles: Record<string, string> = {};
    let tip = base;
    for (let n = 0; n < 60; n++) {
      mainFiles[`main/f${n}.txt`] = mainFile(n);
      tip = add("refs/heads/main", [tip], { [`main/f${n}.txt`]: mainFile(n) });
    }
    const merged = add("refs/heads/pr", [reviewed, tip], mainFiles);
    const fixed = add("refs/heads/pr", [merged], { "src/table.rs": table(true, "// table, with rows"), "tests/table.rs": "#[test]\nfn row_of_empty_table() {\n    assert!(Table::default().row(0).is_none());\n}\n" });
    for (let n = 60; n < 63; n++) tip = add("refs/heads/main", [tip], { [`main/f${n}.txt`]: mainFile(n) });
    const marks = join(root, "marks");
    await g.must(["fast-import", "--quiet", `--export-marks=${marks}`], { input: stream.join("") });
    const sha = new Map(readFileSync(marks, "utf8").trim().split("\n").map((l) => { const [m, s] = l.split(" "); return [Number(m!.slice(1)), s!] as const; }));
    const R = sha.get(reviewed)!, F = sha.get(fixed)!;
    const raw = await g.diffText(R, F);
    assert.ok(raw.indexOf("src/table.rs") > PROOF_DIFF_CAP, "the raw range from the reviewed commit hides the PR's change past the prompt's cut");

    const w = world({
      reviewed: R, tree: async (_db, _task, from, head) => await treeAt(g, "acme", "demo", "main", from, head),
      reply: { outcome: "nothing-to-do", summary: "Both changes were there already: src/table.rs:88 returns None, and tests/table.rs line 3 tests it." },
      verdicts: [{ proven: true, evidence: [{ path: "src/table.rs", line: 88 }] }, { proven: true, evidence: [{ path: "tests/table.rs", line: 3 }] }],
    });
    t = await testDatabase();
    const db = await t.open({ app: true });
    await db.prepare("INSERT INTO items (repo, number, kind, state, head_oid, author, title) VALUES ('demo', 7, 'pr', 'OPEN', ?, 'lee', 'Guard empty rows')").run(F);
    const end = await takeoverRun(db, task({ headAtStart: F }), run, doKind, { session: w.session, gate: gateDeps }, w.d);
    const proof = w.proofs[0]!;
    assert.equal(proof.head, F);
    assert.ok(proof.diff.includes("src/table.rs") && proof.diff.includes("tests/table.rs") && proof.diff.includes("return None"), "the proof sees the PR's change since the review");
    assert.ok(!proof.diff.includes("main/"), "and none of the default branch's merged files");
    assert.ok(proof.diff.length < PROOF_DIFF_CAP && !/diffCut/.test(takeoverProofValue(proof)));
    assert.deepEqual(proof.claims, [{ path: "src/table.rs", line: 88 }, { path: "tests/table.rs", line: 3 }], "the session's reported places, checked at the head");
    assert.ok(end.end === "outcome" && end.outcome === "nothing-to-do" && end.result.takeover!.points.every((p) => p.proven), JSON.stringify(end));
    const it = ended(task({ headAtStart: F }), end);
    assert.equal(it.asks.length, 0, "nothing is asked");
    const dismiss = it.effects.filter((e): e is Extract<Effect, { kind: "dismiss-review" }> => e.kind === "dismiss-review");
    assert.ok(dismiss.length === 1 && dismiss[0]!.head === F, JSON.stringify(it.effects));
  } finally {
    await t?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the dismissal write refuses a PR whose head moved, and records its failure", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const grant = { scope: "pr", action: { kind: "dismiss-review" }, head: PUSHED, repo: "demo", number: 7, as: "app" } as unknown as Guarded<"dismiss-review">;
  const w = { db, login: "core" };
  let calls = 0;
  const failing = { async query() { calls++; throw new Error("Can not dismiss a review on a protected branch"); } } as unknown as Querier;
  const at = (head: string): Live => async (): Promise<LiveRead> => ({ state: "OPEN", head, draft: false, mergeable: "MERGEABLE" });
  const o = { repo: "demo", number: 7, reviewId: DANA.id, head: PUSHED, message: "@dana done" };
  const moved = await ghDismissReview(w, grant, failing, at("4".repeat(40)), o, { by: "fixed" });
  assert.ok("refused" in moved && /moved/.test(moved.refused));
  assert.equal(calls, 0, "nothing is sent for a head the proof did not read");
  await assert.rejects(ghDismissReview(w, grant, failing, at(PUSHED), o, { by: "fixed" }), /protected branch/);
  const rows = await db.prepare("SELECT details FROM audit WHERE action = 'core-dismiss-review'").all() as { details: string }[];
  assert.equal(rows.length, 1);
  assert.match(JSON.parse(rows[0]!.details).error ?? "", /protected branch/, "the failed write is in the audit");
  await t.close();
});
