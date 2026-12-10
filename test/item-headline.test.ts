// The headline (View.headline) is built from the state sentence's parts, never read back from its text. For every state, wait and
// question it is the sentence's first clause without parenthesised details. The public form (View.public), which the status
// comment, the merge check and Discord show, is built the same way and must not change with a count, a runner or what ends a wait.
import test from "node:test";
import assert from "node:assert/strict";
import type { ItemRow, Question, Wait } from "../src/item/contract.ts";
import type { Task } from "../src/task/contract.ts";
import { headline, publicLine, stateSaid } from "../src/item/line.ts";

const since = "2026-11-23T14:02:00.000Z";
const until = "2026-11-23T15:00:00.000Z";
const head = "abcdef1234567";
const item = { repo: "r", number: 2 };

const waits: Wait[] = [
  { kind: "ci", ref: "head:x", since, detail: { head, running: 2, total: 9 } },
  { kind: "ci", ref: "head:x", since, detail: { head, running: 0, total: 0 } },
  { kind: "ci", ref: "head:x", since, detail: { head, running: 0, total: 0, restart: true } },
  { kind: "ci", ref: "head:x", since, detail: { head, running: 0, total: 0, build: true } },
  { kind: "ci", ref: "head:x", since, detail: { head, running: 1, total: 3, reruns: 1 } },
  { kind: "ci", ref: "batch:4", since, detail: { head, running: 2, total: 7, batch: 4 } },
  { kind: "ci", ref: "batch:4", since, detail: { head, running: 0, total: 0, batch: 4 } },
  { kind: "ci", ref: "batch:4", since, detail: { head, running: 0, total: 3, batch: 4, reruns: 1 } },
  { kind: "ci", ref: "queue:r", since, detail: { head, running: 0, total: 0 } },
  { kind: "ci", ref: "queue:r", since, detail: { head, running: 0, total: 0, close: { kind: "quiet", until } } },
  { kind: "ci", ref: "queue:r", since, detail: { head, running: 0, total: 0, close: { kind: "value" } } },
  { kind: "ci", ref: "batch:4", since, detail: { head, running: 1, total: 3, batch: 4, car: { index: 2, of: 3, minutesLeft: 15 } } },
  { kind: "ci", ref: "main:r", since, detail: { head, running: 0, total: 0, main: { checks: ["test (ubuntu-latest)", "lint"] } } },
  { kind: "ci", ref: "main:r", since, detail: { head, running: 0, total: 0, main: { checks: [] } } },
  { kind: "ci", ref: "head:x", since, detail: { head, running: 0, total: 0, refused: "Required status check is expected", required: ["test (macos)"] } },
  { kind: "ci", ref: "head:x", since, detail: { head, running: 0, total: 0, refused: "Required status checks are expected", required: ["a", "b"] } },
  { kind: "ci", ref: "head:x", since, detail: { head, running: 0, total: 0, refused: "base branch policy" } },
  ...(["offline", "quota-held", "login-refresh", "not-ready", "busy", "no-model", "manual-only"] as const).map((why): Wait => ({ kind: "runner", ref: "login:mira", since, detail: { task: "review", login: "mira", why, offlineSince: since } })),
  { kind: "runner", ref: "repo:r", since, detail: { task: "fix", why: "not-opted-in" } },
  { kind: "runner", ref: "repo:r", since, detail: { task: "fix", why: "busy", login: null } },
  { kind: "runner", ref: "any", since, detail: { task: "fix", why: "not-opted-in" } },
  { kind: "pod", ref: "workspace:r", since, detail: { pool: "workspace" } },
  { kind: "pod", ref: "workspace:r", since, detail: { pool: "workspace", unhealthy: "rust" } },
  ...(["mergeable", "rate-limit", "log", "changes-requested", "mirror", "ci-read", "deps"] as const).map((what): Wait => ({ kind: "github", ref: "budget:merge", since, detail: { what, reason: "computing" } })),
  { kind: "github", ref: "budget:merge", since, detail: { what: "budget" } },
  { kind: "github", ref: "budget:merge", since, detail: { what: "mirror", reason: "computing", until } },
  { kind: "github", ref: "budget:merge", since, detail: { what: "mirror", reason: "The diff at abcdef1 could not be read: GitHub 502; it is read again" } },
  { kind: "github", ref: "item:r#2", since, detail: { what: "ci-read", head, reason: "CI at abcdef1 is not read yet", until } },
  ...(["merge", "fork-runs", "close", undefined]).map((subject): Wait => ({ kind: "github", ref: "item:r#2", since, detail: { what: "refused", reason: "a rule", subject } } as Wait)),
  { kind: "github", ref: "item:up#3", since, detail: { what: "upstream", item: { repo: "up", number: 3 }, branch: "main", reason: "not yet" } },
  { kind: "github", ref: "item:up#3", since, detail: { what: "upstream", item: { repo: "up", number: 3 } } },
  ...(["push", "reply", "ready"] as const).map((what): Wait => ({ kind: "author", ref: "login:bo", since, detail: { what } })),
  ...(["implementation-pr", "blocker", "upstream-pr", "update-line"] as const).map((why): Wait => ({ kind: "item", ref: "r#2", since, detail: { item, why } })),
  { kind: "item", ref: "r#2", since, detail: { hidden: true, why: "upstream-pr" } },
  { kind: "access", ref: "login:bo", since, detail: { login: "bo", write: "merge" } },
  { kind: "paused", ref: "limit:merge", since, until, detail: { by: "limit" } },
  { kind: "paused", ref: "switch:*", since, detail: { by: "switch" } },
  { kind: "paused", ref: "switch:r", since, detail: { by: "switch" } },
  { kind: "paused", ref: "breaker:merge:r", since, detail: { by: "breaker" } },
  { kind: "paused", ref: "breaker:fix", since, detail: { by: "breaker" } },
  { kind: "paused", ref: "surge", since, detail: { by: "surge" } },
  { kind: "backoff", ref: "task:1", since, until, detail: { taskId: 1, infraFailures: 1 } },
  { kind: "backoff", ref: "task:1", since, until, detail: { taskId: 1, infraFailures: 1, layer: "runner" } },
  { kind: "backoff", ref: "merge:r#2", since, until, detail: { merge: "GitHub said try later" } },
  { kind: "infra", ref: "runner", since, detail: { layer: "runner", error: "3 infra failures at this head" } },
] as Wait[];

