// Constants, predicates and caches shared by the call files of the runners module (not exported by index.ts).
import { createHash } from "node:crypto";
import type { Expression, SqlBool } from "kysely";
import type { Db, WriteOptions } from "../../db/index.ts";
import { ciEq, greatest, ref, schemaEb, literal, type Eb } from "../../db/kx.ts";
import { HEARTBEAT_S, PREPARE_MAX_S } from "../../remote/protocol.ts";
import { scaled } from "../../remote/time-scale.ts";
import type { QueueSnapshot } from "./types.ts";

/** A lease with no heartbeat for this long, while the dashboard was serving, goes back to the queue. */
export const LEASE_IDLE_MS = scaled(2 * 60_000);
/** A lease also ends this long after the bundle's own time limit, counted from its first `running` heartbeat. */
export const LEASE_MARGIN_MS = scaled(2 * 60_000);
/** A call whose caller has not polled for this long has lost it. */
export const CALLER_GONE_MS = scaled(5 * 60_000);
/** A claim, and the caller's poll, count a call while its caller's stamp is fresher than this. */
export const CALLER_STALE_MS = 2 * scaled(30_000) + scaled(15_000);
/** A lease counts as live for a waiting follow-up while its last heartbeat is at most this old. */
export const STICKY_LIVE_MS = 3 * scaled(HEARTBEAT_S * 1000);
/** A stamp of the dashboard's liveness older than this means it is not serving. */
export const ALIVE_STALE_MS = 3 * scaled(5_000);
export const PREPARE_MS = scaled(PREPARE_MAX_S * 1000);
/** Ended calls are kept this long, then deleted. */
export const KEEP_MS = 24 * 3600_000;
export const LEASE_PREFIX = "aclease_";
/**
 * How long claims reuse the queued calls before reading them again. A caller's `seen_at` stamp does not change the cache's signature,
 * so this must stay well under CALLER_STALE_MS, under the time scale too, or a claim passes over a call whose caller still waits.
 */
export const QUEUE_CACHE_MS = scaled(2_000);
/** Prompt id prefixes of calls a person waits for, which run on the interactive lane; each is withdrawn after a few seconds without a taker. */
export const INTERACTIVE_PROMPTS: readonly string[] = ["discord.", "interactive."];
/**
 * The lane a call runs on (remote_calls.lane): `interactive` on its user's Interactive slots, null in the ordinary slots. Calls of
 * the interactive prompts run there, and so does another person's question to an item's session (a read-only `do` task turn).
 */
export type CallLane = "interactive";
export const laneOfPrompt = (promptId: string): CallLane | null => (INTERACTIVE_PROMPTS.some((p) => promptId.startsWith(p)) ? "interactive" : null);
/**
 * A call's lane as read: the lane column, or, for a call a release before the column queued, its prompt's (laneOfPrompt). Drop
 * the prompt fallback here and in onInteractiveLane after the next deploy after 2026-12-07.
 */
export const laneOf = (r: { lane: string | null; prompt_id: string }): CallLane | null => (r.lane === "interactive" ? "interactive" : laneOfPrompt(r.prompt_id));
/** laneOf in SQL, over the call's lane and prompt id columns; never NULL, so its negation holds for a call with no lane. */
export function onInteractiveLane(eb: Eb, lane: string, promptId: string): Expression<SqlBool> {
  const w = eb as any;
  return w.or([w.and([w(lane, "is not", null), w(lane, "=", literal("interactive"))]), ...INTERACTIVE_PROMPTS.map((p) => w(promptId, "like", `${p}%`))]);
}
/**
 * A lease (alias `t`) that counts toward its user's Interactive slots: on the interactive lane (onInteractiveLane), but not a call whose
 * fallback is that user (src/remote/calls.ts NewCall.fallbackLogin), which their own runner takes as their own work.
 */
export function onInteractiveSlots(db: Db, eb: Eb, t: string): Expression<SqlBool> {
  const w = eb as any;
  return w.and([onInteractiveLane(eb, `${t}.lane`, `${t}.prompt_id`), w.or([w(`${t}.fallback_login`, "is", null), w.not(ciEq(db, `${t}.fallback_login`, `${t}.user_login`))])]);
}
/**
 * The prompt id of another person's question to an item's session, beside its lane: a release before the lane column reads the
 * interactive lane from it, so a rollback still runs the question there. Use the task's own prompt id after the next deploy after
 * 2026-12-07.
 */
