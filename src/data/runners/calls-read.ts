// Call reads (package runners-a).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { indexedBy, inList, literal, ref, schemaEb, type AnyEb } from "../../db/kx.ts";
import type { Expression, SqlBool } from "kysely";
import type { ItemRef } from "../../../web/src/api/types.ts";
import { aliveOf, goneCallExpr } from "./calls-expiry.ts";
import { loadQueueFor } from "./calls-queue-load.ts";
import { CALLER_STALE_MS, STATUS_FRESH_MS, STICKY_LIVE_MS, callRepos, lostLeaseExpr, onInteractiveLane } from "./calls-shared.ts";
import type { CallPoll, CallState, CallSummary, LowerLogin, PollRow, QueuedWait, QueueSnapshot, SessionParent, Tier } from "./types.ts";

const items = (text: string): ItemRef[] => JSON.parse(text) as ItemRef[];

/** Summaries of calls by id. 1 statement. */
export async function loadCalls(db: Db, ids: number[]): Promise<Map<number, CallSummary>> {
  if (!ids.length) return new Map();
  return callsOf(await queryDb(db).all(callsQuery(db, ids)));
}

/** The calls a query reads: by id, or those a condition on `remote_calls.id` names (a subquery of another statement's rows). */
export type CallIds = readonly number[] | ((eb: AnyEb) => Expression<SqlBool>);
const callIdsWhere = (db: Db, ids: CallIds) => (typeof ids === "function" ? ids : inList(db, "id", [...ids], "bigint"));

/** The query of loadCalls, for a statement that reads it beside its own; callsOf maps its rows. */
export const callsQuery = (db: Db, ids: CallIds) => queryDb(db).k.selectFrom("main.remote_calls")
  .select(["id", "state", "error", "prompt_id", "items", "user_login", "own_lane", "run_id", "since", "queued_since", "consumed_at", "job_id", "leased_at"]).where(callIdsWhere(db, ids) as never);

/** Call summaries by id, as loadCalls gives them. Pure. */
export function callsOf(rows: readonly Record<string, any>[]): Map<number, CallSummary> {
  return new Map(rows.map((r) => [Number(r.id), { id: Number(r.id), state: r.state as CallState, error: r.error, promptId: r.prompt_id, items: items(r.items), userLogin: r.user_login, ownLane: Number(r.own_lane) === 1,
    runId: r.run_id === null ? null : Number(r.run_id), since: Number(r.since), queuedSince: r.queued_since === null ? null : Number(r.queued_since), consumedAt: r.consumed_at === null ? null : Number(r.consumed_at), jobId: r.job_id === null ? null : Number(r.job_id),
    leasedAt: r.leased_at === null ? null : Number(r.leased_at) }]));
}

/** The parents of follow-up turns by id (SessionParent), with whether the credential that ran each still lives at `nowMs`. 1 statement. */
export async function loadSessionParents(db: Db, ids: number[], nowMs: number): Promise<Map<number, SessionParent>> {
  if (!ids.length) return new Map();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.remote_calls as c")
    .leftJoin("main.mcp_tokens as t", (j) => j.onRef("t.id", "=", "c.token_id").on("t.expires_at", ">", new Date(nowMs).toISOString()))
    .select(["c.id", "c.state", "c.session_id", "c.user_login", "c.token_id", "c.ended_at", "t.id as live_token"]).where(inList(db, "c.id", ids, "bigint")));
  return new Map(rows.map((r) => [Number(r.id), {
    id: Number(r.id), state: r.state as CallState, sessionId: r.session_id, userLogin: r.user_login, tokenId: r.token_id === null ? null : Number(r.token_id),
    endedAt: r.ended_at === null ? null : Number(r.ended_at), tokenLive: r.live_token !== null,
  }]));
}

