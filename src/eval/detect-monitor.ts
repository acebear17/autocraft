// The monitor's detectors, beside the self-evaluation's (detect.ts): stalls past a bound taken from history, rate drops, repeated
// and flip-flopping questions, stale CI waits, stalled train cars, infrastructure retries and merge droughts. detectAll runs both
// sets; `autocraft monitor` (src/eval/monitor.ts) and the hourly eval (src/eval/run.ts) read the same groups. Pure.
import type { EvalEvidence, EvalFacts, MonitorFacts } from "../data/eval/index.ts";
import { cancelledRun, isStopLayer, SOURCE_SIZE_LAYER } from "../data/task/index.ts";
import { GIVEN_BACK, NO_ROOM, REPORT_LOST } from "../task/contract.ts";
import { detect, dur, hash8, HOUR, MIN, normalizeError, type DetectInput, type Group } from "./detect.ts";
import { DETECTOR_RULES, type Detector } from "./rules.ts";

/** The monitor's bounds: floors under the bounds history gives, windows and minimum volumes. */
export const MONITOR_LIMITS = {
  /** Item waits with no history of their own: how long one may stay unchanged, per wait kind. */
  itemFloorMs: { runner: 3 * HOUR, pod: HOUR, github: 2 * HOUR, infra: 3 * HOUR } as Record<string, number>,
  /** A working item with no live task, unchanged this long. */
  workingFloorMs: 2 * HOUR,
  /** A backoff wait still in place this long after its time. */
  backoffLateMs: 30 * MIN,
  taskFloorMs: 90 * MIN,
  jobFloorMs: 2 * HOUR,
  /** A job step with fewer ended jobs than historyMin in 24 hours has no history: this bound. */
  jobNoHistoryMs: 6 * HOUR,
  callFloorMs: 30 * MIN,
  /** Samples a p95 needs; with fewer the floor alone bounds. */
  historyMin: 5,
  carFailFloorMs: 30 * MIN,
  carStillFloorMs: 45 * MIN,
  carFactor: 2,
  ciReadAfterMs: 10 * MIN,
  ciWaitFloorMs: 2 * HOUR,
  ciWaitFactor: 3,
  rateWindowsMs: [15 * MIN, HOUR],
  /** Successes the 24-hour rate expects in the window before a drop counts. */
  rateMinExpected: 8,
  /** Fewer successes than this share of the expected, with failures, is a drop. */
  rateDoneShare: 0.35,
  /** A success share under this part of the 24-hour share, over at least rateMinEnded ends, is a drop. */
  rateShareFactor: 0.5,
  rateMinEnded: 5,
  asksMin: 3,
  asksItemsMin: 2,
  flipWindowMs: 6 * HOUR,
  flipMin: 3,
  flipWithdrawnMs: 30 * MIN,
  flipWithdrawnMin: 2,
  infraPerTask: 6,
  infraPerLayer: 3,
  droughtFloorMs: 2 * HOUR,
  droughtFactor: 2,
};

/** Waits on people: never a stall (AutoCraft's own timed limits, `paused` `limit:`, are stalls once well past their time). */
const PEOPLE_WAITS = new Set(["author", "access", "paused"]);

