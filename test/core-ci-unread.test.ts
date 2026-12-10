// A head whose checks were never read (no pr_checks row, or a row for an older head) is not a head where CI never started:
// the item waits on AutoCraft's CI read and restarts nothing; past the report bound it asks a person that the checks could not be
// read (ci-unread), and a reading at the head ends that; a reading that shows checks moves it on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { causeHolds, next } from "../src/item/next.ts";
import { ciSummary } from "../src/item/facts.ts";
import type { CiFacts, ItemRow, Next, PrFacts, Question } from "../src/item/contract.ts";
import { delayed } from "../src/item/line.ts";
import { waitsDue } from "../src/data/item/index.ts";
import { connectDb } from "./helpers/raw-db.ts";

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
    review: { headAccepted: true, fullCovered: false, finalCovered: true, reviewDone: false, lastReviewTaskId: null, recommendation: null, recommendationTaskId: null },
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

test("an approved PR whose head's checks were never read waits on the CI read within the report bound, asks once past it, and moves on once they read green", () => {
  const restarted = { sent: 1, last: { state: "done" as const, at: at(1), runs: 3, rerun: 0, error: null } };
  const waitOf = (n: Next): Extract<Next, { type: "wait" }> => {
    assert.equal(n.type, "wait", `expected a wait, got ${n.type}: ${n.why}`);
    return n as Extract<Next, { type: "wait" }>;
  };
  // No pr_checks row at all, and a row read at an older head: both leave the head unread.
  for (const stored of [null, { head: "b".repeat(40), overall: "success", checks: [{ name: "build", state: "success" as const }] }]) {
    // Within the bound: a CI-read wait that restarts nothing, asks nobody, and comes due again later.
    for (const now of [at(10), at(25)]) {
      const w = waitOf(next(pr(now, summaryOf(stored))));
      assert.equal(w.effects.length, 0, `nothing is restarted while the head is unread: ${w.effects.map((e) => e.kind).join(", ")}`);
      assert.equal(w.wait.kind, "github", `an unread head is a CI-read wait: ${w.why}`);
      const d = w.wait.detail as { what?: string; until?: string };
      assert.equal(d.what, "ci-read");
      assert.ok(d.until !== undefined && d.until > now, `the wait comes due after now: ${d.until}`);
    }
    // Past the bound, with or without a restart record: a person is asked, and nothing is restarted.
    for (const [now, restart] of [[at(120), null], [at(240), restarted]] as const) {
      const n = next(pr(now, summaryOf(stored), restart));
      assert.equal(n.type, "ask", `an unread head past the bound asks a person: ${n.why}`);
      const ask = (n as Extract<Next, { type: "ask" }>).ask;
      assert.equal(ask.kind, "cannot");
      assert.equal(ask.cause.kind === "cannot" && ask.cause.rule, "ci-unread");
    }
    // The question names the repo's last failed CI read.
    const failing = pr(at(120), summaryOf(stored));
    const withError = next({ ...failing, ci: { ...failing.ci, readError: "Could not resolve to a Repository with the name 'widget'" } });
    assert.ok(withError.type === "ask" && withError.ask.text.includes("Could not resolve to a Repository"), `the read error is named: ${withError.why}`);
    // A person's answer after the bound gives one more bound before asking again.
    const answered = pr(at(120), summaryOf(stored));
    const again = waitOf(next({ ...answered, row: { ...answered.row, triesSince: at(100) } }));
    assert.equal(again.wait.kind, "github", `a yes waits on the CI read again: ${again.why}`);
    assert.equal((again.wait.detail as { what?: string }).what, "ci-read");
    // An open ci-silent question's cause does not hold while the head's reading is missing.
    const open = { id: 1, item: { repo: REPO, number: 7 }, state: "open", cause: { kind: "cannot", rule: "ci-silent", head: HEAD } } as unknown as Question;
    assert.equal(causeHolds(open, pr(at(240), summaryOf(stored), restarted)), false);
    // An open ci-unread question holds while the head stays unread, and not at a new head.
    const unread = { id: 2, item: { repo: REPO, number: 7 }, state: "open", cause: { kind: "cannot", rule: "ci-unread", head: HEAD } } as unknown as Question;
    assert.equal(causeHolds(unread, pr(at(240), summaryOf(stored))), true);
    const moved = pr(at(240), summaryOf(stored));
    assert.equal(causeHolds(unread, { ...moved, github: { ...moved.github, head: "c".repeat(40) } }), false);
  }
  // Any reading at the head ends the ci-unread question: an empty one, and a green one.
  const unread = { id: 2, item: { repo: REPO, number: 7 }, state: "open", cause: { kind: "cannot", rule: "ci-unread", head: HEAD } } as unknown as Question;
  assert.equal(causeHolds(unread, pr(at(240), summaryOf({ head: HEAD, overall: "none", checks: [] }))), false);
  assert.equal(causeHolds(unread, pr(at(240), summaryOf({ head: HEAD, overall: "success", checks: [{ name: "build", state: "success" }] }))), false);

  // A reading at the head that shows no check is still a head where CI never started: past the bound it restarts the runs.
  const silent = next(pr(at(120), summaryOf({ head: HEAD, overall: "none", checks: [] })));
  assert.ok(silent.type === "wait" && silent.effects.some((e) => e.kind === "restart-ci"), `an empty reading at the head restarts CI: ${silent.why}`);

  // Once read green at the head, the item leaves CI behind.
  const green = next(pr(at(250), summaryOf({ head: HEAD, overall: "success", checks: [{ name: "build", state: "success" }, { name: "Full validation", state: "skipped" as never }] })));
  assert.ok(!(green.type === "wait" && green.wait.kind === "ci") && green.type !== "ask", `green CI moves on: ${green.type}: ${green.why}`);
});

