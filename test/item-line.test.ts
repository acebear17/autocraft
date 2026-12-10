import test from "node:test";
import assert from "node:assert/strict";
import type { ItemRow, Question, RunnerWhy, Wait } from "../src/item/contract.ts";
import type { Task } from "../src/task/contract.ts";
import { delayed, publicLine, questionLine, stateSaid, waitLine } from "../src/item/line.ts";

const since = "2026-11-23T14:02:00.000Z";
const waits: Wait[] = [
  { kind: "ci", ref: "head:abcdef123", since, detail: { head: "abcdef123", running: 2, total: 9 } },
  { kind: "runner", ref: "login:mira", since, detail: { task: "review", login: "mira", why: "offline", offlineSince: since } },
  { kind: "pod", ref: "workspace:r", since, detail: { pool: "workspace" } },
  { kind: "github", ref: "rate-limit", since, detail: { what: "rate-limit" } },
  { kind: "author", ref: "login:bo", since, detail: { what: "push" } },
  { kind: "item", ref: "r#2", since, detail: { item: { repo: "r", number: 2 }, why: "blocker" } },
  { kind: "access", ref: "login:bo", since, detail: { login: "bo", write: "merge" } },
  { kind: "paused", ref: "limit:merge", since, until: "2026-11-24T00:00:00.000Z", detail: { by: "limit" } },
  { kind: "paused", ref: "surge", since, detail: { by: "surge" } },
  { kind: "backoff", ref: "task:1", since, until: "2026-11-23T14:05:00.000Z", detail: { taskId: 1, infraFailures: 1 } },
  { kind: "infra", ref: "github", since, detail: { layer: "github" } },
  { kind: "infra", ref: "cluster", since, detail: { layer: "cluster", error: "4 infra failures at this head", ends: "check", until: "2026-11-23T14:17:00.000Z" } },
  { kind: "infra", ref: "harness", since, detail: { layer: "harness", error: "AutoCraft's own fault; a deploy re-checks it", ends: "deploy" } },
  { kind: "infra", ref: "runner", since, detail: { layer: "runner", error: "4 infra failures at this head", ends: "time", until: "2026-11-23T15:02:00.000Z" } },
];