type Ref = { repo: string; number: number };
const iso = (ms: number): string => new Date(ms).toISOString();
const at = (s: string): number => Date.parse(s);
const refKey = (r: Ref): string => `${r.repo}#${r.number}`;
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? "" : "s"}`;

/** The 95th percentile of `xs` (nearest rank); null for none. */
export function p95(xs: readonly number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(0.95 * s.length) - 1)]!;
}

/** The bound history gives: the p95 of `samples` when there are enough of them, never under `floor`. */
export function boundOf(samples: readonly number[], floor: number): number {
  return Math.max(floor, samples.length >= MONITOR_LIMITS.historyMin ? p95(samples) ?? 0 : 0);
}

const groupBy = <T,>(rows: readonly T[], key: (r: T) => string): Map<string, T[]> => {
  const m = new Map<string, T[]>();
  for (const r of rows) (m.get(key(r)) ?? m.set(key(r), []).get(key(r))!).push(r);
  return m;
};

class Out {
  readonly groups = new Map<string, Group>();
  add(key: string, detector: Detector, e: EvalEvidence, o: { blocked?: Ref[]; marks?: string[]; causes?: string[] } = {}): void {
    const g = this.groups.get(key) ?? this.groups.set(key, { key, detector, summary: "", evidence: [] }).get(key)!;
    if (!g.evidence.some((x) => x.id === e.id)) g.evidence.push(e);
    const union = <T,>(a: T[] | undefined, b: T[] | undefined, k: (x: T) => string): T[] | undefined => {
      if (!b?.length) return a;
      const seen = new Set((a ?? []).map(k));
      return [...(a ?? []), ...b.filter((x) => !seen.has(k(x)) && !!seen.add(k(x)))];
    };
    g.blocked = union(g.blocked, o.blocked, refKey);
    g.marks = union(g.marks, o.marks, String);
    g.causes = union(g.causes, o.causes, String);
  }
}

/** Items that wait on `r` through `after #N` (an item wait on it). */
const waitersOf = (m: MonitorFacts, r: Ref): Ref[] =>
  m.items.filter((i) => i.state === "waiting" && i.waitKind === "item" && i.waitRef === refKey(r)).map((i) => ({ repo: i.repo, number: i.number }));

/** Each repo's car CI p95: completed, not cancelled workflow runs of its cars over the 7 days. */
function carCiP95(m: MonitorFacts): Map<string, number> {
  const out = new Map<string, number>();
  for (const [repo, rows] of groupBy(m.carRuns.filter((r) => r.completedAt !== null && !r.cancelled), (r) => r.repo)) {
    const p = rows.length >= MONITOR_LIMITS.historyMin ? p95(rows.map((r) => at(r.completedAt!) - at(r.startedAt ?? r.createdAt))) : null;
    if (p !== null) out.set(repo, p);
  }
  return out;
}

// ---- stalled things ---------------------------------------------------------------------------------------------------

function stalledItems(out: Out, m: MonitorFacts, now: number): void {
  const L = MONITOR_LIMITS;
  const live = new Set(m.liveTasks.map((t) => `${t.repo}#${t.number}`));
  for (const it of m.items) {
    const ref = { repo: it.repo, number: it.number };
    const unchanged = now - at(it.updatedAt);
    let kind: string, since: string, note: string;
    if (it.state === "working") {
      if (live.has(refKey(ref)) || unchanged < L.workingFloorMs) continue;
      kind = "working"; since = it.updatedAt; note = `${refKey(ref)} working with no live task, unchanged for ${dur(unchanged)}`;
    } else if (it.state === "waiting" && (it.waitKind === "backoff" || (it.waitKind === "paused" && it.waitRef?.startsWith("limit:")))) {
      if (!it.waitUntil || now - at(it.waitUntil) < L.backoffLateMs) continue;
      kind = it.waitKind === "backoff" ? "backoff" : "limit"; since = it.waitUntil; note = `${refKey(ref)} still in its ${kind} (${it.waitRef}) ${dur(now - at(it.waitUntil))} after it ended`;
    } else if (it.state === "waiting" && it.waitKind && !PEOPLE_WAITS.has(it.waitKind) && L.itemFloorMs[it.waitKind] !== undefined) {
      if (unchanged < L.itemFloorMs[it.waitKind]!) continue;
      kind = it.waitKind; since = it.waitSince ?? it.updatedAt;
      note = `${refKey(ref)} waiting on ${it.waitKind} (${it.waitRef}) for ${dur(now - at(since))}, unchanged for ${dur(unchanged)}`;
    } else continue;
    out.add(`stalled:item:${kind}`, "stalled-item", { id: `item:${refKey(ref)}`, at: since, note, ref, ...(it.kind === "issue" && { issue: true }) }, { blocked: [ref, ...waitersOf(m, ref)] });
  }
}

