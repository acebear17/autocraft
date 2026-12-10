// The train's car CI on GitHub (src/merge/train/ci.ts): green only on the exact commit with every check ended and passed, the first
// failed job found while its run still goes on, and a car's failing set compared with its base's. GitHub is a fake `gh api`.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { loadCarChecks, loadCars, loadTrain, openBurst, updateCars } from "../src/data/merge/index.ts";
import { savePrHeadFailures, type CheckFailures } from "../src/data/merge/index.ts";
import { REPO_SETTINGS, saveSettings } from "../src/data/control/index.ts";
import { exec, type ExecResult } from "../src/github/exec.ts";
import type { Querier } from "../src/mirror.ts";
import { insertCiRun, loadCiRunsAt, updateCiRun } from "../src/data/build/index.ts";
import { CI_CHECK_NAME } from "../src/autoci/index.ts";
import { decideFailure, RERUN_START_GRACE_MS } from "../src/merge/train/failure.ts";
import { githubCarCi, judgeTip, RERUN_REFUSED_MAX_MS, SILENT_NOTE, TIP_MISSING, type TipFacts } from "../src/merge/train/ci.ts";
import { recordRuns, STALE_RUNS_NOTE } from "../src/merge/ci-approval.ts";
import { ensureItemRow, writeItemRow } from "../src/data/item/index.ts";
import { coreOn } from "./helpers/core.ts";
import { carLines } from "../src/merge/queue-view.ts";
import { newAgainst } from "../src/mainci/no-new.ts";
import type { RerunStart, TrainDeps } from "../src/merge/train/types.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { tmpdir, world } from "./world-db.ts";

const NOW = "2026-12-01T10:10:00.000Z";
const sha = (c: string) => c.repeat(40);
type Tip = { runs?: object[]; checks?: object[]; statuses?: object[]; jobs?: Record<number, object[]> };

/** A fake gh: `tips` by commit, the default branch's rules requiring `required`. */
function fakeGh(tips: Record<string, Tip>, required: string[] = []) {
  const ok = (v: unknown): ExecResult => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
  return async (_cmd: string, args: string[]): Promise<ExecResult> => {
    const path = args[1] ?? "";
    if (path.includes("/rules/branches/")) return ok([{ type: "required_status_checks", parameters: { required_status_checks: required.map((context) => ({ context })) } }]);
    if (path.includes("/protection/")) return { code: 1, stdout: "", stderr: "HTTP 404: Not Found" };
    const runs = /actions\/runs\?head_sha=([0-9a-f]{40})/.exec(path);
    const waiting = (r: object) => !path.includes("status=action_required") || Object.values(r).includes("action_required");
    if (runs) return ok({ workflow_runs: (tips[runs[1]!]?.runs ?? []).filter(waiting).map((r) => ({ head_sha: runs[1], ...r })) });
    const checks = /commits\/([0-9a-f]{40})\/check-runs/.exec(path);
    if (checks) return ok({ check_runs: tips[checks[1]!]?.checks ?? [] });
    const status = /commits\/([0-9a-f]{40})\/status/.exec(path);
    if (status) return ok({ statuses: tips[status[1]!]?.statuses ?? [] });
    const jobs = /actions\/runs\/(\d+)\/jobs/.exec(path);
    if (jobs) for (const t of Object.values(tips)) { const j = t.jobs?.[Number(jobs[1])]; if (j) return ok({ jobs: j }); }
    return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
  };
}

async function setup(tips: Record<string, Tip>, required: string[] = []): Promise<{ db: Db; deps: TrainDeps }> {
  const db = await connectDb(join(tmpdir("train-ci"), "t.db"));
  await putRepos(db, { name: "app", visibility: "public", default_branch: "main" });
  const deps: TrainDeps = { exec: fakeGh(tips, required), querier: {} as Querier, now: () => new Date(NOW), root: tmpdir("train-ci-git"), mainHead: async () => null };
  return { db, deps };
}

