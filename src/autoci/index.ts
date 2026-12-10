// AutoCraft CI: in a repo whose setting `ci` is "autocraft", AutoCraft runs the repo's CI itself on every new head of each open PR
// into the default branch (fork PRs too: a build pod has no credentials and no network after its fetch step) and on every new
// default-branch head, as a build task of the repo's gate build (src/build/toolchain-choice.ts buildTestPlanOf), and reports it
// as the "AutoCraft CI" check run at that head. The runner runs one pass every CI_EVERY_MS (src/runner/runner.ts):
//  1. each target head without a run gets one; a run whose head is no longer its PR's or branch's is superseded (cancelled); the
//     default branch's run that ended without a verdict runs again on a bounded series (mainRunDue);
//  2. runs without a task get one while the repo has fewer than ACTIVE_MAX tasks going; a run whose task ended ends with it;
//  3. the check run follows: in progress with the log's tail (at most every LIVE_EVERY_MS), then success, failure or cancelled.
// On the default branch the oldest running run is kept while no run there has completed since it was queued, so a branch that
// moves faster than a run lasts still gets results; every other older run is superseded by a newer head.
// Every GitHub write goes through src/github/write.ts with the app's installation token; a failed write is sent again by the next pass.
import type { Db } from "../db/index.ts";
import { retryRows } from "../db/rows.ts";
import { guardRepo } from "../github/guard.ts";
import { ghCheckRun, WritePacedError, type CheckAnnotation, type Writer } from "../github/write.ts";
import { appDenied } from "../merge/check.ts";
import { exec as realExec, type Exec } from "../github/exec.ts";
import { REPO_SETTINGS, addAudit, listAudit, listSettings, loadTrackedRepos, saveSettings } from "../data/control/index.ts";
import {
  AUTOCRAFT_CI_STEP, cancelTasks, ciRunKey, clearCiCheckDenied, insertCiRuns, saveCiCheckDenied, lastCompletedMainRun, loadCiRunsAt, loadLogTails, loadStepTails, logTailKey, loadOpenCiRuns, loadTasks, restartCiRun, restartCiRuns, TERMINAL,
  updateCiRun, updateCiRuns, type CiConclusion, type CiRunPatch, type CiRunRow, type NewTask, type TaskRecord,
} from "../data/build/index.ts";
import { listItems, loadItems, loadLatestMainHeads, loadRepos } from "../data/mirror/index.ts";
import { loadTrain } from "../data/merge/index.ts";
import { createTask, createTaskSet, warmKeyOf } from "../build/tasks.ts";
import { BuildError } from "../build/envs.ts";
import { isNodeToolchain, repoToolchain, repoToolchains } from "../build/toolchain-choice.ts";
import { envVar } from "../env.ts";
import { knownOwner } from "../owners.ts";
import { itemPath } from "../../web/src/lib/links.ts";
import { OWN_CI_BACKOFF_MS, OWN_CI_RERUNS } from "../item/contract.ts";
import { CI_CHECK_NAME, CI_RERUN_ID, failedSteps, finalOutput, liveOutput, type FinalOutput } from "./report.ts";
import { ciPlanWith, ciScriptsOf, setCiScripts } from "./scripts.ts";
import { extraScriptsText } from "../worker/node.ts";

export { CI_CHECK_NAME, CI_RERUN_ID };
/** Least time between two live updates of a run's check while its step stays the same and its log grows; a new step is posted at once. */
export const LIVE_EVERY_MS = 90_000;
/** Live updates per repo owner in one pass: they share the owner's bulk write budget with the other repos' checks and comments. */
export const LIVE_PER_OWNER = 10;
/**
 * A repo's runs with a task queued or going at once; the others wait for room, oldest first, the default branch's before the merge
 * train's cars' and theirs before any PR's. A car's run does not wait for room: the train lands only on it, and a repo has few cars.
 */
export const ACTIVE_MAX = 20;
/** AutoCraft CI's share of the build queue (MAX_QUEUED in all): its runs wait for room past this many queued tasks, so other build work still queues. */
export const QUEUED_MAX = 200;
/** Tasks a run gets in all: a task whose pod was lost is run once more. */
export const MAX_ATTEMPTS = 2;
/**
 * A run whose check write failed (other than by pacing) is not written again for WRITE_BACKOFF_MS × 2^(n−1), n its failed writes,
 * at most WRITE_BACKOFF_MAX_MS, so a missing permission or a refused output is not retried every pass.
 */
export const WRITE_BACKOFF_MS = 2 * 60_000;
export const WRITE_BACKOFF_MAX_MS = 30 * 60_000;
/**
 * Failed writes of one run's check after which a running run's check is left alone until the run ends, and an ended run's
 * completion goes out with a short output: its title and summary only, no log text or annotations.
 */
export const WRITE_TRIES = 5;
/** How long an ended run's end is written again before it goes out with the short output and once more: its backoffs in turn. */
export const END_WRITE_SPAN_MS = Array.from({ length: WRITE_TRIES }, (_, n) => Math.min(WRITE_BACKOFF_MS * 2 ** n, WRITE_BACKOFF_MAX_MS)).reduce((a, b) => a + b, 0);
const failures = new Map<number, { n: number; until: number }>();
const SHORT_SUMMARY = 1000;
const LIVE_TAIL_BYTES = 60_000;
const FAILED_TAIL_BYTES = 60_000;
const STEP_LOG_BYTES = 60_000;
const ACTOR = "autocraft-ci";