function stalledRuns(out: Out, f: EvalFacts, m: MonitorFacts, now: number): void {
  const L = MONITOR_LIMITS;
  const ranMs = groupBy(f.taskRuns.filter((r) => r.endedAt !== null), (r) => r.kind);
  for (const t of m.liveTasks) {
    if (t.runId === null || t.runClaimedAt === null) continue;
    const bound = boundOf((ranMs.get(t.kind) ?? []).map((r) => at(r.endedAt!) - at(r.claimedAt)), L.taskFloorMs);
    const age = now - at(t.runClaimedAt);
    if (age < bound) continue;
    const ref = { repo: t.repo, number: t.number };
    out.add(`stalled:task:${t.kind}`, "stalled-task", { id: `run:${t.runId}`, at: t.runClaimedAt, note: `${t.kind} task ${t.id} on ${refKey(ref)}: its run claimed ${dur(age)} ago (bound ${dur(bound)})`, ref }, { blocked: [ref, ...waitersOf(m, ref)] });
  }
  const jobMs = groupBy(m.jobRuns, (j) => j.step);
  for (const j of f.liveJobs) {
    if (j.state !== "running" || j.startedAt === null) continue;
    const samples = (jobMs.get(j.step) ?? []).map((r) => at(r.endedAt) - at(r.startedAt));
    const bound = samples.length >= L.historyMin ? boundOf(samples, L.jobFloorMs) : L.jobNoHistoryMs;
    const age = now - at(j.startedAt);
    if (age < bound) continue;
    out.add(`stalled:job:${j.step}`, "stalled-job", { id: `job:${j.id}`, at: j.startedAt, note: `${j.step} job running ${dur(age)} (bound ${dur(bound)})`, ...(j.repo && { repo: j.repo }) });
  }
  const callMs = groupBy(m.calls.filter((c) => c.endedAt !== null && c.state === "done"), (c) => c.promptId);
  for (const c of m.leasedCalls) {
    const from = c.startedAt ?? c.leasedAt;
    // The lease may have been cut below the call's own time limit (src/remote/calls.ts).
    const limit = c.leaseTimeoutMs !== null && c.leaseTimeoutMs < c.timeoutMs ? c.leaseTimeoutMs : c.timeoutMs;
    const bound = Math.max(limit, boundOf((callMs.get(c.promptId) ?? []).map((r) => at(r.endedAt!) - at(r.startedAt)), L.callFloorMs));
    const age = now - from;
    if (age < bound) continue;
    out.add(`stalled:call:${c.promptId}`, "stalled-call", { id: `call:${c.id}`, at: iso(from), note: `${c.promptId} (${c.step}) leased ${dur(age)} ago (bound ${dur(bound)})`, ...(c.refs[0] && { ref: c.refs[0] }) }, { blocked: c.refs });
  }
}

// ---- merge trains -----------------------------------------------------------------------------------------------------

/** Since when a car is red: its first failed job. A car failed through its build stores none; its last update stands in (as the train's hold does). */
export const redSince = (c: MonitorFacts["cars"][number]): string | null => c.firstFailedAt ?? (c.buildState === "failed" ? c.updatedAt : null);

type CarFact = MonitorFacts["cars"][number];

const carBounds = (ciP95: Map<string, number>, repo: string) => {
  const L = MONITOR_LIMITS, p = ciP95.get(repo) ?? 0;
  return { fail: Math.max(L.carFactor * p, L.carFailFloorMs), still: Math.max(L.carFactor * p, L.carStillFloorMs) };
};

