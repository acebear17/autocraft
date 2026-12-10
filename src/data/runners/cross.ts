// reads: item.item_state, mirror.items, access.mcp_tokens, access.access
// The conditions that must hold at the instant of the lease, under the login's lock, so they cannot be loaded beforehand.
import type { Expression, SqlBool } from "kysely";
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically } from "../../db/rows.ts";
import { ciEq, indexedBy, literal, ref, schemaEb, type Eb, type Ex } from "../../db/kx.ts";
import { setRunProgress } from "../inference/index.ts";
import { notifyWakes, wakeKey } from "../jobs/index.ts";
import { NOT_STARTED_STATES } from "../control/index.ts";
import type { ItemRef } from "../../../web/src/api/types.ts";
import { DEFAULT_MAX_CALLS, callRepos, onInteractiveLane, TAKEABLE_BOUND_PROMPTS, MAX_CALLS_MAX, STATUS_FRESH_MS, lostLeaseExpr, sha256hex } from "./calls-shared.ts";
import type { LiveLease, Tier } from "./types.ts";
import { expireLeases } from "./calls-expiry.ts";
import { maxCallsOf } from "./helpers.ts";
import { unlease } from "./calls-unlease.ts";

/**
 * The started-work condition inside the lease update: the call names `login` as its fallback (`fallbackRef`, NewCall.fallbackLogin), or it
 * names at least one item (`remote_call_items`) and every one holds started work (an item core row with a goal, not parked, merged or
 * closed) started or approved by `login`, or is the implementation PR of an issue that does.
 */
export function startedWorkAllows(db: Db, eb: Eb, login: string, callIdRef: string, fallbackRef: string): Expression<SqlBool> {
  const w = schemaEb(eb) as any;
  const one = w.lit(1).as("one");
  const owns = (e: any, item: string) => e.exists(schemaEb(e).selectFrom("main.item_state as os").select(one)
    .where("os.repo", "=", ref<string>(`${item}.repo`)).where("os.goal", "is not", null).where("os.state", "not in", [...NOT_STARTED_STATES])
    .where((x: any) => x.or([ciEq(db, "os.started_by", x.val(login)), ciEq(db, "os.approved_by", x.val(login))]))
    .where((x: any) => x.or([x("os.number", "=", ref<number>(`${item}.number`)), x.and([x("os.kind", "=", "issue"), x("os.pr_number", "=", ref<number>(`${item}.number`))])])));
  const items = () => schemaEb(w).selectFrom("main.remote_call_items as ci").select(one).where("ci.call_id", "=", ref<number>(callIdRef));
  return w.or([ciEq(db, fallbackRef, w.val(login)), w.and([w.exists(items()), w.not(w.exists(items().where((e: any) => e.not(owns(e, "ci")))))])]);
}

/**
 * A call bound to another person (`for_login`) for an item's work (TAKEABLE_BOUND_PROMPTS) that `login` may lease: a follow-up on the
 * session `login`'s Task Runner holds (`sticky_login`).
 */
export function boundTakeAllows(db: Db, eb: Eb, login: string): Expression<SqlBool> {
  const w = schemaEb(eb) as any;
  return w.and([
    w("remote_calls.for_login", "is not", null),
    w.or(TAKEABLE_BOUND_PROMPTS.map((p) => w("remote_calls.prompt_id", "like", `${p}%`))),
    w("remote_calls.parent_id", "is not", null),
    ciEq(db, "remote_calls.sticky_login", w.val(login)),
  ]);
}

/**
 * The call's items all left the pipeline: it names at least one, and every one is merged or closed in the mirror. Calls a person waits for
 * or that are bound to one (the interactive lane, every core task's call, which includes the post-merge review of a merged PR)
 * never count. The lease never takes such a call; sync withdraws it (withdrawClosedItemCalls).
 */
export function itemsGoneExpr(eb: Eb, callIdRef: string, cols: { lane: string; promptId: string; forLogin: string }): Expression<SqlBool> {
  const w = schemaEb(eb) as any;
  const one = w.lit(1).as("one");
  const items = () => schemaEb(w).selectFrom("main.remote_call_items as gi").where("gi.call_id", "=", ref<number>(callIdRef));
  const closed = (x: any) => x.exists(schemaEb(x).selectFrom("main.items as gm").select(one).where("gm.repo", "=", ref<string>("gi.repo")).where("gm.number", "=", ref<number>("gi.number")).where("gm.state", "in", ["MERGED", "CLOSED"]));
  return w.and([
    w(cols.forLogin, "is", null),
    w.not(onInteractiveLane(w, cols.lane, cols.promptId)),
    w.exists(items().select(one)),
    w.not(w.exists(items().select(one).where((x: any) => x.not(closed(x))))),
  ]);
}