const short = (sha: string): string => sha.slice(0, 7);
const clip = (s: string, n = 300): string => { const one = s.replace(/\s+/g, " ").trim(); return one.length > n ? `${one.slice(0, n - 1)}…` : one; };

// ---- the setting -----------------------------------------------------------------------------------------------------------

/** The tracked repos whose CI AutoCraft runs. */
export async function ciRepos(db: Db): Promise<Set<string>> {
  const d = REPO_SETTINGS.ci;
  const on = (await listSettings(db, { scope: "repo" })).filter((r) => r.def === d && r.repo !== null && d.read(r.value ?? undefined) === "autocraft").map((r) => r.repo!);
  if (!on.length) return new Set();
  const tracked = await loadTrackedRepos(db, on);
  return new Set(on.filter((r) => tracked.has(r)));
}

/**
 * Sets who runs the repo's CI: "autocraft", or "off" for the repo's own. Audited as `ci-setting`; false when nothing changed.
 * Only a public repo can switch it on: a build pod fetches the source as an anonymous tarball.
 */
export async function setCi(db: Db, by: string, repo: string, value: "autocraft" | "off"): Promise<boolean> {
  if (!(await loadTrackedRepos(db, [repo])).has(repo)) throw new Error(`${repo} is not tracked`);
  if (value === "autocraft" && (await loadRepos(db, { names: [repo] })).get(repo)?.visibility !== "public") {
    throw new Error(`${repo} is not public: a build pod fetches the source as an anonymous tarball, so ${CI_CHECK_NAME} runs only for public repos`);
  }
  const on = (await ciRepos(db)).has(repo);
  if (on === (value === "autocraft")) return false;
  await saveSettings(db, [{ key: REPO_SETTINGS.ci.name, repo, value: value === "autocraft" ? "autocraft" : null }], by, { action: "ci-setting", target: repo, details: { ci: value } });
  await replanRepo(db, repo);
  return true;
}

/**
 * Re-plans the repo's working, waiting and asking items after its CI changed hands: which checks their heads wait for, and
 * whether the repo counts as having no CI, follow the setting. A failed re-plan is logged; the sweep re-runs every such item.
 */
async function replanRepo(db: Db, repo: string): Promise<void> {
  // Loaded here: the item core sits above this module.
  const [{ recheckItems }, { itemsInStates }, { SWEPT_STATES }] = await Promise.all([import("../item/reduce.ts"), import("../data/item/index.ts"), import("../item/contract.ts")]);
  const items = await itemsInStates(db, SWEPT_STATES, { repo });
  const done = await recheckItems(db, items, new Date().toISOString(), "checks-changed")
    .catch((e: unknown) => { console.error(`autocraft ci: ${repo}: items not re-planned after the ci setting changed: ${e instanceof Error ? e.message : String(e)}`); return null; });
  for (const [id, r] of done ?? []) if (!r.ok) console.error(`autocraft ci: ${id} not re-planned after the ci setting changed: ${r.error instanceof Error ? r.error.message : String(r.error)}`);
}

// ---- links -------------------------------------------------------------------------------------------------------------------

/** The path of a run's full log: served without sign-in for a public repo (src/autoci/log-page.ts). */
export const ciLogPath = (id: number): string => `/ci/${id}/log`;

/** The check's link: the full log for a public repo; for a private one the PR's item page, which needs sign-in; null without a dashboard address. */
export function ciDetailsUrl(run: Pick<CiRunRow, "id" | "repo" | "number">, isPublic: boolean): string | null {
  const base = envVar("BASE_URL")?.replace(/\/+$/, "");
  if (!base) return null;
  if (isPublic) return `${base}${ciLogPath(run.id)}`;
  return run.number > 0 ? `${base}${itemPath(run.repo, run.number)}` : null;
}

// ---- the pass ----------------------------------------------------------------------------------------------------------------

export type CiDeps = { exec?: Exec; mint?: Writer["mint"]; now?: () => number; log?: (line: string) => void };
export type CiPassReport = { created: number; rerun: number; queued: number; superseded: number; ended: number; posted: number };

type Target = { repo: string; number: number; head: string };

/** The heads AutoCraft CI runs on: each open PR into the default branch and the default branch (number 0), per repo, and which repos are public. */
async function targetsOf(db: Db, repos: readonly string[]): Promise<{ targets: Target[]; mains: Map<string, string>; isPublic: Set<string> }> {
  if (!repos.length) return { targets: [], mains: new Map(), isPublic: new Set() };
  const [rows, prs, mainHeads] = await db.together(() => Promise.all([
    loadRepos(db, { names: [...repos] }), listItems(db, { repos: [...repos], kind: "pr", states: ["OPEN"] }, "pr"), loadLatestMainHeads(db, [...repos]),
  ]));
  const mains = new Map([...mainHeads].map(([r, h]) => [r, h.head_sha]));
  const targets: Target[] = [...mains].map(([repo, head]) => ({ repo, number: 0, head }));
  const byUpdate = prs.filter((p) => p.head_oid && p.base_ref && p.base_ref === rows.get(p.repo)?.default_branch)
    .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? "") || a.number - b.number);
  for (const p of byUpdate) targets.push({ repo: p.repo, number: p.number, head: p.head_oid! });
  return { targets, mains, isPublic: new Set(repos.filter((r) => rows.get(r)?.visibility === "public")) };
}