/** Whether a live car has work running on it: an open CI run or check, a pending build, a live fix task, or a recently asked fix or rerun. */
function carRunsOn(m: MonitorFacts, now: number, ciP95: Map<string, number>): (c: CarFact) => boolean {
  const runs = groupBy(m.carRuns, (r) => String(r.batchId)), checks = groupBy(m.carChecks, (c) => String(c.batchId));
  const liveTasks = new Set(m.liveTasks.map((t) => t.id));
  return (c) => (runs.get(String(c.id)) ?? []).some((r) => !r.cancelled && r.completedAt === null)
    || (checks.get(String(c.id)) ?? []).some((k) => k.status !== "completed")
    || c.buildState === "pending"
    || (c.fixTask !== null && liveTasks.has(c.fixTask))
    // A fix or rerun asked a moment ago has its bound to start.
    || [c.fixAt, c.ciRerunAt].some((t) => t !== null && now - at(t) < carBounds(ciP95, c.repo).fail);
}

/** Cars strictly below `c` in the stack (bounded against cycles). */
function carsBelow(cars: readonly CarFact[], byId: ReadonlyMap<number, CarFact>, c: CarFact): CarFact[] {
  const chain: CarFact[] = [];
  for (let b = c.belowId === null ? undefined : byId.get(c.belowId); b && chain.length < cars.length; b = b.belowId === null ? undefined : byId.get(b.belowId)) chain.push(b);
  return chain;
}

/**
 * Open cars (not beside the train) with nothing running on them or below them: red with no CI run, build or fix started after
 * their first failure, or unchanged, past twice the repo's car CI p95. Only the lowest such car of a train is reported; the
 * cars above it and their PRs are what it blocks.
 */
function stalledCars(out: Out, m: MonitorFacts, now: number, ciP95: Map<string, number>, runsOn: (c: CarFact) => boolean): void {
  const cars = m.cars.filter((c) => !c.side);
  const byId = new Map(cars.map((c) => [c.id, c]));
  const runs = groupBy(m.carRuns, (r) => String(r.batchId));
  const below = (c: CarFact) => carsBelow(cars, byId, c);
  const above = (c: CarFact) => cars.filter((x) => below(x).some((b) => b.id === c.id));
  const stalled = new Set<number>();
  for (const c of [...cars].sort((a, b) => below(a).length - below(b).length || a.id - b.id)) {
    const chain = below(c);
    if (chain.some((b) => stalled.has(b.id)) || runsOn(c) || chain.some(runsOn)) continue;
    const { fail, still } = carBounds(ciP95, c.repo);
    const started = Math.max(0, ...(runs.get(String(c.id)) ?? []).map((r) => at(r.startedAt ?? r.createdAt)));
    const redAt = redSince(c);
    const red = redAt !== null && now - at(redAt) >= fail && started <= at(redAt);
    const unchanged = now - at(c.updatedAt) >= still;
    if (!red && !unchanged) continue;
    stalled.add(c.id);
    const up = above(c);
    const prs = [...c.prs, ...up.flatMap((x) => x.prs)].map((n) => ({ repo: c.repo, number: n }));
    const since = red ? redAt! : c.updatedAt;
    const what = red ? `red since ${dur(now - at(redAt!))}${c.failedJob ? ` (${c.failedJob})` : ""} with no run, build or fix after it` : `unchanged for ${dur(now - at(c.updatedAt))}`;
    out.add(`car-stalled:${c.repo}`, "car-stalled", {
      id: `car:${c.id}`, at: since, repo: c.repo,
      note: `car ${c.id} of ${c.repo} (${c.state}, ${plural(c.prs.length, "PR")}) ${what}; nothing runs on it; ${plural(up.length, "car")} and ${plural(prs.length - c.prs.length, "PR")} above it wait${c.summary ? `: ${c.summary.slice(0, 200)}` : ""}`,
    }, { blocked: prs, marks: [c, ...up].map((x) => `batch:${x.id}`) });
  }
}