/** The prompt version and system prompt a call was queued with, or null; `alone` because the bundle holds the whole stdin. */
export async function loadCallPrompt(db: Db, id: number): Promise<{ promptVersion: string; system: string | null } | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.remote_calls").select(["prompt_version", "bundle"]).where("id", "=", id), { alone: true, label: "runners.loadCallPrompt" });
  if (!r) return null;
  const system = (JSON.parse(r.bundle) as { system?: unknown }).system;
  return { promptVersion: r.prompt_version, system: typeof system === "string" ? system : null };
}

/**
 * The session call `id` continues (`parentId`, null for a fresh call) and the prompt it was queued with (`stdin`: as queued, before
 * a lease rewrote it), or null when the call is gone. 1 statement.
 */
export async function loadCallOrigin(db: Db, id: number): Promise<CallOrigin | null> {
  const q = queryDb(db);
  const r = await q.get(callOriginsQuery(db, [id]), { alone: true, label: "runners.loadCallOrigin" });
  return r ? callOriginOf(r) : null;
}

/** What loadCallOrigin gives for a call. */
export type CallOrigin = { parentId: number | null; stdin: string | null };

/**
 * The query of loadCallOrigin for calls `ids`, for a statement that reads it beside its own; callOriginOf maps a row. The bundle,
 * which holds the whole stdin, is read only for a call queued with no base_stdin.
 */
export const callOriginsQuery = (db: Db, ids: CallIds) => queryDb(db).k.selectFrom("main.remote_calls")
  .select((eb) => ["id", "parent_id", "base_stdin", eb.case().when("base_stdin", "is", null).then(eb.ref("bundle")).end().as("bundle")]).where(callIdsWhere(db, ids) as never);

/** A row of callOriginsQuery as loadCallOrigin gives it: the prompt from the bundle when no base_stdin was kept. Pure. */
export function callOriginOf(r: { parent_id: unknown; base_stdin: string | null; bundle: string | null }): CallOrigin {
  let stdin = r.base_stdin;
  if (stdin === null) {
    try {
      const s = (JSON.parse(r.bundle ?? "") as { stdin?: unknown }).stdin;
      stdin = typeof s === "string" ? s : null;
    } catch {
      stdin = null;
    }
  }
  return { parentId: r.parent_id === null || r.parent_id === undefined ? null : Number(r.parent_id), stdin };
}

/** The reply and its call; `alone` because the reply is up to 4 MB. */
export async function loadCallReply(db: Db, id: number): Promise<{ promptId: string; items: { repo: string; number: number }[]; reply: string | null; state: string; runId: number | null } | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.remote_calls").select(["prompt_id", "items", "reply", "state", "run_id"]).where("id", "=", id), { alone: true, label: "runners.loadCallReply" });
  return r ? { promptId: r.prompt_id, items: items(r.items), reply: r.reply, state: r.state, runId: r.run_id } : null;
}

/** The usage (and with `reply`, the reply, up to 4 MB each, so the read runs alone) of calls by id. 1 statement. */
export async function loadCallUsage(db: Db, ids: number[], o: { reply?: boolean } = {}): Promise<Map<number, { usage: string | null; reply: string | null }>> {
  if (!ids.length) return new Map();
  const q = queryDb(db);
  const b = q.k.selectFrom("main.remote_calls").select(["id", "usage"]).where(inList(db, "id", ids, "bigint"));
  const rows = o.reply ? await q.all(b.select("reply"), { alone: true, label: "runners.loadCallUsage" }) : (await q.all(b)).map((r) => ({ ...r, reply: null }));
  return new Map(rows.map((r) => [Number(r.id), { usage: r.usage, reply: r.reply }]));
}

/**
 * The call row, liveness stamp, lost-lease and gone-caller reads: one poller per process reads every call it waits on in one wave of 5
 * statements, whatever their number. Reads only: the poller takes a done call's reply (`takeReplies`) before it hands it out.
 */
