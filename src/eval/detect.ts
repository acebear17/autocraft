// The self-evaluation's detectors: deterministic rules over what the records show, each yielding candidate groups keyed by
// the cause (never by an item), with their evidence. Pure: the facts come from src/data/eval, the health checks from the caller.
import { createHash } from "node:crypto";
import { WARM_STEP } from "../data/build/index.ts";
import type { EvalEvidence, EvalFacts, MonitorFacts } from "../data/eval/index.ts";
import { PACED_SUMMARY } from "../data/jobs/index.ts";
import { CANCELLED_LAYER, SOURCE_SIZE_LAYER } from "../data/task/index.ts";
import { GIVEN_BACK, INFRA_BACKOFF_MS } from "../task/contract.ts";
import { DETECTOR_RULES, type Detector } from "./rules.ts";

export const MIN = 60_000;
export const HOUR = 60 * MIN;

/** Thresholds of the detectors. */
export const EVAL_LIMITS = {
  callQueuedMs: 30 * MIN,
  jobQueuedMs: HOUR,
  callWaitMs: 10 * MIN,
  failuresPerDay: 3,
  idleJobsPerDay: 8,
  churnPerDay: 10,
  writeFailuresPerDay: 3,
  taskRunsPerDay: 5,
  healthOnMs: HOUR,
  callsPerMergeMin: 15,
  callsPerMergeFactor: 3,
  ciSlowMinMs: 15 * MIN,
  ciSlowFactor: 1.5,
  /** Builds of the same repo, step and plan in the 7 days that the median needs. */
  ciSlowMinBuilds: 3,
  podStartMs: 3 * MIN,
  taskStartGapMs: 2 * MIN,
  taskRunnerWaitMs: 5 * MIN,
  /** Give-backs of one task in a row that make them a step failure even when each next try started at once. */
  giveBacksInRow: 3,
};

export { CAUSE_KEYS, DETECTOR_RULES, type Detector } from "./rules.ts";

/**
 * One cause's candidate group. The monitor's detectors also give `blocked` (the items it holds up beyond its evidence's), `marks`
 * (names of what it is, such as `batch:<id>`, beside its key) and `causes` (the keys or marks of what it waits behind), from which
 * the report folds a finding under the one that causes it. The eval stores none of them.
 */
export type Group = {
  key: string; detector: Detector; summary: string; evidence: EvalEvidence[];
  blocked?: { repo: string; number: number }[]; marks?: string[]; causes?: string[];
};
export type HealthCheck = { id: string; state: "ok" | "warn" | "fail"; brief: string; since: string | null };
/**
 * A queued item task whose item waits for a Task Runner for it, since `since`, with each login's answer for it (src/runner/why-queued.ts
 * runnerWaitsNow): whether routing takes it now, else `why` not (src/runner/core-route.ts RunnerReasonWhy), `text` that answer in
 * one line, the user's Max calls at once and leases when the room was counted, and each of its runners as it reported, `skip` null
 * for one that passes every check but room.
 */
export type RunnerWaitFact = {
  taskId: number; kind: string; item: { repo: string; number: number }; since: string;
  reasons: { login: string; takes: boolean; why: string | null; text: string; numbers: { maxCalls: number; userLeased: number } | null; runners: { slots: number | null; busy: number | null; skip: string | null }[] }[];
};
export type DetectInput = { facts: EvalFacts; checks: HealthCheck[]; nowMs: number; runnerFreshMs: number; runnerWaits?: readonly RunnerWaitFact[]; monitor?: MonitorFacts };