/** PR CI waits at a head whose stored checks are complete (or that conflicts) and were read well after the item changed, or that are far past the repo's car CI p95 with no check running. */
function staleCiWaits(out: Out, m: MonitorFacts, now: number, ciP95: Map<string, number>): void {
  const L = MONITOR_LIMITS;
  const checks = new Map(m.prChecks.map((c) => [`${c.repo}#${c.number}`, c]));
  for (const it of m.items) {
    if (it.state !== "waiting" || it.waitKind !== "ci" || !it.waitRef?.startsWith("head:")) continue;
    const ref = { repo: it.repo, number: it.number }, head = it.waitRef.slice("head:".length);
    const c = checks.get(refKey(ref));
    const atHead = c?.head === head ? c : undefined;
    const since = it.waitSince ?? it.updatedAt;
    let note: string | null = null;
    // `none`: no check has reported yet, which is not complete CI.
    const complete = atHead !== undefined && atHead.overall !== "pending" && atHead.overall !== "none";
    if (atHead && (complete || atHead.mergeable === "CONFLICTING") && at(atHead.fetchedAt) - at(it.updatedAt) >= L.ciReadAfterMs) {
      note = `${refKey(ref)} waits on CI at ${head.slice(0, 8)} while its stored checks there are ${atHead.overall}${atHead.mergeable === "CONFLICTING" ? " and it conflicts" : ""}, read ${dur(at(atHead.fetchedAt) - at(it.updatedAt))} after the item last changed`;
    } else {
      const bound = Math.max(L.ciWaitFactor * (ciP95.get(it.repo) ?? 0), L.ciWaitFloorMs);
      if (now - at(since) >= bound && (atHead?.running ?? 0) === 0) note = `${refKey(ref)} waits on CI at ${head.slice(0, 8)} for ${dur(now - at(since))} (bound ${dur(bound)}) with no check running`;
    }
    if (note) out.add(`ci-wait:${it.repo}`, "stale-ci-wait", { id: `item:${refKey(ref)}`, at: since, note, ref }, { blocked: [ref, ...waitersOf(m, ref)] });
  }
}

/** Repos whose queued PRs wait past twice their landed cars' p95 with no landing since the oldest was queued and no live car with running CI or a pending fix. */
function droughts(out: Out, m: MonitorFacts, now: number, runsOn: (c: CarFact) => boolean): void {
  const L = MONITOR_LIMITS;
  const cars = m.cars.filter((c) => !c.side);
  const byId = new Map(cars.map((c) => [c.id, c]));
  const carsByRepo = groupBy(cars, (c) => c.repo);
  // As the merge queue counts them (working or waiting), without those that wait on people or a pause.
  const queued = groupBy(m.items.filter((i) => i.kind === "pr" && i.mergeQueuedAt !== null
    && (i.state === "working" || (i.state === "waiting" && !PEOPLE_WAITS.has(i.waitKind ?? "")))), (i) => i.repo);
  for (const [repo, rows] of queued) {
    const queuedPrs = new Set(rows.map((i) => i.number));
    const repoCars = carsByRepo.get(repo) ?? [];
    // A repo with a queued PR in a live car that still has CI running or a fix pending is making progress; stalls with nothing running are reported by car-stalled.
    if (repoCars.some((c) => c.prs.some((n) => queuedPrs.has(n)) && (runsOn(c) || carsBelow(cars, byId, c).some(runsOn)))) continue;
    const landed = m.landed.filter((c) => c.repo === repo);
    const bound = Math.max(L.droughtFactor * (landed.length >= L.historyMin ? p95(landed.map((c) => at(c.at) - at(c.createdAt))) ?? 0 : 0), L.droughtFloorMs);
    const oldest = rows.reduce((a, b) => (a.mergeQueuedAt! <= b.mergeQueuedAt! ? a : b)).mergeQueuedAt!;
    const last = landed.reduce<string | null>((a, c) => (a === null || c.at > a ? c.at : a), null);
    if (now - at(oldest) < bound || (last !== null && last >= oldest)) continue;
    const blocked = rows.map((i) => ({ repo: i.repo, number: i.number }));
    // The cars that hold them: a stalled one is what this drought waits behind.
    const causes = [...new Set(rows.flatMap((i) => (i.waitRef?.startsWith("batch:") ? [i.waitRef] : [])))];
    for (const i of rows) {
      if (now - at(i.mergeQueuedAt!) < bound) continue;
      out.add(`drought:${repo}`, "merge-drought", {
        id: `item:${i.repo}#${i.number}`, at: i.mergeQueuedAt!, ref: { repo: i.repo, number: i.number },
        note: `${i.repo}#${i.number} queued to merge ${dur(now - at(i.mergeQueuedAt!))} (bound ${dur(bound)}); ${last ? `last landing ${dur(now - at(last))} ago` : "no landing in 7 days"}`,
      }, { blocked, causes });
    }
  }
}

