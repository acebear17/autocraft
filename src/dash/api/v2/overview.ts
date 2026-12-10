// The Overview page: whether AutoCraft is healthy or stuck, in one read. Capacity (Task Runners, call slots, model calls waiting),
// the flow of work (item states and waits, what has not moved), the day's throughput, each landing queue, AutoCraft's own queues and
// the service. Each count carries the dashboard list behind it. GET /api/v2/overview; the MCP and CLI `overview` read the same.
import { loadOverviewFacts, CAR_JOB_WAIT_MS, type OverviewFacts, type OverviewOpenRow } from "../../../data/views/overview.ts";
import { loadTrain, REBUILD_REASONS } from "../../../data/merge/index.ts";
import { envSettings } from "../../../build/envs.ts";
import { WAIT_KINDS } from "../../../core/item-query.ts";
import { pct } from "../../../merge/report.ts";
import { loadMetrics } from "../../../merge/train/metrics.ts";
import { minutesLeft } from "../../../merge/train/status.ts";
import { scaleOf } from "../../../runner/scale.ts";
import type { Req } from "../../types.ts";
import { visibleRepos } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { reader } from "./common.ts";
import type { Reader } from "./reader.ts";
import type { OverviewCount, OverviewOldest, OverviewRebuildReason, OverviewResponse, OverviewSlots, OverviewWaitKind } from "./shapes.ts";

const HOUR_MS = 3_600_000;
/** An open item not updated for this long has not moved. */
const STUCK_HOURS = 2;

const items = (q: string, repo?: string): string => `/items?${repo ? `repo=${encodeURIComponent(repo)}&` : ""}q=${encodeURIComponent(q)}`;
const count = (n: number, link: string | null): OverviewCount => ({ n, link });
const ms = (t: string): number => Date.parse(t);

/** Calls in use on average over the `windowMs` before `now`: the runs' overlap with the window, over its length. */
function averageInUse(runs: readonly { startedAt: string; endedAt: string | null }[], now: number, windowMs: number): number {
  const from = now - windowMs;
  let busy = 0;
  for (const r of runs) {
    const start = Math.max(ms(r.startedAt), from);
    const end = Math.min(r.endedAt === null ? now : ms(r.endedAt), now);
    if (end > start) busy += end - start;
  }
  return Math.round((busy / windowMs) * 100) / 100;
}

function slotsOf(runners: OverviewFacts["runners"], runs: OverviewFacts["runs"], now: number): OverviewSlots {
  return {
    total: runners.reduce((n, r) => n + Math.max(0, r.slots ?? 1), 0), busy: runners.reduce((n, r) => n + Math.max(0, r.busy ?? 0), 0),
    avg1h: averageInUse(runs, now, HOUR_MS), avg24h: averageInUse(runs, now, 24 * HOUR_MS),
  };
}

export function capacity(f: OverviewFacts, staff: boolean): OverviewResponse["capacity"] {
  const waiting = { ...count(f.calls.n, "/agents"), oldest: f.calls.oldestMs === null ? null : new Date(f.calls.oldestMs).toISOString() };
  if (!staff) return { runners: null, slots: null, families: null, waiting };
  const harnesses = [...new Set([...f.runners.map((r) => r.harness), ...f.runs.map((r) => r.harness)].filter((h): h is string => !!h))].sort();
  return {
    runners: count(f.runners.length, "/runner"),
    slots: slotsOf(f.runners, f.runs, f.nowMs),
    families: harnesses.map((h) => {
      const runners = f.runners.filter((r) => r.harness === h);
      return { harness: h, runners: runners.length, ...slotsOf(runners, f.runs.filter((r) => r.harness === h), f.nowMs) };
    }),
    waiting,
  };
}

/** The oldest of `rows` by `since`, which is the time the row entered what the group counts. */
function oldestOf(rows: readonly OverviewOpenRow[], since: (r: OverviewOpenRow) => string): OverviewOldest {
  let best: OverviewOldest = null;
  for (const r of rows) {
    const at = since(r);
    if (!best || at < best.since) best = { item: { repo: r.repo, number: r.number }, since: at };
  }
  return best;
}