const question = (kind: Question["kind"], cause: object): Question => ({
  id: 1, item, kind, cause, text: "The fix touches the parser (twice). Keep it?", recommendation: [{ word: "fix", parts: [1, 3] }, { word: "merge", fullReview: false }],
  options: [], taskId: null, askedAt: since, inbox: [], state: "open",
} as unknown as Question);
const questions = [
  question("recommendation", { kind: "recommendation" }),
  question("decision", { kind: "decision" }),
  question("author-work", { kind: "author-work" }),
  question("failed-twice", { kind: "failed-twice", task: "ci-fix" }),
  question("cannot", { kind: "cannot", rule: "protected-file" }),
];

const task = (kind: Task["kind"], scope: string | null = null): Task => ({ kind, scope } as unknown as Task);
const tasks = [task("review"), task("review", "delta"), task("review", "final"), task("review", "post-merge"), task("review", "pre-merge"), task("review", "fix-check"), task("review", "issue"), task("fix"), task("ci-fix"),
  task("conflict"), task("update"), task("implement"), task("do", "push"), task("do", "read-only")];

const row = (r: Partial<ItemRow>): ItemRow => ({ state: "idle", goal: null, wait: null, parked: null, mergeStarted: null, ...r } as unknown as ItemRow);
const none = { question: null, task: null, runner: null };
const states = [
  stateSaid(row({}), none), stateSaid(row({ goal: "merge" }), none),
  ...tasks.flatMap((t) => [stateSaid(row({ state: "working" }), { ...none, task: t, runner: "mira" }), stateSaid(row({ state: "working" }), { ...none, task: t, runner: null })]),
  stateSaid(row({ state: "working" }), { ...none, task: task("fix"), runner: "mira", held: "Waiting for mira's Task Runner (login renews at 14:02 UTC)" }),
  stateSaid(row({ state: "working" }), { ...none, task: task("fix"), runner: "mira", held: "Waiting in the model queue" }),
  stateSaid(row({ state: "working", mergeStarted: { head, at: since } } as Partial<ItemRow>), none),
  stateSaid(row({ state: "working" }), none),
  stateSaid(row({ state: "waiting" }), none),
  ...waits.map((wait) => stateSaid(row({ state: "waiting", wait }), none)),
  stateSaid(row({ state: "asking" }), none),
  ...questions.map((q) => stateSaid(row({ state: "asking" }), { ...none, question: q })),
  stateSaid(row({ state: "parked", parked: { kind: "backlog", by: "ann", at: since } } as Partial<ItemRow>), none),
  stateSaid(row({ state: "parked", parked: { kind: "hold", by: "ann", at: since } } as Partial<ItemRow>), none),
  stateSaid(row({ state: "merged" }), none), stateSaid(row({ state: "closed" }), none),
];

