// The monitor (`autocraft monitor`, MCP `monitor`, the Overview's Monitor block): what is wrong right now and where, ranked by impact,
// with no model call. It runs every detector (detectAll: the hourly eval's and its own) over the records as they are now, the
// eval over all of them and the report over those its reader may see.
import type { Db } from "../db/index.ts";
import { loadEvalFacts, loadMonitorFacts, type EvalEvidence, type EvalFacts, type MonitorFacts } from "../data/eval/index.ts";
import { listQuietPrs } from "../data/security/index.ts";
import type { MonitorEvidence, MonitorFinding, MonitorTrain, MonitorUnread } from "../dash/api/v2/shapes.ts";
import { itemPath } from "../../web/src/lib/links.ts";
import { DETECTOR_RULES, dur, HOUR, type Detector, type Group, type HealthCheck, type RunnerWaitFact } from "./detect.ts";
import { detectAll, redSince } from "./detect-monitor.ts";

/** Where the detectors' inputs beside the stored rows come from: the health checks and the tasks that wait for a Task Runner. */
export type MonitorSources = {
  checks: (db: Db, nowMs: number) => Promise<HealthCheck[]>;
  /** The queued item tasks that wait for a Task Runner, with each login's answer (src/runner/why-queued.ts runnerWaitsNow); absent: none read. */
  runnerWaits?: (db: Db, nowMs: number) => Promise<RunnerWaitFact[]>;
  runnerFreshMs: number;
};

/** The service's own sources: the computed health checks and the runner waits, as the hourly eval reads them. */
export async function defaultSources(): Promise<MonitorSources> {
  const { STATUS_FRESH_MS } = await import("../remote/helpers.ts");
  return {
    runnerFreshMs: STATUS_FRESH_MS,
    checks: async (db, nowMs) => {
      const { computeChecks } = await import("../health-checks.ts");
      return (await computeChecks(db, nowMs, true)).map((c) => ({ id: c.group ?? c.id, state: c.state, brief: c.text, since: c.since }));
    },
    runnerWaits: async (db, nowMs) => {
      const [{ runnerWaitsNow }, { reasonText }] = await Promise.all([import("../runner/why-queued.ts"), import("../runner/core-route.ts")]);
      // The note may go into a filed issue: the answer without the runners' own labels.
      return (await runnerWaitsNow(db, nowMs)).map((w) => ({ ...w, reasons: w.reasons.map((r) => ({ ...r, text: reasonText(r, { runners: false }) })) }));
    },
  };
}

/** Who a report is for: the repos they may see, whether records tied to no repo are theirs to see (operators and maintainers), and the quiet pull requests they may not see. */
type Audience = { repos: ReadonlySet<string>; staff: boolean; quiet?: ReadonlySet<string> };
type Records = { facts: EvalFacts; monitor: MonitorFacts | undefined; runnerWaits: RunnerWaitFact[] };

/**
 * The records the detectors may count for `a`, so that no threshold, count, time or bound of a finding comes from a repo or quiet
 * pull request `a` may not see: a record of another repo or a quiet pull request is left out, one tied to no repo is kept for staff
 * only. A merge car with a quiet member drops that member and its summary; a car holding only quiet members stays only while a
 * visible car sits above it. Model call runs and finished jobs' run times are the instance's history, tied to no repo here, and stay
 * (their rate drops are staff only).
 */
