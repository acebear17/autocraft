// A repo's merge queue report (merge-queue plan G9), per UTC day and for the whole window: merge latency and where it goes, the
// default branch's red time and the red episodes AutoCraft's merges started, the cars and why they were superseded, and the share
// of the repo's merges AutoCraft made, the cars' CI minutes and runner queue time, and the PRs ejected from red cars. With them the
// train's measures now (C, approval rate, ejection share), each culprit source's accuracy and the repo's known flakes. The maths is
// pure over the rows src/data/merge/report.ts loads; loadMergeReport at the end reads them.
import { loadFlakes, loadMergeReportData, type KnownFlake, type MergeReportData } from "../data/merge/index.ts";
import type { Db } from "../db/index.ts";
import { flakeConfig } from "./flakes.ts";
import { loadMetrics } from "./train/metrics.ts";
import type { EjectSource, TrainMetrics } from "./train/types.ts";

/** Nearest-rank percentiles, in minutes rounded to 0.1; null with no samples. */
export type Pct = { n: number; p50: number | null; p90: number | null };

/**
 * Latency of AutoCraft's merges whose approval (the `merge` command, an answer or the automatic rule) came before the merge, split
 * into consecutive stretches: approval to the end of the last final pre-merge check (`finalCheck`), then to the first merge
 * attempt or car (`ci`: the PR's CI and anything else before the queue took it), then to the merge (`queueDirect` or `queueCar`,
 * by how it landed).
 */
export type Latency = { total: Pct; finalCheck: Pct; ci: Pct; queueDirect: Pct; queueCar: Pct };

export type ReportRow = {
  /** `YYYY-MM-DD` (UTC), or `total` for the whole window. */
  day: string;
  /** `all`: the repo's merged PRs (batch PRs left out); `autocraft`: those AutoCraft merged, `direct` and `car` by how. */
  merges: { all: number; autocraft: number; direct: number; car: number; autocraftShare: number | null; directShare: number | null };
  latency: Latency;
  /** Hours the default branch's settled CI was red; red episodes that started; those whose first red head is an AutoCraft merge. */
  main: { redHours: number; episodes: number; autocraftEpisodes: number };
  /** Cars started; superseded of them (share and by reason); cars landed, with their PRs per car. */
  cars: { started: number; superseded: number; supersededShare: number | null; byReason: Record<string, number>; landed: number; prsPerLandedCar: number | null };
  /** The cars' runs that ended: their CI minutes (start to end) and the runner queue time (created to started) of those that started. */
  ci: { runs: number; minutes: number; queue: Pct };
  /** PRs ejected from a red car, and how the ejections turned out: `held` the failure left with the PR, `wrong` it stayed. */
  ejections: { n: number; held: number; wrong: number };
};

/** One culprit source over the window: its ejections and the share of the settled ones that held. */
export type CulpritAccuracy = { source: EjectSource; ejected: number; held: number; wrong: number; accuracy: number | null };

/**
 * `train`: what the repo's recent cars and approvals measure now (null when not read); `culprits`: per source over the window;
 * `flakes`: the repo's known flakes that still count, most flaky first (src/merge/flakes.ts).
 */
export type MergeReport = { repo: string; since: string; until: string; days: ReportRow[]; total: ReportRow; train: TrainMetrics | null; culprits: CulpritAccuracy[]; flakes: KnownFlake[] };

const DAY_MS = 24 * 3600_000;
const ms = (iso: string): number => Date.parse(iso);
const dayOf = (t: number): string => new Date(t).toISOString().slice(0, 10);
const round = (x: number, places = 1): number => Math.round(x * 10 ** places) / 10 ** places;
const ratio = (a: number, b: number): number | null => (b ? round(a / b, 3) : null);

export function pct(minutes: readonly number[]): Pct {
  const s = [...minutes].sort((a, b) => a - b);
  const at = (p: number) => (s.length ? round(s[Math.max(0, Math.ceil(p * s.length) - 1)]!) : null);
  return { n: s.length, p50: at(0.5), p90: at(0.9) };
}

