// When a repo's merge train cars land, and when the next car leaves and lands: an estimate from the check times of the repo's last
// landed cars. Read by the dashboard's queue (src/dash/api/v2/queue.ts), the MCP tool list_merge_queue and `merge queue`
// (src/merge/cli.ts). Nothing here writes; `planLandings` is pure, `loadLandingHistory` reads.
//
// History: of each of the newest HISTORY_CARS landed cars, every check that counts (not optional) and passed: how long it ran, and
// when it ended after the car's CI started. A check's time is the median (p50) and the late case (p90) of those.
//
// A running car: each check that has not ended ends at the later of the car's CI start + its usual end and its own start + its usual
// length, never sooner than MIN_LEFT from now. A check the history has on most cars that did not report yet (tests after a build)
// ends after the latest running one plus its usual length. The car lands one merge pass after its last check ends. A car being built
// starts its CI after the usual build time; a car with nothing left to wait on lands on the next pass. A red car, and every car
// built on it, does not land as it is. Without history, the repo's CI time stands in for the checks. No car lands before the car below it.
//
// The next car leaves when the close rule's wait ends (quiet, hold, pace: their `until`; slots: the first running car landing; now:
// the next pass) and lands after its usual build time, car run and a merge pass; the value test and a repin have no end time, so neither does that car.
import type { Db } from "../db/index.ts";
import { loadCarChecks, loadLandedCars } from "../data/merge/index.ts";
import type { CarCheck, CloseWait } from "./train/types.ts";

/** Landed cars the check times are taken from. */
export const HISTORY_CARS = 20;
/** From every check ended to the landing: the merge queue poll's period (src/stages/registry.ts, "Merge queue poll"). */
export const PASS_MS = 60_000;
/** A check past its usual end still runs a little while. */
export const MIN_LEFT_MS = 60_000;
/** Without history, the late case is the CI time by this much. */
const LATE_FACTOR = 1.2;
/** A check the history has on fewer of its cars than this share is not waited for when it has not reported. */
const EXPECTED_SHARE = 0.5;

/** A landed car as the history reads it. */
export type LandedCar = { createdAt: string; prAt: string | null; checks: readonly CarCheck[] };
/** A car in flight as the plan reads it (a CarLine's fields; its phase is queue-view.ts CarPhase, spelled out so the web project does not reach that file). */
export type PlanCar = { id: number; phase: "building" | "running" | "green" | "failed" | "culprit" | "fixing"; openedAt: string; ciStartedAt: string | null; checks: readonly CarCheck[] };

/**
 * When a car lands: `at` the estimate (p50), `late` the late case (p90). `from`: its CI start, or when it is expected to start while it
 * is being built. `last`: the check that ends last; `via`: when that check has not reported yet, the running check it follows and
 * when that one ends. `cars`: the landed cars the times come from; 0: the repo's CI time.
 */
export type CarLanding = { from: string; at: string; late: string; last: string | null; via: { name: string; at: string } | null; cars: number };
/**
 * The next car of the queued PRs in no car: when it leaves (null: no end time known) and lands (null: no time known, or a red car
 * below it), and what it waits for until then.
 */
export type NextCarLanding = { leaves: string | null; at: string | null; late: string | null; waits: CloseWait["kind"] | "now"; cars: number };
export type LandingPlan = { cars: Map<number, CarLanding | null>; next: NextCarLanding | null };

type Pct = { p50: number; p90: number };
type CheckStat = { dur: Pct; end: Pct; share: number };
type History = { checks: Map<string, CheckStat>; run: Pct; build: number; cars: number };

const ms = (iso: string | null): number | null => {
  if (iso === null) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};
const counts = (c: CarCheck): boolean => c.role !== "optional";
const passed = (c: CarCheck): boolean => c.status === "completed" && (c.conclusion === "success" || c.conclusion === "skipped" || c.conclusion === "neutral");

function pct(xs: readonly number[]): Pct | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))]!;
  return { p50: at(0.5), p90: at(0.9) };
}

