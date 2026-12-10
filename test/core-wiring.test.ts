// The 10-item smoke scenario (test/sim/smoke.ts) on the real core: request(), the reducer, next(), the task, effects, item
// and sweep steps of src/runner/core-steps.ts, over the simulator's fake GitHub, Task Runners and pods. Every item ends
// where SMOKE_EXPECT says, nothing is stuck, no invariant breaks and nothing is pushed or merged outside I8.
import assert from "node:assert/strict";
import { test } from "node:test";
import { testDatabase } from "./test-db.ts";
import { runScenario } from "./sim/run.ts";
import { SMOKE_EXPECT, smokeScenario } from "./sim/smoke.ts";
import { SIM_MENTION, simWorld } from "./sim/world.ts";
import { forkApprovalKey, itemId, type PrFacts } from "../src/item/contract.ts";
import { loadFacts } from "../src/item/facts.ts";
import { next } from "../src/item/next.ts";
import { recordRuns } from "../src/merge/ci-approval.ts";
import { coreSimDeps } from "./core-sim.ts";
import type { Db } from "../src/db/index.ts";
import type { ItemKey } from "../src/item/contract.ts";
import type { Exec } from "../src/github/git.ts";
import { saveSettings, SETTINGS } from "../src/data/control/index.ts";
import { effectsOf, ensureItemRow, statusCandidates, writeItemRow } from "../src/data/item/index.ts";
import { layerHealthy } from "../src/effects/infra.ts";
import { endRun, insertRun, insertTask, loadRun, loadTask, moveTask, triesAt } from "../src/data/task/index.ts";
import { reduceItem } from "../src/item/reduce.ts";
import { enqueue, installEffectWriters } from "../src/effects/outbox.ts";
import { coreWriters } from "../src/effects/writers.ts";
import { replyRef } from "../src/discord/request-v2.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import { TEST_OWNER } from "./helpers/repos.ts";
import { effectsStep, itemStep, taskStep } from "../src/runner/core-steps.ts";
import { drainInbox, emit } from "../src/item/events.ts";
import { addInbox, loadItemRow, questionsOf, removeInbox, retryInbox } from "../src/data/item/index.ts";
import { overdueNotices } from "../src/item/notices.ts";
import { setSourceMaxMib } from "../src/build/source-limit.ts";
import { createEnv, updateEnv } from "../src/build/envs.ts";
import { KINDS } from "../src/task/kinds/index.ts";
import type { CannotBlock, KindModule, RunEnd } from "../src/task/contract.ts";
import { parseReport, sessionDeps, TaskStoppedError } from "../src/task/session.ts";
import { StoppedError } from "../src/agents/call.ts";
import { loadEvalFacts } from "../src/data/eval/index.ts";
import { detect } from "../src/eval/detect.ts";
import { queryDb } from "../src/db/query-db.ts";
import { computeChecks, THRESHOLDS } from "../src/health-checks.ts";

/** The event inbox's rows, oldest first. */
async function inboxRows(db: Db): Promise<{ id: number; tries: number; error: string | null }[]> {
  const q = queryDb(db);
  return (await q.all(q.k.selectFrom("main.item_event_inbox").select(["id", "tries", "error"]).orderBy("id"))).map((r) => ({ id: Number(r.id), tries: Number(r.tries), error: r.error }));
}

const START = "2026-12-01T08:00:00.000Z";
const HEAD = "a".repeat(40);

test("the smoke scenario runs on the real core steps", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await t.open({ app: true });
    const world = simWorld(db, START);
    await coreSimDeps(world);
    const r = await runScenario(world, smokeScenario());

    const got = r.items.map((i) => `${itemId(i.item)} ${i.state}${i.wait ? ` (${i.wait.kind})` : ""}: ${i.line}`);
    const detail = `\n${got.join("\n")}\nviolations: ${JSON.stringify(r.violations)}\noutside I8: ${JSON.stringify(r.outsideI8)}`;
    assert.deepEqual(r.violations, [], detail);
    assert.deepEqual(r.outsideI8, [], detail);
    assert.deepEqual(r.stuck, [], detail);
    // Every state change came from an event: the sweep corrected nothing.
    assert.equal(r.sweepCorrections, 0, detail);
    // The scenario's 10 items in act order; the 11th is the implementation PR.
    for (const [i, want] of SMOKE_EXPECT.entries()) {
      const item = r.items[i]!;
      assert.equal(item.state, want.state, `${want.name}: ${got[i]}${detail}`);
      if (want.wait) assert.equal(item.wait?.kind, want.wait, `${want.name}: ${got[i]}${detail}`);
    }
  } finally {
    await t.close();
  }
});

/** A database with the core on and one tracked repo holding PR #1, which a person started for review. */
async function startedPr(t: Awaited<ReturnType<typeof testDatabase>>): Promise<{ db: Db; item: ItemKey }> {
  const db = await t.open({ app: true });
  const { queryDb } = await import("../src/db/query-db.ts");
  const q = queryDb(db);
  await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
  await q.run(q.k.insertInto("main.tracked_repos").values({ name: "app", added_by: "op", added_at: START, pipeline: 1 }));
  await q.run(q.k.insertInto("main.repos").values({ name: "app", owner: TEST_OWNER, default_branch: "main" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER, default_branch: "main" })));
  await reloadRepoOwners(db);
  await q.run(q.k.insertInto("main.items").values({ repo: "app", number: 1, kind: "pr", state: "OPEN", title: "Fix a thing", author: "someone", additions: 5, deletions: 0, head_oid: HEAD, head_ref: "fix", head_repo: "someone/app", base_ref: "main", created_at: START, updated_at: START }));
  const item = { repo: "app", number: 1 };
  const row = await ensureItemRow(db, item, "pr", START);
  const by = { login: "maint", at: START, via: "github" as const };
  assert.ok(await writeItemRow(db, { ...row, state: "working", goal: "review", started: by }, row.version));
  return { db, item };
}

test("an effect the reducer queued reaches GitHub through the core's writers", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const calls: { args: string[]; input?: string }[] = [];
    const exec: Exec = async (_cmd, args, opts) => {
      calls.push({ args, ...(opts?.input !== undefined && { input: opts.input }) });
      return args.includes("comment") ? { code: 0, stdout: `https://github.com/${TEST_OWNER}/app/pull/1#issuecomment-77\n`, stderr: "" } : { code: 0, stdout: "[]", stderr: "" };
    };
    installEffectWriters(coreWriters({ exec }));
    await enqueue(db, [{ item, as: null, key: "reply:1", kind: "comment", body: "The fix is in.", note: { kind: "reply", model: null } }], START);
    await effectsStep(db, START);
    const post = calls.find((c) => c.args.includes("comment") && c.args.includes("1"));
    assert.ok(post, `no comment was posted: ${JSON.stringify(calls.map((c) => c.args))} ${JSON.stringify(await effectsOf(db, item))}`);
    assert.match(post.input ?? "", /The fix is in\./);
    assert.match(post.input ?? "", /autocraft-effect:reply:1/);
    assert.deepEqual((await effectsOf(db, item)).filter((e) => e.effect.key === "reply:1").map((e) => e.state), ["done"]);
  } finally {
    installEffectWriters({});
    await t.close();
  }
});