export async function loadCallPolls(db: Db, ids: number[], nowMs: number): Promise<Map<number, CallPoll>> {
  if (!ids.length) return new Map();
  const q = queryDb(db);
  const [rows, stamp, lost, gone, parentLive] = await db.together(async () => await Promise.all([
    // The reply only of a done call: it is up to 4 MB and every poll would carry it.
    q.all(q.k.selectFrom("main.remote_calls").select((eb) => ["id", "state", eb.case().when("state", "=", "done").then(eb.ref("reply")).end().as("reply"), "error", "progress", "run_id", "leased_at", "attempt", "consumed_at", "usage", "turns", "session_id", "stop",
      "parent_id", "queued_ms", "queued_since", "since", "prompt_id", "tier", "items", "repo", "repos", "room_seen_at", "refused_token"])
      .where(inList(db, "id", ids, "bigint"))),
    q.get(q.k.selectFrom("main.remote_liveness").select(["alive_at", "since"]).where("id", "=", 1)),
    q.all(q.k.selectFrom("main.remote_calls").select("id").where(inList(db, "id", ids, "bigint")).where((eb) => lostLeaseExpr(db, eb, nowMs))),
    q.all(q.k.selectFrom("main.remote_calls").select("id").where(inList(db, "id", ids, "bigint")).where((eb) => goneCallExpr(db, eb, nowMs))),
    // A queued follow-up: whether the helper that ran its parent holds a lease that heartbeats, or reported a ready status lately
    // (connected, between calls or catching up after a restart; a paused, held or failing runner does not claim); and whether
    // another lease of that helper runs in the path root (a macOS slot) its parent ran in, which only that slot's claims offer.
    q.all(q.k.selectFrom("main.remote_calls as c").innerJoin("main.remote_calls as p", "p.id", "c.parent_id").where(inList(db, "c.id", ids, "bigint")).where("c.state", "=", "queued")
      .select((eb) => ["c.id", eb.or([
        eb.exists(schemaEb(eb).selectFrom(indexedBy(db, "main.remote_calls", "remote_calls_leased", "l")).select(eb.lit(1).as("one")).where("l.state", "=", literal("leased")).where("l.heartbeat_at", ">=", nowMs - STICKY_LIVE_MS)
          .where("l.token_id", "=", ref<number>("p.token_id"))),
        eb.exists(schemaEb(eb).selectFrom("main.remote_helpers as h").select(eb.lit(1).as("one")).where("h.token_id", "=", ref<number>("p.token_id")).where("h.readiness", "=", "ready").where("h.reported_at", ">=", nowMs - STATUS_FRESH_MS)),
      ]).as("live"),
      eb.exists(schemaEb(eb).selectFrom(indexedBy(db, "main.remote_calls", "remote_calls_leased", "s")).select(eb.lit(1).as("one")).where("s.state", "=", literal("leased"))
        .where("s.token_id", "=", ref<number>("p.token_id")).where("s.root", "=", ref<string>("p.root"))).as("slot_busy")])),
  ]));
  const liveness = aliveOf(stamp, nowMs);
  const lostIds = new Set(lost.map((r) => Number(r.id))), goneIds = new Set(gone.map((r) => Number(r.id)));
  const parentIds = new Set(parentLive.filter((r) => !!Number(r.live)).map((r) => Number(r.id))), slotBusyIds = new Set(parentLive.filter((r) => !!Number(r.slot_busy)).map((r) => Number(r.id)));
  const out = new Map<number, CallPoll>();
  for (const id of ids) out.set(id, { call: null, liveness, lost: false, gone: false, parentLive: false, parentSlotBusy: false, queued: null });
  for (const r of rows) {
    const id = Number(r.id);
    const call: PollRow = { id, state: r.state as CallState, reply: r.reply, error: r.error, progress: r.progress, runId: r.run_id, leasedAt: r.leased_at, attempt: Number(r.attempt), consumedAt: r.consumed_at, usage: r.usage, turns: r.turns, sessionId: r.session_id, stop: r.stop };
    const queued: QueuedWait | null = r.state !== "queued" ? null : {
      parentId: r.parent_id === null ? null : Number(r.parent_id), queuedMs: Number(r.queued_ms), queuedSince: r.queued_since === null ? null : Number(r.queued_since), since: Number(r.since),
      promptId: r.prompt_id, tier: r.tier as Tier, repos: callRepos({ repos: r.repos, refs: items(r.items), repo: r.repo }), roomSeenAt: r.room_seen_at === null ? null : Number(r.room_seen_at), refusedToken: r.refused_token === null ? null : Number(r.refused_token),
    };
    out.set(id, { call, liveness, lost: lostIds.has(id), gone: goneIds.has(id), parentLive: parentIds.has(id), parentSlotBusy: slotBusyIds.has(id), queued });
  }
  return out;
}