const iso = (ms: number): string => new Date(ms).toISOString();
const mins = (ms: number): number => Math.floor(ms / MIN);
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? "" : "s"}`;
export const hash8 = (s: string): string => createHash("sha1").update(s).digest("hex").slice(0, 8);
const REF = /^([A-Za-z0-9._-]+)#([1-9][0-9]*)$/;
const refOf = (s: string | null): { repo: string; number: number } | undefined => {
  const m = s ? REF.exec(s) : null;
  return m ? { repo: m[1]!, number: Number(m[2]) } : undefined;
};

/** An error line with what varies between occurrences taken out (numbers, hashes, refs, quoted parts), for grouping. */
export function normalizeError(e: string): string {
  return e.toLowerCase()
    .replace(/[A-Za-z0-9._-]+#\d+/g, "<ref>")
    .replace(/(["'`]).*?\1/g, "<q>")
    .replace(/\b[0-9a-f]{7,64}\b/g, "<sha>")
    .replace(/\d+(?:\.\d+)?/g, "0")
    .replace(/\s+/g, " ").trim().slice(0, 120);
}

/** `e` with its detail joined to its note (`note: detail`), the whole line the hourly eval and staff read; unchanged without a detail. */
export function withDetail(e: EvalEvidence): EvalEvidence {
  if (e.detail === undefined) return e;
  const { detail, ...rest } = e;
  return { ...rest, note: `${e.note}: ${detail}` };
}

/** Adds `e` to the group `key`, making it with `summary` the first time. */
function collect(out: Map<string, Group>, key: string, detector: Detector, e: EvalEvidence): void {
  const g = out.get(key) ?? out.set(key, { key, detector, summary: "", evidence: [] }).get(key)!;
  if (!g.evidence.some((x) => x.id === e.id)) g.evidence.push(e);
}

const groupBy = <T,>(rows: readonly T[], key: (r: T) => string): Map<string, T[]> => {
  const m = new Map<string, T[]>();
  for (const r of rows) (m.get(key(r)) ?? m.set(key(r), []).get(key(r))!).push(r);
  return m;
};

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2) : 0;
};