test("a fork run GitHub answered 'not waiting' for is not approved again at its head once the approval expires and a sync lists it again", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const q = queryDb(db);
    const suite = { id: 41, name: "CI", event: "pull_request", status: "COMPLETED", conclusion: "ACTION_REQUIRED" };
    const sync = () => recordRuns(db, [{ repo: "app", number: 1, head_oid: HEAD, state: "OPEN", cross_repo: true, suites: [suite] }]);
    let approvals = 0;
    const exec: Exec = async (_cmd, args) => {
      if (args.some((a) => /actions\/runs\/41\/approve$/.test(a))) { approvals++; return { code: 1, stdout: "", stderr: "gh: This workflow run is not waiting for approval (HTTP 403)" }; }
      return { code: 0, stdout: "[]", stderr: "" };
    };
    installEffectWriters(coreWriters({ exec }));
    await sync();
    const before = (await loadFacts(db, item, START)) as PrFacts;
    assert.equal(before.ci.forkRunsAwaiting, true);
    await enqueue(db, [{ item, as: null, key: forkApprovalKey(item, HEAD, before.ci.forkRunsSig), kind: "approve-runs", head: HEAD }], START);
    await effectsStep(db, START);
    assert.equal(approvals, 1);
    const audit = await q.all(q.k.selectFrom("main.audit").select(["details"]).where("action", "=", "ci-run-approve"));
    assert.deepEqual(audit.map((a) => JSON.parse(String(a.details)).state), ["done"], "GitHub's answer is no failed write");

    // The approved list's TTL passes and the check suite still reads action_required at the same head: the first sync after it empties
    // the list, the next one lists the run as waiting again.
    await q.run(q.k.updateTable("main.ci_run_approvals").set({ approved_at: "2000-01-01T00:00:00.000Z" }).where("repo", "=", "app").where("number", "=", 1));
    await sync();
    await sync();
    const after = (await loadFacts(db, item, START)) as PrFacts;
    assert.equal(after.ci.forkRunsAwaiting, false, "the run waits for nothing at this head");
    const n = next(after);
    assert.ok(n.type !== "wait" || !n.effects.some((e) => e.kind === "approve-runs"), JSON.stringify(n));
    await enqueue(db, [{ item, as: null, key: `${forkApprovalKey(item, HEAD)}:again`, kind: "approve-runs", head: HEAD }], START);
    await effectsStep(db, START);
    assert.equal(approvals, 1, "an approve-runs effect at this head does not ask GitHub again");
  } finally {
    installEffectWriters({});
    await t.close();
  }
});

test("a reply in several pieces is posted piece by piece in order; a resend after a failed piece posts only the pieces not yet posted", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const posted: string[] = [];
    let failOn: string | null = "second piece";
    const exec: Exec = async (_cmd, args, opts) => {
      if (args.includes("--paginate")) {
        // A resend's look for the earlier pieces by their markers.
        const marker = /autocraft-effect:[^"]*?-->/.exec(args.join(" "))?.[0] ?? "";
        const hit = posted.findIndex((b) => marker !== "" && b.includes(marker.replace(/\\"?$/, "")));
        return { code: 0, stdout: hit >= 0 ? `${hit + 1} https://github.com/${TEST_OWNER}/app/pull/1#issuecomment-${hit + 1}\n` : "", stderr: "" };
      }
      if (!args.includes("comment")) return { code: 0, stdout: "[]", stderr: "" };
      const input = opts?.input ?? "";
      if (failOn && input.includes(failOn)) return { code: 1, stdout: "", stderr: "rate limited" };
      posted.push(input);
      return { code: 0, stdout: `https://github.com/${TEST_OWNER}/app/pull/1#issuecomment-${posted.length}\n`, stderr: "" };
    };
    installEffectWriters(coreWriters({ exec }));
    await enqueue(db, [{ item, as: null, key: "reply:2", kind: "comment", body: "first piece", more: ["second piece", "third piece"], note: { kind: "reply", model: null } }], START);
    await effectsStep(db, START);
    assert.equal(posted.length, 1, "the pieces after a failed one are not posted");
    assert.ok(posted[0]!.includes("first piece"));
    failOn = null;
    await effectsStep(db, new Date(Date.parse(START) + 24 * 3_600_000).toISOString());
    assert.deepEqual(posted.map((b) => /first|second|third/.exec(b)?.[0]), ["first", "second", "third"], "each piece once, in order");
  } finally {
    installEffectWriters({});
    await t.close();
  }
});

test("a run whose end was written but whose event was lost still ends its task", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, START);
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: START }));
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: START });
    // The run's end is written; the job dies before the reducer gets the event.
    assert.ok(await endRun(db, run.id, { end: "outcome", outcome: "nothing-to-do", result: { summary: "nothing to change" } }, { at: START }));
    assert.equal((await loadTask(db, task.id))?.state, "running");
    await taskStep(db, START, {}, { taskId: task.id });
    assert.notEqual((await loadTask(db, task.id))?.state, "running");
  } finally {
    await t.close();
  }
});

