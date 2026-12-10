// The simulated 1,000-item day (design 10.2) on the real core steps, with the measurements its pass criteria need: every
// item ends merged or in a named wait or question, a ready PR with fresh green CI merges within 10 minutes, the reducer's
// wall time per event batch, the database load per simulated minute, and the sweep's corrections.
//
// It runs the core the way production schedules it (src/runner/core-schedule.ts): one task job per task a runner may take,
// beside each other, rather than the single task lane of run.ts; the item, merge, effects and status steps after every act and clock tick;
// the sweep every SWEEP_EVERY_MS. Not part of the suite: scripts/simday.ts runs it.
import { performance } from "node:perf_hooks";
import type { Db, DbEvent } from "../../src/db/index.ts";
import { saveSettings } from "../../src/data/control/settings.ts";
import { setStageLimit } from "../../src/data/control/limits.ts";
import { STEP_STATS, takeStepStats } from "../../src/item/step-stats.ts";
import { effectsStep, itemStep, mergeStep, statusStep, sweepStep, taskStep, taskWork } from "../../src/runner/core-steps.ts";
import { SWEEP_EVERY_MS } from "../../src/item/sweep.ts";
import { emit } from "../../src/item/events.ts";
import { request } from "../../src/commands/request.ts";
import { emitChecks } from "../../src/mirror-events.ts";
import { itemId, type Event, type ItemId, type ItemKey } from "../../src/item/contract.ts";
import type { Scenario } from "./contract.ts";
import { coreSimDeps } from "../core-sim.ts";
import { settle } from "./clock.ts";
import { classFindings, report, type ClassFinding, type SimReportFull } from "./check.ts";
import { dayScenario, type DayOptions } from "./generate.ts";
import { simWorld, type Sim, type SimCore } from "./world.ts";

const MIN = 60_000;

export type DayRunOptions = DayOptions & {
  start?: string;
  /** Simulated time a workspace pod and a build pod take to start. */
  workspaceMs?: number;
  buildMs?: number;
  tickMs?: number;
  maxRounds?: number;
  /** The daily merge limit (stage_limits). */
  mergeLimit?: number;
  /** Acts added to the day's, for looking at the world mid-day. */
  probes?: Scenario["steps"];
  /** Progress lines while it runs. */
  log?: (line: string) => void;
};

/** Wall-clock times of one kind of core call. */
export type Timing = {
  n: number; totalMs: number; maxMs: number; p50: number; p95: number; p99: number; maxAt: string | null;
  /** Postgres round trips per call, and the call's time with PS_RTT_MS added per round trip: the estimate for production. */
  tripsP50: number; tripsMax: number; remoteP99: number; remoteMax: number;
};

export type Statement = { sql: string; n: number; totalMs: number; maxMs: number; rows: number };

export type DayMetrics = {
  wallMs: number;
  /** One emit call: the reducer applying one event batch, start to end. */
  emit: Timing;
  /** One request(): a person's command read and applied. */
  request: Timing;
  /** The item step (time-due re-check), the merge step (merge wakes, CI reads and merge passes), the effects step (the outbox), the status step, the sweep. */
  itemStep: Timing;
  mergeStep: Timing;
  effectsStep: Timing;
  statusStep: Timing;
  sweepStep: Timing;
  /** The slowest emit in each simulated hour. */
  emitMaxByHour: number[];
  db: {
    queries: number;
    ms: number;
    /** Queries and database milliseconds in each simulated minute. */
    perMinute: { minute: number; queries: number; ms: number }[];
    peak: { minute: number; queries: number; ms: number };
    /** Mean over the busiest hour. */
    peakHour: { hour: number; queriesPerMin: number; msPerMin: number };
    slowest: Statement[];
    heaviest: Statement[];
  };
  /** Ready PRs with fresh green CI merged directly: minutes from ready (CI green at the merged head and no task left) to the merge. */
  directMerge: { n: number; p50Min: number; p95Min: number; maxMin: number; over10: { item: string; min: number }[] };
  batchMerges: number;
  /** First command to merge, minutes. */
  commandToMerge: { n: number; p50Min: number; p95Min: number; maxMin: number };
  /** Errors the core logged (an event not applied) and rounds that did not settle. */
  /** Write transactions: how long each held the global writer lock (local Postgres, no network). */
  writeLock: { n: number; p50Ms: number; p99Ms: number; maxMs: number; busiestMinute: { minute: number; n: number; heldMs: number } };
  /** Items by state (and wait kind) at the end of each simulated hour. */
  hourly: { hour: number; states: Record<string, number> }[];
  coreErrors: string[];
  unsettled: string[];
  turns: Record<string, number>;
  podStarts: Record<string, number>;
};