/** The candidate groups the records show now, each with its evidence and a one-line summary, ordered by key. */
export function detect(x: DetectInput): Group[] {
  const { facts: f, nowMs: now } = x, L = EVAL_LIMITS;
  const out = new Map<string, Group>();
  const day = now - 24 * HOUR;

  const idle = f.runners.filter((r) => r.readiness === "ready" && r.reportedAt >= now - x.runnerFreshMs && (r.busy ?? 0) < (r.slots ?? 1));
  const free = idle.reduce((n, r) => n + Math.max(0, (r.slots ?? 1) - (r.busy ?? 0)), 0);
  if (idle.length) {
    for (const c of f.queuedCalls) {
      const age = now - c.queuedSince;
      if (age < L.callQueuedMs) continue;
      const noTaker = c.noTakerSince === null ? "" : `; no Task Runner may take it since ${mins(now - c.noTakerSince)} min`;
      collect(out, `queued-call:${c.step}`, "queued-call-idle-runner", { id: `call:${c.id}`, at: iso(c.queuedSince), note: `${c.promptId} queued ${mins(age)} min while ${plural(idle.length, "ready Task Runner")} had ${plural(free, "free slot")}${noTaker}`, ...(c.refs[0] && { ref: c.refs[0] }) });
    }
  }

  const queued = f.liveJobs.filter((j) => j.state === "queued" && now - Date.parse(j.requestedAt) >= L.jobQueuedMs);
  for (const j of queued) collect(out, `queued-job:${j.step}`, "queued-job", { id: `job:${j.id}`, at: j.requestedAt, note: `${j.step} queued ${mins(now - Date.parse(j.requestedAt))} min` });
  const running = f.liveJobs.filter((j) => j.state === "running");
  const waitOf = new Map<number, { id: number; age: number }>();
  for (const c of f.queuedCalls) if (c.jobId !== null && now - c.queuedSince >= L.callWaitMs && !waitOf.has(c.jobId)) waitOf.set(c.jobId, { id: c.id, age: now - c.queuedSince });
  if (queued.length && running.length && running.every((j) => waitOf.has(j.id))) {
    const key = "running-jobs-wait-on-calls";
    for (const j of running) { const w = waitOf.get(j.id)!; collect(out, key, "jobs-wait-on-calls", { id: `job:${j.id}`, at: j.startedAt ?? j.requestedAt, note: `running ${j.step}, waiting on call ${w.id} queued ${mins(w.age)} min` }); }
    const oldest = queued.reduce((a, b) => (a.requestedAt <= b.requestedAt ? a : b));
    collect(out, key, "jobs-wait-on-calls", { id: `job:${oldest.id}`, at: oldest.requestedAt, note: `${oldest.step} queued ${mins(now - Date.parse(oldest.requestedAt))} min behind them` });
  }

  const failed = f.endedJobs.filter((j) => j.state === "failed" && j.error && Date.parse(j.endedAt) >= day);
  for (const [k, rows] of groupBy(failed, (j) => `${j.step}\u0000${normalizeError(j.error!)}`)) {
    if (rows.length < L.failuresPerDay) continue;
    const [step, norm] = k.split("\u0000") as [string, string];
    for (const j of rows) collect(out, `job-failed:${step}:${hash8(norm)}`, "step-failing", { id: `job:${j.id}`, at: j.endedAt, note: `${step} failed`, detail: j.error!.slice(0, 200) });
  }
  // A job that ended waiting for the GitHub write budget left its work for a later job: it was held back, not idle.
  const idleJobs = f.endedJobs.filter((j) => j.state === "done" && j.repo !== null && j.items === 0 && j.acted === 0 && !j.summary?.startsWith(PACED_SUMMARY) && Date.parse(j.endedAt) >= day);
  for (const [, rows] of groupBy(idleJobs, (j) => `${j.step}\u0000${j.repo}`)) {
    if (rows.length < L.idleJobsPerDay) continue;
    for (const j of rows) collect(out, `idle-jobs:${j.step}`, "idle-repeat", { id: `job:${j.id}`, at: j.endedAt, note: `${j.step} job handled and acted on nothing (${rows.length} such jobs on its repo in 24 h)` });
  }

  const audit = f.audit.filter((a) => Date.parse(a.at) >= day);
  const churny = audit.filter((a) => a.target !== null && (/-comment(-edit)?$/.test(a.action) || a.action === "review-edit" || a.action === "labels-apply"));
  for (const [, rows] of groupBy(churny, (a) => `${a.action}\u0000${a.target}`)) {
    if (rows.length < L.churnPerDay) continue;
    for (const a of rows) collect(out, `churn:${a.action}`, "comment-churn", { id: `audit:${a.rowid}`, at: a.at, note: `${a.action} (${rows.length} on this item in 24 h)`, ...(refOf(a.target) && { ref: refOf(a.target)! }) });
  }
  for (const [k, rows] of groupBy(audit.filter((a) => a.error !== null), (a) => `${a.action}\u0000${normalizeError(a.error!)}`)) {
    if (rows.length < L.writeFailuresPerDay) continue;
    const [action, norm] = k.split("\u0000") as [string, string];
    for (const a of rows) collect(out, `write-failed:${action}:${hash8(norm)}`, "refused-write", { id: `audit:${a.rowid}`, at: a.at, note: `${action} failed`, detail: a.error!.slice(0, 200), ...(refOf(a.target) && { ref: refOf(a.target)! }) });
  }

  taskRunDetectors(out, f, day, now);

  for (const c of x.checks) {
    if (c.state === "ok" || !c.since || now - Date.parse(c.since) < L.healthOnMs) continue;
    collect(out, `health:${c.id}`, "health-stays-on", { id: `check:${c.id}:${c.since}`, at: c.since, note: `${c.state} for ${mins(now - Date.parse(c.since))} min: ${c.brief.slice(0, 200)}` });
  }

  const med = median(f.merged.map((m) => m.calls));
  for (const m of f.merged) {
    if (m.calls < Math.max(L.callsPerMergeMin, L.callsPerMergeFactor * med)) continue;
    const parts = Object.entries(m.byPrompt).sort((a, b) => b[1] - a[1]).map(([p, n]) => `${p} ${n}`).join(", ");
    collect(out, "calls-per-merge", "calls-per-merge", { id: `item:${m.repo}#${m.number}`, at: m.mergedAt, note: `${m.calls} model calls ($${m.costUsd.toFixed(2)}; median ${med}): ${parts}`, ref: { repo: m.repo, number: m.number } });
  }

  ciSlow(out, f, now);
  podStartSlow(out, f);
  taskStartGap(out, f, now);
  runnerWaits(out, x.runnerWaits ?? [], now);

  for (const g of out.values()) g.summary = `${plural(g.evidence.length, "piece")} of evidence: ${DETECTOR_RULES[g.detector]}`;
  return [...out.values()].sort((a, b) => a.key.localeCompare(b.key));
}

