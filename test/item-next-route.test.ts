import { test } from "node:test";
import assert from "node:assert/strict";
import { redMainPrs } from "../src/item/facts.ts";
import { next } from "../src/item/next.ts";
import { waitLine } from "../src/item/line.ts";
import type { CiFacts, ItemRow, MergeFacts, PrFacts } from "../src/item/contract.ts";

const T = "2026-11-29T18:00:00Z";
const by = (via: "github" | "red-main") => ({ login: "mira", at: T, via });
const row = (o: Partial<ItemRow> = {}): ItemRow => ({
  item: { repo: "app", number: 9 }, kind: "pr", state: "waiting", goal: "merge", fullReview: false, started: by("github"), approved: by("github"),
  acceptedHead: "h", seenHead: "h", weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null, mergeRefused: null,
  triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: T, ...o,
});
const red: Omit<CiFacts, "noNewFailures"> = {
  head: "h", state: "red", total: 1, running: 0, failing: [{ id: "check:test", check: "test" }], failingChecks: ["test"], failingRunIds: ["7"], transient: false,
  rerunsAtHead: 0, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false,
};
const facts = (o: { row?: ItemRow; ci: CiFacts; redMain?: PrFacts["redMain"]; tries?: PrFacts["tries"]; finalCovered?: boolean; batch?: MergeFacts["batch"]; place?: MergeFacts["place"]; pods?: PrFacts["pods"] }): PrFacts => {
  const ready = { first: "mira", ready: true };
  const r = o.row ?? row();
  return {
    kind: "pr", item: r.item, row: r, now: T, question: null, live: { pushing: null, readOnly: [] }, tries: o.tries ?? {},
    runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {}, pods: o.pods ?? { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: "h", base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: o.redMain ?? null, ci: o.ci,
    // By default the first step of a PR approved for merge without a full review: no final check covers the head yet.
    review: { headAccepted: true, fullCovered: false, finalCovered: o.finalCovered ?? false, reviewDone: false, lastReviewTaskId: null, recommendation: null, recommendationTaskId: null },
    merge: { batch: o.batch ?? null, place: o.place ?? null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  };
};
const started = (f: PrFacts) => {
  const n = next(f);
  assert.equal(n.type, "start-task", n.why);
  return n.type === "start-task" ? n.task : null!;
};

test("a red-main PR whose open effect is still pending is known by its intent, so its first task is ci-fix, never a final review", () => {
  const sha = "a".repeat(40);
  const r = row({ started: by("red-main"), approved: by("red-main") });
  // The writer applied the intent before the open effect is done: no done effect names the PR yet.
  const heads = redMainPrs([{ item: r.item, headRef: `autocraft/red-main-${sha}`, headRepo: "bot/app", intent: true }], new Map(), "bot");
  assert.equal(heads.get("app#9"), sha);
  const targets = [{ id: "test greet", check: "test" }];
  // CI not reported yet: it waits for CI, with no model call on the empty commit.
  const pending = next(facts({ row: r, redMain: targets, ci: { ...red, state: "pending", failing: [], failingChecks: [], noNewFailures: true } }));
  assert.equal(pending.type === "wait" && pending.wait.kind, "ci", pending.why);
  const t = started(facts({ row: r, redMain: targets, ci: { ...red, noNewFailures: false } }));
  assert.deepEqual([t.kind, t.trigger.redMain], ["ci-fix", true]);
  // A stranger's fork PR on a red-main branch name carries no intent and is not one.
  assert.equal(redMainPrs([{ item: r.item, headRef: `autocraft/red-main-${sha}`, headRepo: "mallory/app", intent: true }], new Map(), "bot").size, 0);
});

test("red CI with only failures of a default-branch head the branch has moved past goes to the next car; one still red at the head waits for it; the PR's own failures go to ci-fix", () => {
  const d = "d".repeat(40), e = "e".repeat(40);
  const finalCovered = true;
  for (const ci of [{ ...red, noNewFailures: false, fromDefault: d }, { ...red, noNewFailures: false, onDefault: { sha: d, checks: ["test"], newer: e } }] satisfies CiFacts[]) {
    const n = next(facts({ ci, finalCovered }));
    assert.equal(n.type, "merge", n.why);
  }
  const still = next(facts({ ci: { ...red, noNewFailures: false, onDefault: { sha: d, checks: ["test"] } }, finalCovered }));
  assert.ok(still.type === "wait" && still.wait.ref === "main:app", still.why);
  assert.equal(started(facts({ ci: { ...red, noNewFailures: false }, finalCovered })).kind, "ci-fix");
});

test("a batch wait names its running checks and, once its one rerun was made, the rerun; a first try on a failing environment names it", () => {
  const green: CiFacts = { ...red, state: "green", failing: [], failingChecks: [], failingRunIds: [], noNewFailures: true };
  const hold = (batch: MergeFacts["batch"], place: MergeFacts["place"] = null) => {
    const n = next(facts({ ci: green, finalCovered: true, batch, place }));
    assert.equal(n.type, "merge", n.why);
    return n.type === "merge" ? waitLine(n.hold) : "";
  };
  const running = hold({ id: 3, ref: "autocraft/batch-3", ci: { running: 2, total: 5 } });
  assert.match(running, /Waiting for CI on the merge car \(2 of 5 checks running\)/);
  assert.doesNotMatch(running, /\b3\b/);
  // A placed car is named by its place in the landing order and its integration PR, never by its id.
  const placed = hold({ id: 3, ref: "autocraft/batch-3", pr: { number: 130, url: "https://example.test/pull/130" }, ci: { running: 2, total: 5 } }, { in: "car", car: 3, index: 2, of: 3, minutesLeft: null });
  assert.match(placed, /Waiting for CI on car 2 \(#130\) \(2 of 5 checks running\)/);
  assert.doesNotMatch(running, /to report/);
  assert.match(hold({ id: 3, ref: "autocraft/batch-3", rerun: true, ci: { running: 0, total: 5 } }), /Rerunning the failed CI of the merge car/);
  // No pod for the ci-fix: the wait names the environment whose health check fails, not a pod that is not ready.
  const n = next(facts({ ci: { ...red, noNewFailures: false }, finalCovered: true, pods: { workspace: false, build: true, unhealthy: "staging-pods" } }));
  assert.equal(n.type === "start-task" && n.hold !== "harness" && n.hold.kind, "pod", n.why);
  assert.match(n.type === "start-task" && n.hold !== "harness" ? waitLine(n.hold) : "", /staging-pods/);
});