export const ASK_PROMPT = "interactive.ask";
/** Prompt ids of the item core's task turns, which run on the interactive lane only as another person's question. */
export const TASK_PROMPT_LIKE = "task.%";
/**
 * Prompts of an item workflow's work that is bound to a person (NewCall.forLogin, the implement step's calls on its starter's Task Runner):
 * a person who took the workflow's work onto their Task Runner may run such a call while no runner of that person could (cross.ts
 * boundTakeAllows). Every other bound call (Discord and interactive prompts, a maintainer's conversation turn) runs only on its person's runners.
 */
export const TAKEABLE_BOUND_PROMPTS: readonly string[] = ["implement."];
export const takeableBound = (promptId: string): boolean => TAKEABLE_BOUND_PROMPTS.some((p) => promptId.startsWith(p));
/** A Task Runner's Max calls at once (remote_helpers.max_calls): its largest value, and its value when unset. */
export const MAX_CALLS_MAX = 64;
export const DEFAULT_MAX_CALLS = 4;
/** `user_settings` keys of a login's Fix red main opt-in ("1") and the repos it covers (a JSON list; no row: every repo). */
export const FIX_RED_MAIN_KEY = "fix_red_main";
export const FIX_RED_MAIN_REPOS_KEY = "fix_red_main_repos";
/** Runner statuses count as fresh for this long. */
export const STATUS_FRESH_MS = scaled((300 + 60) * 1000);
/** How long an empty claim counts as an idle helper: two claim intervals and some slack. */
export const IDLE_FRESH_MS = scaled(45_000);
/** A lease whose last heartbeat is at most this old shows its helper is running: three heartbeats (src/remote/protocol.ts HEARTBEAT_S, 30 s). */
export const LIVE_LEASE_MS = 3 * scaled(30 * 1000);
export const DROP_WINDOW_MS = scaled(2 * 3600_000);
export const DROP_COOLOFF_RESET_MS = scaled(24 * 3600_000);
export const FAILURE_WINDOW_MS = scaled(30 * 60_000);

/** Prompts that judge an item: a lower tier never answers them. */
const JUDGING = new Set(["task.review.full", "task.review.delta", "task.review.final", "task.review.issue", "task.investigate", "task.review.post-merge", "task.review.fix-check", "task.push-check", "classify.haiku", "security.verify", "security.fixcheck"]);
export const judges = (promptId: string): boolean => JUDGING.has(promptId) || promptId.startsWith("dupes.compare-");

/** The named lock of one login's lease transactions (lowercase). */
export const remoteLeaseLock = (login: string): string => `remote-lease:${login.toLowerCase()}`;

// Writer-lock domains of the `calls` class (src/db/domains.ts). A call's row changes only by compare-and-set on its state and
// lease, so its domain orders the writes that end or take it with the rows that go with them (its run, its lease's tombstone).
/** One call: its row, its agent run and its lease's tombstone. */
export const callDomain = (id: number): string => `calls:call:${id}`;
/** One login's picks: the live-pick count and the pick are read and set under it. */
export const picksDomain = (login: string): string => `calls:picks:${login.toLowerCase()}`;
/** One Task Runner credential's failure count (remote_runner_cooloffs), which a lease's end resets or raises. */
export const runnerDomain = (tokenId: number): string => `calls:runner:${tokenId}`;
/** The new calls of one job (none: calls of no job); no other transaction can hold a call before it is inserted. */
export const jobCallsDomain = (jobId: number | null): string => `calls:job:${jobId ?? "none"}`;
/** The most calls one declared write names; a write over more takes the writer lock exclusive, as before the domains. */
export const DECLARED_CALLS_MAX = 64;

/**
 * A write under the `calls` domains `locks`. Inside an open write transaction it joins as an undeclared write does: the outer
 * transaction's own lock decides what it waits for, and the calls' rows change by compare-and-set either way; a serializable
 * one takes the domains as it joins (WriteOptions.joinAny), for the counts read under them (a login's picks). `pipeline`: on
 * Postgres its BEGIN and locks go out with its first statement (WriteOptions.pipeline).
 */