// ---- the item core's task runs, builds and pods ----------------------------------------------------------------------

type Facts = EvalFacts;
type Phase = Facts["podPhases"][number];
type Run = Facts["taskRuns"][number];
type Ref = { repo: string; number: number };

/** A duration for a person: seconds under 90 s, minutes under 90 min, else hours and minutes. */
export function dur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** One pod as its phase rows show it: when it was made, scheduled, had its sandbox and was ready, and its containers in start order. */
type Pod = { pod: string; createdAt: number; stage: number | null; scheduled: number | null; sandbox: number | null; ready: number | null; seeded: number[]; containers: { name: string; start: number; end: number | null }[] };

/** The pods of one build task or workspace, in creation order. */
function podsOf(phases: readonly Phase[]): Pod[] {
  const by = new Map<string, Pod>();
  for (const p of phases) {
    const k = `${p.pod}\u0000${p.podCreatedAt}`;
    const pod = by.get(k) ?? by.set(k, { pod: p.pod, createdAt: Date.parse(p.podCreatedAt), stage: p.stage, scheduled: null, sandbox: null, ready: null, seeded: [], containers: [] }).get(k)!;
    const at = Date.parse(p.startedAt);
    if (p.phase === "created") pod.createdAt = at;
    else if (p.phase === "scheduled") pod.scheduled = at;
    else if (p.phase === "sandbox") pod.sandbox = at;
    else if (p.phase === "ready") pod.ready = at;
    else if (p.phase === "seeded") pod.seeded.push(at);
    else if (p.phase.startsWith("container:")) pod.containers.push({ name: p.phase.slice("container:".length), start: at, end: p.endedAt === null ? null : Date.parse(p.endedAt) });
  }
  for (const p of by.values()) p.containers.sort((a, b) => a.start - b.start);
  return [...by.values()].sort((a, b) => a.createdAt - b.createdAt);
}

/** When a pod could do work: Ready, else its first container's start, else when it was scheduled; null when none is known. */
const upAt = (p: Pod): number | null => p.ready ?? p.containers[0]?.start ?? p.scheduled;

/** Each container's wait before it started (image pull and mounts), from the sandbox or the container before it. */
function startWaits(p: Pod): { name: string; ms: number }[] {
  let prev = p.sandbox ?? p.scheduled;
  return p.containers.map((c) => {
    const ms = prev === null ? 0 : Math.max(0, c.start - prev);
    prev = c.end ?? c.start;
    return { name: c.name, ms };
  });
}

/**
 * How one pod came up after `from` (the claim, or for a resumed workspace pod its own creation, named by `origin`): made,
 * scheduled, sandbox, each container's wait and run, and ready.
 */
function podLine(p: Pod, from: number, origin = "the claim"): string {
  const parts = from === p.createdAt ? [] : [`pod made ${dur(p.createdAt - from)} after ${origin}`];
  if (p.scheduled !== null) parts.push(`scheduled ${dur(p.scheduled - p.createdAt)} later`);
  if (p.sandbox !== null && p.scheduled !== null) parts.push(`sandbox ${dur(p.sandbox - p.scheduled)} later`);
  const waits = startWaits(p);
  p.containers.forEach((c, i) => parts.push(`${c.name}: waited ${dur(waits[i]!.ms)} (image pull and setup)${c.end !== null ? `, ran ${dur(c.end - c.start)}` : ""}`));
  if (p.ready !== null) parts.push(`ready ${dur(p.ready - from)} after ${origin}`);
  return parts.join("; ");
}