// ---- rates ------------------------------------------------------------------------------------------------------------

type End = { id: string; at: number; ok: boolean; error: string | null; ref?: Ref; repo?: string };

/** Ends of one kind of work: far fewer successes than the 24-hour rate expects while they fail, or a far lower success share, over the last 15 or 60 minutes. */
function rateDrop(out: Out, key: string, label: string, ends: readonly End[], now: number): void {
  const L = MONITOR_LIMITS;
  for (const w of L.rateWindowsMs) {
    const base = ends.filter((e) => e.at >= now - 24 * HOUR && e.at < now - w), recent = ends.filter((e) => e.at >= now - w && e.at <= now);
    const baseDone = base.filter((e) => e.ok).length;
    const expected = (baseDone / (24 * HOUR - w)) * w;
    if (expected < L.rateMinExpected) continue;
    const done = recent.filter((e) => e.ok).length, failed = recent.length - done;
    const baseShare = baseDone / base.length, share = recent.length ? done / recent.length : 1;
    const fewer = failed > 0 && failed >= done && done < L.rateDoneShare * expected;
    const worse = recent.length >= L.rateMinEnded && share < L.rateShareFactor * baseShare;
    if (!fewer && !worse) continue;
    const head = `${label}: ${done} done and ${failed} failed in the last ${dur(w)} against ${Math.round(expected)} done expected from 24 h (${Math.round(baseShare * 100)}% succeeded)`;
    const failures = recent.filter((e) => !e.ok).sort((a, b) => b.at - a.at).slice(0, 20);
    for (const e of failures) out.add(key, "rate-drop", { id: e.id, at: iso(e.at), note: `${head}; this one: ${(e.error ?? "failed").slice(0, 200)}`, ...(e.ref && { ref: e.ref }), ...(e.repo && { repo: e.repo }) });
    return;
  }
}

type TaskRunRow = EvalFacts["taskRuns"][number];
const noRoom = (r: TaskRunRow): boolean => r.endKind === "infra" && (r.error ?? "").startsWith(NO_ROOM);
/**
 * A run end that says nothing about a failure, as the retry rule counts (src/data/task triesAt): a progress stop (kept as
 * `infra`), a source over its size limit (kept so too), a run whose task was cancelled while it ran (cancelledRun), a run at a head
 * the PR had left (`moved`), no room, a call given back by its Task Runner or a report lost with its session.
 */
const noFailure = (r: TaskRunRow): boolean => r.endKind === "infra" && (isStopLayer(r.layer) || r.layer === SOURCE_SIZE_LAYER || cancelledRun(r.endKind, r.layer, r.error) || r.moved || noRoom(r)
  || (r.layer === "runner" && ((r.error ?? "").startsWith(GIVEN_BACK) || (r.error ?? "").startsWith(REPORT_LOST))));