test("a do run that ends failed with a cannot of no detail asks a question with text, not a null one", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const task = await insertTask(db, { item, kind: "do", scope: "push", pushes: true, instruction: "Fix the export", trigger: {}, requestedBy: null, headAtStart: HEAD }, START);
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: START }));
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: START });
    // A run end as written while do still kept any cannot: here a rule whose text is its detail, and no detail.
    const cannot = { rule: "human-review" } as CannotBlock;
    assert.ok(await endRun(db, run.id, { end: "outcome", outcome: "failed", why: "the session stopped", result: { summary: "the session stopped" }, cannot }, { at: START }));
    await taskStep(db, START, {}, { taskId: task.id });
    assert.notEqual((await loadTask(db, task.id))?.state, "running");
    // The question is asked with the run's why (the test PR has no accepted head, so its cause ends it again at once).
    const question = (await questionsOf(db, item)).find((x) => x.kind === "cannot" && x.taskId === task.id);
    assert.ok(question?.text, `no question with text: ${JSON.stringify(question)}`);
    assert.match(question.text, /the session stopped/);
    assert.deepEqual(await inboxRows(db), []);

    // A do report's cannot other than a protected file with its detail ends as a plain failed try.
    for (const text of ['{"outcome":"failed","summary":"x","cannot":{"rule":"lint-timeout"}}', '{"outcome":"failed","summary":"x","cannot":{"rule":"protected-file","detail":" "}}']) {
      const parsed = parseReport(text);
      assert.ok("report" in parsed, text);
      const end = KINDS.do.end(task, parsed.report);
      assert.ok(end.end === "outcome" && end.outcome === "failed" && !end.cannot, `${text}: ${JSON.stringify(end)}`);
    }
    const kept = parseReport('{"outcome":"failed","summary":"x","cannot":{"rule":"protected-file","detail":".github/workflows/ci.yml"}}');
    assert.ok("report" in kept);
    const end = KINDS.do.end(task, kept.report);
    assert.ok(end.end === "outcome" && end.outcome === "failed" && end.cannot?.detail === ".github/workflows/ci.yml");
  } finally {
    await t.close();
  }
});

test("an event the reducer keeps failing on stays one inbox row and shows in health", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, START);
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: START }));
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: START });
    assert.ok(await endRun(db, run.id, { end: "outcome", outcome: "nothing-to-do", result: { summary: "nothing to change" } }, { at: START }));
    // Every application of the run's end fails: its history line is refused.
    const raw = await t.open();
    await raw.script("CREATE TRIGGER refuse_end BEFORE INSERT ON item_events WHEN NEW.kind = 'run-ended' BEGIN SELECT RAISE(ABORT, 'refused'); END");
    const coreInboxes = async (nowMs: number) => (await computeChecks(db, nowMs)).filter((c) => c.id === "core-inbox" || c.id.startsWith("core-inbox:"));
    const coreInbox = async (nowMs: number) => (await coreInboxes(nowMs)).find((c) => c.repo === item.repo || c.state === "ok");
    // Resends alone, however many, use up none of the row's retries.
    await taskStep(db, START, {}, { taskId: task.id });
    const sent = await inboxRows(db);
    for (let i = 0; i < 4; i++) await taskStep(db, START, {}, { taskId: task.id });
    assert.deepEqual(await inboxRows(db), sent);
    let tries = 0;
    for (let i = 0; i < 3; i++) {
      // The task step sends the lost end again, and the drain retries the row past its backoff.
      await taskStep(db, START, {}, { taskId: task.id });
      await drainInbox(db, "2999-01-01T00:00:00.000Z");
      const rows = await inboxRows(db);
      assert.equal(rows.length, 1, JSON.stringify(rows));
      assert.ok(rows[0]!.tries > tries, `tries did not grow: ${JSON.stringify(rows)}`);
      tries = rows[0]!.tries;
    }
    assert.equal((await loadTask(db, task.id))?.state, "running");
    const now = Date.now();
    assert.equal((await coreInbox(now))?.state, "warn");
    const late = await coreInbox(now + THRESHOLDS.inboxStuckFailMs + 1);
    assert.equal(late?.state, "fail");
    assert.match(late?.text ?? "", /app#1/);
    assert.match(late?.text ?? "", /refused/);

    // An older stuck event of another repo has a check of its own, so a viewer who cannot see that repo still sees this one.
    const old = new Date(0).toISOString();
    const [other] = await db.write(() => addInbox(db, [{ item: { repo: "other", number: 2 }, at: old, kind: "closed", by: null }], old, old));
    await retryInbox(db, other!, { tries: 1, nextAt: old, at: old, error: "refused" });
    assert.deepEqual((await coreInboxes(now)).map((c) => c.repo).sort(), [item.repo, "other"].sort());
    await removeInbox(db, other!);

    await raw.script("DROP TRIGGER refuse_end");
    await taskStep(db, START, {}, { taskId: task.id });
    assert.notEqual((await loadTask(db, task.id))?.state, "running");
    assert.deepEqual(await inboxRows(db), []);
    assert.equal((await coreInbox(Date.now()))?.state, "ok");
  } finally {
    await t.close();
  }
});

async function openLateImplementRun(t: Awaited<ReturnType<typeof testDatabase>>) {
  const { db } = await startedPr(t);
  const q = queryDb(db);
  const issue = { repo: "app", number: 5 };
  const pr = { repo: "app", number: 9 };
  await q.run(q.k.insertInto("main.items").values([
    { repo: "app", number: issue.number, kind: "issue", state: "OPEN", title: "Export to PNG", author: "rae", created_at: START, updated_at: START },
    { repo: "app", number: pr.number, kind: "pr", state: "OPEN", title: "Add PNG export", author: "autocraft", additions: 5, deletions: 0, head_oid: HEAD, head_ref: "png", head_repo: `${TEST_OWNER}/app`, base_ref: "main", created_at: START, updated_at: START },
  ]));
  const part = (n: number, title: string) => ({ n, title, source: "person" as const, blocking: false, state: "planned" as const });
  const late = part(2, "Keep the alpha channel");
  const by = { login: "maint", at: START, via: "github" as const };
  const row = await ensureItemRow(db, issue, "issue", START);
  assert.ok(await writeItemRow(db, { ...row, state: "working", goal: "merge", started: by, approved: by, parts: [part(1, "Export at 2x scale"), late] }, row.version));
  const task = await insertTask(db, { item: issue, kind: "implement", scope: null, pushes: true, instruction: "", trigger: {}, requestedBy: null, headAtStart: HEAD }, START);
  assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: START }));
  const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: START });
  const pushed: RunEnd = { end: "outcome", outcome: "pushed", pushedHead: HEAD, result: { summary: "Add PNG export", openedPr: pr.number, fixedParts: [1] } };
  return { db, issue, pr, late, task, run, pushed };
}

test("a late instruction reaches the PR when the run's end and the issue's reduce fail to write together", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, issue, pr, late, task, pushed } = await openLateImplementRun(t);

    // The first write after the run (the end with the issue's reduce) fails once its work is done, so all of it rolls back.
    let armed = false, failed = 0;
    const flaky = new Proxy(db, {
      get: (target, k) => {
        if (k === "write" && armed) {
          armed = false;
          return async (fn: () => Promise<unknown>, opts?: unknown) => target.write(async () => { await fn(); failed++; throw new Error("the write failed"); }, opts as never);
        }
        const v: unknown = Reflect.get(target, k);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const implement = { ...KINDS.implement, run: async (): Promise<RunEnd> => {
      armed = true;
      return pushed;
    } };
    await taskStep(flaky, START, { kinds: { implement } }, { taskId: task.id, job: { id: 1, resumes: 1 } });

    assert.equal(failed, 1, "the combined write failed");
    const planned = (await loadItemRow(db, pr))?.parts.filter((p) => p.source === "person" && p.state === "planned").map((p) => p.title);
    assert.deepEqual(planned, [late.title], "the PR plans the instruction that came after the push");
    const after = await loadItemRow(db, issue);
    assert.equal(after?.parts.find((p) => p.n === late.n)?.handedTo, pr.number, "the issue marks it handed to the PR");
    assert.notEqual((await loadTask(db, task.id))?.state, "running", "the run's end applied");
  } finally {
    await t.close();
  }
});