export type DayResult = { report: SimReportFull; metrics: DayMetrics; world: Sim; classes: ClassFinding[]; unknownCalls: Map<string, number> };

/** Round-trip time from a cluster pod to the PlanetScale primary, measured 11-21. */
export const PS_RTT_MS = 20;

type Sample = { ms: number; at: string; trips: number };

/** The largest of `xs` (0 for none), without spreading them as arguments: a day has more samples than a call takes. */
const maxOf = (xs: readonly number[]): number => xs.reduce((m, x) => (x > m ? x : m), 0);

const timing = (xs: Sample[]): Timing => {
  if (!xs.length) return { n: 0, totalMs: 0, maxMs: 0, p50: 0, p95: 0, p99: 0, maxAt: null, tripsP50: 0, tripsMax: 0, remoteP99: 0, remoteMax: 0 };
  const sorted = [...xs].sort((a, b) => a.ms - b.ms);
  const q = (p: number) => round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!.ms);
  const max = sorted.at(-1)!;
  const trips = xs.map((x) => x.trips);
  const remote = xs.map((x) => x.ms + x.trips * PS_RTT_MS);
  return {
    n: xs.length, totalMs: round(xs.reduce((s, x) => s + x.ms, 0)), maxMs: round(max.ms), p50: q(0.5), p95: q(0.95), p99: q(0.99), maxAt: max.at,
    tripsP50: pct(trips, 0.5), tripsMax: maxOf(trips), remoteP99: pct(remote, 0.99), remoteMax: round(maxOf(remote)),
  };
};
const round = (x: number) => Math.round(x * 10) / 10;
const pct = (xs: number[], p: number) => (xs.length ? round([...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]!) : 0);

/** A statement's shape: parameters and literals out, so one loader's calls group together. */
function shape(sql: string): string {
  return sql.replace(/\s+/g, " ").replace(/'(?:[^']|'')*'/g, "?").replace(/\$\d+/g, "?").replace(/\b\d+\b/g, "?").replace(/(\?, ?)+\?/g, "?…").slice(0, 240);
}