function rateDrops(out: Out, f: EvalFacts, m: MonitorFacts, now: number): void {
  for (const [k, rows] of groupBy(m.calls.filter((c) => c.endedAt !== null && c.state !== "running"), (c) => `${c.step}\u0000${c.harness}`)) {
    const [step, harness] = k.split("\u0000") as [string, string];
    rateDrop(out, `rate-drop:call:${step}:${harness}`, `${step} model calls on ${harness}`, rows.map((c) => ({ id: `agent-run:${c.id}`, at: at(c.endedAt!), ok: c.state === "done", error: c.error })), now);
  }
  for (const [kind, rows] of groupBy(f.taskRuns.filter((r) => r.endedAt !== null && !noFailure(r)), (r) => r.kind)) {
    rateDrop(out, `rate-drop:task:${kind}`, `${kind} task runs`, rows.map((r) => ({ id: `run:${r.id}`, at: at(r.endedAt!), ok: r.endKind === "outcome" && r.outcome !== "failed", error: r.error, ref: { repo: r.repo, number: r.number } })), now);
  }
  for (const [step, rows] of groupBy(f.endedJobs, (j) => j.step)) {
    rateDrop(out, `rate-drop:job:${step}`, `${step} jobs`, rows.map((j) => ({ id: `job:${j.id}`, at: at(j.endedAt), ok: j.state === "done", error: j.error, ...(j.repo && { repo: j.repo }) })), now);
  }
}

// ---- questions --------------------------------------------------------------------------------------------------------

/** Questions of one kind with one cause (the error of the task that asked, else the question's text) on several items. */
function repeatedAsks(out: Out, m: MonitorFacts): void {
  const L = MONITOR_LIMITS;
  const causeOf = (q: MonitorFacts["questions"][number]): string => normalizeError(q.taskError ?? q.text);
  for (const [, rows] of groupBy(m.questions, (q) => `${q.kind}\u0000${q.taskKind ?? ""}\u0000${causeOf(q)}`)) {
    const items = new Set(rows.map((q) => `${q.repo}#${q.number}`));
    if (rows.length < L.asksMin || items.size < L.asksItemsMin) continue;
    const q0 = rows[0]!;
    const causes = q0.taskError && q0.taskKind ? [`task-failed:${q0.taskKind}:${hash8(normalizeError(q0.taskError))}`] : [];
    for (const q of rows) {
      const ref = { repo: q.repo, number: q.number };
      out.add(`asks:${q.kind}:${hash8(`${q.taskKind ?? ""}\u0000${causeOf(q)}`)}`, "repeated-asks", {
        id: `question:${q.id}`, at: q.askedAt, ref,
        note: `${q.kind} question on ${refKey(ref)}${q.taskId !== null ? ` after ${q.taskKind ?? "a"} task ${q.taskId}` : ""} (${plural(rows.length, "such question")} on ${plural(items.size, "item")} in 24 h)${q.taskError !== null ? "" : `: ${q.text.slice(0, 200)}`}`,
        ...(q.taskError !== null && { detail: q.taskError.slice(0, 200) }),
      }, { blocked: [ref], causes });
    }
  }
}

/** Items asked again and again: 3 or more questions of one kind in 6 hours, or two withdrawn within 30 minutes of being asked. */
function flipFlops(out: Out, m: MonitorFacts, now: number): void {
  const L = MONITOR_LIMITS;
  for (const [, rows] of groupBy(m.questions, (q) => `${q.repo}#${q.number}\u0000${q.kind}`)) {
    const recent = rows.filter((q) => now - at(q.askedAt) <= L.flipWindowMs);
    const quick = rows.filter((q) => q.withdrawnAt !== null && at(q.withdrawnAt) - at(q.askedAt) <= L.flipWithdrawnMs);
    const hit = recent.length >= L.flipMin ? recent : quick.length >= L.flipWithdrawnMin ? quick : null;
    if (!hit) continue;
    for (const q of hit) {
      const ref = { repo: q.repo, number: q.number };
      const end = q.withdrawnAt ? `withdrawn ${dur(at(q.withdrawnAt) - at(q.askedAt))} after it was asked` : q.state;
      out.add(`asks-flip:${q.kind}`, "question-flip-flop", { id: `question:${q.id}`, at: q.askedAt, ref, note: `${q.kind} question ${q.id} on ${refKey(ref)}, ${end} (${plural(hit.length, "question")} of this kind on it)` }, { blocked: [ref] });
    }
  }
}

