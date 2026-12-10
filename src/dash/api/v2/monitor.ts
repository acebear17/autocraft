// The monitor: the current problems across the repos the reader sees, ranked by impact, with each repo's train line, the reader's
// own work with what each item waits on now and the Task Runners that can take it, and, for staff, the capacity line, the comment-to-command latency and each path's cost and queue age with each process's health and each sync lane's queue age (src/eval/monitor.ts; no model call). No HTTP route serves it: the MCP `monitor` tool (and through it
// `autocraft monitor`) calls `get` directly. A reader without internals gets nothing of a quiet pull request's records.
import { loadOverviewFacts } from "../../../data/views/overview.ts";
import { findProblems, laneLines } from "../../../eval/monitor.ts";
import type { Req } from "../../types.ts";
import { HttpError } from "../../server/util.ts";
import { allVisibleRepos, visibleRepos } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { reader } from "./common.ts";
import { capacity, service } from "./overview.ts";
import type { MonitorCapacity, MonitorCommands, MonitorPath, MonitorProcess, MonitorResponse, MonitorUnread, MonitorWork, MonitorYou } from "./shapes.ts";
import { loadPathStats } from "../../../data/jobs/index.ts";
import { minuteOf, pathDef, PROCESS_PREFIX, WEBHOOK_FAILED_PREFIX } from "../../../db/path-meter.ts";
import { loadCommandLatencies } from "../../../data/github/index.ts";
import { pct } from "../../../merge/report.ts";
import { itemsOfLogin, loadItemRows } from "../../../data/item/index.ts";
import { countQueuedCalls } from "../../../data/runners/index.ts";
import { itemId, type ItemKey, type View } from "../../../item/contract.ts";
import { views } from "../../../item/view.ts";
import { loadView } from "../../../remote/view.ts";
import { readerRoom, type RoomCount } from "../../../runner/core-route.ts";

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `since`: an ISO time, or a duration before now (`90m`, `6h`, `2d`); null when absent. */
export function sinceOf(raw: string | null | undefined, nowMs: number): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const d = /^(\d{1,5})([mhd])$/.exec(raw.trim());
  if (d) return nowMs - Number(d[1]) * UNIT_MS[d[2]!]!;
  const t = Date.parse(raw);
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw) || Number.isNaN(t)) throw new HttpError(400, "since must be an ISO time or a duration such as 90m, 6h or 2d");
  return t;
}

/**
 * The monitor for the reader, as the MCP `monitor` tool reads it (`repo`, `since` in the query): findings and train lines over the
 * repos they see; the capacity line, the comment-to-command latency and findings tied to no repo for staff only.
 */
export async function get(db: Db, req: Req): Promise<MonitorResponse> {
  const [repos, readable, r] = await Promise.all([visibleRepos(db, req), allVisibleRepos(db, req), reader(db, req)]);
  const nowMs = Date.now();
  const repo = req.query.get("repo") || null;
  if (repo !== null && !repos.includes(repo)) throw new HttpError(404, `${repo} is not a repository you can see`);
  const sinceMs = sinceOf(req.query.get("since"), nowMs);
  const [found, capacity, commands, work, paths] = await Promise.all([
    findProblems(db, { nowMs, repos, readable, repo, sinceMs, staff: r.staff, quiet: r.quiet }, console.log),
    r.staff ? capacityLine(db, repos, nowMs) : Promise.resolve(null),
    r.staff ? commandLatency(db, sinceMs ?? nowMs - COMMANDS_SPAN_MS) : Promise.resolve(null),
    yourWork(db, req.user.login, { repos: readable, repo, quiet: r.quiet, staff: r.staff, nowMs }),
    r.staff ? pathLines(db, pathsSince(sinceMs, nowMs), nowMs, req.user.role === "operator" ? null : new Set(readable)) : Promise.resolve(null),
  ]);
  const { unread, ...you } = work;
  // A staff reader's failed latency or path read is named, so it does not look like a quiet period.
  const left: MonitorUnread[] = [...(r.staff && commands === null ? ["commands" as const] : []), ...(r.staff && paths === null ? ["paths" as const] : [])];
  return {
    now: new Date(nowMs).toISOString(), repo, since: sinceMs === null ? null : new Date(sinceMs).toISOString(), ...found, unread: [...found.unread, ...unread, ...left], capacity, commands,
    paths: paths?.paths ?? null, processes: paths?.processes ?? null, lanes: paths ? laneLines(paths.paths) : null, you,
  };
}

/** How many of the reader's open items the monitor lists with their current wait. */
export const YOUR_ITEMS = 15;

/** How many of the reader's newest items the monitor reads before it leaves out those in repos or quiet PRs they may not see; more is `capped`. */
const YOUR_READ = 200;