/** The phase rows of `kind` by the build task or workspace they belong to. */
const phasesBy = (f: Facts, kind: Phase["kind"]): Map<string, Phase[]> => groupBy(f.podPhases.filter((p) => p.kind === kind), (p) => String(p.refId));
const phasesOf = (m: Map<string, Phase[]>, id: number): Phase[] => m.get(String(id)) ?? [];
const runRef = (r: Run): Ref => ({ repo: r.repo, number: r.number });

/** A run that ended because its Task Runner gave the call back (src/runner/core-route.ts giveBackCheck). */
const givenBack = (r: Run): boolean => r.endKind === "infra" && r.layer === "runner" && (r.error ?? "").startsWith(GIVEN_BACK);

/** A run that ended at the source size limit: the task waits for the limit or the head to change, so it is neither a failure nor a retry. */
const sourceSize = (r: Run): boolean => r.endKind === "infra" && r.layer === SOURCE_SIZE_LAYER;

/**
 * A run that ended because its task was cancelled (CANCELLED_LAYER), or because its job was stopped: the runner layer's end for a
 * stopped job, which older releases also wrote for a cancelled task (src/runner/core-steps.ts).
 */
const stopped = (r: Run): boolean => r.endKind === "infra" && (r.layer === CANCELLED_LAYER || (r.layer === "runner" && (r.error ?? "").startsWith("the job was stopped:")));

/**
 * Whether a given-back run counts as a failure of its step. The designed hand-off re-queues the task at once (src/task/retry.ts),
 * and its next run is claimed once a runner has room and a workspace slot is free, which on a busy day can take minutes; so how
 * soon it was claimed says nothing. A give-back counts when it is one of giveBacksInRow or more give-backs of the task in a row
 * (with no other end between them), whatever its retries did. Unless it is part of a streak of giveBacksInRow: one with a later
 * run of the same task does not count, however late that run was claimed; one with no later run does not count while the task is
 * queued (its retry waits; a wait that lasts is for task-waits-free-runner and the monitor's stalled-item to report) or cancelled
 * (it was stopped before a next run). One with no later run counts only while its task is still running, once the first infra
 * backoff (INFRA_BACKOFF_MS) has passed since its end: the reducer did not apply the end (src/runner/core-steps.ts finish), so
 * the task was not queued again. A give-back does not raise the task's try count, so the runs are in claim order, not try order.
 * `runs`: the task's runs by claim (claimedAt, then id); `i`: the index of the run in them.
 */
function giveBackCounts(runs: readonly Run[], i: number, now: number): boolean {
  const run = runs[i]!, end = Date.parse(run.endedAt!), slack = INFRA_BACKOFF_MS[0]!;
  if (!runs[i + 1] && run.taskState === "running" && now - end > slack) return true;
  let from = i, to = i;
  while (from > 0 && givenBack(runs[from - 1]!)) from--;
  while (to < runs.length - 1 && givenBack(runs[to + 1]!)) to++;
  return to - from + 1 >= EVAL_LIMITS.giveBacksInRow;
}

/**
 * step-failing (task runs that failed with the same error) and retries (one task run again and again) over the item core's task
 * runs. A run its Task Runner gave back is a step failure only as giveBackCounts says: unless it is part of a streak of
 * giveBacksInRow, a give-back whose try went on elsewhere is no failure (so a burst of them is none), nor is one whose retry still
 * waits for runner room or a workspace slot, or whose task was cancelled before a next run. A run that ended because its task
 * was cancelled, or at the source size limit, is none either.
 */
