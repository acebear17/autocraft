// The monitor (`autocraft monitor`, MCP `monitor`): what is wrong right now and where, ranked by impact,
// with no model call. It runs every detector (detectAll: the hourly eval's and its own) over the records as they are now, the
// eval over all of them and the report over those its reader may see.
import type { Db } from "../db/index.ts";
import { loadEvalFacts, loadMonitorFacts, type EvalEvidence, type EvalFacts, type MonitorFacts } from "../data/eval/index.ts";
import type { MonitorEvidence, MonitorFinding, MonitorLane, MonitorPath, MonitorProcess, MonitorTrain, MonitorUnread, MonitorYou } from "../dash/api/v2/shapes.ts";
import { LANE_PREFIX } from "../db/path-meter.ts";
import { itemPath } from "../../web/src/lib/links.ts";
import { DETECTOR_RULES, dur, HOUR, withDetail, type Detector, type Group, type HealthCheck, type RunnerWaitFact } from "./detect.ts";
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

/**
 * Who a report is for: the repos they may see, whether records tied to no repo are theirs to see (operators and maintainers), and
 * the quiet pull requests (`repo#number`) whose records they may not see (empty for staff).
 */
type Audience = { repos: ReadonlySet<string>; staff: boolean; quiet: ReadonlySet<string> };
type Records = { facts: EvalFacts; monitor: MonitorFacts | undefined; runnerWaits: RunnerWaitFact[] };

/**
 * The records the detectors may count for `a`, so that no threshold, count, time or bound of a finding comes from a repo `a` may
 * not see: a record of another repo is left out, one tied to no repo is kept for staff only. A record of a quiet pull request
 * is left out too, and a car that holds one loses it from its PRs and its summary, as the merge queue shows it. Model call runs
 * and finished jobs' run times are the instance's history, tied to no repo here, and stay (their rate drops are staff only). Pod
 * phases and first calls are read only through the task runs and builds kept.
 */
function recordsFor(a: Audience, x: Records): Records {
  const of = (repo: string | null): boolean => (repo === null ? a.staff : a.repos.has(repo));
  const loud = (repo: string, number: number | null): boolean => number === null || !a.quiet.has(`${repo}#${number}`);
  const rows = <T extends { repo: string | null }>(xs: readonly T[]): T[] => xs.filter((r) => of(r.repo));
  const pr = <T extends { repo: string; number: number | null }>(xs: readonly T[]): T[] => xs.filter((r) => of(r.repo) && loud(r.repo, r.number));
  const calls = <T extends { repo: string | null; refs: Ref[] }>(xs: readonly T[]): T[] => xs.flatMap((c) => {
    const refs = c.refs.filter((r) => loud(r.repo, r.number));
    // A call about quiet PRs only is theirs: left out with them.
    if (c.refs.length && !refs.length) return [];
    if (c.repo !== null ? !a.repos.has(c.repo) : refs.length ? !refs.some((r) => a.repos.has(r.repo)) : !a.staff) return [];
    return [{ ...c, refs: refs.filter((r) => a.repos.has(r.repo)) }];
  });
  const f = x.facts, m = x.monitor;
  return {
    facts: {
      ...f, queuedCalls: calls(f.queuedCalls), liveJobs: rows(f.liveJobs), endedJobs: rows(f.endedJobs),
      audit: f.audit.filter((r) => {
        const t = r.target?.split("#");
        return t?.length === 2 ? a.repos.has(t[0]!) && !a.quiet.has(r.target!) : a.staff;
      }),
      merged: pr(f.merged), builds: pr(f.builds), taskRuns: pr(f.taskRuns),
    },
    monitor: m && {
      ...m, items: pr(m.items), prChecks: pr(m.prChecks), carRuns: rows(m.carRuns), landed: rows(m.landed),
      cars: rows(m.cars).map((c) => (c.prs.some((n) => !loud(c.repo, n)) ? { ...c, prs: c.prs.filter((n) => loud(c.repo, n)), summary: null } : c)),
      ejections: pr(m.ejections), questions: pr(m.questions), leasedCalls: calls(m.leasedCalls), liveTasks: pr(m.liveTasks),
    },
    runnerWaits: x.runnerWaits.filter((w) => a.repos.has(w.item.repo) && loud(w.item.repo, w.item.number)),
  };
}