function flow(f: OverviewFacts): OverviewResponse["flow"] {
  const stuckBefore = new Date(f.nowMs - STUCK_HOURS * HOUR_MS).toISOString();
  const unmoved = `unmoved:${STUCK_HOURS}h`;
  const stuckOf = (rows: readonly OverviewOpenRow[]) => rows.filter((r) => r.updatedAt < stuckBefore).length;
  const allWaits = `wait:${WAIT_KINDS.join(",")}`;
  const groups = [
    { state: "working" as const, rows: f.open.filter((r) => r.state === "working"), q: "autocraft:running", since: (r: OverviewOpenRow) => r.updatedAt },
    { state: "waiting" as const, rows: f.open.filter((r) => r.state === "waiting"), q: allWaits, since: (r: OverviewOpenRow) => r.waitSince ?? r.updatedAt },
    { state: "asking" as const, rows: f.open.filter((r) => r.state === "asking"), q: "autocraft:stopped", since: (r: OverviewOpenRow) => r.updatedAt },
    { state: "held" as const, rows: f.open.filter((r) => r.state === "parked" && r.parkedKind === "hold"), q: "autocraft:held", since: (r: OverviewOpenRow) => r.parkedAt ?? r.updatedAt },
  ];
  const states = groups.map((g) => ({
    state: g.state, count: count(g.rows.length, items(g.q)), oldest: oldestOf(g.rows, g.since), stuck: count(stuckOf(g.rows), items(`${g.q} ${unmoved}`)),
  }));
  const waiting = groups[1]!.rows;
  const waits = WAIT_KINDS.map((kind) => ({ kind, rows: waiting.filter((r) => r.waitKind === kind) })).filter((w) => w.rows.length > 0)
    .map((w) => ({
      kind: w.kind as OverviewWaitKind, count: count(w.rows.length, items(`wait:${w.kind}`)), oldest: oldestOf(w.rows, (r) => r.waitSince ?? r.updatedAt),
      stuck: count(stuckOf(w.rows), items(`wait:${w.kind} ${unmoved}`)),
    }))
    .sort((a, b) => b.count.n - a.count.n || a.kind.localeCompare(b.kind));
  const moving = f.open.filter((r) => r.state !== "parked");
  return { stuckHours: STUCK_HOURS, states, waits, stuck: count(stuckOf(moving), items(`-autocraft:held,backlog ${unmoved}`)) };
}

function throughput(f: OverviewFacts): OverviewResponse["throughput"] {
  const start = f.nowMs - 24 * HOUR_MS;
  const hours = Array.from({ length: 24 }, (_, i) => ({ hour: new Date(start + i * HOUR_MS).toISOString(), ours: 0, others: 0 }));
  const perRepo = new Map<string, { ours: number; others: number }>();
  let ours = 0, others = 0;
  const minutes: number[] = [];
  for (const m of f.merged) {
    const at = ms(m.closedAt);
    if (at < start || at > f.nowMs) continue;
    const side = m.ours ? "ours" : "others";
    hours[Math.min(23, Math.floor((at - start) / HOUR_MS))]![side] += 1;
    const r = perRepo.get(m.repo) ?? { ours: 0, others: 0 };
    r[side] += 1;
    perRepo.set(m.repo, r);
    if (m.ours) ours++; else others++;
    if (m.approvedAt && ms(m.approvedAt) <= at) minutes.push((at - ms(m.approvedAt)) / 60_000);
  }
  const done = new Map(f.finished.map((x) => [x.kind, x.n]));
  const p = pct(minutes);
  return {
    hours, merged: { ours: count(ours, "/stats"), others: count(others, "/stats") },
    repos: [...perRepo].map(([repo, r]) => ({ repo, ...r, link: items("is:pr is:merged sort:updated", repo) })).sort((a, b) => b.ours + b.others - (a.ours + a.others) || a.repo.localeCompare(b.repo)),
    approvalToMerge: { n: p.n, p50: p.p50, p90: p.p90 },
    finished: {
      reviews: done.get("review") ?? 0, fixups: (done.get("fix") ?? 0) + (done.get("ci-fix") ?? 0) + (done.get("conflict") ?? 0), implementations: done.get("implement") ?? 0,
      link: "/agents",
    },
  };
}

const reasonOf = (r: string | null): OverviewRebuildReason => ((REBUILD_REASONS as readonly string[]).includes(r ?? "") ? r as OverviewRebuildReason : "other");