function taskRunDetectors(out: Map<string, Group>, f: Facts, day: number, now: number): void {
  const L = EVAL_LIMITS;
  const byTask = groupBy(f.taskRuns, (r) => String(r.taskId));
  // Each task's runs once, in claim order, with each run's place in it.
  const place = new Map<Run, { runs: Run[]; i: number }>();
  for (const rows of byTask.values()) {
    const runs = [...rows].sort((a, b) => Date.parse(a.claimedAt) - Date.parse(b.claimedAt) || a.id - b.id);
    runs.forEach((r, i) => place.set(r, { runs, i }));
  }
  const failed = f.taskRuns.filter((r) => r.error && r.endedAt && Date.parse(r.endedAt) >= day && (r.endKind === "infra" || r.outcome === "failed")
    && !stopped(r) && !sourceSize(r) && (!givenBack(r) || giveBackCounts(place.get(r)!.runs, place.get(r)!.i, now)));
  for (const [k, rows] of groupBy(failed, (r) => `${r.kind}\u0000${normalizeError(r.error!)}`)) {
    if (rows.length < L.failuresPerDay) continue;
    const [kind, norm] = k.split("\u0000") as [string, string];
    for (const r of rows) collect(out, `task-failed:${kind}:${hash8(norm)}`, "step-failing", { id: `run:${r.id}`, at: r.endedAt!, note: `${kind} task ${r.taskId} try ${r.try} failed${r.endKind === "infra" ? ` (infrastructure${r.layer ? `: ${r.layer}` : ""})` : ""}`, detail: r.error!.slice(0, 200), ref: runRef(r) });
  }
  for (const [, all] of byTask) {
    const rows = all.filter((r) => !sourceSize(r));
    if (rows.length < L.taskRunsPerDay) continue;
    for (const r of rows) {
      const end = r.endedAt === null ? "running" : r.endKind === "infra" && r.layer === CANCELLED_LAYER ? "cancelled" : r.endKind === "infra" ? `infrastructure failure${r.layer ? ` (${r.layer})` : ""}` : r.outcome ?? "ended";
      collect(out, `retries:${r.kind}`, "retries", { id: `run:${r.id}`, at: r.claimedAt, note: `${r.kind} task ${r.taskId} try ${r.try}: ${end} (${rows.length} runs of this task in 24 h)`, ref: runRef(r) });
    }
  }
}

/**
 * Build tasks over 15 minutes and 1.5 times the 7-day median of the builds of their repo and step with the same plan (the same set
 * of planned step names, so a run with an extra step is not measured against runs without it), with where the time went. Warm
 * producer builds (`WARM_STEP`) are left out: no PR or merge car waits on them, and their time depends on what changed on the default
 * branch (such as a lockfile rebuild).
 */
function ciSlow(out: Map<string, Group>, f: Facts, now: number): void {
  const L = EVAL_LIMITS, day = now - 24 * HOUR;
  const ran = f.builds.filter((b) => b.step !== WARM_STEP && (b.state === "done" || b.state === "failed") && b.claimedAt !== null && b.endedAt !== null);
  const total = (b: (typeof ran)[number]): number => Date.parse(b.endedAt!) - Date.parse(b.queuedAt);
  const phases = phasesBy(f, "build");
  for (const [, rows] of groupBy(ran, (b) => `${b.repo}\u0000${b.step}\u0000${[...new Set(b.plan)].sort().join("\u0001")}`)) {
    if (rows.length < L.ciSlowMinBuilds) continue;
    const med = median(rows.map(total));
    for (const b of rows) {
      const t = total(b);
      if (Date.parse(b.endedAt!) < day || t <= L.ciSlowMinMs || t <= L.ciSlowFactor * med) continue;
      const claimed = Date.parse(b.claimedAt!);
      const pods = podsOf(phasesOf(phases, b.id));
      const requeued = pods.some((p) => p.createdAt < claimed);
      const claimLabel = requeued ? "last claim" : "claimed";
      const parts = [`queued → ${claimLabel} ${dur(claimed - Date.parse(b.queuedAt))}`];
      if (pods.length) {
        const first = requeued ? pods.find((p) => p.createdAt >= claimed) : pods[0];
        if (first && first.scheduled !== null) parts.push(`${claimLabel} → first pod scheduled ${dur(first.scheduled - claimed)}`);
        const nodeWait = pods.reduce((n, p) => n + (p.scheduled === null ? 0 : Math.max(0, p.scheduled - p.createdAt)), 0);
        const pulls = pods.reduce((n, p) => n + startWaits(p).reduce((m, w) => m + w.ms, 0), 0);
        parts.push(`${plural(pods.length, "pod")}: waiting for a node ${dur(nodeWait)}, image pulls and container starts ${dur(pulls)}`);
      } else parts.push("no pod phases recorded");
      if (b.steps?.length) parts.push(`steps: ${[...b.steps].sort((x, y) => y.durationMs - x.durationMs).slice(0, 8).map((s) => `${s.step} ${dur(s.durationMs)}`).join(", ")}`);
      collect(out, `ci-slow:${b.step}`, "ci-slow", {
        id: `build:${b.id}`, at: b.endedAt!, note: `${b.step} ${b.state} on ${b.repo}${b.number ? `#${b.number}` : ""} in ${dur(t)} (median ${dur(med)} over ${rows.length} builds of the same plan): ${parts.join("; ")}`.slice(0, 600),
        ...(b.number && { ref: { repo: b.repo, number: b.number } }),
      });
    }
  }
}