test("a late hand-over does not commit on the PR when the run already ended before finish writes", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, issue, pr, late, task, run, pushed } = await openLateImplementRun(t);

    const earlier: RunEnd = { end: "infra", layer: "runner", error: "lost" };
    const implement = { ...KINDS.implement, run: async (): Promise<RunEnd> => {
      assert.ok(await endRun(db, run.id, earlier, { at: START }));
      return pushed;
    } };
    await taskStep(db, START, { kinds: { implement } }, { taskId: task.id, job: { id: 1, resumes: 1 } });

    assert.equal(await loadItemRow(db, pr), null, "the PR receives no hand-over when the run already ended");
    assert.equal((await loadItemRow(db, issue))?.parts.find((p) => p.n === late.n)?.handedTo, undefined, "the issue does not mark the part handed");
    assert.deepEqual((await loadRun(db, run.id))?.end, earlier, "the earlier end stays on the run");
  } finally {
    await t.close();
  }
});

test("a late hand-over does not commit on the PR when the run ends between a failed finish write and its retry", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, issue, pr, late, task, run, pushed } = await openLateImplementRun(t);

    const earlier: RunEnd = { end: "infra", layer: "runner", error: "lost" };
    let armed = false, failed = 0;
    const flaky = new Proxy(db, {
      get: (target, k) => {
        if (k === "write" && armed) {
          armed = false;
          return async (fn: () => Promise<unknown>, opts?: unknown) => {
            try {
              return await target.write(async () => { await fn(); failed++; throw new Error("the write failed"); }, opts as never);
            } catch (e) {
              assert.ok(await endRun(target, run.id, earlier, { at: START }));
              throw e;
            }
          };
        }
        const v: unknown = Reflect.get(target, k);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const implement = { ...KINDS.implement, run: async (): Promise<RunEnd> => {
      armed = true;
      return pushed;
    } };
    await taskStep(flaky, START, { kinds: { implement } }, { taskId: task.id, job: { id: 1, resumes: 1 } });

    assert.equal(failed, 1, "the combined write failed");
    assert.equal(await loadItemRow(db, pr), null, "the retry commits no hand-over on the PR when the run already ended");
    assert.equal((await loadItemRow(db, issue))?.parts.find((p) => p.n === late.n)?.handedTo, undefined, "the issue does not mark the part handed");
    assert.deepEqual((await loadRun(db, run.id))?.end, earlier, "the earlier end stays on the run");
  } finally {
    await t.close();
  }
});

test("a late hand-over rolls back in finish and endAlone when the run ends after the open check", async () => {
  const earlier: RunEnd = { end: "infra", layer: "runner", error: "lost" };
  for (const path of ["finish", "endAlone"] as const) {
    const t = await testDatabase("", "sqlite");
    try {
      const { db, issue, pr, late, task, run, pushed } = await openLateImplementRun(t);
      let armed = false, depth = 0, outerWrites = 0, raced = false, prSeenInTx = false;
      const racing = new Proxy(db, {
        get: (target, k) => {
          if (k === "write" && armed) {
            return async (fn: () => Promise<unknown>, opts?: unknown) => {
              depth++;
              const isOuter = depth === 1;
              if (isOuter) outerWrites++;
              try {
                if (isOuter && path === "endAlone" && outerWrites === 1) {
                  return await target.write(async () => { await fn(); throw new Error("combined write failed"); }, opts as never);
                }
                const targetOuter = path === "finish" ? 1 : 2;
                if (!isOuter && outerWrites === targetOuter && !raced) {
                  raced = true;
                  return await target.write(async () => {
                    const out = await fn();
                    prSeenInTx = (await loadItemRow(target, pr)) !== null;
                    assert.ok(await endRun(target, run.id, earlier, { at: START }));
                    return out;
                  }, opts as never);
                }
                return await target.write(fn, opts as never);
              } finally {
                depth--;
              }
            };
          }
          const v: unknown = Reflect.get(target, k);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const implement = { ...KINDS.implement, run: async (): Promise<RunEnd> => {
        armed = true;
        return pushed;
      } };
      await taskStep(racing, START, { kinds: { implement } }, { taskId: task.id, job: { id: 1, resumes: 1 } });

      assert.equal(raced, true, `${path}: handLate's nested write ran after the pre-check`);
      assert.equal(prSeenInTx, true, `${path}: handLate wrote the PR row before endRun found the run ended`);
      assert.equal(await loadItemRow(db, pr), null, `${path}: RunAlreadyEnded rolled back the PR hand-over`);
      assert.equal((await loadItemRow(db, issue))?.parts.find((p) => p.n === late.n)?.handedTo, undefined, `${path}: the issue does not mark the part handed`);
      assert.equal((await loadRun(db, run.id))?.end, null, `${path}: RunAlreadyEnded returned false without falling back to bare endRun`);
    } finally {
      await t.close();
    }
  }
});

test("a late end of a task's older run moves nothing while a newer run of the task is open", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, START);
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: START }));
    const older = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: START });
    assert.ok(await endRun(db, older.id, { end: "outcome", outcome: "failed", why: "the session failed" }, { at: START }));
    // The task was queued again without that end, and a Task Runner claimed it before the end's event arrived.
    const at = "2026-12-01T08:40:00.000Z";
    const newer = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: at });
    await reduceItem(db, { item, at, kind: "run-ended", taskId: task.id, runId: older.id });
    const after = await loadTask(db, task.id);
    assert.equal(after?.state, "running", "the newer run's try goes on");
    assert.equal(after?.tries, task.tries, "the older run's failure is not counted again");
    assert.equal((await loadRun(db, newer.id))?.endedAt, null);
  } finally {
    await t.close();
  }
});