/**
 * The Task Runner credential is live (a runner token not expired) and its login may run tasks (maintainer or operator), or it is a
 * restricted Task Runner's (src/remote/restricted.ts), which holds only the leases its own claim checked.
 */
export function credentialLive(eb: Eb, tokenIdRef: string, nowIso: string): Expression<SqlBool> {
  const w = schemaEb(eb) as any;
  return w.exists(schemaEb(w).selectFrom("main.mcp_tokens as lt").leftJoin("main.access as la", "la.login", "lt.login").select(w.lit(1).as("one"))
    .where("lt.id", "=", ref<number>(tokenIdRef)).where("lt.kind", "=", "runner").where("lt.expires_at", ">", nowIso)
    .where((x: any) => x.or([x("lt.restricted", "=", 1), x("la.role", "in", ["maintainer", "operator"])])));
}

/** The role of a live Task Runner credential's user and whether its helper marked itself idle; null when the credential is gone or expired. */
export async function loadRunnerRole(db: Db, tokenId: number, now: number): Promise<{ role: string; idleClaimAt: number | null; maxCalls: number } | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.mcp_tokens as t").innerJoin("main.access as a", "a.login", "t.login").leftJoin("main.remote_helpers as h", "h.token_id", "t.id")
    .select(["a.role", "h.idle_claim_at", "h.max_calls"]).where("t.id", "=", tokenId).where("t.kind", "=", "runner").where("t.expires_at", ">", new Date(now).toISOString()));
  return r ? { role: r.role, idleClaimAt: r.idle_claim_at, maxCalls: maxCallsOf(r.max_calls) } : null;
}

const LEASE_COLS = ["c.id", "c.job_id", "c.run_id", "c.user_login", "c.prompt_id", "c.items", "c.repo", "c.repos", "c.root", "c.lease_secret_hash", "c.token_id", "c.tier", "c.model", "c.asked_model", "c.step", "c.attempt", "c.max_attempts", "c.leased_at", "c.parent_id", "c.for_login", "c.refusals", "c.setup_retries", "c.lease_timeout_ms", "c.started_at", "c.timeout_ms"] as const;

type Found = { lease: LiveLease; bundle: string | null; harness: string | null; harnessVersion: string | null; referenceRepo: string | null; steer: boolean };

/**
 * The lease of `secret` with its credential check and lost flag, in one statement; the slow paths (lost lease, credential gone) run here and
 * answer null. `bundle` reads what the harness runs too (up to megabytes, so the lease checks leave it out).
 */
async function findLease(db: Db, secret: string, now: number, o: { bundle?: boolean } = {}): Promise<Found | null> {
  const q = queryDb(db);
  const hash = sha256hex(secret);
  const r = await q.get(q.k.selectFrom("main.remote_calls as c")
    .leftJoin("main.mcp_tokens as t", (j) => j.onRef("t.id", "=", "c.token_id").on("t.kind", "=", "runner").on("t.expires_at", ">", new Date(now).toISOString()))
    .leftJoin("main.access as a", (j) => j.onRef("a.login", "=", "t.login").on("a.role", "in", ["maintainer", "operator"]))
    .select([...LEASE_COLS, "a.login as ok", "t.restricted as restricted_token", (eb) => eb.case().when(lostLeaseExpr(db, eb, now, "c")).then(1).else(0).end().as("lost"),
      (eb) => eb.case().when(eb.or([eb("c.workspace_id", "is not", null), eb.exists(eb.selectFrom("main.workspaces as w").select(eb.lit(1).as("one")).whereRef("w.remote_call_id", "=", "c.id"))])).then(1).else(0).end().as("workspace")])
    .$if(!!o.bundle, (b) => b.select(["c.bundle", "c.harness", "c.harness_version", "c.reference_repo", "c.steer"]))
    .where("c.lease_secret_hash", "=", hash).where("c.state", "=", "leased"));
  if (!r) return null;
  if (Number(r.lost) === 1) {
    await expireLeases(db, { now, ids: [Number(r.id)] });
    return null;
  }
  // A restricted Task Runner's credential holds its lease while it lives (its login has no role to read).
  if (r.ok === null && Number(r.restricted_token ?? 0) !== 1) {
    await unlease(db, { id: Number(r.id), runId: r.run_id, hash }, "returned to the queue: the Task Runner that claimed it was removed or may no longer run tasks", now);
    return null;
  }
  // A claim always records its login; a leased row without one has no one to act for.
  if (r.user_login === null) return null;
  const items = JSON.parse(r.items) as ItemRef[];
  const lease: LiveLease = {
    id: Number(r.id), jobId: r.job_id, runId: r.run_id, login: r.user_login, promptId: r.prompt_id, items, repo: r.repo, repos: callRepos({ repos: r.repos, refs: items, repo: r.repo }), root: r.root,
    secretHash: hash, tokenId: r.token_id === null ? null : Number(r.token_id), tier: r.tier as Tier, model: r.model, askedModel: r.asked_model, step: r.step,
    attempt: Number(r.attempt), maxAttempts: Number(r.max_attempts), leasedAt: r.leased_at === null ? null : Number(r.leased_at), parentId: r.parent_id, forLogin: r.for_login, refusals: Number(r.refusals), setupRetries: Number(r.setup_retries),
    leaseTimeoutMs: r.lease_timeout_ms === null ? null : Number(r.lease_timeout_ms), startedAt: r.started_at === null ? null : Number(r.started_at),
    timeoutMs: Number(r.timeout_ms),
    workspace: Number(r.workspace) === 1,
  };
  return { lease, bundle: r.bundle ?? null, harness: r.harness ?? null, harnessVersion: r.harness_version ?? null, referenceRepo: r.reference_repo ?? null, steer: Number(r.steer ?? 0) === 1 };
}