/** Runs the day in a world over `db` (a migrated app database) and measures it. */
export async function runDay(db: Db, o: DayRunOptions = {}): Promise<DayResult> {
  const log = o.log ?? (() => {});
  const start = o.start ?? "2026-12-01T00:00:00.000Z";
  const t0 = Date.parse(start);
  const emits: Sample[] = [];
  const requests: Sample[] = [];
  const steps = { item: [] as Sample[], merge: [] as Sample[], effects: [] as Sample[], status: [] as Sample[], sweep: [] as Sample[] };
  /** Runs `fn` metered, and records its wall time and round trips. */
  const measure = async <T>(d: Db, into: Sample[], fn: () => Promise<T>): Promise<T> => {
    const t = performance.now();
    let trips = 0;
    try {
      const { value, stats } = await d.meter(fn);
      trips = stats.roundTrips;
      return value;
    } finally {
      into.push({ ms: performance.now() - t, at: simNow(), trips });
    }
  };
  let world: Sim | null = null;
  const simNow = () => world?.clock.now() ?? start;

  // ---- what the fakes see, for the merge-latency measure and the freshness rule
  const mainLog = new Map<string, { sha: string; at: number }[]>();
  const greenAt = new Map<string, number>();
  const direct = new Map<ItemId, boolean>();
  const watch = (e: Event): void => {
    if (!world || !("item" in e)) return;
    const at = world.clock.ms();
    const id = itemId(e.item);
    if (e.kind === "checks-changed") {
      const ci = world.state.items.get(id)?.ci.get(e.head);
      if (ci?.state === "green") greenAt.set(`${id}@${e.head}`, at);
    } else if (e.kind === "merged") {
      const r = world.state.repos.get(e.item.repo);
      if (r) mainLog.set(r.name, [...(mainLog.get(r.name) ?? []), { sha: r.mainHead, at }]);
    } else if (e.kind === "merge-event" && e.event.kind === "merge-started") direct.set(id, e.event.call.by === "job");
  };

  const timedCore: SimCore = {
    emit: async (d, ...events) => {
      for (const e of events) watch(e);
      await measure(d, emits, () => emit(d, ...events));
    },
    // A person's request happens, and its facts are read and its events stamped, at the simulated time, not the wall clock.
    request: async (d, req) => await measure(d, requests, () => request(d, { ...req, at: req.at ?? simNow() }, { now: () => req.at ?? simNow() })),
    checks: async (d, rows) => {
      for (const r of rows) watch({ item: { repo: r.repo, number: r.number }, at: simNow(), kind: "checks-changed", head: r.head_oid });
      await measure(d, emits, () => emitChecks(d, rows));
    },
  };

  world = simWorld(db, start, { core: timedCore });
  const w = world;
  const real = await coreSimDeps(w, { realMerge: true });
  // Pods take time to start.
  const ws = w.deps.session.workspace ?? w.pods.workspace;
  const lint = w.deps.gate.lint;
  const merge = w.deps.merge;
  w.deps = {
    ...w.deps,
    merge,
    session: { ...w.deps.session, workspace: { ...ws, workspaceFor: async (d, s, seed) => { await w.clock.sleep(o.workspaceMs ?? 45_000); return await ws.workspaceFor(d, s, seed); } } },
    gate: { ...w.deps.gate, lint: async (...a) => { await w.clock.sleep(o.buildMs ?? 90_000); return await lint(...a); } },
  };

  // ---- database load, by simulated minute and by statement
  const perMinute = new Map<number, { queries: number; ms: number }>();
  const stmts = new Map<string, Statement>();
  const holds: number[] = [];
  const lockByMinute = new Map<number, { n: number; heldMs: number }>();
  let observing = true;
  const stopObserve = db.observe((e: DbEvent) => {
    if (!observing) return;
    if (e.kind === "write-lock") {
      holds.push(e.holdMs);
      const minute = Math.floor((w.clock.ms() - t0) / MIN);
      const h = lockByMinute.get(minute) ?? { n: 0, heldMs: 0 };
      h.n++;
      h.heldMs += e.holdMs;
      lockByMinute.set(minute, h);
      return;
    }
    const minute = Math.floor((w.clock.ms() - t0) / MIN);
    const m = perMinute.get(minute) ?? { queries: 0, ms: 0 };
    m.queries++;
    m.ms += e.ms;
    perMinute.set(minute, m);
    const key = shape(e.sql);
    const s = stmts.get(key) ?? { sql: key, n: 0, totalMs: 0, maxMs: 0, rows: 0 };
    s.n++;
    s.totalMs += e.ms;
    s.maxMs = Math.max(s.maxMs, e.ms);
    s.rows += e.rows;
    stmts.set(key, s);
  });

  // Errors the core logs instead of throwing (an event not applied).
  const coreErrors: string[] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    if (line.startsWith("core:")) coreErrors.push(`${simNow()} ${line}`);
    else consoleError(...args);
  };

  const day = dayScenario(o);
  const scenario: Scenario = { ...day, steps: [...day.steps, ...(o.probes ?? [])] };
  const { clock, deps } = w;
  const tick = o.tickMs ?? MIN;
  const maxRounds = o.maxRounds ?? 50;
  const unsettled: string[] = [];
  const hourly: DayMetrics["hourly"] = [];
  const wall0 = performance.now();
  try {
    for (const repo of scenario.repos) if (!w.state.repos.has(repo)) await w.github.repo(repo);
    for (const login of scenario.maintainers) await w.github.maintainer(login, scenario.repos);
    await saveSettings(db, [{ key: "core_v2", value: "1" }], "sim");
    // Production's daily limits (owner, 11-28); a fresh install's merge limit is 10 a day.
    for (const step of ["merge", "review-post"]) await setStageLimit(db, step, o.mergeLimit ?? 2000, "sim");

    const timed = <T>(into: Sample[], fn: () => Promise<T>): Promise<T> => measure(db, into, fn);

    // One task job per task, as the schedule queues them.
    const flights = new Map<number, Promise<void>>();
    let jobSeq = 0;
    let taskDid = 0;
    let taskError: unknown = null;
    const startTasks = async (): Promise<void> => {
      for (const { task: t, login } of await taskWork(db, clock.now())) {
        if (flights.has(t.id)) continue;
        const p = taskStep(db, clock.now(), deps, { taskId: t.id, ...(login !== null && { login }), job: { id: ++jobSeq, resumes: 0 } }).then(
          (r) => { taskDid += r.did; },
          (e: unknown) => { taskError ??= e; },
        ).finally(() => { flights.delete(t.id); });
        flights.set(t.id, p);
      }
    };

    const cycle = async (): Promise<void> => {
      for (let round = 0; ; round++) {
        if (round >= maxRounds) { unsettled.push(`${clock.now()}: ${maxRounds} rounds`); return; }
        const before = w.state.emitted + w.state.writes.length + taskDid;
        const item = await timed(steps.item, () => itemStep(db, clock.now(), deps));
        const merge = await timed(steps.merge, () => mergeStep(db, clock.now(), deps));
        const effects = await timed(steps.effects, () => effectsStep(db, clock.now(), deps));
        const status = await timed(steps.status, () => statusStep(db, clock.now(), deps));
        await startTasks();
        await settle();
        if (taskError) throw taskError;
        if (item.did + merge.did + effects.did + status.did === 0 && before === w.state.emitted + w.state.writes.length + taskDid) return;
      }
    };

    let nextSweep = t0 + SWEEP_EVERY_MS;
    let lastHour = -1;
    const until = async (atMs: number): Promise<void> => {
      while (clock.ms() < t0 + atMs) {
        await clock.advance(Math.min(tick, t0 + atMs - clock.ms()));
        await cycle();
        if (clock.ms() >= nextSweep) {
          nextSweep += SWEEP_EVERY_MS;
          await timed(steps.sweep, () => sweepStep(db, clock.now()));
          await cycle();
        }
        const hour = Math.floor((clock.ms() - t0) / (60 * MIN));
        if (hour !== lastHour) {
          lastHour = hour;
          observing = false;
          const { q } = w.state;
          const rows = await q.all(q.k.selectFrom("main.item_state").select(["state", "wait_kind"]));
          observing = true;
          const states: Record<string, number> = {};
          for (const r of rows) { const k = r.state === "waiting" ? `waiting (${r.wait_kind})` : r.state; states[k] = (states[k] ?? 0) + 1; }
          hourly.push({ hour, states });
          log(`sim hour ${hour}: ${w.state.writes.filter((x) => x.kind === "merge").length} merges, ${flights.size} task jobs, ${emits.length} emits, wall ${Math.round((performance.now() - wall0) / 1000)} s`);
          if (STEP_STATS) {
            const stats = takeStepStats();
            const total = stats.reduce((n, [, c]) => n + c.steps, 0);
            log(`  steps ${total}: ${stats.slice(0, 12).map(([k, c]) => `\n    ${c.steps} steps (${c.events} events, ${c.dry} dry, ${c.locked} locked, ${c.applied} applied before, ${c.changed} changed) ${k}`).join("")}`);
          }
        }
      }
    };

    const acts = [...scenario.steps].sort((a, b) => a.atMs - b.atMs);
    await cycle();
    for (const act of acts) {
      await until(act.atMs);
      await act.act(w);
      await cycle();
    }
    const end = (acts.at(-1)?.atMs ?? 0) + scenario.settleMs;
    await until(end);
    for (const stop = end + 60 * MIN; flights.size && clock.ms() - t0 < stop;) await until(clock.ms() - t0 + tick);
    if (flights.size) unsettled.push(`${flights.size} task jobs still running an hour after the end`);
  } finally {
    console.error = consoleError;
    stopObserve();
  }
  const wallMs = performance.now() - wall0;

  const r = await report(w.state, { maxStepMs: maxOf(steps.item.map((x) => x.ms)) });

  // ---- merge latency of ready, fresh PRs merged directly
  const mergeWrites = r.writes.filter((x) => x.kind === "merge" && x.item);
  // A task's end is the core's own event, so it is read from the tasks table: the last task to end before the merge.
  const { q } = w.state;
  const ends = await q.all(q.k.selectFrom("main.tasks").select(["repo", "number", "ended_at"]).where("ended_at", "is not", null));
  const taskEnds = new Map<ItemId, number[]>();
  for (const t of ends) { const id = itemId(t); taskEnds.set(id, [...(taskEnds.get(id) ?? []), Date.parse(t.ended_at!)]); }
  // The merge mechanics' calls: which merges were direct and which landed with a batch.
  for (const [id, by] of real?.calls ?? []) direct.set(id, by === "job");
  const directMin: { item: string; min: number }[] = [];
  let batchMerges = 0;
  for (const m of mergeWrites) {
    const id = itemId(m.item!);
    if (!direct.get(id)) { batchMerges++; continue; }
    const green = greenAt.get(`${id}@${m.head}`);
    if (green === undefined) continue;
    const at = Date.parse(m.at);
    const ready = Math.max(green, w.state.commanded.get(id) ?? 0, ...(taskEnds.get(id) ?? []).filter((x) => x <= at));
    directMin.push({ item: id, min: (at - ready) / MIN });
  }
  const mins = directMin.map((x) => x.min);
  const cmd = r.mergeMs.map((x) => x.ms / MIN);

  const minutes = [...perMinute.entries()].map(([minute, v]) => ({ minute, queries: v.queries, ms: round(v.ms) })).sort((a, b) => a.minute - b.minute);
  const peak = minutes.reduce((a, b) => (b.queries > a.queries ? b : a), { minute: 0, queries: 0, ms: 0 });
  const hours = new Map<number, { q: number; ms: number }>();
  for (const m of minutes) { const h = Math.floor(m.minute / 60); const x = hours.get(h) ?? { q: 0, ms: 0 }; x.q += m.queries; x.ms += m.ms; hours.set(h, x); }
  const [ph, pv] = [...hours.entries()].reduce((a, b) => (b[1].q > a[1].q ? b : a), [0, { q: 0, ms: 0 }] as [number, { q: number; ms: number }]);
  const all = [...stmts.values()].map((s) => ({ ...s, totalMs: round(s.totalMs), maxMs: round(s.maxMs) }));
  const emitMaxByHour: number[] = [];
  for (const e of emits) { const h = Math.floor((Date.parse(e.at) - t0) / (60 * MIN)); emitMaxByHour[h] = round(Math.max(emitMaxByHour[h] ?? 0, e.ms)); }

  const metrics: DayMetrics = {
    wallMs: round(wallMs),
    emit: timing(emits), request: timing(requests), itemStep: timing(steps.item), mergeStep: timing(steps.merge), effectsStep: timing(steps.effects), statusStep: timing(steps.status), sweepStep: timing(steps.sweep),
    emitMaxByHour: Array.from(emitMaxByHour, (x) => x ?? 0),
    db: {
      queries: minutes.reduce((s, m) => s + m.queries, 0), ms: round(minutes.reduce((s, m) => s + m.ms, 0)),
      perMinute: minutes, peak, peakHour: { hour: ph, queriesPerMin: round(pv.q / 60), msPerMin: round(pv.ms / 60) },
      slowest: [...all].sort((a, b) => b.maxMs - a.maxMs).slice(0, 12),
      heaviest: [...all].sort((a, b) => b.totalMs - a.totalMs).slice(0, 12),
    },
    directMerge: { n: mins.length, p50Min: pct(mins, 0.5), p95Min: pct(mins, 0.95), maxMin: round(maxOf(mins)), over10: directMin.filter((x) => x.min > 10).map((x) => ({ item: x.item, min: round(x.min) })) },
    batchMerges,
    commandToMerge: { n: cmd.length, p50Min: pct(cmd, 0.5), p95Min: pct(cmd, 0.95), maxMin: round(maxOf(cmd)) },
    writeLock: {
      n: holds.length, p50Ms: pct(holds, 0.5), p99Ms: pct(holds, 0.99), maxMs: round(maxOf(holds)),
      busiestMinute: [...lockByMinute.entries()].reduce((a, [minute, v]) => (v.heldMs > a.heldMs ? { minute, n: v.n, heldMs: round(v.heldMs) } : a), { minute: 0, n: 0, heldMs: 0 }),
    },
    hourly,
    coreErrors, unsettled,
    turns: w.runners.turns() as Record<string, number>,
    podStarts: w.pods.starts(),
  };
  return { report: r, metrics, world: w, classes: await classFindings(w.state), unknownCalls: real?.unknown ?? new Map() };
}

/** The last `n` event lines of an item, oldest first: what a failure report shows. */
export async function lastEvents(w: Sim, item: ItemKey, n = 8): Promise<string[]> {
  const { q } = w.state;
  const rows = await q.all(q.k.selectFrom("main.item_events").select(["at", "kind", "state_before", "state_after", "line"]).where("repo", "=", item.repo).where("number", "=", item.number).orderBy("id", "desc").limit(n));
  return rows.reverse().map((e) => `${e.at.slice(11, 16)} ${e.kind} ${e.state_before ?? "-"}→${e.state_after}: ${e.line}`);
}