/**
 * The reader's own open work and the Task Runners that can take it (MonitorYou). The items are the working, waiting and asking ones
 * they started, approved or hold and those with a live task they asked for, in the repos they see (only `repo` when it is given;
 * quiet PRs left out for a reader without internals), newest change first; each with what its work waits on now as the item page
 * reads it (views with waits: the queue place, a build task no environment takes and why, what runs for a running task) or else
 * its state sentence (the public one for a reader without internals). A read that fails is named in `unread` and leaves its part
 * empty (the items) or `room` null; the other parts are kept.
 */
export async function yourWork(db: Db, login: string, o: { repos: readonly string[]; repo?: string | null; quiet: ReadonlySet<string>; staff: boolean; nowMs: number }): Promise<MonitorYou & { unread: MonitorUnread[] }> {
  const unread = new Set<MonitorUnread>();
  const left = <T,>(what: MonitorUnread, name: string, instead: T) => (e: unknown): T => {
    unread.add(what);
    console.error(`monitor: ${name} not read: ${(e as Error)?.message ?? e}`);
    return instead;
  };
  const repos = o.repo ? o.repos.filter((r) => r === o.repo) : o.repos;
  const [keys, room] = await Promise.all([
    itemsOfLogin(db, login, ["working", "waiting", "asking"], YOUR_READ, { requested: true }).catch(left("your-work", "your items", [] as ItemKey[])),
    roomFor(db, login, { ...o, repos }).catch(left("task-runners", "Task Runners", null)),
  ]);
  const seen = new Set(repos);
  const mine = keys.filter((k) => seen.has(k.repo) && !o.quiet.has(itemId(k)));
  const shown = mine.slice(0, YOUR_ITEMS);
  const got = await (async () => {
    const rows = await loadItemRows(db, shown);
    return { rows, views: rows.size ? await views(db, shown, { waits: true, history: false }, rows) : new Map<string, View>() };
  })().catch(left("your-work", "your items' waits", null));
  const items = shown.flatMap((k): MonitorWork[] => {
    const v = got?.views.get(itemId(k)), row = got?.rows.get(itemId(k));
    if (!v || !row) return [];
    const since = row.state === "waiting" ? row.wait?.since ?? null : row.state === "asking" ? v.question?.askedAt ?? null
      : row.state === "working" ? v.task?.since ?? null : null;
    return [{ item: itemId(k), state: v.label, since, now: v.wait?.text ?? (o.staff ? v.line : v.public) }];
  });
  // Items with no view or row are not counted: they are not open items to show.
  const total = got ? mine.length - (shown.length - items.length) : mine.length;
  return { items, total, capped: keys.length >= YOUR_READ, room, unread: [...unread] };
}

/** The Task Runners that can take `login`'s work in `o.repos` now (readerRoom), and the model calls waiting in those repos. 2 waves. */
async function roomFor(db: Db, login: string, o: { repos: readonly string[]; staff: boolean; nowMs: number }): Promise<MonitorYou["room"]> {
  const [v, waiting] = await db.together(() => Promise.all([loadView(db, o.nowMs), countQueuedCalls(db, o.repos)]));
  const room = readerRoom({ ...v, pending: new Map(), interactivePending: new Map() }, login, o.repos);
  const sum = (xs: readonly RoomCount[], k: keyof RoomCount): number => xs.reduce((n, x) => n + x[k], 0);
  return {
    shared: {
      runners: sum(room.shared, "runners"), slots: sum(room.shared, "slots"), free: sum(room.shared, "free"), nearQuota: sum(room.shared, "nearQuota"),
      ...(o.staff && { users: room.shared }),
    },
    own: room.own, waiting: waiting.n, oldestWait: waiting.oldestMs === null ? null : new Date(waiting.oldestMs).toISOString(),
  };
}

/** The span the comment-to-command latency covers without a `since`. */
const COMMANDS_SPAN_MS = 86_400_000;

/** The comment-to-command latency of the commands settled since `sinceMs` (MonitorCommands); null, logged, when the read failed. */
async function commandLatency(db: Db, sinceMs: number): Promise<MonitorCommands | null> {
  const since = new Date(sinceMs).toISOString();
  try {
    const rows = await loadCommandLatencies(db, since);
    const seconds = rows.map((r) => (Date.parse(r.done_at) - Date.parse(r.created_at)) / 1000).filter((s) => Number.isFinite(s));
    const p = pct(seconds);
    return { since, n: p.n, p50Seconds: p.p50, p90Seconds: p.p90 };
  } catch (e) {
    console.error(`monitor: comment commands not read: ${(e as Error)?.message ?? e}`);
    return null;
  }
}

/** The scope of a repo's merge pass: `merge:<repo>`. */
const MERGE_PREFIX = "merge:";