test("a task stopped by AutoCraft's own fault waits for a deploy of new code, with no backoff and no try", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    // The first item step under this code releases the faults recorded before it.
    await itemStep(db, START, { codeVersion: "v1" });
    const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, START);
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: START }));
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: START });
    const at = "2026-12-01T08:05:00.000Z";
    const error = "AutoCraft's own fault: the seed names no commit";
    assert.ok(await endRun(db, run.id, { end: "fault", error }, { at }));
    await emit(db, { item, at, kind: "run-ended", taskId: task.id, runId: run.id });

    const held = await loadItemRow(db, item);
    assert.equal(held?.wait?.kind, "infra", JSON.stringify(held?.wait));
    assert.equal(held?.wait?.ref, "harness");
    const queued = await loadTask(db, task.id);
    assert.equal(queued?.state, "queued");
    assert.equal(queued?.tries, task.tries);
    assert.equal(queued?.infraFailures, task.infraFailures);
    assert.equal(queued?.notBefore ?? null, null);

    // The hourly re-check keeps it waiting, and so does a restart of the same code (another handle); new code releases it.
    await itemStep(db, "2026-12-01T09:10:00.000Z", { codeVersion: "v1" });
    assert.equal((await loadItemRow(db, item))?.wait?.ref, "harness");
    const next = await t.open({ app: true });
    await itemStep(next, "2026-12-01T09:20:00.000Z", { codeVersion: "v1" });
    assert.equal((await loadItemRow(next, item))?.wait?.ref, "harness");
    await itemStep(next, "2026-12-01T09:30:00.000Z", { codeVersion: "v2" });
    assert.notEqual((await loadItemRow(next, item))?.wait?.ref, "harness");
  } finally {
    await t.close();
  }
});

test("a task whose source is over the size limit waits on one named wait, with no backoff, try or new run, until the limit is raised", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    await itemStep(db, START, { codeVersion: "v1" });
    const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, START);
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: START }));
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: START });
    const at = "2026-12-01T08:05:00.000Z";
    const MIB = 1024 ** 2;
    const end = { end: "source-size" as const, head: HEAD, on: "pr" as const, bytes: 991 * MIB, limitBytes: 512 * MIB, setting: "source_max_mib", error: "the source of app@aaaaaaaa is 991 MiB, over the 512 MiB source size limit (setting source_max_mib)" };
    // The instance's limit is below the source.
    await setSourceMaxMib(db, null, 512, "test");
    assert.ok(await endRun(db, run.id, end, { at }));
    assert.deepEqual((await loadRun(db, run.id))?.end, end, "the end reads back as it was written");
    await emit(db, { item, at, kind: "run-ended", taskId: task.id, runId: run.id });

    const held = await loadItemRow(db, item);
    assert.equal(held?.wait?.kind, "paused", JSON.stringify(held?.wait));
    assert.equal(held?.wait?.ref, "source-size:app");
    const queued = await loadTask(db, task.id);
    assert.equal(queued?.state, "queued");
    assert.equal(queued?.tries, task.tries);
    assert.equal(queued?.infraFailures, task.infraFailures);
    assert.equal(queued?.notBefore ?? null, null);

    // Later item steps keep it there and start no run.
    for (const m of [20, 40, 80]) await itemStep(db, new Date(Date.parse(at) + m * 60_000).toISOString(), { codeVersion: "v1" });
    assert.equal((await loadItemRow(db, item))?.wait?.ref, "source-size:app");
    assert.equal((await loadTask(db, task.id))?.state, "queued");
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    assert.equal((await q.all(q.k.selectFrom("main.task_runs").select("id").where("task_id", "=", task.id))).length, 1, "no new run");

    // The repo's own limit, raised above the source, re-checks the item at once.
    await setSourceMaxMib(db, "app", 2048, "test");
    assert.notEqual((await loadItemRow(db, item))?.wait?.ref, "source-size:app", JSON.stringify((await loadItemRow(db, item))?.wait));
  } finally {
    await t.close();
  }
});

test("a task whose seed AutoCraft's clone cannot complete waits on one named wait, with no backoff, try or new run", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    await itemStep(db, START, { codeVersion: "v1" });
    const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, START);
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: START }));
    const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: START });
    const at = "2026-12-01T08:05:00.000Z";
    const missing = ["b".repeat(40), "c".repeat(40)];
    const end = { end: "clone-incomplete" as const, head: HEAD, on: "pr" as const, missing, lacks: 2, error: `AutoCraft's clone of app lacks 2 objects of aaaaaaaa (${missing.join(", ")}), and fetching the commit again did not bring them` };
    assert.ok(await endRun(db, run.id, end, { at }));
    assert.deepEqual((await loadRun(db, run.id))?.end, end, "the end reads back as it was written");
    await emit(db, { item, at, kind: "run-ended", taskId: task.id, runId: run.id });

    const held = await loadItemRow(db, item);
    assert.equal(held?.wait?.kind, "paused", JSON.stringify(held?.wait));
    assert.equal(held?.wait?.ref, "clone:app");
    assert.ok(held?.wait?.kind === "paused" && held.wait.detail.by === "clone-incomplete" && held.wait.detail.missing.length === 2, JSON.stringify(held?.wait));
    const queued = await loadTask(db, task.id);
    assert.equal(queued?.state, "queued");
    assert.equal(queued?.tries, task.tries);
    assert.equal(queued?.infraFailures, task.infraFailures);
    assert.equal(queued?.notBefore ?? null, null);

    // Later item steps keep it there and start no run.
    for (const m of [20, 40, 80]) await itemStep(db, new Date(Date.parse(at) + m * 60_000).toISOString(), { codeVersion: "v1" });
    assert.equal((await loadItemRow(db, item))?.wait?.ref, "clone:app");
    assert.equal((await loadTask(db, task.id))?.state, "queued");
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    assert.equal((await q.all(q.k.selectFrom("main.task_runs").select("id").where("task_id", "=", task.id))).length, 1, "no new run");
  } finally {
    await t.close();
  }
});