const run = (id: number, status: string, conclusion: string | null) => ({ id, name: "CI", workflow_id: 1, event: "pull_request", status, conclusion, created_at: "2026-12-01T10:00:00Z" });
const check = (name: string, status: string, conclusion: string | null, runId = 1, at: string | null = "2026-12-01T10:05:00Z") =>
  ({ name, status, conclusion, completed_at: status === "completed" ? at : null, details_url: `https://github.com/o/app/actions/runs/${runId}/job/9` });
const job = (name: string, status: string, conclusion: string | null, at: string | null = "2026-12-01T10:05:00Z") => ({ name, status, conclusion, completed_at: status === "completed" ? at : null });

test("a tip is green only when every run and check on that exact commit ended and passed, and every required check reported", async () => {
  const tips: Record<string, Tip> = {
    [sha("a")]: { runs: [run(1, "completed", "success")], checks: [check("test", "completed", "success"), check("lint", "completed", "success")] },
    [sha("b")]: { runs: [run(2, "in_progress", null)], checks: [check("test", "completed", "success", 2), check("lint", "in_progress", null, 2)],
      jobs: { 2: [job("test", "completed", "success"), job("lint", "in_progress", null)] } },
    [sha("c")]: { runs: [run(3, "completed", "failure")], checks: [check("test", "completed", "failure", 3), check("lint", "completed", "success", 3)],
      jobs: { 3: [job("test", "completed", "failure"), job("lint", "completed", "success")] } },
    [sha("d")]: { runs: [run(4, "completed", "success")], checks: [check("test", "completed", "skipped", 4), check("lint", "completed", "success", 4)] },
    [sha("e")]: { runs: [run(5, "completed", "cancelled")], checks: [check("test", "completed", "cancelled", 5), check("lint", "completed", "success", 5)],
      jobs: { 5: [job("test", "completed", "cancelled"), job("lint", "completed", "success")] } },
    [sha("8")]: { runs: [run(6, "completed", "success")], checks: [check("lint", "completed", "success", 6)] },
  };
  const { db, deps } = await setup(tips, ["test"]);
  const ci = githubCarCi(db, deps);
  assert.deepEqual(await ci.tipGreen("app", sha("a")), { green: true }, "everything passed");
  const pending = await ci.tipGreen("app", sha("b"));
  assert.equal(pending.green, false, "a run still going is not green");
  assert.ok(!pending.green && pending.pending, "and it is still pending");
  const failed = await ci.tipGreen("app", sha("c"));
  assert.ok(!failed.green && !failed.pending, "a failed required run is not green and not pending");
  assert.equal((await ci.tipGreen("app", sha("d"))).green, true, "a required check that was skipped passes, as on GitHub");
  const unreported = await ci.tipGreen("app", sha("8"));
  assert.ok(!unreported.green && unreported.pending, "a required check that never reported holds the tip as pending, not failed");
  assert.equal((await ci.tipGreen("app", sha("e"))).green, false, "a cancelled run is not green");
  assert.equal((await ci.tipGreen("app", sha("f"))).green, false, "a commit nothing reported on is not green");
});

test("a repo whose optional list holds only a workflow prefix reads its car green while a shard of that workflow runs or failed", async () => {
  const tip = sha("2");
  const sonar = { id: 8, name: "SonarCloud", workflow_id: 2, event: "pull_request", status: "in_progress", conclusion: null, created_at: "2026-12-01T10:00:00Z" };
  const { db, deps } = await setup({
    [tip]: {
      runs: [run(1, "completed", "success"), sonar],
      checks: [check("test", "completed", "success", 1), check("sonarcloud / Tests 1/4", "in_progress", null, 8), check("sonarcloud / Tests 2/4", "completed", "failure", 8)],
      jobs: { 8: [job("sonarcloud / Tests 1/4", "in_progress", null), job("sonarcloud / Tests 2/4", "completed", "failure")] },
    },
  });
  await saveSettings(db, [{ key: REPO_SETTINGS.optionalChecks.name, repo: "app", value: JSON.stringify(["sonarcloud / *"]) }], "test");
  const [car] = await openBurst(db, [{ repo: "app", base: sha("0"), tip, below: null, root: sha("0"), members: [{ number: 5, head: sha("5"), resolved: false }], state: "open" }], NOW, "t");
  const reading = await githubCarCi(db, deps).read(car!);
  assert.equal(reading.state, "green", "the shards of the optional workflow neither hold nor fail the car");
  const roles = Object.fromEntries((await loadCarChecks(db, [car!.id])).get(car!.id)!.map((c) => [c.name, c.role]));
  assert.equal(roles["sonarcloud / Tests 1/4"], "optional");
  assert.equal(roles["sonarcloud / Tests 2/4"], "optional");
  assert.notEqual(roles["test"], "optional", "a check outside the prefix stays as it is");
});

