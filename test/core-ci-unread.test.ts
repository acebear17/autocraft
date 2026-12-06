// A head whose checks were never read (no pr_checks row, or a row for an older head) is not a head where CI never started:
// the item waits on the mirror's read, asks nobody and restarts nothing; a reading that shows checks moves it on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { causeHolds, next } from "../src/item/next.ts";
import { waitLine } from "../src/item/line.ts";
import { ciSummary } from "../src/item/facts.ts";
import type { CiFacts, ItemRow, Next, PrFacts, Question } from "../src/item/contract.ts";

const REPO = "widget";
const HEAD = "a".repeat(40);
const T0 = Date.parse("2026-11-29T10:00:00.000Z");
const at = (min: number): string => new Date(T0 + min * 60_000).toISOString();
const MIRA = { login: "mira", at: at(-60), via: "github" as const };
const ready = { first: "mira", ready: true };

function pr(now: string, summary: ReturnType<typeof ciSummary>, restart: CiFacts["restart"] = null): PrFacts {
  const row: ItemRow = {
    item: { repo: REPO, number: 7 }, kind: "pr", state: "waiting", goal: "merge", fullReview: false, started: MIRA, approved: MIRA,
    acceptedHead: HEAD, seenHead: HEAD, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
    mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: at(0),
  };
  return {
    kind: "pr", item: { repo: REPO, number: 7 }, row, now, question: null, live: { pushing: null, readOnly: [] },
    tries: {}, runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null,
    ci: { ...summary, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false, seenAt: at(0), medianMs: null, restart },
    review: { headAccepted: true, fullCovered: false, finalCovered: true, reviewDone: false, lastReviewTaskId: null, recommendation: null },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  };
}

const summaryOf = (stored: Parameters<typeof ciSummary>[0]["stored"]) => ciSummary({ head: HEAD, stored, optional: [], noCi: false, approvedRunsPending: false });

test("past the settle bound, fork runs awaiting approval with no reading at the head do not settle the item on stored checks it does not have", () => {
  const f = pr(at(300), summaryOf(null));
  const settled = { ...f, ci: { ...f.ci, forkRunsAwaiting: true, forkRunsApprovalSent: true as const, held: { state: "unread" as const, since: at(0), boundMs: 2 * 3_600_000 } } };
  const n = next(settled);
  assert.ok(!n.why.includes("goes on with the stored checks"), `an unread head has no stored checks: ${n.why}`);
  assert.notEqual(n.type, "merge", `an unread head is not merged on: ${n.why}`);
  assert.notEqual(n.type, "ask", `nobody is asked: ${n.why}`);
});

test("an approved PR whose head's checks were never read waits on the mirror, asks nobody, and moves on once they read green", () => {
  const restarted = { sent: 1, last: { state: "done" as const, at: at(1), runs: 3, rerun: 0, error: null } };
  // No pr_checks row at all, and a row read at an older head: both leave the head unread.
  for (const stored of [null, { head: "b".repeat(40), overall: "success", checks: [{ name: "build", state: "success" as const }] }]) {
    for (const [now, restart] of [[at(10), null], [at(120), null], [at(240), restarted]] as const) {
      const n: Next = next(pr(now, summaryOf(stored), restart));
      assert.notEqual(n.type, "ask", `no reading at the head must not ask a person: ${n.why}`);
      assert.equal(n.type, "wait", `expected a wait, got ${n.type}: ${n.why}`);
      const w = n as Extract<Next, { type: "wait" }>;
      assert.equal(w.effects.length, 0, `nothing is restarted while the head is unread: ${w.effects.map((e) => e.kind).join(", ")}`);
      assert.equal(w.wait.kind, "github", `an unread head is a mirror wait: ${w.why}`);
      assert.equal((w.wait.detail as { what?: string }).what, "mirror");
      assert.equal((w.wait.detail as { subject?: string }).subject, "ci");
      const line = waitLine(w.wait);
      assert.match(line, /CI reader.*checks at aaaaaaa/i);
      assert.ok(!line.includes("next sync arrives"), `unread CI wait should name the CI reader, not the generic mirror sync: ${line}`);
    }
    // An open ci-silent question's cause does not hold while the head's reading is missing.
    const open = { id: 1, item: { repo: REPO, number: 7 }, state: "open", cause: { kind: "cannot", rule: "ci-silent", head: HEAD } } as unknown as Question;
    assert.equal(causeHolds(open, pr(at(240), summaryOf(stored), restarted)), false);
  }

  // A reading at the head that shows no check is still a head where CI never started: past the bound it restarts the runs.
  const silent = next(pr(at(120), summaryOf({ head: HEAD, overall: "none", checks: [] })));
  assert.ok(silent.type === "wait" && silent.effects.some((e) => e.kind === "restart-ci"), `an empty reading at the head restarts CI: ${silent.why}`);

  // Once read green at the head, the item leaves CI behind.
  const green = next(pr(at(250), summaryOf({ head: HEAD, overall: "success", checks: [{ name: "build", state: "success" }, { name: "Full validation", state: "skipped" as never }] })));
  assert.ok(!(green.type === "wait" && green.wait.kind === "ci") && green.type !== "ask", `green CI moves on: ${green.type}: ${green.why}`);
});