export async function callsWrite<T>(db: Db, locks: readonly string[], fn: () => Promise<T>, o: Pick<WriteOptions, "pipeline"> = {}): Promise<T> {
  return !locks.length ? await db.write(fn, o) : await db.write(fn, { locks, joinAny: true, ...o });
}

export const sha256hex = (s: string): string => createHash("sha256").update(s).digest("hex");

const ident = (_eb: Eb, p: string, name: string) => ref<any>(p ? `${p}.${name}` : name);

/** The dashboard is serving: no stamp ever written counts as serving. */
export function dashboardAliveExpr(eb: Eb, now: number): Expression<SqlBool> {
  const w = schemaEb(eb) as any;
  const stamp = w.selectFrom("main.remote_liveness as lv").select("lv.alive_at").where("lv.id", "=", 1);
  return w.or([w.not(w.exists(stamp)), w(stamp, ">=", now - ALIVE_STALE_MS)]);
}
/** The dashboard has served without a gap for the whole idle window (a stamp never written counts as such). */
function idleWindowExpr(eb: Eb, now: number): Expression<SqlBool> {
  const w = schemaEb(eb) as any;
  const stamp = w.selectFrom("main.remote_liveness as lv").select("lv.since").where("lv.id", "=", 1);
  return w.or([w.not(w.exists(stamp)), w(stamp, "<=", now - LEASE_IDLE_MS)]);
}

/**
 * A `remote_calls` row (column prefix `p`, none for the unaliased table) whose lease is lost at `now`: leased, the dashboard serving, and
 * no heartbeat for LEASE_IDLE_MS (when it served for the whole window), or still preparing past PREPARE_MS, or running past its limit.
 * Expiry, the heartbeat and the lease routes share this one definition.
 */
export function lostLeaseExpr(_db: Db, eb: Eb, now: number, p = ""): Expression<SqlBool> {
  const w = schemaEb(eb) as any;
  const c = (n: string) => ident(eb, p, n);
  return w.and([
    w(c("state"), "=", literal("leased")),
    dashboardAliveExpr(eb, now),
    w.or([
      w.and([idleWindowExpr(eb, now), w(c("heartbeat_at"), "<", now - LEASE_IDLE_MS)]),
      w.and([w(c("started_at"), "is", null), w(w(c("leased_at"), "+", PREPARE_MS), "<", now)]),
      w.and([w(c("started_at"), "is not", null), w(w(w(c("started_at"), "+", c("timeout_ms")), "+", LEASE_MARGIN_MS), "<", now)]),
    ]),
  ]);
}

/** The reason text of a lost lease, in SQL, so the row and its run say the same. */
export function lostReasonExpr(eb: Eb, now: number): Expression<string> {
  const w = schemaEb(eb) as any;
  return w.case()
    .when(w.and([idleWindowExpr(eb, now), w(ref("heartbeat_at"), "<", now - LEASE_IDLE_MS)])).then(`lease expired: no heartbeat for ${Math.round(LEASE_IDLE_MS / 1000)} s`)
    .when(w(ref("started_at"), "is", null)).then(`lease expired: still preparing ${Math.round(PREPARE_MS / 1000)} s after the claim`)
    .else("lease expired: past the call's time limit").end();
}

// ---- queue cache (per handle, 2 s) ------------------------------------------------------------------------------------

type QueueCache = { at: number; snapshot: QueueSnapshot };
const queueCaches = new WeakMap<Db, QueueCache>();
const dropHooks: ((db: Db) => void)[] = [];

/** Registers a function that forgets a cache derived from the queue (the runner snapshot), called with every drop of the queue cache. */
export const onQueueDrop = (fn: (db: Db) => void): void => void dropHooks.push(fn);
/** Forgets the cached queue: a writer of this process changed it. Other processes' changes show in the signature or within QUEUE_CACHE_MS. */
export function dropQueueCache(db: Db): void {
  queueCaches.delete(db);
  for (const h of dropHooks) h(db);
}
/** The cached queue read within the window; it stands while its signature is still the queue's. */
export const cachedQueue = (db: Db, now: number): QueueSnapshot | null => {
  const hit = queueCaches.get(db);
  return hit && now >= hit.at && now - hit.at < QUEUE_CACHE_MS ? hit.snapshot : null;
};
export const storeQueue = (db: Db, snapshot: QueueSnapshot, now: number): void => void queueCaches.set(db, { at: now, snapshot });
export const queueSignature = (n: number, newest: number | null): string => `${n}:${newest}`;