/**
 * Whether the lease with `secret` is call `callId`'s and live as loadLiveLease finds it without a write of its own (not lost, its
 * credential still a runner's of a maintainer or a restricted one, its login recorded), for a statement that reads it beside its
 * own. False also where loadLiveLease would end the lease first, so a caller that reads false asks loadLiveLease.
 */
export function leaseHeldExpr(db: Db, eb: Eb, secret: string, callId: number, now: number): Expression<SqlBool> {
  const w = schemaEb(eb) as any;
  if (!validSecret(secret)) return w.lit(false);
  return w.exists(w.selectFrom("main.remote_calls as hc")
    .leftJoin("main.mcp_tokens as ht", (j: any) => j.onRef("ht.id", "=", "hc.token_id").on("ht.kind", "=", "runner").on("ht.expires_at", ">", new Date(now).toISOString()))
    .leftJoin("main.access as ha", (j: any) => j.onRef("ha.login", "=", "ht.login").on("ha.role", "in", ["maintainer", "operator"]))
    .select(w.lit(1).as("one"))
    .where("hc.lease_secret_hash", "=", sha256hex(secret)).where("hc.state", "=", "leased").where("hc.id", "=", callId).where("hc.user_login", "is not", null)
    .where((x: any) => x.not(lostLeaseExpr(db, x, now, "hc")))
    .where((x: any) => x.or([x("ha.login", "is not", null), x(x.fn.coalesce("ht.restricted", x.lit(0)), "=", 1)])));
}

const validSecret = (secret: string | undefined): secret is string => !!secret && secret.length <= 200 && secret.startsWith("aclease_");

/** The call by lease secret joined to the runner credential (`mcp_tokens`, `access`), with a `lost` flag. 1 statement; the slow path runs `expireLeases` or `unlease`. */
export async function loadLiveLease(db: Db, secret: string, now: number): Promise<LiveLease | null> {
  return validSecret(secret) ? (await findLease(db, secret, now))?.lease ?? null : null;
}

/** The live lease with its bundle, harness, reference repo and whether it can be steered, in one statement. */
export async function loadLeaseBundle(db: Db, secret: string, now: number): Promise<{ lease: LiveLease; bundle: string; harness: string | null; harnessVersion: string | null; referenceRepo: string | null; steer: boolean } | null> {
  const f = validSecret(secret) ? await findLease(db, secret, now, { bundle: true }) : null;
  return f ? { lease: f.lease, bundle: f.bundle!, harness: f.harness, harnessVersion: f.harnessVersion, referenceRepo: f.referenceRepo, steer: f.steer } : null;
}

/**
 * Fast path of a heartbeat: one compare-and-set update guarded by the lease, the lost test and a valid credential. It
 * takes only row locks: it writes the leased call's own heartbeat, progress and start time, and its guard reads rows whose
 * change it races with anyway (a lease that ends a moment later is found by the next heartbeat). It returns whether the lease can be
 * steered and its secret hash, which its steer messages are queued under.
 */