/** A superseded car's summary with its PRs, branches, commits and counts taken out, so equal reasons group. */
export function reasonOf(summary: string | null): string {
  if (!summary) return "(no reason recorded)";
  return summary
    .replace(/\b[\w.-]+\/[\w.-]+#\d+/g, "#N").replace(/#\d+/g, "#N")
    .replace(/\bintegration-\S+?-\d{8}-\d+\b/g, "<car>")
    .replace(/\b[0-9a-f]{7,40}\b/g, "<sha>")
    .replace(/\b\d+\b/g, "N")
    .replace(/(#N, )+#N/g, "#N")
    .slice(0, 160);
}

type Merge = { number: number; at: number; ours: boolean; car: boolean; latency: { total: number; finalCheck: number; ci: number; queue: number } | null };
type Episode = { start: number; end: number; ours: boolean };

/** The report of `data` over [since, until], per UTC day and in total. */
export function mergeReport(repo: string, data: MergeReportData, o: { since: string; until: string }): MergeReport {
  const since = ms(o.since), until = ms(o.until);
  const inWindow = (t: number) => t >= since && t <= until;
  const carsOf = new Map<number, MergeReportData["cars"]>();
  for (const c of data.cars) for (const n of c.members) carsOf.set(n, [...(carsOf.get(n) ?? []), c]);
  const landedIn = new Set(data.cars.filter((c) => c.state === "merged").flatMap((c) => c.members));

  // Each merged PR once: AutoCraft's own merge time when it made the merge, else the mirror's.
  const merges = new Map<number, Merge>();
  const ourAt = new Map<number, number>();
  for (const a of data.attempts) if (a.outcome === "merged") ourAt.set(a.number, Math.min(ourAt.get(a.number) ?? Infinity, ms(a.at)));
  for (const m of data.merged) merges.set(m.number, { number: m.number, at: ms(m.mergedAt), ours: false, car: false, latency: null });
  const approvedAt = new Map(data.approvals.map((a) => [a.number, ms(a.at)]));
  const byNumber = <T extends { number: number }>(rows: readonly T[], at: (r: T) => string): Map<number, number[]> => {
    const out = new Map<number, number[]>();
    for (const r of rows) out.set(r.number, [...(out.get(r.number) ?? []), ms(at(r))]);
    return out;
  };
  const attemptsOf = byNumber(data.attempts, (a) => a.at), finalsOf = byNumber(data.finalChecks, (f) => f.endedAt);
  for (const [number, at] of ourAt) {
    const car = landedIn.has(number);
    const t0 = approvedAt.get(number);
    let latency: Merge["latency"] = null;
    if (t0 !== undefined && t0 <= at) {
      const clip = (t: number, lo: number) => Math.min(at, Math.max(lo, t));
      const finals = (finalsOf.get(number) ?? []).filter((t) => t >= t0 && t <= at);
      const finalEnd = clip(finals.length ? Math.max(...finals) : t0, t0);
      const entered = [
        ...(attemptsOf.get(number) ?? []).filter((t) => t >= t0),
        ...(carsOf.get(number) ?? []).map((c) => ms(c.createdAt)).filter((t) => t >= t0),
      ];
      const queued = clip(entered.length ? Math.min(...entered) : at, finalEnd);
      const min = (x: number) => x / 60_000;
      latency = { total: min(at - t0), finalCheck: min(finalEnd - t0), ci: min(queued - finalEnd), queue: min(at - queued) };
    }
    merges.set(number, { number, at, ours: true, car, latency });
  }
  const windowMerges = [...merges.values()].filter((m) => inWindow(m.at));

  // The default branch's red stretches, from its settled heads in commit order: red from a red head's settle time until a later
  // head settles green. An episode's culprit is its first red head; it is AutoCraft's when it is a car's merge commit or its
  // headline names a PR AutoCraft merged or a car's PR.
  const settled = data.main.filter((h) => h.state === "red" || h.state === "green" || h.state === "optional")
    .sort((a, b) => ms(a.committedAt ?? a.firstSeenAt) - ms(b.committedAt ?? b.firstSeenAt));
  const carShas = new Set(data.cars.flatMap((c) => (c.state === "merged" && c.mergeSha ? [c.mergeSha] : [])));
  const ourPrs = new Set([...ourAt.keys(), ...data.cars.flatMap((c) => (c.prNumber === null ? [] : [c.prNumber]))]);
  const isOurs = (h: (typeof settled)[number]) => carShas.has(h.sha) || [...(h.headline ?? "").matchAll(/#(\d+)/g)].some((x) => ourPrs.has(Number(x[1])));
  const episodes: Episode[] = [];
  let open: Episode | null = null, last = -Infinity;
  for (const h of settled) {
    const t = (last = Math.max(last, ms(h.stateChangedAt)));
    if (h.state === "red" && !open) open = { start: t, end: until, ours: isOurs(h) };
    else if (h.state !== "red" && open) { open.end = t; episodes.push(open); open = null; }
  }
  if (open) episodes.push(open);

  const row = (day: string, lo: number, hi: number): ReportRow => {
    const ms_ = windowMerges.filter((m) => m.at >= lo && m.at < hi);
    const ours = ms_.filter((m) => m.ours);
    const timed = ours.flatMap((m) => (m.latency ? [{ car: m.car, ...m.latency }] : []));
    const cars = data.cars.filter((c) => ms(c.createdAt) >= lo && ms(c.createdAt) < hi);
    const superseded = cars.filter((c) => c.state === "superseded");
    const byReason: Record<string, number> = {};
    for (const c of superseded) byReason[reasonOf(c.summary)] = (byReason[reasonOf(c.summary)] ?? 0) + 1;
    const landed = data.cars.filter((c) => c.state === "merged" && ms(c.updatedAt) >= lo && ms(c.updatedAt) < hi);
    const redMs = episodes.reduce((sum, e) => sum + Math.max(0, Math.min(e.end, hi) - Math.max(e.start, lo)), 0);
    const started = episodes.filter((e) => e.start >= lo && e.start < hi);
    const direct = ours.filter((m) => !m.car).length;
    const ended = data.runs.filter((x) => x.completedAt !== null && ms(x.completedAt) >= lo && ms(x.completedAt) < hi);
    const runMinutes = ended.reduce((sum, x) => sum + Math.max(0, ms(x.completedAt!) - ms(x.startedAt ?? x.createdAt)), 0) / 60_000;
    const queued = data.runs.filter((x) => x.startedAt !== null && ms(x.startedAt) >= lo && ms(x.startedAt) < hi).map((x) => Math.max(0, ms(x.startedAt!) - ms(x.createdAt)) / 60_000);
    const ejected = data.ejections.filter((e) => ms(e.at) >= lo && ms(e.at) < hi);
    return {
      day,
      merges: { all: ms_.length, autocraft: ours.length, direct, car: ours.length - direct, autocraftShare: ratio(ours.length, ms_.length), directShare: ratio(direct, ours.length) },
      latency: {
        total: pct(timed.map((x) => x.total)), finalCheck: pct(timed.map((x) => x.finalCheck)), ci: pct(timed.map((x) => x.ci)),
        queueDirect: pct(timed.filter((x) => !x.car).map((x) => x.queue)), queueCar: pct(timed.filter((x) => x.car).map((x) => x.queue)),
      },
      main: { redHours: round(redMs / 3600_000, 2), episodes: started.length, autocraftEpisodes: started.filter((e) => e.ours).length },
      cars: {
        started: cars.length, superseded: superseded.length, supersededShare: ratio(superseded.length, cars.length), byReason,
        landed: landed.length, prsPerLandedCar: landed.length ? round(landed.reduce((n, c) => n + c.members.length, 0) / landed.length, 2) : null,
      },
      ci: { runs: ended.length, minutes: round(runMinutes), queue: pct(queued) },
      ejections: { n: ejected.length, held: ejected.filter((e) => e.outcome === "held").length, wrong: ejected.filter((e) => e.outcome === "wrong").length },
    };
  };
  const days: ReportRow[] = [];
  for (let d = ms(dayOf(since)); d <= until; d += DAY_MS) days.push(row(dayOf(d), Math.max(d, since), Math.min(d + DAY_MS, until + 1)));
  const windowEjections = data.ejections.filter((e) => inWindow(ms(e.at)));
  const culprits = (["trace", "triage", "model", "split"] as const).map((source): CulpritAccuracy => {
    const of = windowEjections.filter((e) => e.source === source);
    const held = of.filter((e) => e.outcome === "held").length, wrong = of.filter((e) => e.outcome === "wrong").length;
    return { source, ejected: of.length, held, wrong, accuracy: ratio(held, held + wrong) };
  });
  return { repo, since: o.since, until: o.until, days, total: row("total", since, until + 1), train: data.metrics ?? null, culprits, flakes: data.flakes ?? [] };
}

/** The report as text: one line per day and the total, then the window's superseded reasons. */
export function reportText(r: MergeReport): string {
  const p = (x: Pct) => (x.n ? `${x.p50}/${x.p90}` : "-");
  const n = (x: number | null, pctOf = false) => (x === null ? "-" : pctOf ? `${Math.round(x * 100)}%` : String(x));
  const head = ["day", "merges", "ours", "share", "direct", "total", "final", "ci", "q-direct", "q-car", "red-h", "red-eps", "cars", "superseded", "landed", "prs/car", "ci-min", "runner-q", "ejected"];
  const line = (x: ReportRow) => [
    x.day, x.merges.all, x.merges.autocraft, n(x.merges.autocraftShare, true), n(x.merges.directShare, true),
    p(x.latency.total), p(x.latency.finalCheck), p(x.latency.ci), p(x.latency.queueDirect), p(x.latency.queueCar),
    x.main.redHours, `${x.main.episodes}(${x.main.autocraftEpisodes})`, x.cars.started, `${x.cars.superseded} ${n(x.cars.supersededShare, true)}`, x.cars.landed, n(x.cars.prsPerLandedCar),
    x.ci.minutes, p(x.ci.queue), `${x.ejections.n}(${x.ejections.held}/${x.ejections.wrong})`,
  ].map(String);
  const rows = [head, ...r.days.map(line), line(r.total)];
  const widths = head.map((_, i) => Math.max(...rows.map((x) => x[i]!.length)));
  const out = [
    `merge queue report ${r.repo}, ${r.since} to ${r.until} (UTC days)`,
    ...(r.train ? [trainText(r.train)] : []),
    "latency in minutes as p50/p90 from the merge approval; red-eps: episodes (started by AutoCraft merges); ci-min: CI minutes of car runs; runner-q: runner queue minutes p50/p90; ejected: PRs ejected (held/wrong)",
    ...rows.map((x) => x.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd()),
  ];
  const reasons = Object.entries(r.total.cars.byReason).sort((a, b) => b[1] - a[1]);
  if (reasons.length) out.push("", "superseded cars by reason:", ...reasons.map(([why, k]) => `  ${String(k).padStart(4)}  ${why}`));
  const culprits = r.culprits.filter((c) => c.ejected);
  if (culprits.length) out.push("", "culprit accuracy (ejections that held of those settled):", ...culprits.map((c) => `  ${c.source.padEnd(5)}  ${c.ejected} ejected, ${c.held} held, ${c.wrong} wrong, ${n(c.accuracy, true)}`));
  out.push("", flakesText(r.flakes));
  return out.join("\n");
}

/** The train's measures now, in one line. */
function trainText(m: TrainMetrics): string {
  const min = (x: number) => Math.round(x / 6_000) / 10;
  const from = m.ciFrom === "cars" ? "car runs" : m.ciFrom === "main" ? "the default branch's CI" : "the fallback";
  return `the landing queue's measures now: C ${min(m.ciMs)} min (from ${from}); ${Math.round(m.approvalsPerMin * 600) / 10} approvals per hour over ${min(m.windowMs)} min; `
    + `ejection share ${m.ejectionShare === null ? "-" : `${Math.round(m.ejectionShare * 100)}%`}; runner queue ${m.queueMs === null ? "-" : `${min(m.queueMs)} min`}; ${Math.round(m.ciMinutes)} CI minutes in that window`;
}

/** Known flakes as text: per entry the commits it flaked at, when it last did, the check and the entry. */
export function flakesText(flakes: readonly KnownFlake[]): string {
  if (!flakes.length) return "no known flakes";
  return ["known flakes (commits flaked at, last seen, check, test or location):",
    ...flakes.map((f) => `  ${String(f.flakes).padStart(4)}  ${f.lastSeenAt.slice(0, 16).replace("T", " ")}  ${f.check ?? "-"}  ${f.entry}`)].join("\n");
}

/** How far before the window the report reads approvals, cars and the default branch's heads, for PRs merged early in it. */
const LOOKBACK_DAYS = 7;

/** The report of `repo` over the `days` days before `now`, read from the database with the train's measures and known flakes. */
export async function loadMergeReport(db: Db, repo: string, days: number, now: Date): Promise<MergeReport> {
  const since = new Date(now.getTime() - days * DAY_MS);
  const [data, flakes, metrics] = await Promise.all([
    loadMergeReportData(db, repo, new Date(since.getTime() - LOOKBACK_DAYS * DAY_MS).toISOString(), since.toISOString()),
    flakeConfig(db, now.getTime()).then((c) => loadFlakes(db, repo, c.since)),
    loadMetrics(db, repo, now),
  ]);
  return mergeReport(repo, { ...data, flakes, metrics }, { since: since.toISOString(), until: now.toISOString() });
}
