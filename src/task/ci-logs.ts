// Reads why a head's CI failed. Read-only, no write wrapper: one `gh` call for the head's check runs, then one per failed run,
// or, while the run goes on, two per failed check of it (its job's log and step list). The text is the PR's own CI output,
// so it is untrusted data wherever it goes next (a prompt frames it as such).
import type { Gh } from "../github/gh.ts";
import { locatedLines } from "../core/failure-locations.ts";
import { optionalMatcher } from "../core/optional-checks.ts";
import { slugOf } from "../owners.ts";

/** One failed step of a failed check: the tail of its log. The log is untrusted text from the PR's CI run. */
export type FailedStep = { job: string; step: string; tail: string };
export type FailedCheck = {
  name: string; conclusion: string; runId: number | null; /** When the check run started and completed (ISO), if GitHub said. */ startedAt?: string | null; completedAt?: string | null; steps: FailedStep[];
  /** A comparison's reading only (CompareRead): the steps reached its cap. */
  cut?: boolean;
  /** A comparison's reading only: the run of its name the comparison reads (oneRunPerName) passed, though another run of it failed. */
  passed?: true;
  /** A PR head's comparison reading only: the check's workflow run (src/mainci/no-new.ts readHead). */
  run?: { attempt: number; createdAt: string } | null;
  /**
   * A comparison's reading of a check whose build stops after a failure (AutoCraft CI, CompareRead.ownLog): the step it stopped
   * at, its first failed one in plan order, or the last step of the parallel run that step is in, whichever of the run's steps
   * failed. No step after it, or after its parallel run, ran, so the check proves nothing about them.
   */
  stoppedAt?: string;
  /** With `stoppedAt` in a parallel run: the step names of that run. */
  stoppedRun?: string[];
  /** A comparison's reading only: why the check cannot be compared, when its log says so before any parse. */
  bad?: string;
};
/** What the failed required checks of a head said. */
export type CiFailure = { head: string; checks: FailedCheck[] };

/** Characters kept from the end of one failed step's log, per check, and in all. */
export const STEP_TAIL = 4000;
export const CHECK_CAP = 8000;
export const TOTAL_CAP = 16_000;
/** Failed steps kept per check. */
const MAX_STEPS = 3;