/** Takes a call this process just leased out of the cached queue, so a burst of claims does not rebuild it after every lease. */
export function takeFromQueueCache(db: Db, id: number): void {
  const c = queueCaches.get(db);
  if (!c) return;
  const calls = c.snapshot.calls.filter((r) => r.id !== id);
  if (calls.length === c.snapshot.calls.length) return dropQueueCache(db);
  let m: number | null = null;
  for (const r of calls) if (m === null || r.id > m) m = r.id;
  c.snapshot = { ...c.snapshot, calls, signature: queueSignature(calls.length, m) };
  for (const h of dropHooks) h(db);
}

/**
 * The repos a call names for eligibility (write permission, My repos): the list stored with it (`remote_calls.repos`, a discord.*
 * call's private repos), else the distinct repos of its items and its job's repo. A stored list that does not parse counts as none
 * stored. Pure.
 */
export function callRepos(c: { repos: string | null; refs: readonly { repo: string }[]; repo: string | null }): string[] {
  if (c.repos !== null) {
    try {
      const v = JSON.parse(c.repos) as unknown;
      if (Array.isArray(v) && v.every((x) => typeof x === "string")) return [...new Set(v as string[])];
    } catch { /* the items' repos below */ }
  }
  return [...new Set([...c.refs.map((i) => i.repo), ...(c.repo ? [c.repo] : [])])];
}

/** The parsed texts of queued calls by id; they never change. */
export type Parsed = { refs: import("./types.ts").QueuedCall["refs"]; repos: string[]; workspace: boolean };
const parsedCalls = new WeakMap<Db, Map<number, Parsed>>();
export const parsedOf = (db: Db): ReadonlyMap<number, Parsed> => parsedCalls.get(db) ?? new Map();
export const keepParsed = (db: Db, m: Map<number, Parsed>): void => void parsedCalls.set(db, m);

/**
 * SET value of `seen_at` for a call that goes back to the queue at `now`: a job that is not running (parked, or queued to resume) cannot poll, so
 * the stamp it left when it parked would be old and the call would look abandoned; a running job's poll keeps its own stamp.
 */
export function seenAfterRequeue(db: Db, eb: Eb, now: number): Expression<number> {
  const w = schemaEb(eb) as any;
  const running = w.exists(w.selectFrom("main.jobs as sj").select(w.lit(1).as("one")).where("sj.id", "=", ref<number>("remote_calls.job_id")).where("sj.state", "=", "running"));
  return w.case().when(running).then(w.ref("seen_at")).else(greatest(db, [w.ref("seen_at"), w.val(now)])).end();
}

/** SET value of `queued_ms` for a call that ends or leaves the queue at `now`: the time it waited since `queued_since` is added. */
export function queuedMsAfter(db: Db, eb: Eb, now: number): Expression<number> {
  const w = schemaEb(eb) as any;
  return w("queued_ms", "+", w.case().when("queued_since", "is", null).then(w.lit(0)).else(greatest(db, [w.lit(0), w(w.val(now), "-", w.ref("queued_since"))])).end());
}

/**
 * Starts the error of a call withdrawn because of its item: the item merged or closed, a person ended its work, or a person's workflow
 * took it over. The job awaiting such a call skips the item without a failure and asks no model again (src/remote/calls.ts awaitCall).
 */
export const ITEM_WITHDRAWN_PREFIX = "withdrawn for the item: ";

/**
 * Starts the error of a follow-up turn withdrawn on purpose because the Task Runner that held its session can no longer take it:
 * no failure, its caller asks the turn again as a fresh session (src/remote/calls.ts awaitCall gives it as `unclaimed`).
 */
export const SESSION_FALLBACK_PREFIX = "withdrawn for a fresh session: ";

/** Starts the error of a call that ended because the model's safety filter declined it. */
export const REFUSED_PREFIX = "refused by the model's safety filter";