/** Marks the done and failed calls that were read and clears their replies, so each is handed out once, a done one can no longer be adopted, and a failed one no longer wakes a park. 1 statement. */
export async function takeReplies(db: Db, ids: number[], nowMs: number): Promise<void> {
  if (!ids.length) return;
  await queryDb(db).run(takeRepliesQuery(db, ids, nowMs));
}

/** takeReplies's statement, for a write that sends it with its own (a compare-and-set on the calls' own rows). */
export const takeRepliesQuery = (db: Db, ids: readonly number[], nowMs: number) =>
  queryDb(db).k.updateTable("main.remote_calls").set({ reply: null, consumed_at: nowMs }).where(inList(db, "id", [...ids], "bigint")).where("state", "in", ["done", "failed"]).where("consumed_at", "is", null);

/** `GROUP BY job_id`: whether each job has queued calls (for a caller that polls) and when the last lease was taken. */
export async function loadRemoteQueueStates(db: Db, jobIds: number[], now: number): Promise<Map<number, { queued: boolean; lastLeaseAt: number | null }>> {
  if (!jobIds.length) return new Map();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.remote_calls").select((eb) => ["job_id",
    eb.fn.max<number>(eb.case().when(eb.and([eb("state", "=", "queued"), eb("seen_at", ">=", now - CALLER_STALE_MS)])).then(eb.lit(1)).else(eb.lit(0)).end()).as("queued"),
    eb.fn.max<number | null>("leased_at").as("last")]).where(inList(db, "job_id", jobIds, "bigint")).groupBy("job_id"));
  return new Map(rows.map((r) => [Number(r.job_id), { queued: Number(r.queued) === 1, lastLeaseAt: r.last === null ? null : Number(r.last) }]));
}

/** The agent run id of each call. */
export async function loadRunIdsOfCalls(db: Db, callIds: number[]): Promise<Map<number, number>> {
  if (!callIds.length) return new Map();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.remote_calls").select(["id", "run_id"]).where(inList(db, "id", callIds, "bigint")).where("run_id", "is not", null));
  return new Map(rows.map((r) => [Number(r.id), Number(r.run_id)]));
}

/** Run id to leasing token for leased calls and calls ended after `since`. */
export async function loadLeaseTokenByRun(db: Db, since: number): Promise<Map<number, number>> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.remote_calls").select(["run_id", "token_id"]).where("run_id", "is not", null).where("token_id", "is not", null)
    .where((eb) => eb.or([eb("state", "=", "leased"), eb.and([eb("state", "in", ["done", "failed"]), eb("ended_at", ">", since)])])));
  return new Map(rows.map((r) => [Number(r.run_id), Number(r.token_id)]));
}