test("a task whose toolchain image lacks packages the gate installs waits on one named wait until the image changes, then runs once", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const OLD = "registry.example/rust-stable@sha256:" + "1".repeat(64), NEW = "registry.example/rust-stable@sha256:" + "2".repeat(64);
    await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { toolchainImages: { "rust-stable": OLD } } }, "op");
    await itemStep(db, START, { codeVersion: "v1" });
    const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, START);
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    const runsOf = async () => (await q.all(q.k.selectFrom("main.task_runs").select("id").where("task_id", "=", task.id))).length;
    const endOn = async (image: string, at: string) => {
      assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at }));
      const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: at });
      const end = { end: "packages-missing" as const, toolchain: "rust-stable", image, packages: ["ffmpeg"], error: `lint task 7: the lint task failed before any step ran: packages missing: toolchain rust-stable, image ${image}, packages ffmpeg; build pods cannot install packages` };
      assert.ok(await endRun(db, run.id, end, { at }));
      assert.deepEqual((await loadRun(db, run.id))?.end, end, "the end reads back as it was written");
      await emit(db, { item, at, kind: "run-ended", taskId: task.id, runId: run.id });
    };
    const at = "2026-12-01T08:05:00.000Z";
    await endOn(OLD, at);

    const held = await loadItemRow(db, item);
    assert.equal(held?.wait?.kind, "paused", JSON.stringify(held?.wait));
    assert.equal(held?.wait?.ref, "packages:app");
    assert.ok(held?.wait?.kind === "paused" && held.wait.detail.by === "packages" && held.wait.detail.image === OLD && held.wait.detail.packages.includes("ffmpeg"), JSON.stringify(held?.wait));
    const queued = await loadTask(db, task.id);
    assert.equal(queued?.state, "queued");
    assert.equal(queued?.tries, task.tries);
    assert.equal(queued?.infraFailures, task.infraFailures);
    assert.equal(queued?.notBefore ?? null, null);

    // Later item steps keep it there and start no run; a write that leaves the image as it is keeps it too.
    for (const m of [20, 40, 80]) await itemStep(db, new Date(Date.parse(at) + m * 60_000).toISOString(), { codeVersion: "v1" });
    await updateEnv(db, "pods", { settings: { toolchainImages: { "rust-stable": OLD } } }, "op");
    assert.equal((await loadItemRow(db, item))?.wait?.ref, "packages:app");
    assert.equal((await loadTask(db, task.id))?.state, "queued");
    assert.equal(await runsOf(), 1, "no new run");

    // A new image re-checks the item at once: the task may be claimed again.
    await updateEnv(db, "pods", { settings: { toolchainImages: { "rust-stable": NEW } } }, "op");
    assert.notEqual((await loadItemRow(db, item))?.wait?.ref, "packages:app", JSON.stringify((await loadItemRow(db, item))?.wait));
    assert.equal((await loadTask(db, task.id))?.state, "queued");

    // The new image lacks them too: the run holds again rather than counting as an infra failure.
    await endOn(NEW, "2026-12-01T10:00:00.000Z");
    const again = await loadItemRow(db, item);
    assert.ok(again?.wait?.kind === "paused" && again.wait.ref === "packages:app" && again.wait.detail.by === "packages" && again.wait.detail.image === NEW, JSON.stringify(again?.wait));
    const after = await loadTask(db, task.id);
    assert.equal(after?.state, "queued");
    assert.equal(after?.infraFailures, task.infraFailures);
    assert.equal(after?.notBefore ?? null, null);
  } finally {
    await t.close();
  }
});

test("a task waiting on a cluster failure runs again when the cluster answers, without a deploy; AutoCraft's own fault still waits for one", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    await q.run(q.k.insertInto("main.items").values({ repo: "app", number: 2, kind: "pr", state: "OPEN", title: "Fix another", author: "someone", additions: 5, deletions: 0, head_oid: HEAD, head_ref: "fix2", head_repo: "someone/app", base_ref: "main", created_at: START, updated_at: START }));
    const other = { repo: "app", number: 2 };
    const row2 = await ensureItemRow(db, other, "pr", START);
    assert.ok(await writeItemRow(db, { ...row2, state: "working", goal: "review", started: { login: "maint", at: START, via: "github" } }, row2.version));
    await itemStep(db, START, { codeVersion: "v1" });
    const at = (minutes: number) => new Date(Date.parse(START) + minutes * 60_000).toISOString();
    const spec = { kind: "review" as const, scope: "full" as const, pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD };
    let tryNo = 0;
    const end = async (on: ItemKey, taskId: number, ended: string, how: { end: "infra"; layer: "cluster"; error: string } | { end: "fault"; error: string }) => {
      assert.ok(await moveTask(db, taskId, ["queued"], { state: "running", at: ended }));
      const run = await insertRun(db, { taskId, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: ended });
      assert.ok(await endRun(db, run.id, how, { at: ended }));
      await emit(db, { item: on, at: ended, kind: "run-ended", taskId, runId: run.id });
      tryNo++;
    };
    const cluster = { end: "infra" as const, layer: "cluster" as const, error: "POST /api/v1/namespaces/craft/pods: HTTP 503 apiserver not ready" };
    const task = await insertTask(db, { item, ...spec }, START);
    for (const m of [1, 3, 5, 7]) await end(item, task.id, at(m), cluster);
    const faulted = await insertTask(db, { item: other, ...spec }, START);
    await end(other, faulted.id, at(7), { end: "fault", error: "AutoCraft's own fault: the seed names no commit" });
    const wait = async (on: ItemKey) => (await loadItemRow(db, on))?.wait;
    assert.equal((await wait(item))?.kind, "infra", JSON.stringify(await wait(item)));
    assert.equal((await wait(item))?.ref, "cluster");
    assert.equal((await wait(other))?.ref, "harness");

    // The cluster's check passes from the first step on, under the same code.
    const passing = { codeVersion: "v1", probe: async (_db: Db, layers: readonly string[]) => new Map(layers.filter((l) => l === "cluster").map((l) => [l as "cluster", true])) };
    await itemStep(db, at(10), passing);
    const early = await wait(item);
    assert.ok(early?.kind === "infra" && early.ref === "cluster" && early.detail.until !== undefined && early.detail.until > at(10), `the backoff after the failure holds it first: ${JSON.stringify(early)}`);
    const firstBackoff = Date.parse(early.detail.until!) - Date.parse(at(7));
    let minute = 10;
    // Released from the cluster, it goes on to what holds it next (here: no workspace environment in the test database).
    while ((await wait(item))?.ref === "cluster" && minute < 60) await itemStep(db, at((minute += 6)), passing);
    assert.notEqual((await wait(item))?.ref, "cluster", `a passing cluster check released it within the hour: ${JSON.stringify(await wait(item))}`);
    assert.ok(minute < 60);
    assert.equal((await loadTask(db, task.id))?.infraFailures, 4, "the failure count is kept");
    assert.equal((await wait(other))?.ref, "harness", "a passing cluster check does not release AutoCraft's own fault");

    // A fifth cluster failure waits again, with a longer backoff.
    await end(item, task.id, at(minute + 1), cluster);
    const again = await wait(item);
    assert.ok(again?.kind === "infra" && again.ref === "cluster" && again.detail.until !== undefined, JSON.stringify(again));
    assert.ok(Date.parse(again.detail.until!) - Date.parse(at(minute + 1)) > firstBackoff);

    // Only new code releases AutoCraft's own fault.
    await itemStep(db, at(minute + 6), { ...passing, codeVersion: "v2" });
    assert.notEqual((await wait(other))?.ref, "harness");
  } finally {
    await t.close();
  }
});