test("a car's first failed job is found while its run is still going", async () => {
  const tip = sha("1");
  const { db, deps } = await setup({
    [tip]: { runs: [run(7, "in_progress", null)], checks: [check("build", "completed", "failure", 7, "2026-12-01T10:03:00Z"), check("test", "in_progress", null, 7)],
      jobs: { 7: [job("build", "completed", "failure", "2026-12-01T10:03:00Z"), job("test", "in_progress", null)] } },
  });
  const [car] = await openBurst(db, [{ repo: "app", base: sha("0"), tip, below: null, root: sha("0"), members: [{ number: 5, head: sha("5"), resolved: false }], state: "open" }], NOW, "t");
  const reading = await githubCarCi(db, deps).read(car!);
  assert.equal(reading.state, "failed");
  assert.equal(reading.first?.job, "build");
  assert.equal(reading.runs[0]?.completedAt, null, "the run had not ended");
  const after = (await loadCars(db, [car!.id])).get(car!.id)!;
  assert.equal(after.failedJob, "build", "the car keeps its first failed job");
  assert.equal(after.firstFailedAt, "2026-12-01T10:03:00Z");
});

test("a car's failing set counts only failures its base does not have", async () => {
  const { db, deps } = await setup({});
  const failures = (tests: string[], bad: string | null = null): Record<string, CheckFailures> =>
    ({ "gate / test": { steps: [{ step: "test", keys: tests.map((t) => `test ${t}`), targets: [], crash: false }], tests, summary: null, bad, runId: null } });
  const cars = await openBurst(db, ["1", "2", "3", "4"].map((c, i) => ({ repo: "app", base: sha(String(i)), tip: sha(c), below: null, root: sha("0"), members: [{ number: 10 + i, head: sha("9"), resolved: false }] })), NOW, "t");
  const store = (c: string, keys: Record<string, CheckFailures>) => savePrHeadFailures(db, { repo: "app", headSha: sha(c), state: "read", keys, reason: null, readAt: NOW });
  await store("1", failures(["parser::empty"]));
  await store("2", failures(["parser::empty"]));
  await store("3", failures(["parser::empty", "lexer::eof"]));
  await store("4", failures([], "its log is over the comparison's limit"));
  const ci = githubCarCi(db, deps, { readHead: async () => { throw new Error("stored reads are used"); } });
  const failing = async (i: number) => { const f = await ci.failing(cars[i]!); assert.notEqual(f, "unread"); return f as Exclude<typeof f, "unread">; };
  const base = await failing(0);
  assert.deepEqual(newAgainst(await failing(1), base), [], "the base's own failure is not new");
  assert.deepEqual(newAgainst(await failing(2), base).map((f) => f.id), ["lexer::eof"], "a failure the base does not have is new");
  assert.equal(newAgainst(await failing(3), await failing(3)).length, 1, "a failure that names nothing to compare is always new");
});

test("a car whose tip is not in the git cache does not start: nothing reaches GitHub and the cache directory is made", async () => {
  const { db, deps } = await setup({});
  const gh: string[] = [];
  const reads: string[] = [];
  const git: TrainDeps["exec"] = async (cmd, args, o) => {
    if (cmd !== "git") { gh.push(args.join(" ")); return { code: 1, stdout: "", stderr: "no GitHub in this test" }; }
    return exec(cmd, args, o);
  };
  const querier = { query: async (q: string) => { reads.push(q); throw new Error("no GitHub in this test"); } } as unknown as Querier;
  const root = tmpdir("train-ci-empty");
  const [car] = await openBurst(db, [{ repo: "app", base: sha("0"), tip: sha("1"), below: null, root: sha("0"), members: [{ number: 5, head: sha("5"), resolved: false }] }], NOW, "t");
  const r = await githubCarCi(db, { ...deps, exec: git, querier, root }).start(car!);
  assert.deepEqual(r, { ok: false, error: TIP_MISSING });
  assert.ok(existsSync(join(root, "app")), "git ran in a cache directory that exists");
  assert.deepEqual(gh, [], "no gh command ran");
  assert.deepEqual(reads, [], "no GitHub read ran");
  const pushes = await db.all(db.k.selectFrom("audit").select("action").where("action", "=", "batch-push"));
  assert.equal(pushes.length, 0, "no push was recorded");
});