/** Lease turnover per login: the count of its leases and the newest lease time, as a value that changes whenever one of its helpers takes or ends a call. */
export async function loadLeaseTurnover(db: Db, logins: string[]): Promise<Map<LowerLogin, string>> {
  if (!logins.length) return new Map();
  const q = queryDb(db);
  const wanted = logins.map((l) => l.toLowerCase());
  const rows = await q.all(q.k.selectFrom(indexedBy(db, "main.remote_calls", "remote_calls_leased", "c")).select((eb) => [eb.fn<string>("lower", ["c.user_login"]).as("login"), eb.fn.countAll<number>().as("n"), eb.fn.max<number | null>("c.leased_at").as("at")])
    .where("c.state", "=", literal("leased")).where(inList(db, "c.user_login", wanted, "citext")).groupBy((eb) => eb.fn("lower", ["c.user_login"])));
  const out = new Map(wanted.map((l) => [l, "0:"]));
  for (const r of rows) out.set(r.login, `${Number(r.n)}:${r.at ?? ""}`);
  return out;
}

/**
 * Every queued call: the follow-ups first, then the others, each oldest first (the pure `sortQueue` of feature code gives the claim order). Cached per `Db` for 2 s and keyed
 * by the (count, newest id) signature; every writer that changes the queue drops the cache. A miss is one wave of 2 statements after the signature, a hit one.
 */
export async function loadQueue(db: Db, now: number): Promise<QueueSnapshot> {
  return await loadQueueFor(db, now);
}

/** The items of every queued or leased call, and the job each belongs to (the stall guard's "a call works on it"). 1 statement. */
export async function loadLiveCallItems(db: Db): Promise<{ jobId: number | null; items: ItemRef[] }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.remote_calls").select(["job_id", "items"]).where("state", "in", ["queued", "leased"]));
  return rows.map((r) => ({ jobId: r.job_id === null ? null : Number(r.job_id), items: items(r.items) }));
}

/** Model calls queued and not leased, of the repos `repos` (not those of no repository), with the oldest one's queued time (ms). 1 statement. */
export async function countQueuedCalls(db: Db, repos: readonly string[]): Promise<{ n: number; oldestMs: number | null }> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.remote_calls").select((eb) => [eb.fn.countAll<number>().as("n"), eb.fn.min<number | null>("queued_since").as("oldest")])
    .where("state", "=", "queued").where(inList(db, "repo", repos.length ? [...repos] : [""])));
  return { n: Number(r?.n ?? 0), oldestMs: r?.oldest == null ? null : Number(r.oldest) };
}

/** Interactive-lane calls other than Discord's (src/remote/interactive-slots.ts) queued and not leased. 1 statement. */
export async function countQueuedInteractive(db: Db): Promise<number> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("remote_calls").select((eb) => eb.fn.countAll<number>().as("n")).where("state", "=", "queued").where((eb) => onInteractiveLane(eb, "lane", "prompt_id")).where("prompt_id", "not like", "discord.%"));
  return Number(r?.n ?? 0);
}

/** The version of the Task Runner that holds the live lease of an agent run, as it last reported it; null when unknown or not leased: 1 statement (the leased calls only). */
export async function loadRunHelperVersion(db: Db, runId: number): Promise<string | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.remote_calls as c").innerJoin("main.remote_helpers as h", "h.token_id", "c.token_id").select("h.helper_version")
    .where("c.state", "=", literal("leased")).where("c.run_id", "=", runId));
  return r?.helper_version ?? null;
}

/**
 * The tools the latest call of agent run `runId` allows its session, from the `claude` arguments it was sent with
 * (`--allowedTools`); null when the run has no call or its arguments name no tool list. 1 statement.
 */
export async function loadRunAllowedTools(db: Db, runId: number): Promise<string[] | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.remote_calls").select("bundle").where("run_id", "=", runId).orderBy("id", "desc").limit(1), { label: "runners.loadRunAllowedTools" });
  if (!r) return null;
  let args: unknown;
  try {
    args = (JSON.parse(r.bundle) as { hints?: { claude?: { args?: unknown } } }).hints?.claude?.args;
  } catch {
    return null;
  }
  if (!Array.isArray(args)) return null;
  const i = args.indexOf("--allowedTools");
  return i >= 0 && typeof args[i + 1] === "string" ? (args[i + 1] as string).split(",") : null;
}