/**
 * Pods up more than 3 minutes late: a build task's first pod, timed from the claim, and the workspace pods made between a run's
 * claim and its end. A workspace's first recorded pod is timed from the claim, so a wait for a slot before it stays visible; a later
 * pod is the workspace resumed after a park (a gate build or a queued call, which task-start-gap measures) and is timed from its
 * own creation. A wait for a slot before a resumed pod is not measured: pod phases do not record when the workspace was requested,
 * so it cannot be told apart from the park and queue waits. A run is flagged once, with its slowest pod.
 */
function podStartSlow(out: Map<string, Group>, f: Facts): void {
  const L = EVAL_LIMITS;
  const builds = phasesBy(f, "build"), workspaces = phasesBy(f, "workspace");
  for (const b of f.builds) {
    if (b.claimedAt === null) continue;
    const claimed = Date.parse(b.claimedAt);
    const first = podsOf(phasesOf(builds, b.id))[0];
    const up = first ? upAt(first) : null;
    if (!first || up === null || up - claimed <= L.podStartMs) continue;
    collect(out, `pod-start:build:${b.step}`, "pod-start-slow", {
      id: `build:${b.id}`, at: b.claimedAt, note: `${b.step} on ${b.repo}${b.number ? `#${b.number}` : ""}: first pod up ${dur(up - claimed)} after the claim: ${podLine(first, claimed)}`.slice(0, 600),
      ...(b.number && { ref: { repo: b.repo, number: b.number } }),
    });
  }
  for (const r of f.taskRuns) {
    if (r.workspaceId === null) continue;
    const claimed = Date.parse(r.claimedAt), ended = r.endedAt === null ? Infinity : Date.parse(r.endedAt);
    const all = podsOf(phasesOf(workspaces, r.workspaceId));
    let slow: { pod: Pod; ms: number; resumed: boolean } | null = null;
    for (const [i, pod] of all.entries()) {
      const up = upAt(pod);
      if (pod.createdAt < claimed || pod.createdAt > ended || up === null) continue;
      const resumed = i > 0, ms = up - (resumed ? pod.createdAt : claimed);
      if (ms > L.podStartMs && (slow === null || ms > slow.ms)) slow = { pod, ms, resumed };
    }
    if (slow === null) continue;
    const { pod, ms, resumed } = slow;
    const what = resumed
      ? `resumed pod up ${dur(ms)} after it was made (made ${dur(pod.createdAt - claimed)} after the claim): ${podLine(pod, pod.createdAt, "it was made")}`
      : `pod up ${dur(ms)} after the claim: ${podLine(pod, claimed)}`;
    collect(out, `pod-start:workspace:${r.kind}`, "pod-start-slow", { id: `run:${r.id}`, at: r.claimedAt, note: `${r.kind} task ${r.taskId}, workspace ${r.workspaceId}: ${what}`.slice(0, 600), ref: runRef(r) });
  }
}