export async function heartbeatLease(db: Db, secret: string, h: { progress: string | null; phase: string | null }, now: number): Promise<{ id: number; runId: number | null; steer: boolean; hash: string } | null> {
  if (!validSecret(secret)) return null;
  const q = queryDb(db);
  const hash = sha256hex(secret);
  // The line the call showed before, to wake its waiter only for a new one (a heartbeat repeats its last line).
  const before = h.progress === null ? null : await q.get(q.k.selectFrom("main.remote_calls").select("progress").where("lease_secret_hash", "=", hash).where("state", "=", "leased"));
  const r = await atomically(db, 1, () => q.get(q.k.updateTable("main.remote_calls").set((eb) => ({
    heartbeat_at: now, ...(h.progress !== null && { progress: h.progress }),
    ...(h.phase === "running" && { started_at: eb.case().when("started_at", "is", null).then(now).else(eb.ref("started_at")).end() }),
  })).where("lease_secret_hash", "=", hash).where("state", "=", "leased")
    .where((eb) => eb.not(lostLeaseExpr(db, eb, now))).where((eb) => credentialLive(eb, "remote_calls.token_id", new Date(now).toISOString()))
    .returning(["id", "run_id", "steer"])));
  if (!r) {
    // No row: the lease is lost, ended or its credential gone; the slow path ends it as needed and the route answers 410.
    await findLease(db, secret, now);
    return null;
  }
  if (h.progress !== null && r.run_id !== null) await setRunProgress(db, [{ id: r.run_id, line: h.progress }]);
  // A waiting caller reads a call's progress when it reads the call, which on its wakes is at a wake or its fallback: a new line sends
  // its wake. Only the notification: a job parked on the call stays parked (wakeJobs would queue it).
  if (h.progress !== null && h.progress !== before?.progress) await notifyWakes(db, [wakeKey.call(Number(r.id))]);
  return { id: Number(r.id), runId: r.run_id, steer: Number(r.steer) === 1, hash };
}

/** Deletes the last status of tokens that no longer exist (the backstop of `removeHelpers`). */
export async function deleteOrphanHelpers(db: Db): Promise<number> {
  const q = queryDb(db);
  const r = await q.run(q.k.deleteFrom("main.remote_helpers").where((eb) => eb.not(eb.exists(q.k.selectFrom("main.mcp_tokens as t").select(eb.lit(1).as("one")).where("t.id", "=", ref<number>("remote_helpers.token_id"))))));
  return Number(r.changes);
}

/** The leases the runner credential `tokenExpr` holds outside the own lane, as a scalar subquery (the count its Max calls at once limits). */
export function leasedCountExpr(db: Db, eb: Eb, tokenExpr: Ex): Expression<number> {
  const w = schemaEb(eb) as any;
  return w.selectFrom(indexedBy(db, "main.remote_calls", "remote_calls_leased", "pl")).select((e: any) => e.fn.coalesce(e.fn.sum(e.case().when("pl.own_lane", "=", 1).then(0).else(1).end()), e.lit(0)).as("n"))
    .where("pl.state", "=", literal("leased")).where("pl.token_id", "=", tokenExpr);
}

/** A runner's Max calls at once from its `remote_helpers` row (`h`): the stored value, else DEFAULT_MAX_CALLS. */
export function maxCallsExpr(eb: Eb, h: string): Expression<number> {
  const w = eb as any;
  const v = w.ref(`${h}.max_calls`);
  return w.case().when(w.between(v, 1, MAX_CALLS_MAX)).then(v).else(w.lit(DEFAULT_MAX_CALLS)).end();
}

/**
 * On a `remote_calls` row that has a pick: the pick no longer counts at `now`, as its time is up or its picker cannot take it now: no fresh Task Runner
 * credential that is not cooling off and is below its Max calls at once.
 */
export function pickLapsedExpr(db: Db, eb: Eb, now: number): Expression<SqlBool> {
  const w = schemaEb(eb) as any;
  const one = w.lit(1).as("one");
  const login = ref<string>("remote_calls.picked_by");
  const picker = w.exists(schemaEb(w).selectFrom("main.remote_helpers as ph").innerJoin("main.mcp_tokens as pt", "pt.id", "ph.token_id").select(one)
    .where("ph.login", "=", login).where("pt.kind", "=", "runner").where("pt.expires_at", ">", new Date(now).toISOString()).where("ph.reported_at", ">=", now - STATUS_FRESH_MS)
    .where((e: any) => e.not(e.exists(schemaEb(e).selectFrom("main.remote_runner_cooloffs as pc").select(one).where("pc.token_id", "=", e.ref("ph.token_id")).where("pc.until", ">", now))))
    .where((e: any) => e(leasedCountExpr(db, e, e.ref("ph.token_id")), "<", maxCallsExpr(e, "ph"))));
  return w.or([w("pick_until", "<", now), w.not(picker)]);
}