test("a layer's health flip is seen once across processes, and its check runs only while something needs it", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const row = (await loadItemRow(db, item))!;
    const wait = { kind: "infra" as const, ref: "github" as const, since: START, detail: { layer: "github" as const } };
    assert.ok(await writeItemRow(db, { ...row, state: "waiting", wait }, row.version));
    let checks = 0;
    const github = (healthy: boolean) => ({ codeVersion: "v1", probe: async () => (checks++, new Map([["github" as const, healthy]])) });
    await itemStep(db, START, github(false));
    assert.equal(await layerHealthy("github", db), false);
    // Another process finds it healthy again: the flip is reported once, then nothing waits on the layer.
    const other = await t.open({ app: true });
    const back = await itemStep(other, "2026-12-01T08:06:00.000Z", github(true));
    assert.ok(back.did > 0);
    assert.equal(await layerHealthy("github", db), true);
    const fresh = (await loadItemRow(db, item))!;
    assert.ok(await writeItemRow(db, { ...fresh, state: "working", wait: null }, fresh.version));
    const before = checks;
    await itemStep(db, "2026-12-01T08:20:00.000Z", github(true));
    assert.equal(checks, before);
  } finally {
    await t.close();
  }
});

test("status comments render only for started items and comments still open, never for a final one", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    const idle = { repo: "app", number: 2 }, closed = { repo: "app", number: 3 }, commented = { repo: "app", number: 4 };
    for (const i of [idle, closed, commented]) await ensureItemRow(db, i, "pr", START);
    const c = (await loadItemRow(db, closed))!;
    assert.ok(await writeItemRow(db, { ...c, state: "closed", started: { login: "maint", at: START, via: "github" } }, c.version));
    const status = (number: number, line: string, final: number) => ({ repo: "app", number, comment_id: String(number), line, final, updated_at: START });
    await q.run(q.k.insertInto("main.pr_status_comments").values([status(3, "Closed", 1), status(4, "Waiting", 0)]));
    const keys = (await statusCandidates(db)).map((x) => itemId(x.item));
    assert.deepEqual(keys, [itemId(item), itemId(commented)]);
    assert.deepEqual((await statusCandidates(db, { changedSince: "2027-01-01T00:00:00.000Z" })).map((x) => itemId(x.item)), []);
  } finally {
    await t.close();
  }
});

test("waits past their bound tell their holder once: the approver daily for a runner, the person once for a sign-in", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const row = (await loadItemRow(db, item))!;
    const approved = { ...row, state: "waiting" as const, approved: { login: "ann", at: START, via: "github" as const } };
    const runner = (number: number, since: string) => ({
      ...approved, item: { repo: "app", number },
      wait: { kind: "runner" as const, ref: "login:ann" as const, since, detail: { task: "review" as const, login: "ann" } },
    });
    const access = { ...approved, item: { repo: "app", number: 4 }, wait: { kind: "access" as const, ref: "login:bob" as const, since: START, detail: { login: "bob", write: "merge" as const } } };
    const now = "2026-12-01T09:00:00.000Z";
    const fresh = runner(3, "2026-12-01T08:50:00.000Z");
    const first = overdueNotices([runner(1, START), runner(2, START), fresh, access], now);
    // Two of ann's items are past 30 minutes: one notice names both; bob's sign-in is not a day old yet.
    assert.deepEqual(first.map((e) => e.kind === "notify" && e.login), ["ann"]);
    assert.match(first[0]!.kind === "notify" ? first[0]!.text : "", /app#1, app#2/);
    const later = overdueNotices([runner(1, START), runner(2, START), fresh, access], "2026-12-01T20:00:00.000Z");
    assert.equal(later.find((e) => e.kind === "notify" && e.login === "ann")?.key, first[0]!.key, "a second notice the same day");
    const nextDay = overdueNotices([runner(1, START), access], "2026-12-02T09:00:00.000Z");
    assert.notEqual(nextDay.find((e) => e.kind === "notify" && e.login === "ann")?.key, first[0]!.key);
    const bob = nextDay.find((e) => e.kind === "notify" && e.login === "bob");
    assert.ok(bob);
    assert.equal(overdueNotices([access], "2026-12-05T09:00:00.000Z")[0]?.key, bob.key, "a sign-in wait tells once");
  } finally {
    await t.close();
  }
});

test("a Discord-sent reply effect reaches the Discord writer through installEffectWriters", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const sent: { channel: string; body: any }[] = [];
    installEffectWriters(coreWriters({ discord: () => ({ createMessage: async (channel: string, body: any) => { sent.push({ channel, body }); return { id: "1" } as never; }, startThread: async () => ({ id: "2" }) }), discordKeys: () => null }));
    await enqueue(db, [{ item, as: null, key: "reply:d1", kind: "reply", via: "discord", ref: replyRef({ guildId: "11", channelId: "22", messageId: "33" }), body: "Answer." }], START);
    await effectsStep(db, START);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.channel, "22");
    assert.deepEqual((await effectsOf(db, item)).filter((e) => e.effect.key === "reply:d1").map((e) => e.state), ["done"]);
  } finally {
    installEffectWriters({});
    await t.close();
  }
});