test("every wait line names what ends it; the runner line matches the design example", () => {
  for (const w of waits) assert.match(waitLine(w), /ends (when|at)/, w.kind);
  assert.match(waitLine(waits[1]!), /^Waiting for mira's Task Runner \(offline since 11-23 14:02\)/);
});

test("every question kind names who answers", () => {
  const base = { id: 1, item: { repo: "r", number: 1 }, text: "Scope?", recommendation: [{ word: "merge", fullReview: false }], options: [], taskId: null, askedAt: since, inbox: [], state: "open" } as const;
  const causes = {
    recommendation: { kind: "recommendation", head: null, taskId: 1 },
    decision: { kind: "decision", head: null, taskId: 1 },
    "author-work": { kind: "author-work", head: "a", from: "b", taskId: 1 },
    "failed-twice": { kind: "failed-twice", head: null, task: "fix", taskId: 1 },
    cannot: { kind: "cannot", head: null, rule: "human-review" },
  } as const;
  for (const [kind, cause] of Object.entries(causes)) assert.match(questionLine({ ...base, kind, cause } as unknown as Question), /maintainer answers/, kind);
});

test("delayed: a runner wait past 30 minutes, a limit past its time, never a switch", () => {
  assert.equal(delayed(waits[1]!, "2026-11-23T14:20:00.000Z", null), false);
  assert.equal(delayed(waits[1]!, "2026-11-23T14:40:00.000Z", null), true);
  assert.equal(delayed(waits[7]!, "2026-11-24T00:01:00.000Z", null), true);
  assert.equal(delayed(waits[8]!, "2027-01-01T00:00:00.000Z", null), false);
});

test("a runner wait held by slots that bound runs will take, or by a Task Runner too old for workspace sessions, says so and what ends it", () => {
  const runnerWait = (detail: Extract<Wait, { kind: "runner" }>["detail"], ref: `login:${string}` | `repo:${string}` = "login:mira"): Wait => ({ kind: "runner", ref, since, detail });
  const lines = [
    waitLine(runnerWait({ task: "fix", login: "mira", why: "reserved" })),
    waitLine(runnerWait({ task: "fix", why: "reserved" }, "repo:r")),
    waitLine(runnerWait({ task: "fix", login: "mira", why: "offline", shared: true, sharedHeld: true })),
    waitLine(runnerWait({ task: "fix", login: "mira", shared: true, sharedHeld: true })),
  ];
  for (const line of lines) {
    assert.match(line, /held for tasks starting on/);
    assert.match(line, /ends when a runner claims the fix task/);
    assert.doesNotMatch(line, /all slots busy|no free slot/);
  }
  const old = waitLine(runnerWait({ task: "fix", login: "mira", why: "version" }));
  assert.match(old, /too old for workspace sessions/);
  assert.match(old, /ends when a runner claims the fix task/);
});

test("the public form of a runner, pod or infra wait, a held call or running work names no login, runner state, pool or layer", () => {
  const whys: (RunnerWhy | undefined)[] = [undefined, "offline", "busy", "at-limit", "reserved", "quota-held", "login-refresh", "not-ready", "no-model", "version", "not-opted-in", "manual-only"];
  const runner = (detail: Extract<Wait, { kind: "runner" }>["detail"], ref: Extract<Wait, { kind: "runner" }>["ref"]): Wait => ({ kind: "runner", ref, since, detail });
  const runnerWaits = whys.flatMap((why) => [
    runner({ task: "review", login: "mira", offlineSince: since, ...(why && { why }) }, "login:mira"),
    runner({ task: "review", login: "mira", shared: true, ...(why && { why }) }, "login:mira"),
    runner({ task: "review", login: "mira", shared: true, sharedAtLimit: true, ...(why && { why }) }, "login:mira"),
    runner({ task: "review", login: "mira", shared: true, sharedHeld: true, ...(why && { why }) }, "login:mira"),
    runner({ task: "review", ...(why && { why }) }, "repo:secretrepo"),
  ]);
  const otherWaits: Wait[] = [
    { kind: "pod", ref: "workspace:secretrepo", since, detail: { pool: "workspace" } },
    { kind: "pod", ref: "build:secretrepo", since, detail: { pool: "build" } },
    { kind: "pod", ref: "workspace:secretrepo", since, detail: { pool: "workspace", unhealthy: "rustenv" } },
    { kind: "pod", ref: "workspace:secretrepo", since, detail: { pool: "workspace", volumes: "ebs-provisioner" } },
    { kind: "infra", ref: "cluster", since, detail: { layer: "cluster", error: "node k3s-6 gone", ends: "check", until: since } },
    { kind: "infra", ref: "runner", since, detail: { layer: "runner", volumes: "ebs-provisioner" } },
    { kind: "backoff", ref: "task:1", since, until: since, detail: { taskId: 1, infraFailures: 2, layer: "cluster" } },
  ] as Wait[];
  const row = (r: Partial<ItemRow>): ItemRow => ({ state: "idle", goal: null, wait: null, parked: null, mergeStarted: null, ...r } as unknown as ItemRow);
  const none = { question: null, task: null, runner: null };
  const review = { kind: "review", scope: null } as unknown as Task;
  const waiting = [...runnerWaits, ...otherWaits].map((wait) => stateSaid(row({ state: "waiting", wait }), none));
  const working = [
    stateSaid(row({ state: "working" }), { ...none, task: review, runner: "mira" }),
    stateSaid(row({ state: "working" }), { ...none, task: review, runner: "mira", held: "Waiting for mira's Task Runner (login renews at 14:02 UTC)" }),
    stateSaid(row({ state: "merged" }), { ...none, task: review, runner: "mira" }),
  ];
  const internal = /mira|Task Runner|runner|slot|offline|Max calls|login|reserve|quota|secretrepo|pod|rustenv|ebs-provisioner|volume|cluster|k3s|layer|refresh/i;
  for (const s of [...waiting, ...working]) assert.doesNotMatch(publicLine(s), internal, s.line);
  // Every runner wait reads only as waiting; the private line keeps its detail.
  for (const s of waiting.slice(0, runnerWaits.length)) {
    assert.match(publicLine(s), /^Waiting\b/, s.line);
    assert.notEqual(publicLine(s), s.line);
  }
  assert.ok(waiting.slice(0, runnerWaits.length).some((s) => s.line.includes("mira")));
  assert.match(working[0]!.line, /mira/);
  // A task no Task Runner has claimed, or whose call is held, has not started: it reads as queued (the item is Working, so not as
  // waiting), not as the work; an update has no runner and reads as its work.
  const unclaimed = (kind: string) => publicLine(stateSaid(row({ state: "working" }), { ...none, task: { kind, scope: null } as unknown as Task, runner: null }));
  assert.equal(unclaimed("review"), "Queued to start.");
  assert.equal(publicLine(working[1]!), unclaimed("review"));
  assert.notEqual(unclaimed("update"), "Queued to start.");
  assert.notEqual(publicLine(working[0]!), "Queued to start.");
});

test("an infra wait names its layer and ends when that layer answers again; AutoCraft's own fault ends at a deploy", () => {
  const line = (ref: string) => waitLine(waits.find((w) => w.kind === "infra" && w.ref === ref)!);
  assert.match(line("cluster"), /cluster layer.*ends when it answers again/);
  assert.match(line("harness"), /ends when new code is deployed/);
  assert.doesNotMatch(line("harness"), /answers again/);
});