test("a failed tip has ended only when nothing on it still goes, waits for approval or is a required check that never reported", () => {
  const at = "2026-12-01T10:05:00Z";
  const facts = (o: Partial<TipFacts>): TipFacts => ({ sha: sha("f"), checks: [], statuses: [], runs: [], jobs: new Map(), ...o });
  const failed = { name: "test", status: "completed", conclusion: "failure", at, runId: null };
  const rules = { optional: () => false, required: new Set(["test", "build"]) };
  const judge = (o: Partial<TipFacts>) => judgeTip(facts(o), rules, NOW);
  const build = { name: "build", status: "completed", conclusion: "success", at, runId: null };

  const otherApp = judge({ checks: [failed, { ...build, status: "in_progress", conclusion: null }] });
  assert.equal(otherApp.state, "failed", "the first failure fails the tip at once");
  assert.equal(otherApp.ended, false, "another app's check still runs");
  assert.equal(judge({ checks: [failed, build], statuses: [{ context: "deploy", state: "pending", at }] }).ended, false, "a commit status is pending");
  assert.equal(judge({ checks: [failed, build, { ...build, name: "fork", conclusion: "action_required" }] }).ended, false, "a run waits for approval");
  const missing = judge({ checks: [failed] });
  assert.equal(missing.ended, false, "a required check never reported");
  assert.deepEqual(missing.unreported, ["build"]);
  assert.equal(judge({ checks: [failed, build] }).ended, true);
});

test("in a repo whose CI AutoCraft runs, the tip waits for its AutoCraft CI check and only its success passes", () => {
  const at = "2026-12-01T10:05:00Z";
  const facts = (checks: TipFacts["checks"]): TipFacts => ({ sha: sha("f"), checks, statuses: [], runs: [], jobs: new Map() });
  const lockfile = { name: "Lockfile is in sync", status: "completed", conclusion: "success", at, runId: null };
  const own = (conclusion: string) => ({ name: CI_CHECK_NAME, status: "completed", conclusion, at, runId: null });
  const ours = { optional: () => false, required: new Set<string>(), expected: [CI_CHECK_NAME] };
  assert.equal(judgeTip(facts([lockfile]), { ...ours, expected: [] }, NOW).state, "green", "without AutoCraft CI the fast check alone is green");
  const early = judgeTip(facts([lockfile]), ours, NOW);
  assert.equal(early.state, "pending", "AutoCraft CI has not been created yet");
  assert.equal(early.unreported, undefined, "a check still to come is not one that never reports");
  assert.notEqual(judgeTip(facts([lockfile, own("neutral")]), ours, NOW).state, "green");
  assert.equal(judgeTip(facts([lockfile, own("success")]), ours, NOW).state, "green");
});