test("review runs cancelled during their try leave the next review's infra counts at the head unchanged and are no step failure", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const { db, item } = await startedPr(t);
    const reviewAt = async () => (await triesAt(db, item, HEAD, null)).review;
    const before = await reviewAt();
    const open = async (callId: string | null = null) => {
      const task = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, START);
      assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: START }));
      const run = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "maint", helper: null }, callId, workspaceId: null, claimedAt: START });
      return { task, run };
    };
    const runs: number[] = [], tasks: number[] = [];
    // The runs end an hour after the claim, which the self-evaluation reads below.
    const END = "2026-12-01T09:00:00.000Z", now = () => END;
    // Cancelled while the try runs: the session finds the task no longer running before its next turn.
    const cancelledDuring: KindModule = { ...KINDS.review, run: async (d, task) => {
      assert.ok(await moveTask(d, task.id, ["running"], { state: "cancelled", at: START }));
      throw new TaskStoppedError(task.id, "cancelled");
    } };
    for (let i = 0; i < 3; i++) {
      const { task, run } = await open();
      await taskStep(db, START, { now, kinds: { review: cancelledDuring } }, { taskId: task.id, job: { id: 1, resumes: 1 } });
      runs.push(run.id);
      tasks.push(task.id);
    }
    // Cancelled while its run was open and its job gone: the next job loses the run.
    for (let i = 0; i < 3; i++) {
      const { task, run } = await open();
      assert.ok(await moveTask(db, task.id, ["running"], { state: "cancelled", at: START }));
      await taskStep(db, START, { now }, { taskId: task.id });
      runs.push(run.id);
      tasks.push(task.id);
    }
    // Cancelled after the next job read the task, while it looks for the run's last call: the run still ends as cancelled.
    {
      const { task, run } = await open("999");
      const earlierCall = async (d: Db) => {
        assert.ok(await moveTask(d, task.id, ["running"], { state: "cancelled", at: START }));
        return "ended" as const;
      };
      await taskStep(db, START, { now, session: { ...sessionDeps, earlierCall } }, { taskId: task.id });
      runs.push(run.id);
      tasks.push(task.id);
    }
    for (const id of runs) assert.equal((await loadRun(db, id))?.end?.end, "cancelled", `run ${id}`);
    for (const id of tasks) assert.equal((await loadTask(db, id))?.state, "cancelled", `task ${id}`);
    const q = queryDb(db);
    const ended = await q.all(q.k.selectFrom("main.item_events").select("line").where("event_key", "in", runs.map((id) => `run-ended:${id}`)));
    assert.equal(ended.length, runs.length, "each cancelled run writes its history line");
    for (const e of ended) assert.match(e.line ?? "", /cancelled/, "the line says the task was cancelled");
    const after = await reviewAt();
    assert.deepEqual([after?.infra ?? 0, after?.infraBound ?? 0, after?.lastLayer], [before?.infra ?? 0, before?.infraBound ?? 0, before?.lastLayer], "cancelled runs count toward no infra failure");
    const since = Date.parse(START) - 3_600_000;
    const facts = await loadEvalFacts(db, { sinceMs: since, mergedSinceMs: since, buildsSinceMs: since });
    assert.ok(facts.taskRuns.filter((r) => runs.includes(r.id) && r.endedAt !== null).length === runs.length, "the self-evaluation reads the cancelled runs");
    assert.deepEqual(detect({ facts, checks: [], nowMs: Date.parse(END) + 60_000, runnerFreshMs: 0 }).filter((g) => g.detector === "step-failing").map((g) => g.key), [], "cancelled runs are no step failure");

    // A stop of the job itself (the pipeline switched off) is still a runner-layer infra failure, and the task is tried again.
    const switchedOff: KindModule = { ...KINDS.review, run: async () => { throw new StoppedError("the pipeline was switched off"); } };
    const { task, run } = await open();
    await taskStep(db, START, { now, kinds: { review: switchedOff } }, { taskId: task.id, job: { id: 1, resumes: 1 } });
    const end = (await loadRun(db, run.id))?.end;
    assert.deepEqual(end?.end === "infra" ? [end.end, end.layer] : end, ["infra", "runner"]);
    assert.ok(((await reviewAt())?.infra ?? 0) > (after?.infra ?? 0), "a switched-off pipeline's stop counts as an infra failure");
  } finally {
    await t.close();
  }
});

test("a maintainer's update pushes beside an open question, which is then checked at the new head; AutoCraft's own work waits for the answer", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await t.open({ app: true });
    const world = simWorld(db, START);
    await coreSimDeps(world);
    const MIN = 60_000;
    let pr: ItemKey | null = null;
    const pushesOn = () => world.github.writes().filter((w) => w.kind === "push" && w.item && itemId(w.item) === itemId(pr!)) as { at: string; askedBy?: string; head?: string }[];
    const q = queryDb(db);
    const questions = () => q.all(q.k.selectFrom("main.questions").select(["id", "text", "asked_at", "answered_at", "withdrawn_at", "state"]).where("repo", "=", pr!.repo).where("number", "=", pr!.number).orderBy("id"));
    let waited: { pushes: number; open: number } | null = null;
    const r = await runScenario(world, {
      name: "update beside a question",
      repos: ["app"],
      maintainers: ["mira"],
      settleMs: 3 * 60 * MIN,
      steps: [
        { atMs: 0, act: async (w) => {
          await w.runners.connect("mira", { slots: 4 });
          pr = await w.github.openPr({ repo: "app", author: "contributor" });
          await w.github.mergeable(pr, "conflicting");
          w.runners.script(pr, "review", [{ outcome: "needs-decision", summary: "Scope.", question: { kind: "decision", text: "Keep the second change?", recommendation: [{ word: "hold" }], options: [] } }]);
        } },
        { atMs: 1 * MIN, act: async (w) => { await w.github.comment(pr!, "mira", `${SIM_MENTION} review and merge`); } },
        // An hour with the question open: AutoCraft's own conflict work waits for the answer.
        { atMs: 61 * MIN, act: async () => { waited = { pushes: pushesOn().length, open: (await questions()).filter((x) => x.state === "open").length }; } },
        { atMs: 62 * MIN, act: async (w) => { await w.github.comment(pr!, "mira", `${SIM_MENTION} update`); } },
      ],
    });
    const detail = `\nviolations: ${JSON.stringify(r.violations)}\nwrites: ${JSON.stringify(pushesOn())}\nquestions: ${JSON.stringify(await questions())}`;
    assert.deepEqual(waited, { pushes: 0, open: 1 }, `nothing pushed while the question was open, before the update${detail}`);
    const all = await questions();
    const first = all[0]!;
    // The update is queued with no wait for the answer.
    const lines = await q.all(q.k.selectFrom("main.item_events").select("line").where("repo", "=", pr!.repo).where("number", "=", pr!.number).where("line", "like", "%Queued%"));
    assert.ok(lines.some((l) => /Queued: /.test(l.line) && !/until question/.test(l.line)), `a plain Queued line${detail}\n${JSON.stringify(lines)}`);
    // The person's push went through while the question was open and unanswered.
    const mine = pushesOn().find((w) => w.askedBy === "mira");
    assert.ok(mine, `the update pushed${detail}`);
    assert.ok(first.asked_at < mine.at && first.answered_at === null && (first.withdrawn_at === null || first.withdrawn_at >= mine.at), `pushed beside the open question${detail}`);
    // Then the question was withdrawn, or an open one names the new head.
    const short = mine.head!.slice(0, 7);
    assert.ok(first.withdrawn_at !== null || all.some((x) => x.state === "open" && x.text.includes(short)), `the question checked at the new head${detail}`);
    // No push of AutoCraft's own work fell inside an open question's time.
    for (const w of pushesOn().filter((p) => p.askedBy === undefined)) {
      assert.ok(!all.some((x) => x.asked_at < w.at && (x.answered_at ?? x.withdrawn_at ?? "9999") > w.at), `AutoCraft's push at ${w.at} while a question was open${detail}`);
    }
    assert.deepEqual(r.violations, [], detail);
    assert.equal(r.sweepCorrections, 0, detail);
  } finally {
    await t.close();
  }
});