test("a CI-read wait on an unread head comes due at the end of its report bound, and not before", async () => {
  const db = await connectDb(":memory:");
  const w = next(pr(at(10), summaryOf(null)));
  assert.ok(w.type === "wait" && w.wait.kind === "github", `an unread head waits on the CI read: ${w.why}`);
  const until = (w.wait.detail as { until?: string }).until!;
  await db.run(db.k.insertInto("item_state").values({
    repo: REPO, number: 7, kind: "pr", state: "waiting", goal: "merge", wait_kind: w.wait.kind, wait_ref: w.wait.ref, wait_since: at(10),
    wait_detail: JSON.stringify(w.wait.detail), updated_at: at(10),
  }));
  const ms = Date.parse(until);
  const iso = (t: number): string => new Date(t).toISOString();
  assert.equal((await waitsDue(db, iso(ms - 60_000), { after: at(10) })).length, 0);
  assert.deepEqual(await waitsDue(db, iso(ms + 60_000), { after: iso(ms - 60_000) }), [{ repo: REPO, number: 7 }]);
  // A mirror wait with `until` stored before CI-read waits existed still comes due at its bound.
  await db.run(db.k.updateTable("item_state").set({ wait_detail: JSON.stringify({ ...w.wait.detail, what: "mirror" }) }).where("number", "=", 7));
  assert.deepEqual(await waitsDue(db, iso(ms + 60_000), { after: iso(ms - 60_000) }), [{ repo: REPO, number: 7 }]);
});

test("a CI-read wait on an unread head reads Delayed at its own bound, not at the table's 30 minutes", () => {
  const w = next(pr(at(10), summaryOf(null)));
  assert.ok(w.type === "wait" && w.wait.kind === "github");
  const until = Date.parse((w.wait.detail as { until?: string }).until!);
  assert.equal(delayed(w.wait, new Date(until - 60_000).toISOString(), null), false);
  assert.equal(delayed(w.wait, new Date(until + 60_000).toISOString(), null), true);
});