const FAILED = new Set(["failure", "timed_out", "cancelled", "startup_failure", "stale"]);
const PASSED = new Set(["success", "neutral", "skipped"]);
/** Colour codes, raw or in the caret notation (`^[[1m`) some job logs carry them in. */
const ANSI = /(?:\u001b|\^\[)\[[0-9;?]*[A-Za-z]/g;
const STAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z ?/;
/** The suite's gate workflow names its checks with "gate": a gate check is one the repo's CI must report. */
export const GATE_CHECK = /gate/i;

type CheckRuns = { check_runs?: { id?: number; name?: string; status?: string; conclusion?: string | null; details_url?: string | null; started_at?: string | null; completed_at?: string | null; output?: CheckOutput | null }[] };
/** A check run's own output: what a check that no workflow runs (AutoCraft CI, src/autoci) says about its failure. */
type CheckOutput = { title?: string | null; summary?: string | null; text?: string | null };
type CheckRunRow = NonNullable<CheckRuns["check_runs"]>[number];
const runIdOf = (c: CheckRunRow): number | null => Number(/\/actions\/runs\/(\d+)/.exec(c.details_url ?? "")?.[1]) || null;
/** `checkId`: the check run's id, which for a GitHub Actions check is its job's id. */
type Run = { name: string; conclusion: string; runId: number | null; checkId: number | null; startedAt: string | null; completedAt: string | null; output?: CheckOutput | null };

/**
 * The failed check runs of a head. The repos' CI calls the suite's gate workflow, so its checks carry "gate" in their
 * name; when some failed check does, only those count (a failing optional check next to a passing gate is not the
 * gate's failure). With no such name every failed check counts. `gates`: "passed" when gate checks exist, none failed and
 * all have completed as success, skipped or neutral, so whatever fails is not the gate and is left alone; "running" when
 * gate checks exist, none failed and some have not completed, so the head is not judged yet; "none" otherwise. Checks on
 * the repo's optional list are never failures to fix. `every`: each failed check counts and gates are "none", for a reading that compares
 * every failing check (src/mainci/no-new.ts).
 */
export function failedRuns(reply: CheckRuns, optional: string[] = [], every = false): { runs: Run[]; gates: "passed" | "running" | "none" } {
  const all = reply.check_runs ?? [];
  const isOptional = optionalMatcher(optional);
  const failed = all.filter((c) => c.status === "completed" && FAILED.has(c.conclusion ?? "") && !isOptional(c.name ?? "?"))
    .map((c) => ({ name: c.name ?? "?", conclusion: c.conclusion ?? "failure", runId: runIdOf(c), checkId: c.id ?? null, startedAt: c.started_at ?? null, completedAt: c.completed_at ?? null, output: c.output ?? null }));
  if (every) return { runs: failed, gates: "none" };
  const gate = failed.filter((c) => GATE_CHECK.test(c.name));
  const gateChecks = all.filter((c) => GATE_CHECK.test(c.name ?? ""));
  const gates = gate.length || !gateChecks.length ? "none"
    : gateChecks.every((c) => c.status === "completed" && ["success", "skipped", "neutral"].includes(c.conclusion ?? "")) ? "passed" : "running";
  return { runs: gate.length ? gate : failed, gates };
}

/** The step name `gh` gives every line when it cannot split a job's log into steps: the line's job log is then the whole job's. */
export const UNKNOWN_STEP = "UNKNOWN STEP";
const POST_JOB = /^Post job cleanup\.$/;
const ERROR_LINE = /^##\[error\]/;
/** A step's start: a composite action step's display name, or the `Run <command>` group every step opens with. */
const START_ACTION = /^##\[start-action display=([^;\]]+)/;
const END_ACTION = /^##\[end-action /;
const GROUP_RUN = /^##\[group\]Run (.+)$/;
/** Characters of a step name taken from a log line. */
const STEP_NAME = 80;

/** Log lines read one at a time, so a long log is not copied whole. */
type Lines = { length: number; at: (i: number) => string };
const ofArray = (a: readonly string[]): Lines => ({ length: a.length, at: (i) => a[i]! });

/** The first post-job cleanup line (which can run to hundreds of kilobytes after the failure), or the end. */
function postStart(lines: Lines): number {
  for (let i = 0; i < lines.length; i++) if (POST_JOB.test(lines.at(i))) return i;
  return lines.length;
}

/** The end (exclusive) of the failed part of lines [from, to): through its last `##[error]` line, or all of it without one. */
function errorEnd(lines: Lines, from: number, to: number): number {
  for (let i = to - 1; i >= from; i--) if (ERROR_LINE.test(lines.at(i))) return i + 1;
  return to;
}

/** The step line `from` belongs to: the nearest step start at or before it. A `Run` group right after a display name is that display name's step. */
function stepAt(lines: Lines, from: number): string {
  for (let i = from; i >= 0; i--) {
    const l = lines.at(i);
    const shown = START_ACTION.exec(l);
    if (shown) return shown[1]!.trim().slice(0, STEP_NAME);
    const run = GROUP_RUN.exec(l);
    if (run) return ((i > 0 ? START_ACTION.exec(lines.at(i - 1))?.[1] : undefined) ?? run[1]!).trim().slice(0, STEP_NAME);
  }
  return UNKNOWN_STEP;
}

/** The last `cap` characters of lines [from, to), each ending in a newline, built from the end, and the first line it reaches into. */
function lastChars(lines: Lines, from: number, to: number, cap: number): { tail: string; start: number } {
  const parts: string[] = [];
  let size = 0;
  let start = to;
  while (start > from && size < cap) {
    start--;
    const l = `${lines.at(start)}\n`;
    parts.push(l);
    size += l.length;
  }
  const tail = parts.reverse().join("");
  return { tail: tail.length > cap ? tail.slice(-cap) : tail, start: size > cap ? start : start - 1 };
}

/** Located lines (a panic, a compiler error) kept in front of a tail that cut them off, and the characters they may take. */
const LOCATED_MAX = 10;
const LOCATED_LINE = 400;
const LOCATED_ROOM = 1000;
/** Lines above the tail searched for located lines: the log is untrusted and can be millions of lines long. */
const LOCATED_SCAN = 20_000;
/** The line between the located lines kept and the tail. */
export const CUT_NOTE = "[... log cut: the lines above name where it failed; the end of the step follows ...]";

/**
 * The last `cap` characters of lines [from, to). A step often ends in a long summary (one test filter line can take the whole tail), so
 * when the tail cuts off lines that name where the step failed (core/failure-locations.ts locatedLines), up to LOCATED_MAX of them go in
 * front of a shorter tail, each at most LOCATED_LINE characters, so the reader still sees the panic or error.
 */
function tailOf(lines: Lines, from: number, to: number, cap = STEP_TAIL): string {
  const whole = lastChars(lines, from, to, cap);
  // `start` is the last line the tail does not hold whole; nothing above it was cut when it is before `from`.
  if (whole.start < from) return whole.tail;
  const room = Math.min(LOCATED_ROOM, Math.floor(cap / 4));
  const short = lastChars(lines, from, to, cap - room);
  const located = locatedLines((i) => lines.at(i), Math.max(from, short.start + 1 - LOCATED_SCAN), short.start + 1, LOCATED_MAX);
  if (!located.length) return whole.tail;
  const kept: string[] = [];
  let size = CUT_NOTE.length + 1;
  for (const i of located) {
    const l = lines.at(i).slice(0, LOCATED_LINE);
    if (size + l.length + 1 > room) break;
    kept.push(l);
    size += l.length + 1;
  }
  return kept.length ? `${kept.join("\n")}\n${CUT_NOTE}\n${short.tail}` : whole.tail;
}

/** A whole job's failed step: up to its last `##[error]` line before the post-job cleanup, named after the nearest step start above it. */
function failedTail(job: string, lines: Lines, cap = STEP_TAIL): FailedStep {
  const end = errorEnd(lines, 0, postStart(lines));
  return { job, step: stepAt(lines, end - 1), tail: tailOf(lines, 0, end, cap) };
}

/**
 * `gh run view --log-failed` lines are `job<TAB>step<TAB>text`; groups them per job and step, in order. A job whose lines all name
 * no step (`UNKNOWN STEP`) is cut to its failed step (failedTail).
 */
export function parseFailedLog(text: string, cap = STEP_TAIL): FailedStep[] {
  const groups = new Map<string, { job: string; step: string; lines: string[] }>();
  for (const line of text.split("\n")) {
    const [job, step, ...rest] = line.split("\t");
    if (job === undefined || step === undefined || !rest.length) continue;
    const key = `${job}\t${step}`;
    const g = groups.get(key) ?? { job, step, lines: [] };
    g.lines.push(rest.join("\t").replace(ANSI, "").replace(STAMP, "").replace(/\r$/, ""));
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => {
    const lines = ofArray(g.lines);
    return g.step === UNKNOWN_STEP ? failedTail(g.job, lines, cap) : { job: g.job, step: g.step, tail: tailOf(lines, 0, lines.length, cap) };
  });
}

/** A step of a job as the jobs API lists it. */
export type JobStep = { name?: string; conclusion?: string | null };

/** A raw job log's lines by offset, each without its timestamp, colour codes and CR. */
function jobLines(text: string): Lines {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0 && i < text.length - 1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  const last = text.endsWith("\n") ? text.length - 1 : text.length;
  return {
    length: starts.length,
    at: (i) => text.slice(starts[i]!, i + 1 < starts.length ? starts[i + 1]! - 1 : last).replace(ANSI, "").replace(/\r$/, "").replace(/^﻿/, "").replace(STAMP, ""),
  };
}

/**
 * A single job's raw log (`<timestamp> <text>` lines), as the jobs API serves it, cut to its failed steps. The log holds one
 * section per step that ran, in order: the job's setup, then one per `##[group]Run` outside a composite action's
 * `##[start-action]`/`##[end-action]`. When those sections match the steps that ran (`steps`, from the jobs API; skipped steps
 * write nothing), each failed step is its own section under its own name; otherwise the log is cut at its last error, named
 * after the nearest step start.
 */
export function parseJobLog(job: string, text: string, steps: readonly JobStep[] = [], cap = STEP_TAIL): FailedStep[] {
  const lines = jobLines(text);
  const post = postStart(lines);
  const firstPost = steps.findIndex((s) => /^Post /.test(s.name ?? "") || s.name === "Complete job");
  const ran = (firstPost < 0 ? steps : steps.slice(0, firstPost)).filter((s) => s.conclusion !== "skipped");
  const starts = [0];
  let depth = 0;
  for (let i = 0; i < post; i++) {
    const l = lines.at(i);
    if (START_ACTION.test(l)) depth++;
    else if (END_ACTION.test(l)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && GROUP_RUN.test(l)) starts.push(i);
  }
  if (ran.length === starts.length) {
    const out = ran.flatMap((s, k) => {
      if (s.conclusion !== "failure") return [];
      const from = starts[k]!;
      return [{ job, step: (s.name ?? UNKNOWN_STEP).slice(0, STEP_NAME), tail: tailOf(lines, from, errorEnd(lines, from, starts[k + 1] ?? post), cap) }];
    });
    if (out.length) return out;
  }
  return [failedTail(job, lines, cap)];
}

/** `gh run view` refuses a run's log while the run goes on. */
const IN_PROGRESS = /is still in progress/i;
const firstLine = (e: unknown): string => String((e as Error).message ?? e).split("\n")[0]!.slice(0, 200);

/**
 * GitHub answers that the log is gone (expired, deleted): reading it again finds nothing either. A 404 is not: GitHub gives it for a
 * failed job's log while its run still goes on, and a log that really is gone ends after a day of reads.
 */
const GONE = /\bHTTP 410\b/;

/**
 * `unread`: a failed check's log could not be read, so no CI fix try is made; `failure` holds every failed check, those without a
 * readable log with no steps. `permanent`: no later read can find it (GitHub answers that the log is gone, or the run's log holds no
 * job of the check), so the caller ends the head instead of reading it again.
 */
export type Reading = { kind: "failure"; failure: CiFailure } | { kind: "skip"; why: string } | { kind: "unread"; why: string; failure: CiFailure; permanent: boolean };

/**
 * How a comparison reads (src/mainci/no-new.ts), never shown to a model: every failed check (failedRuns `every`), each failed step
 * whole instead of the tails a fix reads, up to `cap` characters per step; the steps `ownLog` reads share one cap (AutoCraft CI:
 * `cap` bytes for all of them). A check whose steps together reach `cap`, or whose own log was cut, is marked `cut`. A name that
 * several check runs of the head carry is read from one of them (oneRunPerName).
 */
export type CompareRead = {
  cap: number;
  /**
   * The whole log of a check that no workflow runs, read where it is kept instead of from the check's output (which holds its tail):
   * null for a check it does not know by name, which is then read from its output.
   */
  ownLog?: (c: { name: string; checkId: number | null }) => Promise<OwnLog | null>;
};
/**
 * A check's log read by CompareRead.ownLog: its failed steps, each with its own log (none when no step failed), where its build
 * stopped (with the step names of the parallel run it stopped in), whether the logs were cut at the comparison's limit, and why it
 * cannot be compared.
 */
export type OwnLog = { steps: FailedStep[]; stoppedAt: string | null; stoppedRun?: string[]; cut: boolean; bad?: string };

/**
 * The check run a comparison reads for each check that several check runs of the head carry. A check is its name within one
 * workflow: an Actions check run is named after its job, so two workflows' `build` jobs are two checks, each compared. A workflow on
 * both `push` and `pull_request` makes two runs of each of its checks at a same-repo branch's head; the comparison reads the
 * `pull_request` one, which tested the PR merged with the default branch, else the newest. One read of the workflow run per run id,
 * only for names with a failed run. `passed`: the read runs that passed while another run of their check failed; `running`: the names
 * whose read run has not completed.
 */
async function oneRunPerName(gh: Gh, repo: string, reply: CheckRuns, failed: Run[]): Promise<{ runs: Run[]; passed: CheckRunRow[]; running: string[] }> {
  const byName = new Map<string, CheckRunRow[]>();
  for (const c of reply.check_runs ?? []) (byName.get(c.name ?? "?") ?? byName.set(c.name ?? "?", []).get(c.name ?? "?")!).push(c);
  type Seen = { event: string | null; createdAt: string | null; workflow: string | null };
  const runs = new Map<number, Seen>();
  const runOf = async (id: number | null): Promise<Seen> => {
    if (id === null) return { event: null, createdAt: null, workflow: null };
    if (!runs.has(id)) {
      const r = JSON.parse(await gh(["api", `repos/${slugOf(repo)}/actions/runs/${id}`])) as { event?: string; created_at?: string; workflow_id?: number; path?: string };
      runs.set(id, { event: r.event ?? null, createdAt: r.created_at ?? null, workflow: r.workflow_id !== undefined ? String(r.workflow_id) : r.path ?? null });
    }
    return runs.get(id)!;
  };
  const keyOf = (name: string, runId: number | null): string => `${name}\u0000${runId === null ? "" : runs.get(runId)?.workflow ?? ""}`;
  const chosen = new Map<string, CheckRunRow>();
  for (const [name, all] of byName) {
    if (all.length < 2 || !failed.some((r) => r.name === name)) continue;
    const seen = await Promise.all(all.map(async (c) => ({ c, ...(await runOf(runIdOf(c))) })));
    const byCheck = new Map<string, typeof seen>();
    for (const x of seen) { const k = keyOf(name, runIdOf(x.c)); (byCheck.get(k) ?? byCheck.set(k, []).get(k)!).push(x); }
    for (const [key, group] of byCheck) {
      if (group.length < 2 || !failed.some((r) => keyOf(r.name, r.runId) === key)) continue;
      const pr = group.filter((x) => x.event === "pull_request");
      const when = (x: (typeof seen)[number]): string => x.createdAt ?? x.c.started_at ?? "";
      const newest = (pr.length ? pr : group).reduce((a, b) => (when(b) > when(a) || (when(b) === when(a) && (b.c.id ?? 0) > (a.c.id ?? 0)) ? b : a)).c;
      // A run that ended without running the code (waiting for approval) says nothing: the failed runs are read.
      if (newest.status === "completed" && !FAILED.has(newest.conclusion ?? "") && !PASSED.has(newest.conclusion ?? "")) continue;
      chosen.set(key, newest);
    }
  }
  const read = (r: Run): boolean => {
    const c = chosen.get(keyOf(r.name, r.runId));
    return c === undefined || r.checkId === (c.id ?? null);
  };
  const passed: CheckRunRow[] = [], running = new Set<string>();
  for (const [key, c] of chosen) {
    const name = c.name ?? "?";
    const own = failed.filter((r) => keyOf(r.name, r.runId) === key);
    if (c.status !== "completed") running.add(name);
    else if (own.length && !own.some(read)) passed.push(c);
  }
  return { runs: failed.filter(read), passed, running: [...running] };
}

/** The end of a check output's text, without the code fence it is posted in. */
const outputTail = (text: string, cap: number): string => {
  const body = text.replace(/^```[^\n]*\n/, "").replace(/\n```\s*$/, "").replace(ANSI, "");
  return body.length > cap ? body.slice(-cap) : body;
};

/**
 * Reads the failed checks of `head` and the failed steps' log tails. A head with no failed check run (a commit status
 * or an action_required run failed it), or whose gate checks all passed, is skipped: there is nothing here to fix.
 * `every`: each failed check that is not optional is read, at once, as failedRuns `every` (a merge car, where every check counts).
 */
export async function readFailure(gh: Gh, repo: string, head: string, optional: string[] = [], compare?: CompareRead, o: { every?: boolean } = {}): Promise<Reading> {
  const reply = JSON.parse(await gh(["api", `repos/${slugOf(repo)}/commits/${head}/check-runs?per_page=100`])) as CheckRuns;
  const found = failedRuns(reply, optional, !!compare || !!o.every);
  const { gates } = found;
  const one = compare ? await oneRunPerName(gh, repo, reply, found.runs) : { runs: found.runs, passed: [], running: [] };
  const runs = one.runs;
  const cap = compare?.cap ?? STEP_TAIL;
  if (gates === "running") return { kind: "unread", why: "the gate checks are still running", failure: { head, checks: [] }, permanent: false };
  if (gates === "passed") return { kind: "skip", why: "the gate checks passed; only an optional check failed" };
  if (one.running.length) return { kind: "unread", why: `the run of ${one.running.join(", ")} the comparison reads is still running`, failure: { head, checks: [] }, permanent: false };
  if (!runs.length && !one.passed.length) return { kind: "skip", why: "no failed check run at the head (a commit status or a run waiting for approval failed)" };
  // Per run: its failed steps, or "jobs" when the run goes on and each failed check's own job log is read instead.
  const logs = new Map<number, FailedStep[] | "jobs">();
  const checks: FailedCheck[] = [];
  let total = 0;
  let unread: string | null = null, gone: string | null = null;
  const missed = (why: string, fallback: string): void => { if (GONE.test(why)) gone ??= `${fallback.replace("could not be read yet", "is gone")}: ${why}`; else unread ??= `${fallback}: ${why}`; };
  for (const r of runs) {
    let steps: FailedStep[] = [];
    if (r.runId !== null && r.conclusion === "failure") {
      if (!logs.has(r.runId)) {
        // GitHub serves a run's log only once the whole run has ended; a completed job's own log is served at once.
        try { logs.set(r.runId, parseFailedLog(await gh(["run", "view", String(r.runId), "--repo", `${slugOf(repo)}`, "--log-failed"]), cap)); }
        catch (e) {
          const why = firstLine(e);
          if (IN_PROGRESS.test(why)) logs.set(r.runId, "jobs");
          else { logs.set(r.runId, []); missed(why, `the log of run ${r.runId} could not be read yet`); }
        }
      }
      const all = logs.get(r.runId)!;
      if (all === "jobs") {
        if (r.checkId === null) unread ??= `the log of run ${r.runId} could not be read yet: it is still in progress and ${r.name} names no job`;
        else {
          const job = `repos/${slugOf(repo)}/actions/jobs/${r.checkId}`;
          let text: string | null = null;
          // `gh api` refuses output with terminal escape sequences unless told to pass them; parseJobLog strips them.
          try { text = await gh(["api", `${job}/logs`, "--allow-escape-sequences"]); }
          catch (e) { missed(firstLine(e), `the log of job ${r.checkId} of run ${r.runId} could not be read yet`); }
          if (text !== null) {
            // Without the job's step list the log is still cut at its last error, so a failed read of it is not an unread log.
            let listed: JobStep[] = [];
            try { listed = (JSON.parse(await gh(["api", job])) as { steps?: JobStep[] }).steps ?? []; } catch { listed = []; }
            steps = parseJobLog(r.name, text, listed, cap);
          }
        }
      } else {
        // A run holds several checks (jobs); a step belongs to the check whose name ends with its job's name.
        steps = all.filter((s) => r.name === s.job || r.name.endsWith(` / ${s.job}`));
        if (!steps.length && runs.filter((x) => x.runId === r.runId).length === 1) steps = all;
        // The run has ended (its whole log was served) and no job in it matches the check: a later read finds the same.
        if (!steps.length && all.length) gone ??= `the log of run ${r.runId} has no failed step of ${r.name}`;
        else if (!steps.length) unread ??= `the log of run ${r.runId} has no failed step of ${r.name} yet`;
      }
    }
    // A check that no workflow runs has no job log: a comparison reads its whole log where it is kept; otherwise its own output's
    // text is the failed step's log, its title names the step.
    const own = r.runId === null && compare?.ownLog ? await compare.ownLog({ name: r.name, checkId: r.checkId }) : null;
    if (own) steps = own.steps;
    else if (r.runId === null && r.output?.text?.trim()) steps = [{ job: r.name, step: (r.output.title ?? "").trim() || UNKNOWN_STEP, tail: outputTail(r.output.text, cap) }];
    if (compare) {
      const size = steps.reduce((n, x) => n + x.tail.length, 0);
      checks.push({
        name: r.name, conclusion: r.conclusion, runId: r.runId, startedAt: r.startedAt, completedAt: r.completedAt, steps, ...(size >= compare.cap || own?.cut ? { cut: true } : {}),
        ...(own?.stoppedAt ? { stoppedAt: own.stoppedAt } : {}), ...(own?.stoppedRun ? { stoppedRun: own.stoppedRun } : {}), ...(own?.bad ? { bad: own.bad } : {}),
      });
      continue;
    }
    const kept: FailedStep[] = [];
    let size = 0;
    for (const s of steps.slice(-MAX_STEPS)) {
      const room = Math.min(CHECK_CAP - size, TOTAL_CAP - total);
      if (room <= 0) break;
      const tail = s.tail.length > room ? s.tail.slice(-room) : s.tail;
      kept.push({ ...s, tail });
      size += tail.length;
      total += tail.length;
    }
    checks.push({ name: r.name, conclusion: r.conclusion, runId: r.runId, completedAt: r.completedAt, steps: kept });
  }
  for (const c of one.passed) checks.push({ name: c.name ?? "?", conclusion: c.conclusion ?? "success", runId: runIdOf(c), startedAt: c.started_at ?? null, completedAt: c.completed_at ?? null, steps: [], passed: true });
  if (gone !== null) return { kind: "unread", why: gone, failure: { head, checks }, permanent: true };
  return unread === null ? { kind: "failure", failure: { head, checks } } : { kind: "unread", why: unread, failure: { head, checks }, permanent: false };
}