/**
 * Task runs whose first model call took more than 2 minutes in all to be queued after the workspace was ready (or the claim, for a
 * workspace ready before it) and to start running once a Task Runner took it. The queue wait for a Task Runner is not counted: a
 * call bound to a busy login waits for a slot by design, and a wait while a slot was free is task-waits-free-runner's. The note
 * still shows it.
 */
function taskStartGap(out: Map<string, Group>, f: Facts, now: number): void {
  const L = EVAL_LIMITS;
  const calls = new Map(f.firstCalls.map((c) => [c.id, c]));
  const workspaces = phasesBy(f, "workspace");
  for (const r of f.taskRuns) {
    const call = r.firstCallId === null ? undefined : calls.get(r.firstCallId);
    if (!call || r.workspaceId === null) continue;
    const seeded = podsOf(phasesOf(workspaces, r.workspaceId)).flatMap((p) => p.seeded).filter((t) => t <= call.since);
    if (!seeded.length) continue;
    const claimed = Date.parse(r.claimedAt), ready = Math.max(claimed, ...seeded);
    const gap = (call.since - ready) + (call.leasedAt !== null && call.startedAt !== null ? call.startedAt - call.leasedAt : 0);
    if (gap <= L.taskStartGapMs) continue;
    const parts = [`${ready === claimed ? "claim (workspace already ready)" : "workspace ready"} → call queued ${dur(call.since - ready)}`];
    if (call.leasedAt !== null) parts.push(`queued → taken by the Task Runner ${dur(call.leasedAt - call.since)}`);
    else parts.push(`still queued after ${dur(now - call.since)}`);
    if (call.leasedAt !== null && call.startedAt !== null) parts.push(`taken → running ${dur(call.startedAt - call.leasedAt)}`);
    collect(out, `task-start-gap:${r.kind}`, "task-start-gap", { id: `run:${r.id}`, at: new Date(ready).toISOString(), note: `${r.kind} task ${r.taskId}: first model call (call ${call.id}) ${call.leasedAt === null ? "not started" : "started"}; counted start gap ${dur(gap)} after ${ready === claimed ? "the claim" : "the workspace was ready"} (queue wait for a Task Runner not counted): ${parts.join("; ")}`, ref: runRef(r) });
  }
}

// ---- tasks waiting for a Task Runner ------------------------------------------------------------------------------------------

/**
 * Tasks that have waited for a Task Runner 5 minutes or more while a login that may take them reports free slots on a runner that
 * passes every check but room: the login takes the task now (it should have been bound), or holds it for no free slot (`busy`), for
 * slots held by runs bound to it without a call (`reserved`), or for Max calls at once while its leases are under that limit (the
 * runs about to make a call fill it). Max calls at once reached by leases alone is the user's own limit, not a defect.
 */
function runnerWaits(out: Map<string, Group>, waits: readonly RunnerWaitFact[], now: number): void {
  for (const w of waits) {
    const age = now - Date.parse(w.since);
    if (!(age >= EVAL_LIMITS.taskRunnerWaitMs)) continue;
    for (const [place, r] of w.reasons.entries()) {
      const room = r.takes || r.why === "busy" || r.why === "reserved" || (r.why === "at-limit" && r.numbers !== null && r.numbers.userLeased < r.numbers.maxCalls);
      if (!room) continue;
      // A runner's slots as routing counts them (freeSlotsOf): the fast lane is no room when it has two or more slots.
      const free = r.runners.reduce((n, x) => n + (x.skip === null ? Math.max(0, (x.slots ?? 1) - ((x.slots ?? 1) >= 2 ? 1 : 0) - (x.busy ?? 0)) : 0), 0);
      if (free <= 0) continue;
      collect(out, `runner-wait:${r.takes ? "unbound" : r.why}`, "task-waits-free-runner", {
        id: `task:${w.taskId}:${place}`, at: w.since, ref: w.item,
        note: `${w.kind} task ${w.taskId} waited ${mins(age)} min for a Task Runner while ${r.login}'s reported ${plural(free, "free slot")}: ${r.text}`.slice(0, 600),
      });
    }
  }
}