async function trains(db: Db, f: OverviewFacts): Promise<OverviewResponse["train"]> {
  const now = new Date(f.nowMs);
  const queued = [...f.queued].sort((a, b) => a.repo.localeCompare(b.repo));
  return await Promise.all(queued.map(async ({ repo, n }) => {
    const train = await loadTrain(db, repo);
    const running = train.cars.filter((c) => c.prAt !== null);
    const ciMs = running.length ? (await loadMetrics(db, repo, now)).ciMs : 0;
    const left = running.map((c) => minutesLeft(c, ciMs, now) ?? 0);
    const rebuilt = new Map<OverviewRebuildReason, number>();
    for (const r of f.rebuilt) if (r.repo === repo) rebuilt.set(reasonOf(r.reason), (rebuilt.get(reasonOf(r.reason)) ?? 0) + r.n);
    const seen = new Set<string>();
    const waitingJobs = f.carJobs.filter((j) => j.repo === repo).filter((j) => !seen.has(`${j.car}\t${j.name}`) && !!seen.add(`${j.car}\t${j.name}`))
      .map(({ car, pr, name, since, url }) => ({ car, pr, name, since, url })).sort((a, b) => a.since.localeCompare(b.since) || a.car - b.car);
    return {
      repo, link: `/landing-queue?repo=${encodeURIComponent(repo)}`, queued: n, inCi: running.length, minutesLeft: left.length ? Math.max(...left) : null,
      rebuilt: [...rebuilt].map(([reason, k]) => ({ reason, n: k })).sort((a, b) => b.n - a.n || a.reason.localeCompare(b.reason)), waitingJobs,
    };
  }));
}

/** A breaker of one repo (`<stage>:<repo>`) is shown only to a reader who sees that repo; one of a whole stage to everyone. */
const breakerShown = (key: string, repos: readonly string[]): boolean => !key.includes(":") || repos.includes(key.slice(key.indexOf(":") + 1));

function jobCeiling(value: string | null | undefined): number | null {
  try {
    const max = value ? (JSON.parse(value) as { max?: unknown }).max : undefined;
    return typeof max === "number" ? max : null;
  } catch { return null; }
}

function queues(f: OverviewFacts, r: Reader, repos: readonly string[]): OverviewResponse["queues"] {
  return {
    tasks: { queued: count(f.tasks.queued, "/agents"), running: count(f.tasks.running, "/agents") },
    jobs: { queued: f.jobs.queued, running: f.jobs.running, ceiling: r.staff ? jobCeiling(f.marks?.jobCapacity) : null },
    effects: f.effects,
    writeBudget: r.staff ? f.pace : null,
    failedJobs: f.jobs.failed.map((j) => ({ ...j, link: "/pipeline?state=failed" })).sort((a, b) => b.n - a.n || a.step.localeCompare(b.step)),
    breakers: f.trips.filter((t) => breakerShown(t.stage, repos)).map((t) => ({ key: t.stage, reason: r.sees(t.reason) ? t.reason : "", since: t.trippedAt, link: "/pipeline" })),
  };
}

export function service(f: OverviewFacts): NonNullable<OverviewResponse["service"]> {
  const scale = scaleOf(f.marks?.scale);
  const builds = f.envs.filter((e) => e.enabled);
  const kube = builds.filter((e) => e.kind === "kubernetes").map((e) => envSettings(e)).filter((s) => !s.warmWriter);
  return {
    runnerPods: f.leader ? { leader: f.leader.leader !== null, standbys: f.leader.standbys } : null,
    database: scale?.lock ? { connections: scale.lock.connections, max: scale.lock.maxConnections } : null,
    writerWaitP50Ms: scale?.times.writer ? scale.times.writer.waitP50 : null,
    scaleAt: scale?.at ?? null,
    buildPods: { inUse: builds.reduce((n, e) => n + e.running, 0), slots: builds.filter((e) => e.online && !e.pausedReason).reduce((n, e) => n + Math.max(0, e.slots), 0), link: "/envs" },
    workspacePods: { inUse: f.workspacePods, slots: kube.reduce((n, s) => n + Math.max(0, s.workspaceSlots), 0), link: "/workspaces" },
    runnerStarted: f.leader?.leader?.since ?? null,
  };
}

/** The Overview for the reader: per-repo numbers over the repos they see, the staff-only parts null for other readers. */
export async function get(db: Db, req: Req): Promise<OverviewResponse> {
  const [repos, r] = await Promise.all([visibleRepos(db, req), reader(db, req)]);
  const nowMs = Date.now();
  const f = await loadOverviewFacts(db, repos, nowMs, { staff: r.staff });
  return {
    now: new Date(nowMs).toISOString(),
    capacity: capacity(f, r.staff),
    flow: flow(f),
    throughput: throughput(f),
    train: await trains(db, f),
    jobWaitMinutes: CAR_JOB_WAIT_MS / 60_000,
    queues: queues(f, r, repos),
    service: r.staff ? service(f) : null,
  };
}