/** The span the path and process lines cover without a `since`. */
const PATHS_SPAN_MS = 15 * 60_000;
/** The longest span the path and process lines cover: a longer `since` is cut to it, so one read stays a day of minute rows at most. */
const PATHS_MAX_SPAN_MS = 24 * 3_600_000;

/** The time the path and process lines start at for `sinceMs` (null: absent): the default span, and at most PATHS_MAX_SPAN_MS back. */
export function pathsSince(sinceMs: number | null, nowMs: number): number {
  return Math.max(sinceMs ?? nowMs - PATHS_SPAN_MS, nowMs - PATHS_MAX_SPAN_MS);
}

/** A path's or process's latest minute counts as now while it is at most this old (the minute flush runs once a minute). */
const LATEST_MS = 3 * 60_000;

/**
 * Each path's cost and queue age, and each process role's latest reading, from the minutes since `sinceMs` (MonitorPath,
 * MonitorProcess; src/db/path-meter.ts); null, logged, when the read failed. Failure counts by status are the health check's.
 * `readable`: the repos the reader may read, whose merge passes are listed (null: an operator, who reads all).
 */
async function pathLines(db: Db, sinceMs: number, nowMs: number, readable: ReadonlySet<string> | null): Promise<{ paths: MonitorPath[]; processes: MonitorProcess[] } | null> {
  let rows;
  try {
    rows = await loadPathStats(db, minuteOf(sinceMs), { notPrefix: WEBHOOK_FAILED_PREFIX });
  } catch (e) {
    console.error(`monitor: path stats not read: ${(e as Error)?.message ?? e}`);
    return null;
  }
  const fresh = (minute: string): boolean => nowMs - Date.parse(`${minute}:00Z`) <= LATEST_MS;
  const processes = new Map<string, MonitorProcess>();
  const paths = new Map<string, MonitorPath & { last: string }>();
  for (const r of rows) {
    if (r.scope.startsWith(PROCESS_PREFIX)) {
      // Rows come oldest first: the latest minute of each role is kept.
      processes.set(r.scope, { role: r.scope.slice(PROCESS_PREFIX.length), minute: r.minute, loopUse: r.loop_use / 1000, idleRttMs: r.idle_rtt_ms > 0 ? r.idle_rtt_ms : null });
      continue;
    }
    if (readable !== null && r.scope.startsWith(MERGE_PREFIX) && !readable.has(r.scope.slice(MERGE_PREFIX.length))) continue;
    const d = pathDef(r.scope);
    const p = paths.get(r.scope) ?? paths.set(r.scope, {
      path: r.scope, rounds: 0, units: 0, statements: 0, roundTrips: 0, dbMs: 0, perUnit: { statements: null, roundTrips: null, dbMs: null },
      queueP95Ms: 0, oldestMs: 0, latestAgeMs: null, targetMs: d?.targetMs ?? null, budget: d?.budget ?? null, overTarget: false, last: r.minute,
    }).get(r.scope)!;
    p.rounds += r.calls; p.units += r.units; p.statements += r.statements; p.roundTrips += r.round_trips; p.dbMs += r.ms;
    p.queueP95Ms = Math.max(p.queueP95Ms, r.queue_p95_ms);
    p.oldestMs = Math.max(p.oldestMs, r.queue_oldest_ms);
    p.last = r.minute;
    p.latestAgeMs = Math.max(r.queue_p95_ms, r.queue_oldest_ms);
  }
  const per = (n: number, units: number): number | null => (units > 0 ? Math.round((n / units) * 10) / 10 : null);
  return {
    paths: [...paths.values()].map(({ last, ...p }) => {
      const latest = fresh(last) ? p.latestAgeMs : null;
      return { ...p, perUnit: { statements: per(p.statements, p.units), roundTrips: per(p.roundTrips, p.units), dbMs: per(p.dbMs, p.units) }, latestAgeMs: latest, overTarget: latest !== null && p.targetMs !== null && latest > p.targetMs };
    }).sort((a, b) => b.dbMs - a.dbMs || a.path.localeCompare(b.path)),
    processes: [...processes.values()].sort((a, b) => a.role.localeCompare(b.role)),
  };
}

/** The Overview's capacity numbers: Task Runners and call slots, model calls waiting and the oldest, build and workspace pod room. */
async function capacityLine(db: Db, repos: readonly string[], nowMs: number): Promise<MonitorCapacity> {
  const f = await loadOverviewFacts(db, repos, nowMs, { staff: true });
  const s = service(f), c = capacity(f, true);
  return {
    runners: c.runners?.n ?? 0, slots: { total: c.slots?.total ?? 0, busy: c.slots?.busy ?? 0 }, waiting: c.waiting.n, oldestWait: c.waiting.oldest,
    buildPods: { inUse: s.buildPods.inUse, slots: s.buildPods.slots }, workspacePods: { inUse: s.workspacePods.inUse, slots: s.workspacePods.slots },
  };
}