function recordsFor(a: Audience, x: Records): Records {
  const quiet = a.staff ? undefined : a.quiet;
  const isQuiet = (repo: string, number: number): boolean => quiet !== undefined && quiet.has(`${repo}#${number}`);
  const mentionsQuiet = (repo: string, text: string | null): boolean => {
    if (!text || !quiet?.size) return false;
    for (const m of text.matchAll(/(?:([A-Za-z0-9._-]+))?#([1-9][0-9]*)\b/g)) {
      if (quiet.has(`${m[1] ?? repo}#${m[2]}`)) return true;
    }
    return false;
  };
  const of = (repo: string | null): boolean => (repo === null ? a.staff : a.repos.has(repo));
  const rows = <T extends { repo: string | null }>(xs: readonly T[]): T[] => xs.filter((r) => of(r.repo));
  const itemRows = <T extends { repo: string; number: number }>(xs: readonly T[]): T[] => xs.filter((r) => a.repos.has(r.repo) && !isQuiet(r.repo, r.number));
  const calls = <T extends { repo: string | null; refs: Ref[] }>(xs: readonly T[]): T[] => xs
    .filter((c) => {
      const refs = c.refs.filter((r) => a.repos.has(r.repo) && !isQuiet(r.repo, r.number));
      if (c.refs.length) return refs.length > 0 && (c.repo === null || a.repos.has(c.repo));
      return c.repo !== null ? a.repos.has(c.repo) : a.staff;
    })
    .map((c) => ({ ...c, refs: c.refs.filter((r) => a.repos.has(r.repo) && !isQuiet(r.repo, r.number)) }));
  const cleanCars = (xs: MonitorFacts["cars"]): MonitorFacts["cars"] => {
    const cleaned = rows(xs).map((c) => {
      const hasQuiet = c.prs.some((n) => isQuiet(c.repo, n));
      if (!hasQuiet) return { car: mentionsQuiet(c.repo, c.summary) ? { ...c, summary: null } : c, quietOnly: false };
      const prs = c.prs.filter((n) => !isQuiet(c.repo, n));
      return {
        car: { ...c, prs, summary: null, failedJob: prs.length === 0 ? null : c.failedJob },
        quietOnly: c.prs.length > 0 && prs.length === 0,
      };
    });
    const byId = new Map(cleaned.map((c) => [c.car.id, c]));
    const kept = new Set<number>();
    for (const c of cleaned) {
      if (c.quietOnly) continue;
      for (let cur: (typeof cleaned)[number] | undefined = c; cur && !kept.has(cur.car.id); cur = cur.car.belowId === null ? undefined : byId.get(cur.car.belowId)) kept.add(cur.car.id);
    }
    return cleaned.filter((c) => kept.has(c.car.id)).map((c) => c.car);
  };
  const f = x.facts, m = x.monitor;
  return {
    facts: {
      ...f, queuedCalls: calls(f.queuedCalls), liveJobs: rows(f.liveJobs), endedJobs: rows(f.endedJobs),
      audit: f.audit.filter((r) => { const t = r.target?.split("#"); return t?.length === 2 ? a.repos.has(t[0]!) && !(quiet?.has(r.target!) ?? false) : a.staff; }),
      merged: itemRows(f.merged),
      builds: f.builds.filter((b) => a.repos.has(b.repo) && (b.number === null || !isQuiet(b.repo, b.number))),
      taskRuns: itemRows(f.taskRuns),
    },
    monitor: m && {
      ...m, items: itemRows(m.items), prChecks: itemRows(m.prChecks), cars: cleanCars(m.cars), carRuns: rows(m.carRuns), landed: rows(m.landed),
      ejections: itemRows(m.ejections), questions: itemRows(m.questions), leasedCalls: calls(m.leasedCalls), liveTasks: itemRows(m.liveTasks),
    },
    runnerWaits: x.runnerWaits.filter((w) => a.repos.has(w.item.repo) && !isQuiet(w.item.repo, w.item.number)),
  };
}

/**
 * Every detector's groups at `nowMs` over all records, or those `audience` may count, with the monitor's facts they read. A read
 * of the monitor's records, the health checks or the runner waits that fails is logged, named in `unread` and left out.
 */
export async function detectNow(db: Db, s: MonitorSources, nowMs: number, log: (l: string) => void = () => {}, audience?: Audience): Promise<{ groups: Group[]; monitor: MonitorFacts | undefined; unread: MonitorUnread[] }> {
  const failed = new Set<MonitorUnread>();
  const left = <T,>(what: MonitorUnread, name: string, instead: T) => (e: unknown): T => {
    failed.add(what);
    log(`eval: ${name} not read: ${String((e as Error).message ?? e).slice(0, 200)}`);
    return instead;
  };
  const [facts, monitor, checks, runnerWaits] = await Promise.all([
    loadEvalFacts(db, { sinceMs: nowMs - 24 * HOUR, mergedSinceMs: nowMs - 7 * 24 * HOUR, buildsSinceMs: nowMs - 7 * 24 * HOUR }),
    loadMonitorFacts(db, { nowMs }).catch(left("records", "monitor records", undefined)),
    s.checks(db, nowMs).catch(left("health", "health checks", [] as HealthCheck[])),
    (s.runnerWaits?.(db, nowMs) ?? Promise.resolve([])).catch(left("runner-waits", "runner waits", [] as RunnerWaitFact[])),
  ]);
  const all: Records = { facts, monitor, runnerWaits };
  const x = audience ? recordsFor(audience, all) : all;
  return {
    groups: detectAll({ facts: x.facts, checks, nowMs, runnerFreshMs: s.runnerFreshMs, runnerWaits: x.runnerWaits, monitor: x.monitor }),
    monitor: x.monitor,
    unread: (["records", "health", "runner-waits"] as const).filter((u) => failed.has(u)),
  };
}

type Ref = { repo: string; number: number };
const refKey = (r: Ref): string => `${r.repo}#${r.number}`;
const trainPath = (repo: string): string => `/merge-train?repo=${encodeURIComponent(repo)}`;
const EVIDENCE_SHOWN = 10;
const BLOCKED_SHOWN = 50;
/** Detectors shown to staff only: rates over many runs, and notes with Task Runners' logins, counts and free slots. */
const STAFF_ONLY: ReadonlySet<string> = new Set<Detector>(["rate-drop", "task-waits-free-runner", "queued-call-idle-runner"]);

/** The dashboard page of one piece of evidence, by its id's kind. */
function linkOf(e: EvalEvidence): string | null {
  const kind = e.id.slice(0, e.id.indexOf(":"));
  if (e.ref && ["item", "run", "question", "task"].includes(kind)) return itemPath(e.ref.repo, e.ref.number);
  if (kind === "car") return e.repo ? trainPath(e.repo) : "/merge-train";
  if (kind === "job") return "/pipeline";
  if (kind === "call" || kind === "agent-run") return "/agents";
  if (kind === "build") return "/envs";
  return e.ref ? itemPath(e.ref.repo, e.ref.number) : null;
}

/** A finding before folding, with what folding reads. */
type Ranked = MonitorFinding & { all: Set<string>; marks: Set<string>; causes: string[] };

export type MonitorOptions = {
  nowMs: number;
  /** The repos the report covers. */
  repos: readonly string[];
  /** Every repo the reader may see, when `repos` is narrowed to one by the project picker: the bounds' history; absent: `repos`. */
  readable?: readonly string[];
  /** Only this repo (it must be one of `repos`); findings tied to no repo are left out then. */
  repo?: string | null;
  /** Only findings last seen at or after this time. */
  sinceMs?: number | null;
  /** Operators and maintainers: findings tied to no repo (health), rate drops, Task Runner waits and quiet pull requests are shown to them only. */
  staff: boolean;
  /** Quiet pull requests (`repo#number`) hidden from a non-staff reader; loaded from the database when absent and `!staff`. */
  quiet?: ReadonlySet<string>;
  sources?: MonitorSources;
};

/**
 * The current problems the reader may see, ranked by impact (items blocked × hours, a finding's folded ones counted), each finding
 * another causes folded under it: its `causes` name the other's key or marks (asks after a failing step, a drought behind a stalled
 * car), or, with no named cause, every item it blocks is among the items a higher-ranked one blocks. With each repo's train line.
 */
export async function findProblems(db: Db, o: MonitorOptions, log: (l: string) => void = () => {}): Promise<{ findings: MonitorFinding[]; trains: MonitorTrain[]; unread: MonitorUnread[] }> {
  const quiet = o.staff ? new Set<string>() : (o.quiet ?? await listQuietPrs(db));
  const isQuiet = (r: Ref): boolean => quiet.has(refKey(r));
  const { groups, monitor, unread } = await detectNow(db, o.sources ?? await defaultSources(), o.nowMs, log, { repos: new Set(o.readable ?? o.repos), staff: o.staff, quiet });
  const visible = new Set(o.repo ? o.repos.filter((r) => r === o.repo) : o.repos);
  const repoless = o.staff && !o.repo;
  const shown = (e: EvalEvidence): boolean => (e.ref ? visible.has(e.ref.repo) && !isQuiet(e.ref) : e.repo ? visible.has(e.repo) : repoless);
  const ranked: Ranked[] = [];
  for (const g of groups) {
    if (!o.staff && STAFF_ONLY.has(g.detector)) continue;
    const evidence = g.evidence.filter(shown).sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
    if (!evidence.length) continue;
    const blocked = new Map<string, Ref>();
    for (const r of [...(g.blocked ?? []), ...evidence.flatMap((e) => (e.ref ? [e.ref] : []))]) if (visible.has(r.repo) && !isQuiet(r)) blocked.set(refKey(r), r);
    const oldest = evidence[evidence.length - 1]!.at, lastSeen = evidence[0]!.at;
    if (o.sinceMs != null && Date.parse(lastSeen) < o.sinceMs) continue;
    const ageMs = Math.max(0, o.nowMs - Date.parse(oldest));
    const rule = DETECTOR_RULES[g.detector as Detector] ?? "";
    ranked.push({
      key: g.key, detector: g.detector, rule, summary: `${evidence.length} piece${evidence.length === 1 ? "" : "s"} of evidence: ${rule}`,
      impact: Math.round(Math.max(1, blocked.size) * (ageMs / HOUR) * 10) / 10, blocked: [...blocked.values()].slice(0, BLOCKED_SHOWN), blockedCount: blocked.size, ageMs,
      firstSeen: oldest, lastSeen, count: evidence.length,
      evidence: evidence.slice(0, EVIDENCE_SHOWN).map((e): MonitorEvidence => ({ id: e.id, at: e.at, note: e.note, ref: e.ref ?? null, link: linkOf(e) })),
      link: linkOf(evidence[0]!), folded: [],
      all: new Set(blocked.keys()), marks: new Set([g.key, ...(g.marks ?? [])]), causes: g.causes ?? [],
    });
  }
  ranked.sort((a, b) => b.impact - a.impact || a.key.localeCompare(b.key));
  // A finding whose causes name another's key or marks goes under that one (its root, when that one is under another in turn);
  // a finding with no named cause goes under a higher-ranked one that blocks every item it blocks.
  const byMark = new Map<string, Ranked>();
  for (const f of ranked) for (const m of f.marks) if (!byMark.has(m)) byMark.set(m, f);
  const causedBy = new Map<Ranked, Ranked>();
  for (const f of ranked) {
    const p = f.causes.map((c) => byMark.get(c)).find((x) => x !== undefined && x !== f);
    if (p) causedBy.set(f, p);
  }
  const rootOf = (f: Ranked): Ranked => {
    let x = f;
    for (let n = 0; causedBy.has(x) && n <= ranked.length; n++) x = causedBy.get(x)!;
    return causedBy.has(x) ? f : x;
  };
  const top: Ranked[] = [];
  for (const f of ranked) {
    const root = rootOf(f);
    if (root !== f) { root.folded.push(f); continue; }
    const parent = top.find((p) => f.all.size > 0 && p.all.size >= f.all.size && [...f.all].every((k) => p.all.has(k)));
    if (parent) parent.folded.push(f); else top.push(f);
  }
  const reach = (f: MonitorFinding): number => Math.max(f.impact, ...f.folded.map(reach));
  top.sort((a, b) => reach(b) - reach(a) || a.key.localeCompare(b.key));
  // Health checks and runner waits only give staff findings: other readers miss nothing when those reads fail.
  return { findings: top.map(strip), trains: monitor ? trainLines(monitor, o.nowMs, visible) : [], unread: unread.filter((u) => o.staff || u === "records") };
}

/** A finding as the reader gets it: without what folding read, its folded ones the same, ranked. */
const strip = (f: MonitorFinding): MonitorFinding => {
  const { all: _a, marks: _m, causes: _c, ...rest } = f as Ranked;
  return { ...rest, folded: rest.folded.map(strip).sort((a, b) => b.impact - a.impact || a.key.localeCompare(b.key)) };
};

/** Each visible repo's train line: the repos with open cars, PRs queued to merge, or a landing or ejection in the last day. */
function trainLines(m: MonitorFacts, nowMs: number, visible: ReadonlySet<string>): MonitorTrain[] {
  const day = new Date(nowMs - 24 * HOUR).toISOString();
  const cars = m.cars.filter((c) => !c.side);
  const repos = new Set([...cars.map((c) => c.repo), ...m.items.filter((i) => i.mergeQueuedAt !== null).map((i) => i.repo),
    ...m.landed.filter((c) => c.at >= day).map((c) => c.repo), ...m.ejections.map((e) => e.repo)]);
  return [...repos].filter((r) => visible.has(r)).sort().map((repo) => {
    const own = cars.filter((c) => c.repo === repo);
    const red = own.flatMap((c) => redSince(c) ?? []).sort()[0] ?? null;
    const last = m.landed.filter((c) => c.repo === repo).map((c) => c.at).sort().pop() ?? null;
    return { repo, link: trainPath(repo), lastLanding: last, cars: own.length, oldestRed: red, ejections: m.ejections.filter((e) => e.repo === repo).length };
  });
}

const UNREAD_NAME: Record<MonitorUnread, string> = { records: "stall, rate, question and train records", health: "health checks", "runner-waits": "Task Runner waits" };

/** The report's lines for a person: what could not be read, each finding (folded ones indented) with its impact, age, first and last seen and newest evidence, then the train lines. */
export function monitorLines(r: { findings: MonitorFinding[]; trains: MonitorTrain[]; unread: MonitorUnread[] }, nowMs: number): string[] {
  const ago = (t: string | null): string => (t === null ? "never" : `${dur(nowMs - Date.parse(t))} ago`);
  const lines: string[] = r.unread.length ? [`Not read, so problems may be missing: ${r.unread.map((u) => UNREAD_NAME[u]).join(", ")}.`] : [];
  const one = (f: MonitorFinding, pad: string): void => {
    lines.push(`${pad}${f.key}  impact ${f.impact}  ${f.blockedCount} blocked  for ${dur(f.ageMs)}  first seen ${ago(f.firstSeen)}, last ${ago(f.lastSeen)}, ${f.count} seen`);
    for (const e of f.evidence.slice(0, 3)) lines.push(`${pad}  - ${e.id} ${e.note}${e.link ? `  ${e.link}` : ""}`);
    for (const x of f.folded) one(x, `${pad}    `);
  };
  for (const f of r.findings) one(f, "");
  for (const t of r.trains) lines.push(`train ${t.repo}: last landing ${ago(t.lastLanding)}, ${t.cars} car${t.cars === 1 ? "" : "s"}, oldest red car ${t.oldestRed ? `red for ${dur(nowMs - Date.parse(t.oldestRed))}` : "none"}, ${t.ejections} ejected in 24 h`);
  return lines;
}