// ---- infrastructure ---------------------------------------------------------------------------------------------------

/** Live tasks with many infrastructure failures at one head, and layers that fail runs while others end normally in the same hour. */
function infraRetries(out: Out, f: EvalFacts, m: MonitorFacts, now: number): void {
  const L = MONITOR_LIMITS;
  const lastLayer = new Map<number, string>();
  for (const r of [...f.taskRuns].sort((a, b) => a.id - b.id)) if (r.endKind === "infra" && !noFailure(r)) lastLayer.set(r.taskId, r.layer ?? "unknown");
  const roomless = groupBy(f.taskRuns.filter(noRoom), (r) => String(r.taskId));
  for (const t of m.liveTasks) {
    // The task's count includes the ends that found no room: those of the day's runs come off it.
    const failures = t.infraFailures - (roomless.get(String(t.id))?.length ?? 0);
    if (failures < L.infraPerTask) continue;
    const ref = { repo: t.repo, number: t.number }, layer = lastLayer.get(t.id) ?? "unknown";
    out.add(`infra:${layer}`, "infra-retries", { id: `task:${t.id}`, at: t.createdAt, ref, note: `${t.kind} task ${t.id} on ${refKey(ref)}: ${failures} infrastructure failures at ${t.headAtStart?.slice(0, 8) ?? "its head"}, the last on ${layer}` }, { blocked: [ref, ...waitersOf(m, ref)] });
  }
  const hour = f.taskRuns.filter((r) => r.endedAt !== null && now - at(r.endedAt) <= HOUR);
  const infra = hour.filter((r) => r.endKind === "infra" && !noFailure(r));
  for (const [layer, rows] of groupBy(infra, (r) => r.layer ?? "unknown")) {
    const failing = new Set(rows.map((r) => r.taskId));
    if (rows.length < L.infraPerLayer || !hour.some((r) => r.endKind === "outcome" && !failing.has(r.taskId))) continue;
    for (const r of rows) {
      const ref = { repo: r.repo, number: r.number };
      out.add(`infra:${layer}`, "infra-retries", { id: `run:${r.id}`, at: r.endedAt!, ref, note: `${r.kind} task ${r.taskId} run ended on ${layer} (${plural(rows.length, "such end")} in the last hour while other runs ended normally)`, detail: (r.error ?? "").slice(0, 200) }, { blocked: [ref] });
    }
  }
}

/** The monitor's own groups, from `x.monitor`; none without it. */
export function detectMonitor(x: DetectInput): Group[] {
  const m = x.monitor;
  if (!m) return [];
  const out = new Out(), now = x.nowMs, ciP95 = carCiP95(m), runsOn = carRunsOn(m, now, ciP95);
  stalledItems(out, m, now);
  stalledRuns(out, x.facts, m, now);
  stalledCars(out, m, now, ciP95, runsOn);
  staleCiWaits(out, m, now, ciP95);
  droughts(out, m, now, runsOn);
  rateDrops(out, x.facts, m, now);
  repeatedAsks(out, m);
  flipFlops(out, m, now);
  infraRetries(out, x.facts, m, now);
  for (const g of out.groups.values()) g.summary = `${plural(g.evidence.length, "piece")} of evidence: ${DETECTOR_RULES[g.detector]}`;
  return [...out.groups.values()];
}

/** Every detector's groups (the eval's and the monitor's), ordered by key: the one set the hourly eval and `autocraft monitor` read. */
export function detectAll(x: DetectInput): Group[] {
  return [...detect(x), ...detectMonitor(x)].sort((a, b) => a.key.localeCompare(b.key));
}