/** The landed cars' check times in percentiles; the repo's CI time `ciMs` for the whole run without them. Pure. */
export function historyOf(landed: readonly LandedCar[], ciMs: number): History {
  const samples = new Map<string, { dur: number[]; end: number[] }>();
  const runs: number[] = [];
  const builds: number[] = [];
  let cars = 0;
  for (const car of landed) {
    const start = ms(car.prAt);
    if (start === null) continue;
    let run = 0;
    const mine: { name: string; dur: number; end: number }[] = [];
    for (const c of car.checks) {
      const s = ms(c.startedAt), e = ms(c.completedAt);
      if (!counts(c) || !passed(c) || s === null || e === null || e < s) continue;
      mine.push({ name: c.name, dur: e - s, end: Math.max(0, e - start) });
      run = Math.max(run, e - start);
    }
    if (run <= 0) continue;
    // Samples count only for a car that counts, so a check's share cannot pass 1.
    for (const m of mine) {
      const x = samples.get(m.name) ?? { dur: [], end: [] };
      x.dur.push(m.dur);
      x.end.push(m.end);
      samples.set(m.name, x);
    }
    cars++;
    runs.push(run);
    const made = ms(car.createdAt);
    if (made !== null && start >= made) builds.push(start - made);
  }
  const checks = new Map<string, CheckStat>();
  for (const [name, x] of samples) checks.set(name, { dur: pct(x.dur)!, end: pct(x.end)!, share: x.dur.length / cars });
  return { checks, run: pct(runs) ?? { p50: ciMs, p90: ciMs * LATE_FACTOR }, build: pct(builds)?.p50 ?? 0, cars };
}

type Via = { name: string; at: number };
/** An estimate in epoch ms, before the car below is taken into account. */
type Est = { from: number; at: number; late: number; last: string | null; via: Via | null };

/** When the counted checks of a car whose CI started at `start` end (before the landing pass); null when every one ended and none is expected. */
function checksEnd(h: History, start: number, checks: readonly CarCheck[], now: number): Omit<Est, "from"> | null {
  const soonest = now + MIN_LEFT_MS;
  const counted = checks.filter(counts);
  // No check reported yet: the whole usual run.
  if (!counted.length) return { at: Math.max(start + h.run.p50, soonest), late: Math.max(start + h.run.p90, soonest), last: null, via: null };
  const end: Omit<Est, "from"> = { at: 0, late: 0, last: null, via: null };
  const bump = (name: string, a: number, l: number, via: Via | null) => {
    if (a > end.at) Object.assign(end, { at: a, last: name, via });
    end.late = Math.max(end.late, l, a);
  };
  for (const c of counted) {
    if (c.status === "completed") continue;
    const st = h.checks.get(c.name);
    const began = ms(c.startedAt);
    if (!st) bump(c.name, Math.max(start + h.run.p50, soonest), Math.max(start + h.run.p90, soonest), null);
    else bump(c.name, Math.max(start + st.end.p50, began === null ? 0 : began + st.dur.p50, soonest), Math.max(start + st.end.p90, began === null ? 0 : began + st.dur.p90, soonest), null);
  }
  // Checks most landed cars had that did not report yet start after the running ones; when none is running, after the last that ended.
  const running: Via | null = end.last === null ? null : { name: end.last, at: end.at };
  let ref = end.at, refLate = end.late;
  if (running === null) {
    ref = counted.reduce((m, c) => Math.max(m, ms(c.completedAt) ?? 0), now);
    refLate = ref;
  }
  const seen = new Set(checks.map((c) => c.name));
  for (const [name, st] of h.checks) {
    if (seen.has(name) || st.share < EXPECTED_SHARE) continue;
    bump(name, Math.max(start + st.end.p50, ref + st.dur.p50, soonest), Math.max(start + st.end.p90, refLate + st.dur.p90, soonest), running);
  }
  // Every counted check ended and none is expected: the next pass decides.
  if (end.last === null) return null;
  return end;
}