test("the line a car waits on follows its checks: the first check that reports replaces the note that none had", async () => {
  const tip = sha("a");
  const tips: Record<string, Tip> = { [tip]: {} };
  const { db, deps } = await setup(tips);
  const [car] = await openBurst(db, [{ repo: "app", base: sha("0"), tip, below: null, root: sha("0"), members: [{ number: 5, head: sha("5"), resolved: false }], state: "open" }], NOW, "t");
  await updateCars(db, "app", [{ id: car!.id, at: NOW, set: { pr: { number: 9, url: "https://github.com/o/app/pull/9" }, prAt: "2026-12-01T10:05:00.000Z", summary: `${SILENT_NOTE} yet; the 30-minute bound ends at 10:35 UTC` } }]);
  const ci = githubCarCi(db, deps);
  const wait = async () => (await carLines(db, await loadTrain(db, "app"), new Date(NOW)))[0]!;
  await ci.read((await loadCars(db, [car!.id])).get(car!.id)!);
  assert.equal((await wait()).wait.kind, "no-report", "nothing has reported yet");

  tips[tip] = { checks: [check("AutoCraft CI", "in_progress", null), check("CodeQL", "completed", "success")], runs: [run(1, "in_progress", null)], jobs: { 1: [job("AutoCraft CI", "in_progress", null)] } };
  await ci.read((await loadCars(db, [car!.id])).get(car!.id)!);
  const line = await wait();
  assert.deepEqual(line.wait, { kind: "checks", pending: ["AutoCraft CI"] });
  assert.equal((await loadCars(db, [car!.id])).get(car!.id)!.summary, null, "the stored note that no check reported is gone");
  assert.deepEqual(line.checks.map((c) => `${c.name}:${c.status}`), ["AutoCraft CI:in_progress", "CodeQL:completed"]);

  const stored = (await loadCarChecks(db, [car!.id])).get(car!.id)!;
  await ci.read((await loadCars(db, [car!.id])).get(car!.id)!);
  assert.deepEqual((await loadCarChecks(db, [car!.id])).get(car!.id), stored, "a read that sees the same checks leaves them as they are");
});