/** Why a run ends before its build did: `cancelled` for a newer head, `neutral` when its head is not run at all any more. */
export type Superseded = { why: string; conclusion: "cancelled" | "neutral" };

/**
 * Which active runs end because their head is not run any more, with the summary they end with: the repo's CI was turned off, the
 * PR closed or left the default branch (neutral), or a newer head came (cancelled). On the default branch the oldest older run is
 * kept while no run there has completed since it was queued (`lastCompleted`: when the latest completed run ended, per repo).
 */
export function supersededRuns(active: readonly CiRunRow[], o: { on: ReadonlySet<string>; targets: readonly Target[]; lastCompleted: ReadonlyMap<string, string> }): Map<number, Superseded> {
  const out = new Map<number, Superseded>();
  const want = new Map(o.targets.map((t) => [`${t.repo}#${t.number}`, t.head]));
  const olderMain = new Map<string, CiRunRow[]>();
  for (const r of active) {
    if (!o.on.has(r.repo)) { out.set(r.id, { why: `${CI_CHECK_NAME} was turned off for this repository`, conclusion: "neutral" }); continue; }
    const head = want.get(`${r.repo}#${r.number}`);
    if (head === r.head) continue;
    if (r.number > 0) {
      out.set(r.id, head ? { why: `Superseded by a newer commit (${short(head)})`, conclusion: "cancelled" } : { why: "The pull request was closed or no longer targets the default branch", conclusion: "neutral" });
      continue;
    }
    if (!head) continue;
    (olderMain.get(r.repo) ?? olderMain.set(r.repo, []).get(r.repo)!).push(r);
  }
  for (const [repo, rows] of olderMain) {
    const sorted = [...rows].sort((a, b) => a.id - b.id);
    const oldest = sorted[0]!;
    const done = o.lastCompleted.get(repo);
    const keep = !(done !== undefined && done > oldest.createdAt) ? oldest.id : null;
    for (const r of sorted) if (r.id !== keep) out.set(r.id, { why: `Superseded by a newer commit (${short(want.get(`${repo}#0`)!)})`, conclusion: "cancelled" });
  }
  return out;
}

/**
 * One pass (see the head of this file). Never throws for one run's failure: it is logged, and the next pass tries again. Its reads
 * are a few waves for every repo at once (the runs, their tasks and heads, the trains of the repos with runs to queue, the
 * toolchains of those repos), and its writes go together: the new and restarted runs, then every run's change, then the tasks
 * queued and the runs that take them. Each check's GitHub write is its own.
 */
export async function ciPass(db: Db, deps: CiDeps = {}): Promise<CiPassReport> {
  const report: CiPassReport = { created: 0, rerun: 0, queued: 0, superseded: 0, ended: 0, posted: 0 };
  const log = deps.log ?? (() => {});
  const nowMs = (): number => deps.now?.() ?? Date.now();
  const iso = (): string => new Date(nowMs()).toISOString();
  const [on, open] = await db.together(() => Promise.all([ciRepos(db), loadOpenCiRuns(db)]));
  if (!on.size && !open.length) return report;
  // The open runs' tasks: a run created or restarted below has none, and those ended for a newer head are left out once ended.
  const [{ targets, mains, isPublic }, tasks] = await db.together(() => Promise.all([
    targetsOf(db, [...on].sort()), loadTasks(db, open.flatMap((r) => (r.state === "active" && r.taskId !== null ? [r.taskId] : []))),
  ]));
  const runs = new Map(open.map((r) => [r.id, r]));
  // Writes each run's change in one write; a run changed since it was read (a rerun) is left for the next pass. Returns the ids changed.
  const patchAll = async (patches: readonly { r: CiRunRow; p: CiRunPatch }[]): Promise<Set<number>> => {
    const changed = await updateCiRuns(db, patches.map(({ r, p }) => ({ id: r.id, patch: p, when: r })));
    for (const { r, p } of patches) {
      if (changed.has(r.id)) runs.set(r.id, { ...r, ...p });
      else runs.delete(r.id);
    }
    return changed;
  };

  // 1. New heads get a run; a head that came back after it was superseded runs again.
  const known = await loadCiRunsAt(db, targets);
  const at = iso();
  const restart: CiRunRow[] = [];
  const fresh: Target[] = [];
  for (const t of targets) {
    const row = known.get(ciRunKey(t));
    if (!row) fresh.push(t);
    else if (row.state === "ended" && row.superseded) restart.push(row);
  }
  if (restart.length || fresh.length) {
    const made = await db.write(async () => {
      const [, ids] = await Promise.all([restart.length ? restartCiRuns(db, restart.map((r) => r.id), at) : undefined, insertCiRuns(db, fresh.map((t) => ({ ...t, at })))]);
      return ids;
    }, { rows: true, pipeline: true });
    for (const row of restart) runs.set(row.id, restarted(row, at));
    for (const t of fresh) {
      const id = made.get(ciRunKey(t));
      if (id === undefined) continue;
      runs.set(id, { id, ...t, taskId: null, attempts: 0, state: "active", conclusion: null, summary: null, superseded: false, checkId: null, posted: null, postedBytes: 0, postedTitle: null, postedAt: null, createdAt: at, endedAt: null });
    }
    report.created += restart.length + made.size;
  }

  // The default branch's run that ended without a verdict runs again (no item reruns it, as check 17 does a PR's).
  for (const t of targets) {
    const row = t.number === 0 ? known.get(ciRunKey(t)) : undefined;
    if (!row || !(await mainRunDue(db, row, nowMs()))) continue;
    const at = iso();
    const r = await rerunCi(db, t, ACTOR, at);
    if ("refused" in r) { log(`autocraft ci: ${t.repo}'s default branch at ${short(t.head)}: not run again: ${r.refused}`); continue; }
    runs.set(row.id, restarted(row, at));
    report.rerun++;
  }

  // 2. Runs whose head is not run any more end cancelled, with their tasks.
  const active = (): CiRunRow[] => [...runs.values()].filter((r) => r.state === "active");
  const olderMains = [...new Set(active().filter((r) => r.number === 0 && mains.get(r.repo) !== r.head).map((r) => r.repo))];
  const gone = supersededRuns(active(), { on, targets, lastCompleted: olderMains.length ? await lastCompletedMainRun(db, olderMains) : new Map() });
  const cancelIds = active().filter((r) => gone.has(r.id) && r.taskId !== null).map((r) => r.taskId!);
  if (cancelIds.length) await cancelTasks(db, { ids: cancelIds }, ACTOR, () => "Superseded: AutoCraft CI no longer runs this head.");
  const patches: { r: CiRunRow; p: CiRunPatch; counts?: "superseded" | "ended" }[] = [];
  for (const r of active()) {
    const end = gone.get(r.id);
    if (end !== undefined) patches.push({ r, p: { state: "ended", conclusion: end.conclusion, summary: end.why, superseded: true, endedAt: iso(), ...(r.posted === null ? { posted: "skipped" } : {}) }, counts: "superseded" });
  }

  // 3. Runs follow their tasks: an ended task ends its run (a lost pod is run once more); runs without a task get one while there is room.
  const ending: { r: CiRunRow; t: TaskRecord }[] = [];
  for (const r of active()) {
    if (gone.has(r.id)) continue;
    const t = r.taskId === null ? null : tasks.get(r.taskId) ?? null;
    if (r.taskId !== null && !t) { patches.push({ r, p: { taskId: null } }); continue; }
    if (!t || !TERMINAL.includes(t.state)) continue;
    if (t.state === "lost" && r.attempts < MAX_ATTEMPTS) { patches.push({ r, p: { taskId: null } }); continue; }
    if (t.state === "cancelled") { patches.push({ r, p: { state: "ended", conclusion: "cancelled", summary: `Cancelled${t.summary ? `: ${clip(t.summary)}` : "."}`, endedAt: iso() }, counts: "ended" }); continue; }
    ending.push({ r, t });
  }
  // The ended tasks' outputs, read in one wave.
  const outs = await finalsOf(db, ending);
  const finals = new Map<number, FinalOutput>();
  for (const [i, { r }] of ending.entries()) {
    const out = outs[i]!;
    finals.set(r.id, out);
    patches.push({ r, p: { state: "ended", conclusion: out.conclusion, summary: out.summary, endedAt: iso() }, counts: "ended" });
  }
  const changed = await patchAll(patches);
  for (const x of patches) if (x.counts && changed.has(x.r.id)) report[x.counts]++;

  const going = new Map<string, number>();
  let queued = 0;
  for (const r of active()) {
    if (r.taskId === null) continue;
    going.set(r.repo, (going.get(r.repo) ?? 0) + 1);
    if (tasks.get(r.taskId)?.state === "queued") queued++;
  }
  const unstarted = active().filter((r) => r.taskId === null);
  if (!unstarted.length) {
    report.posted = await postChecks(db, [...runs.values()], { isPublic, finals, deps, iso, nowMs, log });
    return report;
  }
  const repos = [...new Set(unstarted.map((r) => r.repo))];
  const trainRepos = [...new Set(unstarted.filter((r) => r.number > 0).map((r) => r.repo))];
  const [trains, toolchains, scripts] = await db.together(() => Promise.all([
    Promise.all(trainRepos.map((repo) => loadTrain(db, repo))), repoToolchains(db, repos), ciScriptsOf(db, repos),
  ]));
  const cars = new Set<string>();
  for (const [i, repo] of trainRepos.entries()) for (const c of trains[i]!.cars) if (c.pr) cars.add(`${repo}#${c.pr.number}`);
  const isCar = (r: CiRunRow): boolean => cars.has(`${r.repo}#${r.number}`);
  const rank = (r: CiRunRow): number => (r.number === 0 ? 0 : isCar(r) ? 1 : 2);
  const waiting = unstarted.sort((a, b) => rank(a) - rank(b) || a.id - b.id);
  const taskOf = (r: CiRunRow): NewTask => {
    const tc = toolchains.get(r.repo)!;
    return {
      step: AUTOCRAFT_CI_STEP, repo: r.repo, number: r.number > 0 ? r.number : null, headSha: r.head, baseSha: mains.get(r.repo) ?? r.head,
      requires: { os: "linux", toolchains: [tc.toolchain] }, warm: { key: warmKeyOf(r.repo), role: "use" }, plan: ciPlanWith(tc, scripts.get(r.repo) ?? []),
    };
  };
  // The runs that take a task, as the queue's and the repos' room allow: all queued in one write. When that write fails (a full
  // queue, a run's task refused), they are queued one by one, so the others still go and each failure is the run's or the repo's.
  const pick: CiRunRow[] = [];
  {
    const room = new Map(going);
    let n = queued;
    for (const r of waiting) {
      if (n >= QUEUED_MAX) break;
      if ((room.get(r.repo) ?? 0) >= ACTIVE_MAX && !isCar(r)) continue;
      pick.push(r);
      room.set(r.repo, (room.get(r.repo) ?? 0) + 1);
      n++;
    }
  }
  let ids: number[] | null = null;
  if (pick.length) {
    try {
      ids = await createTaskSet(db, pick.map(taskOf));
    } catch {
      ids = null;
    }
  }
  const taken: { r: CiRunRow; id: number }[] = [];
  if (ids) {
    for (const [i, r] of pick.entries()) taken.push({ r, id: ids[i]! });
  } else if (pick.length) {
    const failedRepos = new Set<string>();
    for (const r of waiting) {
      if (queued >= QUEUED_MAX) break;
      if (((going.get(r.repo) ?? 0) >= ACTIVE_MAX && !isCar(r)) || failedRepos.has(r.repo)) continue;
      try {
        taken.push({ r, id: await createTask(db, taskOf(r)) });
        going.set(r.repo, (going.get(r.repo) ?? 0) + 1);
        queued++;
      } catch (e) {
        log(`autocraft ci: ${r.repo}#${r.number} at ${short(r.head)}: no build task yet: ${clip(String((e as Error).message ?? e))}`);
        // A full build queue stops the pass's queueing; any other error (the repo's toolchain, say) is the repo's own.
        if (e instanceof BuildError && e.status === 429) break;
        failedRepos.add(r.repo);
      }
    }
  }
  if (taken.length) {
    let ok: Set<number>;
    try {
      ok = await patchAll(taken.map(({ r, id }) => ({ r, p: { taskId: id, attempts: r.attempts + 1 } })));
    } catch (e) {
      // The tasks were queued but no run took them: they are cancelled, and the runs get new ones on the next pass.
      await cancelTasks(db, { ids: taken.map((x) => x.id) }, ACTOR, () => "The AutoCraft CI run was not updated with its build.")
        .catch((c: unknown) => log(`autocraft ci: tasks ${taken.map((x) => x.id).join(", ")} not cancelled: ${c instanceof Error ? c.message : String(c)}`));
      throw e;
    }
    const lost = taken.filter(({ r }) => !ok.has(r.id)).map(({ id }) => id);
    if (lost.length) await cancelTasks(db, { ids: lost }, ACTOR, () => "The AutoCraft CI run changed while its build was queued.");
    report.queued += ok.size;
  }

  // 4. The check runs follow the runs.
  report.posted = await postChecks(db, [...runs.values()], { isPublic, finals, deps, iso, nowMs, log });
  return report;
}

/**
 * The check's output at the end of each task `t`, with the failed steps' log tails, read for all of them at once. With its run
 * `r`, a step that timed out or ran out of memory reads the run's reruns at its head (finalOutput); without it only the conclusion
 * can differ, which the run's row keeps.
 */
async function finalsOf(db: Db, ends: readonly { t: TaskRecord; r?: CiRunRow }[]): Promise<FinalOutput[]> {
  if (!ends.length) return [];
  const bads = ends.map(({ t }) => failedSteps(t.results)[0]);
  // Each step's log comes from its own chunks (build_task_logs.step); only the end of each can reach the check's text.
  const [failedTails, stepTails] = await db.together(() => Promise.all([
    loadStepTails(db, ends.flatMap(({ t }, i) => (bads[i] ? [{ id: t.id, step: bads[i]!.step }] : [])), { maxBytes: FAILED_TAIL_BYTES }),
    loadStepTails(db, ends.flatMap(({ t }, i) => t.results.filter((x) => x.step !== bads[i]?.step).map((x) => ({ id: t.id, step: x.step }))), { maxBytes: STEP_LOG_BYTES }),
  ]));
  const reruns = await db.together(() => Promise.all(ends.map(({ r }, i) => (r && bads[i] && (bads[i]!.timedOut || bads[i]!.oomKilled) ? rerunsOf(db, r) : 0))));
  return ends.map(({ t }, i) => {
    const bad = bads[i];
    const tail = bad ? failedTails.get(logTailKey(t.id, bad.step))?.text ?? "" : "";
    const logs = t.results.map((x) => ({ step: x.step, text: x.step === bad?.step ? tail : stepTails.get(logTailKey(t.id, x.step))?.text ?? "" }));
    return finalOutput(t, tail, reruns[i]!, logs);
  });
}

/** A run as it restarts at `at` (restartCiRun). */
const restarted = (row: CiRunRow, at: string): CiRunRow => ({
  ...row, taskId: null, attempts: 0, state: "active", conclusion: null, summary: null, superseded: false, checkId: null, posted: null, postedBytes: 0, postedTitle: null, postedAt: null, createdAt: at, endedAt: null,
});

/** The reruns of run `r` at its head: its `ci-rerun` audit rows. */
async function rerunsOf(db: Db, r: Pick<CiRunRow, "id" | "repo" | "number" | "head">): Promise<number> {
  const rows = await listAudit(db, { targets: [r.number > 0 ? `${r.repo}#${r.number}` : r.repo], actions: ["ci-rerun"], order: "desc", limit: 100 });
  return rows.filter((a) => a.details?.run === r.id && a.details.head === r.head).length;
}

/** Conclusions of a run that ended without a verdict on the code. */
const UNRUN: ReadonlySet<CiConclusion> = new Set(["timed_out", "cancelled"]);

/**
 * Whether the default branch's run `row` at its current head runs again: it ended without a verdict (not superseded) and its end
 * is on GitHub. It runs again OWN_CI_RERUNS times at once, then once after each period of OWN_CI_BACKOFF_MS from its end; past
 * those the head stays red.
 */
async function mainRunDue(db: Db, row: CiRunRow, nowMs: number): Promise<boolean> {
  if (row.number !== 0 || row.state !== "ended" || row.superseded || row.conclusion === null || !UNRUN.has(row.conclusion) || row.posted !== "completed" || !row.endedAt) return false;
  const n = (await rerunsOf(db, row)) - OWN_CI_RERUNS;
  if (n < 0) return true;
  const wait = OWN_CI_BACKOFF_MS[n];
  return wait !== undefined && nowMs >= Date.parse(row.endedAt) + wait;
}

const ENDED_TITLE: Record<CiConclusion, string> = { success: "All steps passed", failure: "Failed", cancelled: "Cancelled", neutral: "Not run", timed_out: "The build could not run" };

type PostCtx = { isPublic: ReadonlySet<string>; finals: ReadonlyMap<number, FinalOutput>; deps: CiDeps; iso: () => string; nowMs: () => number; log: (line: string) => void };

/**
 * The check run a write of each run in `runs` already made at its head that the run did not record (its answer was lost, or the
 * run changed while it was written): from the audit rows of the run's creation and completion writes since it started, by run id.
 * 1 statement.
 */
async function postedCheckIds(db: Db, runs: readonly CiRunRow[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (!runs.length) return out;
  const since = runs.reduce((m, r) => (r.createdAt < m ? r.createdAt : m), runs[0]!.createdAt);
  const rows = await listAudit(db, { targets: [...new Set(runs.map((r) => `${r.repo}#${r.number}`))], actions: ["ci-check", "ci-check-update", "ci-check-end"], since, order: "desc" });
  for (const r of runs) {
    for (const a of rows) {
      if (a.at < r.createdAt || a.target !== `${r.repo}#${r.number}`) continue;
      if (a.details?.run === `ci:${r.id}` && a.details.head === r.head && typeof a.details.checkRun === "string" && /^\d+$/.test(a.details.checkRun)) { out.set(r.id, a.details.checkRun); break; }
    }
  }
  return out;
}

/**
 * Writes each run's check where GitHub's differs from what the run says: its end (first, so a live update never delays it), a new
 * run in progress, or a live update when the running step changed, or at most every LIVE_EVERY_MS while the log grows, and at most
 * LIVE_PER_OWNER per owner in a pass. An ended run never posted that was superseded is not posted at all. A check run a lost answer
 * made is found in the audit and updated, so a head never gets two. A failed write backs off per run (`failures`); GitHub's
 * refusal of the app (no Checks permission) marks the repo (health check `ci-check`) and leaves the repo's other runs for the next
 * pass. Returns the writes that went through.
 */
async function postChecks(db: Db, runs: CiRunRow[], c: PostCtx): Promise<number> {
  const open = new Set(runs.map((r) => r.id));
  for (const id of failures.keys()) if (!open.has(id)) failures.delete(id);
  const due = runs.filter((r) => (r.state === "ended" ? r.posted !== "completed" && r.posted !== "skipped" : r.posted === null || r.posted === "in_progress"))
    .filter((r) => (failures.get(r.id)?.until ?? 0) <= c.nowMs() && !(r.state === "active" && (failures.get(r.id)?.n ?? 0) >= WRITE_TRIES))
    .sort((a, b) => (a.state === "ended" ? 0 : 1) - (b.state === "ended" ? 0 : 1) || a.id - b.id);
  const livePosts = new Map<string, number>();
  if (!due.length) return 0;
  // Live updates read their task's state and the log's tail now; an end its pass did not read the output of reads its task's.
  const live = due.filter((r) => r.state === "active" && r.taskId !== null);
  const endsOwn = due.filter((r) => r.state === "ended" && !c.finals.has(r.id) && r.conclusion !== "cancelled" && r.conclusion !== "neutral" && r.taskId !== null);
  const [fresh, checkIds] = await db.together(() => Promise.all([
    loadTasks(db, [...live, ...endsOwn].map((r) => r.taskId!)), postedCheckIds(db, due.filter((r) => r.checkId === null)),
  ]));
  const withTask = endsOwn.flatMap((r) => { const t = fresh.get(r.taskId!); return t ? [{ r, t }] : []; });
  const [tails, ownOuts] = await db.together(() => Promise.all([
    loadLogTails(db, live.filter((r) => fresh.get(r.taskId!)?.state === "running").map((r) => ({ id: r.taskId! })), { maxBytes: LIVE_TAIL_BYTES }),
    finalsOf(db, withTask.map(({ t }) => ({ t }))),
  ]));
  const ownFinals = new Map(withTask.map(({ r }, i) => [r.id, ownOuts[i]!] as const));
  const w: Writer = { db, login: ACTOR, ...(c.deps.mint ? { mint: c.deps.mint } : {}), ...(c.deps.now ? { now: c.deps.now } : {}) };
  const exec = c.deps.exec ?? realExec;
  // Repos left for the next pass: paced, refused by the guard, or GitHub refused the app there.
  const refused = new Set<string>();
  const fail = (r: CiRunRow, why: string): void => {
    const n = (failures.get(r.id)?.n ?? 0) + 1;
    failures.set(r.id, { n, until: c.nowMs() + Math.min(WRITE_BACKOFF_MS * 2 ** (n - 1), WRITE_BACKOFF_MAX_MS) });
    const next = r.state === "active" && n >= WRITE_TRIES ? `; its check is left alone until the run ends` : r.state === "ended" && n >= WRITE_TRIES ? "; its end goes out with a short output" : "";
    c.log(`autocraft ci: ${r.repo}#${r.number} at ${short(r.head)}: the check was not written (${n} failed writes${next}): ${why}`);
  };
  let posted = 0;
  // What the writes that went through record, written together once the pass's writes are done.
  const done: { id: number; patch: CiRunPatch; when: CiRunRow }[] = [];
  const allowed = new Set<string>();
  try {
    for (const r of due) {
      if (refused.has(r.repo)) continue;
      const t = r.taskId === null ? null : fresh.get(r.taskId) ?? null;
      let out: { title: string; summary: string; text?: string; annotations?: CheckAnnotation[] };
      let status: "in_progress" | "completed";
      let conclusion: CiConclusion | undefined;
      let bytes = r.postedBytes;
      if (r.state === "ended") {
        status = "completed";
        conclusion = r.conclusion ?? "cancelled";
        // The task's own output (its failed step's tail and annotations) when the run ended with it; else the run's summary.
        out = c.finals.get(r.id) ?? ownFinals.get(r.id) ?? { title: ENDED_TITLE[conclusion], summary: r.summary ?? "" };
        // GitHub refused this run's writes WRITE_TRIES times: the end goes out without the parts it may have refused.
        if ((failures.get(r.id)?.n ?? 0) >= WRITE_TRIES) out = { title: out.title, summary: clip(out.summary, SHORT_SUMMARY) };
      } else {
        status = "in_progress";
        // -1: posted while no step ran yet.
        bytes = t?.state === "running" ? t.logBytes : -1;
        const tail = t ? tails.get(t.id) : undefined;
        out = liveOutput(t, tail?.text ?? "", tail?.step ?? null);
        if (r.posted === "in_progress") {
          const stepChanged = out.title !== r.postedTitle;
          if (!stepChanged && (bytes === r.postedBytes || c.nowMs() - Date.parse(r.postedAt ?? "") < LIVE_EVERY_MS)) continue;
          const owner = knownOwner(r.repo) ?? r.repo;
          if ((livePosts.get(owner) ?? 0) >= LIVE_PER_OWNER) continue;
          livePosts.set(owner, (livePosts.get(owner) ?? 0) + 1);
        }
      }
      const g = await guardRepo(db, r.repo, "status", "pipeline", undefined, { members: [{ ok: true }] });
      if ("refused" in g) { refused.add(r.repo); continue; }
      try {
        const update = r.checkId ?? checkIds.get(r.id) ?? null;
        // The end is its own action, outside the bulk share: it moves the PR on.
        const res = await ghCheckRun(w, g, exec, status === "completed" ? "ci-check-end" : update ? "ci-check-update" : "ci-check", {
          repo: r.repo, number: r.number, head: r.head, name: CI_CHECK_NAME, status, ...(conclusion ? { conclusion } : {}),
          title: out.title, summary: out.summary, ...(out.text ? { text: out.text } : {}), ...(out.annotations ? { annotations: out.annotations } : {}),
          detailsUrl: ciDetailsUrl(r, c.isPublic.has(r.repo)), checkRunId: update, live: status === "in_progress" && r.posted === "in_progress",
        }, { run: `ci:${r.id}` });
        if (res.code !== 0) {
          fail(r, clip(res.stderr || res.stdout || `exit code ${res.code}`));
          if (appDenied(res)) { refused.add(r.repo); allowed.delete(r.repo); await saveCiCheckDenied(db, r.repo, c.iso()); }
          continue;
        }
        failures.delete(r.id);
        allowed.add(r.repo);
        // A run restarted meanwhile (a rerun) keeps its fresh state: the next pass writes its check.
        done.push({ id: r.id, patch: { checkId: res.checkRunId ?? update, posted: status, postedBytes: bytes, postedTitle: out.title, postedAt: c.iso() }, when: r });
        posted++;
      } catch (e) {
        // A paced write waits for the next pass.
        if (e instanceof WritePacedError) { refused.add(r.repo); continue; }
        fail(r, clip(String((e as Error).message ?? e)));
      }
    }
  } finally {
    // A record that does not go through leaves the check to be found again by its write's audit row (postedCheckIds).
    if (done.length || allowed.size) {
      await retryRows(db, () => db.write(async () => {
        await Promise.all([updateCiRuns(db, done), clearCiCheckDenied(db, [...allowed])]);
      }, { rows: true, pipeline: true })).catch((e: unknown) => c.log(`autocraft ci: the posted checks were not recorded: ${e instanceof Error ? e.message : String(e)}`));
    }
  }
  return posted;
}

// ---- rerun ---------------------------------------------------------------------------------------------------------------------

/**
 * Runs AutoCraft CI again at a head: an ended run starts afresh and gets a new check run; a running one gets a new build task
 * (its old task is cancelled) and keeps its check run. Audited as `ci-rerun`. Refused when no run is at that head.
 */
export async function rerunCi(db: Db, t: Target, by: string, now = new Date().toISOString()): Promise<{ id: number } | { refused: string }> {
  const run = (await loadCiRunsAt(db, [t])).get(ciRunKey(t));
  const where = t.number > 0 ? `${t.repo}#${t.number}` : `${t.repo}'s default branch`;
  if (!run) return { refused: `${where} has no ${CI_CHECK_NAME} run at ${short(t.head)}` };
  if (run.state === "active" && run.taskId === null) return { id: run.id };
  if (run.state === "active") {
    // Only while the run is as read: the pass may have ended it with that task meanwhile, and then the restart below applies next time.
    if (!(await updateCiRun(db, run.id, { taskId: null, attempts: 0 }, run))) return { refused: `the ${CI_CHECK_NAME} run at ${short(t.head)} changed meanwhile; try again` };
    await cancelTasks(db, { ids: [run.taskId!] }, by, () => `Rerun: ${CI_CHECK_NAME} runs this head again.`);
  } else await restartCiRun(db, run.id, now);
  await addAudit(db, [{ login: by, action: "ci-rerun", target: t.number > 0 ? `${t.repo}#${t.number}` : t.repo, details: { run: run.id, head: t.head, was: run.state === "active" ? "running" : run.conclusion }, at: now }]);
  return { id: run.id };
}

/** The head a `ci rerun` target names now: `repo#n` (an open PR's head) or `repo@default` (the default branch's latest head). */
async function headOf(db: Db, spec: string): Promise<Target> {
  const pr = /^([^#@\s]+)#(\d+)$/.exec(spec);
  if (pr) {
    const item = (await loadItems(db, [{ repo: pr[1]!, number: Number(pr[2]) }], "pr")).get(spec);
    if (!item?.head_oid) throw new Error(`${spec} is not a pull request AutoCraft knows`);
    return { repo: pr[1]!, number: Number(pr[2]), head: item.head_oid };
  }
  const main = /^([^#@\s]+)@default$/.exec(spec);
  if (!main) throw new Error(`a rerun target is repo#number or repo@default, not ${spec}`);
  const head = (await loadLatestMainHeads(db, [main[1]!])).get(main[1]!)?.head_sha;
  if (!head) throw new Error(`${main[1]}'s default-branch head is not read yet`);
  return { repo: main[1]!, number: 0, head };
}

// ---- command line ------------------------------------------------------------------------------------------------------------

const USAGE = "usage: ci [--repo R] | ci R autocraft|off | ci R scripts <name[@postgres],...|none> | ci rerun <repo#n | repo@default>";

export const commands = {
  ci: {
    summary: `ci [--repo R] | R autocraft|off | R scripts <name[@postgres],...|none> | rerun <repo#n | repo@default>: show which repos AutoCraft runs CI for (the "${CI_CHECK_NAME}" check), switch it for R (off by default), ` +
      "set the package.json scripts a Node repo's run adds after its gate steps (@postgres: beside a Postgres server), or run it again at a PR's or the default branch's head",
    async run(args: string[]): Promise<void> {
      const { openDb } = await import("../db/open.ts");
      const db = await openDb();
      const [a, b] = args;
      if (a === "rerun") {
        if (!b || args.length !== 2) throw new Error(USAGE);
        const t = await headOf(db, b);
        const r = await rerunCi(db, t, "cli");
        if ("refused" in r) throw new Error(r.refused);
        console.log(`${b} at ${short(t.head)}: ${CI_CHECK_NAME} run ${r.id} runs again`);
        return;
      }
      if (a && a !== "--repo" && (b === "autocraft" || b === "off") && args.length === 2) {
        const changed = await setCi(db, "cli", a, b);
        console.log(`${a}: ci ${b}${changed ? "" : " (unchanged)"}`);
        return;
      }
      if (a && a !== "--repo" && b === "scripts" && args.length === 3) {
        const r = await setCiScripts(db, "cli", a, args[2]!);
        const tc = await repoToolchain(db, a);
        console.log(`${a}: ci scripts ${extraScriptsText(r.scripts) || "none"}${r.changed ? "" : " (unchanged)"}` +
          (r.scripts.length && !isNodeToolchain(tc.toolchain) ? `; they run only in a Node toolchain, and ${a} builds in ${tc.toolchain}` : ""));
        return;
      }
      if (args.length && !(a === "--repo" && b && args.length === 2)) throw new Error(USAGE);
      const on = await ciRepos(db);
      const repos = b ? [b] : [...(await loadTrackedRepos(db)).keys()].sort();
      const scripts = await ciScriptsOf(db, repos);
      for (const r of repos) console.log(`${r}: ci ${on.has(r) ? "autocraft" : "off"}${scripts.get(r)!.length ? `, scripts ${extraScriptsText(scripts.get(r)!)}` : ""}`);
    },
  },
};