function carLanding(h: History, c: PlanCar, now: number): Est | null {
  if (c.phase === "failed" || c.phase === "culprit" || c.phase === "fixing") return null;
  const started = ms(c.ciStartedAt);
  const from = started ?? Math.max(now, (ms(c.openedAt) ?? now) + h.build);
  const nextPass: Est = { from, at: now + PASS_MS, late: now + 2 * PASS_MS, last: null, via: null };
  if (c.phase === "green") return nextPass;
  if (started === null) return { from, at: from + h.run.p50 + PASS_MS, late: from + h.run.p90 + PASS_MS, last: null, via: null };
  const end = checksEnd(h, started, c.checks, now);
  // Every counted check ended: the next pass decides.
  if (!end) return nextPass;
  return { ...end, from, at: end.at + PASS_MS, late: end.late + PASS_MS };
}

const iso = (t: number) => new Date(t).toISOString();

/**
 * Each car's landing (null: it is red and does not land as it is), bottom first, and the next car's. `wait` is the close rule's wait
 * for the queued PRs in no car (closeWaitNow). Pure.
 */
export function planLandings(input: { now: Date; ciMs: number; landed: readonly LandedCar[]; cars: readonly PlanCar[]; wait: { close: true } | { close: false; wait: CloseWait | null } | null }): LandingPlan {
  const now = input.now.getTime();
  const h = historyOf(input.landed, input.ciMs);
  const out = new Map<number, CarLanding | null>();
  let below: { at: number; late: number } | null = null;
  const live: number[] = [];
  // A car built on a red car carries its failure: neither lands as it is.
  let red = false;
  for (const c of input.cars) {
    const l = red ? null : carLanding(h, c, now);
    if (!l) {
      red = true;
      out.set(c.id, null);
      continue;
    }
    // A car lands only after the car below it.
    const at = Math.max(l.at, below?.at ?? 0), late = Math.max(l.late, below?.late ?? 0, at);
    out.set(c.id, { from: iso(l.from), at: iso(at), late: iso(late), last: l.last, via: l.via && { name: l.via.name, at: iso(l.via.at) }, cars: h.cars });
    below = { at, late };
    live.push(at);
  }
  const w = input.wait;
  if (w === null || (!w.close && w.wait === null)) return { cars: out, next: null };
  const kind = w.close ? "now" : w.wait!.kind;
  const until = w.close ? null : ms(w.wait!.until ?? null);
  const leaves = kind === "now" ? now + PASS_MS
    : until !== null ? Math.max(now, until)
    : kind === "slots" && live.length ? Math.min(...live)
    : null;
  if (leaves === null || red) return { cars: out, next: { leaves: leaves === null ? null : iso(leaves), at: null, late: null, waits: kind, cars: h.cars } };
  const start = leaves + h.build;
  const at = Math.max(start + h.run.p50 + PASS_MS, below?.at ?? 0);
  const late = Math.max(start + h.run.p90 + PASS_MS, below?.late ?? 0, at);
  return { cars: out, next: { leaves: iso(leaves), at: iso(at), late: iso(late), waits: kind, cars: h.cars } };
}

/** The repo's newest landed cars with their checks, for the history. 2 statements. */
export async function loadLandingHistory(db: Db, repo: string): Promise<LandedCar[]> {
  const cars = await loadLandedCars(db, repo, HISTORY_CARS);
  const checks = await loadCarChecks(db, cars.map((c) => c.id));
  return cars.map((c) => ({ createdAt: c.createdAt, prAt: c.prAt, checks: checks.get(c.id) ?? [] }));
}

/** A landing as words for the CLI and MCP: `lands about 14:41 UTC, late estimate 14:47 UTC`. */
export function landingText(l: CarLanding | null): string {
  if (l === null) return "does not land as it is";
  return `lands about ${l.at.slice(11, 16)} UTC, late estimate ${l.late.slice(11, 16)} UTC`;
}

/** The next car as words for the CLI: `leaves about 14:52 UTC, lands about 15:20 UTC, late estimate 15:31 UTC`. */
export function nextCarText(n: NextCarLanding): string {
  if (n.leaves === null) return "no departure time yet";
  if (n.at === null || n.late === null) return `leaves about ${n.leaves.slice(11, 16)} UTC; no landing time while a car below it is red`;
  return `leaves about ${n.leaves.slice(11, 16)} UTC, lands about ${n.at.slice(11, 16)} UTC, late estimate ${n.late.slice(11, 16)} UTC`;
}