test("a rerun GitHub did not start gives the rerun back (also when other runs started) unless the refusal is final or has gone on too long", async () => {
  const RATE = "HTTP 429: API rate limit exceeded";
  const DENIED = "HTTP 403: Resource not accessible by integration";
  const ago = (ms: number) => new Date(Date.parse(NOW) - ms).toISOString();
  const cases: { name: string; first: string | null; refusedAt?: string; refuse: Record<number, string>; reruns: number; returned: RerunStart }[] = [
    { name: "a permission refusal at the first try is asked again", first: "2026-12-01T10:05:00.000Z", refuse: { 1: "HTTP 403: Resource not accessible by integration", 2: "HTTP 403: Resource not accessible by integration" }, reruns: 0, returned: "again" },
    { name: "a run that could not be read is asked again", first: "2026-12-01T10:05:00.000Z", refuse: { 1: "HTTP 404: Not Found" }, reruns: 0, returned: "again" },
    { name: "one run started and another was rate limited: the refused one is asked again", first: "2026-12-01T10:05:00.000Z", refuse: { 2: RATE }, reruns: 0, returned: "again" },
    { name: "a final refusal is the rerun used", first: "2026-12-01T10:05:00.000Z", refuse: { 1: "run 1 cannot be retried: it is over a month old", 2: "run 2 cannot be retried: it is over a month old" }, reruns: 1, returned: "used" },
    { name: "a final refusal beside a run that started waits for that run", first: "2026-12-01T10:05:00.000Z", refuse: { 1: "run 1 cannot be retried: it is over a month old" }, reruns: 1, returned: "started" },
    { name: "a first refusal long after the first failure is asked again: the bound counts from the first refusal", first: "2026-12-01T08:00:00.000Z", refuse: { 1: DENIED, 2: DENIED }, reruns: 0, returned: "again" },
    { name: "a refusal that went on past the bound since the first refusal is the rerun used", first: "2026-12-01T08:00:00.000Z", refusedAt: ago(RERUN_REFUSED_MAX_MS), refuse: { 1: DENIED, 2: DENIED }, reruns: 1, returned: "used" },
    { name: "a refusal within the bound since the first refusal is asked again", first: "2026-12-01T08:00:00.000Z", refusedAt: ago(RERUN_REFUSED_MAX_MS / 2), refuse: { 1: DENIED, 2: DENIED }, reruns: 0, returned: "again" },
    { name: "every run started", first: "2026-12-01T10:05:00.000Z", refuse: {}, reruns: 1, returned: "started" },
  ];
  for (const c of cases) {
    const tip = sha("a"), member = sha("5");
    const w = await world();
    const db = w.db;
    await coreOn(db);
    await w.pr(5, { head: member });
    const row = await ensureItemRow(db, { repo: "app", number: 5 }, "pr", NOW);
    const by = { login: "op", at: NOW, via: "github" as const };
    assert.ok(await writeItemRow(db, { ...row, state: "working", goal: "merge", started: by, approved: by, weight: 5, mergeQueued: { head: member, at: NOW } }, row.version));
    const exec = async (_cmd: string, args: string[]): Promise<ExecResult> => {
      const read = /actions\/runs\/(\d+)$/.exec(args[1] ?? "");
      if (read) return { code: 0, stdout: JSON.stringify({ head_sha: tip, run_attempt: 1, status: "completed" }), stderr: "" };
      if (args[0] === "run" && args[1] === "rerun") {
        const refused = c.refuse[Number(args[2])];
        return refused ? { code: 1, stdout: "", stderr: refused } : { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
    };
    const deps: TrainDeps = { exec, querier: w.gh.querier, now: () => new Date(NOW), root: tmpdir("train-ci-git"), mainHead: async () => null };
    const [car] = await openBurst(db, [{ repo: "app", base: sha("0"), tip, below: null, root: sha("0"), members: [{ number: 5, head: member, resolved: false }], state: "open" }], NOW, "t");
    await updateCars(db, "app", [{ id: car!.id, at: NOW, set: { pr: { number: 9, url: "https://github.com/o/app/pull/9" }, prAt: NOW, firstFailedAt: c.first, failedJob: "test", rerunRefusedAt: c.refusedAt ?? null } }]);
    const before = (await loadCars(db, [car!.id])).get(car!.id)!;
    const took = await githubCarCi(db, deps).rerunFailed(before, [1, 2]);
    const after = (await loadCars(db, [car!.id])).get(car!.id)!;
    assert.equal(took, c.returned, c.name);
    assert.equal(after.ciReruns, c.reruns, c.name);
    if (!c.reruns) {
      assert.equal(after.ciRerunAt, null, `${c.name}: the stamp is taken back`);
      assert.equal(after.firstFailedAt, c.first, `${c.name}: the first failure stays`);
      assert.equal(after.rerunRefusedAt, c.refusedAt ?? NOW, `${c.name}: the first refusal, which the bound counts from, is kept or recorded`);
    } else assert.equal(after.rerunRefusedAt, null, `${c.name}: a rerun that started or counts as used ends the refusals`);
    await db.close();
  }
});

test("a red car of one whose AutoCraft CI check failed reruns that check and waits for it within a bound; with nothing it can rerun, its rerun is used", async () => {
  const tip = sha("a"), member = sha("5"), FAILED_AT = "2026-12-01T10:05:00Z";
  const w = await world();
  const db = w.db;
  await w.repo();
  await coreOn(db);
  await w.pr(5, { head: member });
  const row = await ensureItemRow(db, { repo: "app", number: 5 }, "pr", NOW);
  const by = { login: "op", at: NOW, via: "github" as const };
  assert.ok(await writeItemRow(db, { ...row, state: "working", goal: "merge", started: by, approved: by, weight: 5, mergeQueued: { head: member, at: NOW } }, row.version));
  await saveSettings(db, [{ key: REPO_SETTINGS.ci.name, repo: "app", value: "autocraft" }], "test");
  // The tip's workflow run passed; only AutoCraft's own CI check failed there, and its run ended failed.
  const ownCheck = { name: CI_CHECK_NAME, status: "completed", conclusion: "failure", completed_at: FAILED_AT, details_url: "https://example.test/ci/1/log" };
  const tips: Record<string, Tip> = { [tip]: { runs: [run(1, "completed", "success")], checks: [check("CI", "completed", "success"), ownCheck] } };
  const deps: TrainDeps = { exec: fakeGh(tips), querier: w.gh.querier, now: () => new Date(NOW), root: tmpdir("train-ci-git"), mainHead: async () => null };
  const ci = githubCarCi(db, deps);
  const [car] = await openBurst(db, [{ repo: "app", base: sha("0"), tip, below: null, root: sha("0"), members: [{ number: 5, head: member, resolved: false }], state: "open" }], NOW, "t");
  await updateCars(db, "app", [{ id: car!.id, at: NOW, set: { pr: { number: 9, url: "https://github.com/o/app/pull/9" }, prAt: NOW } }]);
  const runId = (await insertCiRun(db, { repo: "app", number: 9, head: tip, taskId: null, at: "2026-12-01T10:00:00.000Z" }))!;
  assert.ok(await updateCiRun(db, runId, { state: "ended", conclusion: "failure", posted: "completed", endedAt: FAILED_AT }));

  const red = await ci.read((await loadCars(db, [car!.id])).get(car!.id)!);
  const facts = { failing: [{ id: `check:${CI_CHECK_NAME}`, check: CI_CHECK_NAME }], knownFlake: false, culprits: "none" as const, belowRunning: false, wrong: [] };
  const params = { repo: "app", ciMs: 600_000, quietMs: 0, holdMs: 0, runs: 4, paceMs: 0, beta: 1, layer: 8, rate: 0 };
  const before = (await loadCars(db, [car!.id])).get(car!.id)!;
  const verdict = decideFailure(before, red, facts, params);
  assert.ok(verdict.kind === "rerun" && !verdict.runIds.length, "the car of one is rerun, and no workflow run of its tip failed");
  assert.equal(await ci.rerunFailed(before, verdict.runIds), "started", "the AutoCraft CI run at the tip runs again");
  assert.equal((await loadCiRunsAt(db, [{ repo: "app", number: 9, head: tip }])).get(`app#9@${tip}`)?.state, "active");
  const rerun = (await loadCars(db, [car!.id])).get(car!.id)!;
  assert.ok(rerun.ciReruns > before.ciReruns, "the rerun counts as the car's one rerun");
  // GitHub still shows the old failed check until the rerun's check is written: the car waits for it, also past the start grace.
  const later = githubCarCi(db, { ...deps, now: () => new Date(Date.parse(NOW) + 2 * RERUN_START_GRACE_MS) });
  const waiting = await later.read(rerun);
  assert.deepEqual(decideFailure(rerun, waiting, facts, params), { kind: "wait", why: "rerun-running" });
  // A rerun run that never gets a build (no room in the build queue) holds the car only within its bound: a day on, its PR is ejected.
  const dayOn = await githubCarCi(db, { ...deps, now: () => new Date(Date.parse(NOW) + 86_400_000) }).read(rerun);
  const late = decideFailure(rerun, dayOn, facts, params);
  assert.ok(late.kind === "eject" && late.culprits.map((c) => c.number).join() === "5", "the car's one PR is ejected");

  // With AutoCraft CI off for the repo nothing on the tip can be rerun: no pass could ever start one, so the rerun is used at once.
  await saveSettings(db, [{ key: REPO_SETTINGS.ci.name, repo: "app", value: null }], "test");
  assert.equal(await ci.rerunFailed(before, []), "used");
  await db.close();
});

test("a fork run GitHub keeps at action_required after it stopped accepting approval is approved once per tip, then left to a person", async () => {
  const tip = sha("a"), member = sha("5");
  const w = await world();
  const db = w.db;
  await coreOn(db);
  // The car's member is in the merge queue at its car head, and it and the car's PR are open on GitHub there.
  await w.pr(5, { head: member });
  await w.pr(9, { head: tip });
  const row = await ensureItemRow(db, { repo: "app", number: 5 }, "pr", NOW);
  const by = { login: "op", at: NOW, via: "github" as const };
  assert.ok(await writeItemRow(db, { ...row, state: "working", goal: "merge", started: by, approved: by, weight: 5, mergeQueued: { head: member, at: NOW } }, row.version));
  const fork = { head_repository: { full_name: "pipeline-bot/app" }, repository: { full_name: "o/app" } };
  const tips: Record<string, Tip> = { [tip]: { runs: [{ ...run(1, "completed", "action_required"), ...fork }] } };
  const gh = fakeGh(tips);
  let approvals = 0;
  const exec = async (cmd: string, args: string[]): Promise<ExecResult> => {
    if (args.some((a) => /actions\/runs\/\d+\/approve$/.test(a))) { approvals++; return { code: 1, stdout: "", stderr: "This workflow run is not waiting for approval (HTTP 403)" }; }
    return gh(cmd, args);
  };
  const deps: TrainDeps = { exec, querier: w.gh.querier, now: () => new Date(NOW), root: tmpdir("train-ci-git"), mainHead: async () => null };
  const [car] = await openBurst(db, [{ repo: "app", base: sha("0"), tip, below: null, root: sha("0"), members: [{ number: 5, head: member, resolved: false }], state: "open" }], NOW, "t");
  await updateCars(db, "app", [{ id: car!.id, at: NOW, set: { pr: { number: 9, url: "https://github.com/o/app/pull/9" }, prAt: NOW } }]);
  const ci = githubCarCi(db, deps);
  const read = async () => ci.read((await loadCars(db, [car!.id])).get(car!.id)!);

  assert.equal((await read()).state, "approval");
  assert.equal(approvals, 1, "the waiting run is approved");
  assert.equal((await read()).state, "approval", "GitHub still shows the run as waiting");
  assert.equal(approvals, 1, "a run GitHub answered for at this tip is not approved again");
  assert.equal((await loadCars(db, [car!.id])).get(car!.id)!.summary, STALE_RUNS_NOTE, "the car says a person acts on the run");

  tips[tip] = { runs: [{ ...run(1, "completed", "success"), ...fork }], checks: [check("test", "completed", "success")] };
  assert.equal((await read()).state, "green");
  assert.equal((await loadCars(db, [car!.id])).get(car!.id)!.summary, null, "the note is gone once nothing waits for approval");
});

test("a fork run GitHub answered 'not waiting' for is not approved again at the same tip after the approved list expires", async () => {
  const tip = sha("a"), member = sha("5");
  const w = await world();
  const db = w.db;
  await coreOn(db);
  await w.pr(5, { head: member });
  await w.pr(9, { head: tip });
  const row = await ensureItemRow(db, { repo: "app", number: 5 }, "pr", NOW);
  const by = { login: "op", at: NOW, via: "github" as const };
  assert.ok(await writeItemRow(db, { ...row, state: "working", goal: "merge", started: by, approved: by, weight: 5, mergeQueued: { head: member, at: NOW } }, row.version));
  const fork = { head_repository: { full_name: "pipeline-bot/app" }, repository: { full_name: "o/app" } };
  const gh = fakeGh({ [tip]: { runs: [{ ...run(1, "completed", "action_required"), ...fork }] } });
  let approvals = 0;
  const exec = async (cmd: string, args: string[]): Promise<ExecResult> => {
    if (args.some((a) => /actions\/runs\/\d+\/approve$/.test(a))) { approvals++; return { code: 1, stdout: "", stderr: "This workflow run is not waiting for approval (HTTP 403)" }; }
    return gh(cmd, args);
  };
  const deps: TrainDeps = { exec, querier: w.gh.querier, now: () => new Date(NOW), root: tmpdir("train-ci-git"), mainHead: async () => null };
  const [car] = await openBurst(db, [{ repo: "app", base: sha("0"), tip, below: null, root: sha("0"), members: [{ number: 5, head: member, resolved: false }], state: "open" }], NOW, "t");
  await updateCars(db, "app", [{ id: car!.id, at: NOW, set: { pr: { number: 9, url: "https://github.com/o/app/pull/9" }, prAt: NOW } }]);
  const ci = githubCarCi(db, deps);
  const read = async () => ci.read((await loadCars(db, [car!.id])).get(car!.id)!);

  assert.equal((await read()).state, "approval");
  assert.equal(approvals, 1, "the waiting run is approved");
  // Past the approved list's TTL, a checks sync still sees the run's suite at action_required at the same tip.
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * 3_600_000 + 60_000 });
  try {
    await recordRuns(db, [{ repo: "app", number: 9, head_oid: tip, state: "OPEN", cross_repo: true, suites: [{ id: 1, name: "CI", event: "pull_request", status: "COMPLETED", conclusion: "ACTION_REQUIRED" }] }]);
    assert.equal((await read()).state, "approval", "GitHub still shows the run as waiting");
    assert.equal(approvals, 1, "the run GitHub answered 'not waiting' for at this tip is not approved again");
    assert.equal((await loadCars(db, [car!.id])).get(car!.id)!.summary, STALE_RUNS_NOTE, "the car still says a person acts on the run");
  } finally {
    mock.timers.reset();
    await db.close();
  }
});