/**
 * Every detector's groups at `nowMs` over all records, or those `audience` may count, with the monitor's facts they read. A read
 * of the monitor's records, the health checks or the runner waits that fails is logged, named in `unread` and left out. For an
 * `audience` that is not staff the health checks and the runner waits are not read at all.
 */
export async function detectNow(db: Db, s: MonitorSources, nowMs: number, log: (l: string) => void = () => {}, audience?: Audience): Promise<{ groups: Group[]; monitor: MonitorFacts | undefined; unread: MonitorUnread[] }> {
  const failed = new Set<MonitorUnread>();
  const left = <T,>(what: MonitorUnread, name: string, instead: T) => (e: unknown): T => {
    failed.add(what);
    log(`eval: ${name} not read: ${String((e as Error).message ?? e).slice(0, 200)}`);
    return instead;
  };
  // The health checks and the runner waits give staff findings only: a reader who is not staff gets neither read.
  const staff = !audience || audience.staff;
  const [facts, monitor, checks, runnerWaits] = await Promise.all([
    loadEvalFacts(db, { sinceMs: nowMs - 24 * HOUR, mergedSinceMs: nowMs - 7 * 24 * HOUR, buildsSinceMs: nowMs - 7 * 24 * HOUR }),
    loadMonitorFacts(db, { nowMs }).catch(left("records", "monitor records", undefined)),
    staff ? s.checks(db, nowMs).catch(left("health", "health checks", [] as HealthCheck[])) : Promise.resolve([] as HealthCheck[]),
    staff ? (s.runnerWaits?.(db, nowMs) ?? Promise.resolve([])).catch(left("runner-waits", "runner waits", [] as RunnerWaitFact[])) : Promise.resolve([] as RunnerWaitFact[]),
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
const trainPath = (repo: string): string => `/landing-queue?repo=${encodeURIComponent(repo)}`;
const EVIDENCE_SHOWN = 10;
const BLOCKED_SHOWN = 50;
/** Detectors shown to staff only: rates over many runs, and notes with Task Runners' logins, counts and free slots. */
const STAFF_ONLY: ReadonlySet<string> = new Set<Detector>(["rate-drop", "task-waits-free-runner", "queued-call-idle-runner"]);

/** The dashboard page of one piece of evidence, by its id's kind. */
function linkOf(e: EvalEvidence): string | null {
  const kind = e.id.slice(0, e.id.indexOf(":"));
  if (e.ref && ["item", "run", "question", "task"].includes(kind)) return itemPath(e.ref.repo, e.ref.number);
  if (kind === "car") return e.repo ? trainPath(e.repo) : "/landing-queue";
  if (kind === "job") return "/pipeline";
  if (kind === "call" || kind === "agent-run") return "/agents";
  if (kind === "build") return "/envs";
  return e.ref ? itemPath(e.ref.repo, e.ref.number) : null;
}

/** A finding before folding, with what folding reads. */
type Ranked = MonitorFinding & { all: Map<string, Ref>; marks: Set<string>; causes: string[] };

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
  /**
   * Operators and maintainers: findings tied to no repo (health), rate drops and Task Runner waits are shown to them only, and so is
   * the raw error text of evidence (its `detail`), joined to its note.
   */
  staff: boolean;
  /** Quiet pull requests as `repo#number`, whose records a reader without internals does not get; ignored for staff (empty for them). */
  quiet?: ReadonlySet<string>;
  sources?: MonitorSources;
};

/**
 * The current problems the reader may see, ranked by impact (items blocked × hours, a finding's folded ones counted), each finding
 * another causes folded under it: its `causes` name the other's key or marks (asks after a failing step, a drought behind a stalled
 * car), or, with no named cause, every item it blocks is among the items a higher-ranked one blocks. With each repo's train line.
 */
export async function findProblems(db: Db, o: MonitorOptions, log: (l: string) => void = () => {}): Promise<{ findings: MonitorFinding[]; trains: MonitorTrain[]; unread: MonitorUnread[] }> {
  const quiet: ReadonlySet<string> = o.staff ? new Set() : o.quiet ?? new Set();
  const { groups, monitor, unread } = await detectNow(db, o.sources ?? await defaultSources(), o.nowMs, log, { repos: new Set(o.readable ?? o.repos), staff: o.staff, quiet });
  const visible = new Set(o.repo ? o.repos.filter((r) => r === o.repo) : o.repos);
  const repoless = o.staff && !o.repo;
  // Quiet PRs are left out of the records already; leaving out their refs here too keeps any evidence that still names one away.
  const seen = (r: Ref): boolean => visible.has(r.repo) && !quiet.has(refKey(r));
  const shown = (e: EvalEvidence): boolean => (e.ref ? seen(e.ref) : e.repo ? visible.has(e.repo) : repoless);
  const ranked: Ranked[] = [];
  for (const g of groups) {
    if (!o.staff && STAFF_ONLY.has(g.detector)) continue;
    const evidence = g.evidence.filter(shown).sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
    if (!evidence.length) continue;
    const blocked = new Map<string, Ref>();
    for (const r of [...(g.blocked ?? []), ...evidence.flatMap((e) => (e.ref ? [e.ref] : []))]) if (seen(r)) blocked.set(refKey(r), r);
    const oldest = evidence[evidence.length - 1]!.at, lastSeen = evidence[0]!.at;
    if (o.sinceMs != null && Date.parse(lastSeen) < o.sinceMs) continue;
    const ageMs = Math.max(0, o.nowMs - Date.parse(oldest));
    const rule = DETECTOR_RULES[g.detector as Detector] ?? "";
    ranked.push({
      key: g.key, detector: g.detector, rule, summary: `${evidence.length} piece${evidence.length === 1 ? "" : "s"} of evidence: ${rule}`,
      impact: Math.round(Math.max(1, blocked.size) * (ageMs / HOUR) * 10) / 10, blocked: [...blocked.values()].slice(0, BLOCKED_SHOWN), blockedCount: blocked.size, ageMs,
      firstSeen: oldest, lastSeen, count: evidence.length,
      evidence: evidence.slice(0, EVIDENCE_SHOWN).map((e): MonitorEvidence => ({ id: e.id, at: e.at, note: o.staff ? withDetail(e).note : e.note, ref: e.ref ?? null, link: linkOf(e) })),
      link: linkOf(evidence[0]!), folded: [],
      all: blocked, marks: new Set([g.key, ...(g.marks ?? [])]), causes: g.causes ?? [],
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
    const parent = top.find((p) => f.all.size > 0 && p.all.size >= f.all.size && [...f.all.keys()].every((k) => p.all.has(k)));
    if (parent) parent.folded.push(f); else top.push(f);
  }
  const reach = (f: MonitorFinding): number => Math.max(f.impact, ...f.folded.map(reach));
  top.sort((a, b) => reach(b) - reach(a) || a.key.localeCompare(b.key));
  // Health checks and runner waits only give staff findings, so detectNow reads them for staff only: a reader who is not staff
  // can find only the monitor's records in `unread`.
  return { findings: top.map((f) => strip(f)), trains: monitor ? trainLines(monitor, o.nowMs, visible) : [], unread };
}

/** A finding as the reader gets it: without what folding read, its folded ones the same, ranked. */
const strip = (f: MonitorFinding, top?: Ranked): MonitorFinding => {
  const { all, marks: _m, causes: _c, ...rest } = f as Ranked;
  const root = top ?? (f as Ranked);
  const outside = top ? [...all.values()].filter((r) => !top.all.has(refKey(r))) : [];
  const kept = top ? { outside: { items: outside.slice(0, BLOCKED_SHOWN), count: outside.length } } : {};
  return { ...rest, ...kept, folded: rest.folded.map((x) => strip(x, root)).sort((a, b) => b.impact - a.impact || a.key.localeCompare(b.key)) };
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

const UNREAD_NAME: Record<MonitorUnread, string> = { records: "stall, rate, question and landing queue records", health: "health checks", "runner-waits": "Task Runner waits", "your-work": "your work", "task-runners": "the Task Runners for your work", commands: "comment-to-command latency", paths: "per-path costs and process health" };

/** Item references as `repo#n, …`, with how many more there are beyond those listed. */
const refList = (xs: readonly string[], more: number): string => `${xs.join(", ")}${more > 0 ? `${xs.length ? " and " : ""}${more} more` : ""}`;

/**
 * The report's lines for an agent, compact: what could not be read; each finding with its key, impact, items blocked, age and how
 * often it was seen, the items it blocks, and each distinct evidence note once with its count and items; the findings folded under
 * it one line each with their key and counts and only the items not listed above, no evidence; then the train lines and the reader's
 * own open items with what each waits on now. The rule,
 * summary, evidence ids, links and times stay in the JSON report. The notes are the reader's, as findProblems gives them: raw error
 * text for staff only.
 */
export function monitorLines(r: { findings: MonitorFinding[]; trains: MonitorTrain[]; unread: MonitorUnread[]; you?: MonitorYou }, nowMs: number): string[] {
  const ago = (t: string | null): string => (t === null ? "never" : `${dur(nowMs - Date.parse(t))} ago`);
  const lines: string[] = r.unread.length ? [`Not read, so this may be incomplete: ${r.unread.map((u) => UNREAD_NAME[u]).join(", ")}.`] : [];
  const head = (f: MonitorFinding): string => `${f.key}  impact ${f.impact}  ${f.blockedCount} blocked  for ${dur(f.ageMs)}  ${f.count} seen`;
  const folded = (f: MonitorFinding): MonitorFinding[] => f.folded.flatMap((x) => [x, ...folded(x)]);
  for (const f of r.findings) {
    const listed = new Set(f.blocked.map(refKey));
    lines.push(head(f));
    if (f.blockedCount) lines.push(`  blocks ${refList([...listed], f.blockedCount - f.blocked.length)}`);
    if (f.count > f.evidence.length) lines.push(`  notes of the newest ${f.evidence.length} of ${f.count} pieces:`);
    const notes = new Map<string, { n: number; refs: Set<string> }>();
    for (const e of f.evidence) {
      const g = notes.get(e.note) ?? { n: 0, refs: new Set<string>() };
      g.n++;
      if (e.ref) g.refs.add(refKey(e.ref));
      notes.set(e.note, g);
    }
    for (const [note, g] of notes) lines.push(`  - ${g.n > 1 ? `${g.n}x ` : ""}${note}${g.refs.size ? `  (${[...g.refs].join(", ")})` : ""}`);
    for (const x of folded(f)) {
      // `outside`: the items the finding it is folded under does not block, all of them, not the 50 kept of the parent's.
      const items = x.outside ?? { items: x.blocked, count: x.blockedCount };
      const own = items.items.map(refKey).filter((k) => !listed.has(k));
      for (const k of own) listed.add(k);
      const more = items.count - items.items.length;
      lines.push(`  folded: ${head(x)}${own.length || more > 0 ? `  also blocks ${refList(own, more)}` : ""}`);
    }
  }
  for (const t of r.trains) lines.push(`landing queue ${t.repo}: last landing ${ago(t.lastLanding)}, ${t.cars} car${t.cars === 1 ? "" : "s"}, oldest red car ${t.oldestRed ? `red for ${dur(nowMs - Date.parse(t.oldestRed))}` : "none"}, ${t.ejections} ejected in 24 h`);
  if (r.you) {
    const y = r.you;
    lines.push(`your work: ${y.capped ? "at least " : ""}${y.total} open item${y.total === 1 && !y.capped ? "" : "s"}${y.total > y.items.length ? `, the ${y.items.length} changed last listed` : ""}${y.total ? ", each with what it waits on now:" : ""}`);
    for (const w of y.items) lines.push(`  ${w.item} ${w.state}${w.since ? ` for ${dur(nowMs - Date.parse(w.since))}` : ""}: ${w.now}`);
  }
  return lines;
}

/** Each sync lane's queue age (MonitorLane), from the `lane:<name>` paths, in lane name order. */
export function laneLines(paths: readonly MonitorPath[]): MonitorLane[] {
  return paths.filter((p) => p.path.startsWith(LANE_PREFIX))
    .map((p) => ({ lane: p.path.slice(LANE_PREFIX.length), latestAgeMs: p.latestAgeMs, oldestMs: p.oldestMs, targetMs: p.targetMs, overTarget: p.overTarget }))
    .sort((a, b) => a.lane.localeCompare(b.lane));
}

/**
 * The per-path and process lines (staff): one line per path, most database time first, with its rounds and units, its round trips,
 * statements and database ms per unit (against its budget), its p95 queue age and oldest waiting unit, and whether its latest
 * minute is over its target; then one line per process role with its event-loop use and idle round trip; then one line with each
 * sync lane's queue age in its latest minute.
 */
export function pathLines(paths: readonly MonitorPath[], processes: readonly MonitorProcess[], since: string): string[] {
  const s = (ms: number): string => (ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : ms < 120_000 ? `${Math.round(ms / 1000)} s` : dur(ms));
  const lines = [`paths since ${since}${paths.length ? ", most database time first:" : ": none ran"}`];
  for (const p of paths) {
    const u = p.perUnit;
    const cost = u.roundTrips === null ? `${p.roundTrips} round trips, ${p.statements} statements, ${Math.round(p.dbMs)} ms` : `${u.roundTrips} round trips${p.budget !== null ? ` (budget ${p.budget})` : ""}, ${u.statements} statements, ${u.dbMs} ms per unit`;
    const queue = p.queueP95Ms || p.oldestMs || p.targetMs !== null ? `; queue p95 ${s(p.queueP95Ms)}, oldest ${s(p.oldestMs)}${p.targetMs !== null ? ` (target ${s(p.targetMs)})` : ""}` : "";
    lines.push(`  ${p.path}: ${p.units} unit${p.units === 1 ? "" : "s"} in ${p.rounds} round${p.rounds === 1 ? "" : "s"}, ${cost}${queue}${p.overTarget ? `; OVER TARGET now at ${s(p.latestAgeMs ?? 0)}` : ""}`);
  }
  for (const x of processes) lines.push(`process ${x.role} at ${x.minute}: event loop ${Math.round(x.loopUse * 100)}% busy, idle round trip ${x.idleRttMs === null ? "not taken" : `${x.idleRttMs} ms`}`);
  const lanes = laneLines(paths);
  if (lanes.length) {
    lines.push(`sync lanes, queue age now: ${lanes.map((l) => `${l.lane} ${l.latestAgeMs === null ? "no recent round" : s(l.latestAgeMs)}${l.targetMs !== null ? ` (target ${s(l.targetMs)})` : ""}${l.overTarget ? " OVER TARGET" : ""}`).join(", ")}`);
  }
  return lines;
}

/**
 * The Task Runner line of MonitorYou's room: how many other people's runners take the reader's work now, with their slots, those
 * free and those near their plan limit, and whether the reader needs a runner of their own; for staff (`users`), each user's.
 */
export function roomLines(room: NonNullable<MonitorYou["room"]>): string[] {
  const s = room.shared, own = room.own;
  const near = (n: number): string => (n ? `, ${n} near ${n === 1 ? "its" : "their"} plan limit` : ", none near its plan limit");
  const ownText = own.connected ? `your own: ${own.runners} of ${own.connected} connected ready, ${own.free} of ${own.slots} call slots free${near(own.nearQuota)}` : "your own: none connected";
  const waiting = `${room.waiting} model call${room.waiting === 1 ? "" : "s"} waiting in your repositories${room.oldestWait ? ` (oldest since ${room.oldestWait})` : ""}`;
  const shared = `${s.runners} shared runner${s.runners === 1 ? "" : "s"} of other people take${s.runners === 1 ? "s" : ""} it now, ${s.free} of ${s.slots} call slots free${near(s.nearQuota)}`;
  // Shared runners are tried first, but only one with a free slot takes the work: with every one full it goes to the reader's own runner, or waits.
  const lines = [!s.runners
    ? `Task Runners for your work: no shared runner of other people takes it now, so it runs on your own runners; ${ownText}${own.runners ? "" : ", so it waits until a runner is ready"}; ${waiting}.`
    : s.free > 0 ? `Task Runners for your work: ${shared}; they are tried first, so you need no runner of your own; ${ownText}; ${waiting}.`
    : `Task Runners for your work: ${shared}; none has a free slot now, so your work ${own.free > 0 ? "runs on your own runner" : "waits for a free slot"}; ${ownText}; ${waiting}.`];
  if (s.users?.length) lines.push(`  shared by user: ${s.users.map((u) => `${u.login} ${u.runners} runner${u.runners === 1 ? "" : "s"}, ${u.free} of ${u.slots} free${u.nearQuota ? `, ${u.nearQuota} near plan limit` : ""}`).join("; ")}`);
  return lines;
}