/** The sentence's first clause without parenthesised details: what the headline must say. */
const firstClause = (line: string): string => `${line.split(";")[0]!.replace(/\s*\([^()]*\)/g, "").trim().replace(/[.:,]+$/, "")}.`;

test("every state's headline is its sentence's first clause without the details in parentheses", () => {
  for (const s of states) assert.equal(headline(s), firstClause(s.line), s.line);
});

test("a changing count, runner or time leaves the headline as it is", () => {
  const ci = (running: number) => headline(stateSaid(row({ state: "waiting", wait: { kind: "ci", ref: "batch:4", since, detail: { head, running, total: 7, batch: 4 } } }), none));
  assert.equal(ci(2), ci(5));
  const held = (time: string) => headline(stateSaid(row({ state: "working" }), { ...none, task: task("fix"), runner: "mira", held: `Waiting for mira's Task Runner (login renews at ${time} UTC)` }));
  assert.equal(held("14:02"), held("15:30"));
  const working = (runner: string | null) => headline(stateSaid(row({ state: "working" }), { ...none, task: task("implement"), runner }));
  assert.equal(working("mira"), working(null));
});

test("a changing count, runner or time leaves the public form as it is", () => {
  const ci = (running: number) => publicLine(stateSaid(row({ state: "waiting", wait: { kind: "ci", ref: "batch:4", since, detail: { head, running, total: 7, batch: 4 } } }), none));
  assert.equal(ci(2), ci(5));
  const held = (time: string) => publicLine(stateSaid(row({ state: "working" }), { ...none, task: task("fix"), runner: "mira", held: `Waiting for mira's Task Runner (login renews at ${time} UTC)` }));
  assert.equal(held("14:02"), held("15:30"));
  const claimed = (runner: string) => publicLine(stateSaid(row({ state: "working" }), { ...none, task: task("implement"), runner }));
  assert.equal(claimed("mira"), claimed("ann"));
  // A retry that only moves its time edits neither the status comment nor the merge check; the item page still shows the time.
  const retries: Record<string, (u: string) => Wait> = {
    car: (u) => ({ kind: "ci", ref: "batch:4", since, detail: { head, running: 0, total: 0, batch: 4, held: "GitHub refused the push", until: u, car: { index: 2, of: 3, minutesLeft: 15 } } } as Wait),
    merge: (u) => ({ kind: "backoff", ref: "item:r#2", since, until: u, detail: { merge: "GitHub said try later" } } as Wait),
    ci: (u) => ({ kind: "backoff", ref: "item:r#2", since, until: u, detail: { ci: "The build could not run" } } as Wait),
    changesRequestedProof: (u) => ({ kind: "github", ref: "item:r#2", since, detail: { what: "changes-requested", reviewer: "dana", takeoverAt: u, proof: true } } as Wait),
  };
  const genericBackoff = publicLine(stateSaid(row({ state: "waiting", wait: { kind: "backoff", ref: "task:1", since, until, detail: { taskId: 1, infraFailures: 1 } } as Wait }), none));
  const genericGithub = publicLine(stateSaid(row({ state: "waiting", wait: { kind: "github", ref: "rate-limit", since, detail: { what: "rate-limit" } } as Wait }), none));
  for (const [name, wait] of Object.entries(retries)) {
    const [before, after] = ["2026-11-23T15:00:00.000Z", "2026-11-23T15:10:00.000Z"].map((u) => stateSaid(row({ state: "waiting", wait: wait(u) }), none));
    assert.equal(publicLine(before!), publicLine(after!), name);
    assert.notEqual(headline(before!), headline(after!), name);
    assert.notEqual(publicLine(before!), wait("2026-11-23T15:00:00.000Z").kind === "github" ? genericGithub : genericBackoff, name);
  }
  const proofWait = stateSaid(row({ state: "waiting", wait: retries.changesRequestedProof!("2026-11-23T15:00:00.000Z") }), none);
  const plainChangesRequested = stateSaid(row({ state: "waiting", wait: { kind: "github", ref: "item:r#2", since, detail: { what: "changes-requested", reviewer: "dana" } } }), none);
  assert.equal(publicLine(proofWait), publicLine(plainChangesRequested));
});
