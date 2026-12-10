// Steer messages of running calls (`remote_steers`) (package runners-b): queued for one lease, handed to its Task Runner in
// the heartbeat replies until a heartbeat acknowledges them.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { ref } from "../../db/kx.ts";
import type { ItemRef } from "../../../web/src/api/types.ts";
import { STEER_PENDING_MAX } from "../../remote/protocol.ts";
import { callDomain, callRepos, callsWrite, lostLeaseExpr } from "./calls-shared.ts";

/** One steer message as a lease reads it. */
export type SteerRow = { seq: number; text: string; by: string };
/** Delivered: a heartbeat acknowledged it. Pending: its lease is still live. Not delivered: its lease ended before an acknowledgement. */
export type SteerState = "delivered" | "pending" | "not-delivered";
export type SteerRecord = SteerRow & { state: SteerState; createdAt: number; deliveredAt: number | null };

/**
 * Queues a message for the call's live lease, with the next seq of the call, in one transaction under the call's domain. Not
 * queued: `{ state }` when the call is not leased (its state, or null for no such call), `full` when STEER_PENDING_MAX messages of the lease wait for an acknowledgement, `lost` when its lease is already lost (the
 * runner went silent, and the next heartbeat gets 410; the expiry has not run yet), `unsteerable` when its lease cannot be steered.
 */
export async function insertSteer(db: Db, s: { callId: number; text: string; by: string; now: number }): Promise<{ seq: number } | { state: string | null } | "lost" | "full" | "unsteerable"> {
  const q = queryDb(db);
  return await callsWrite(db, [callDomain(s.callId)], async () => {
    const c = await q.get(q.k.selectFrom("main.remote_calls").select(["state", "steer", "lease_secret_hash", (eb) => eb.case().when(lostLeaseExpr(db, eb, s.now)).then(1).else(0).end().as("lost")]).where("id", "=", s.callId));
    if (!c) return { state: null };
    if (c.state !== "leased" || c.lease_secret_hash === null) return { state: c.state };
    if (Number(c.lost) === 1) return "lost";
    if (Number(c.steer) !== 1) return "unsteerable";
    const waiting = await q.get(q.k.selectFrom("main.remote_steers").select((eb) => eb.fn.countAll<number>().as("n")).where("call_id", "=", s.callId).where("lease_secret_hash", "=", c.lease_secret_hash).where("delivered_at", "is", null));
    if (Number(waiting?.n ?? 0) >= STEER_PENDING_MAX) return "full";
    const last = await q.get(q.k.selectFrom("main.remote_steers").select((eb) => eb.fn.max<number | null>("seq").as("seq")).where("call_id", "=", s.callId));
    const seq = Number(last?.seq ?? 0) + 1;
    await q.run(q.k.insertInto("main.remote_steers").values({ call_id: s.callId, seq, lease_secret_hash: c.lease_secret_hash, text: s.text, sent_by: s.by, created_at: s.now, delivered_at: null }));
    return { seq };
  });
}

/** What a sender's permission check reads of a call: its state, prompt, items and the repos it names (callRepos); null for no such call. */
export async function loadSteerTarget(db: Db, callId: number): Promise<{ state: string; promptId: string; items: ItemRef[]; repos: string[] } | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.remote_calls").select(["state", "prompt_id", "items", "repo", "repos"]).where("id", "=", callId));
  if (!r) return null;
  const items = JSON.parse(r.items) as ItemRef[];
  return { state: r.state, promptId: r.prompt_id, items, repos: callRepos({ repos: r.repos, refs: items, repo: r.repo }) };
}

/** The messages of the lease `hash` not yet acknowledged, oldest first, at most STEER_PENDING_MAX (insertSteer queues no more than that). */
export async function loadPendingSteers(db: Db, callId: number, hash: string): Promise<SteerRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.remote_steers").select(["seq", "text", "sent_by"]).where("call_id", "=", callId).where("lease_secret_hash", "=", hash).where("delivered_at", "is", null).orderBy("seq").limit(STEER_PENDING_MAX));
  return rows.map((r) => ({ seq: Number(r.seq), text: r.text, by: r.sent_by }));
}

/** Marks the messages of the lease `hash` up to `ack` delivered; the number marked. */
export async function ackSteers(db: Db, callId: number, hash: string, ack: number, now: number): Promise<number> {
  const q = queryDb(db);
  const r = await q.run(q.k.updateTable("main.remote_steers").set({ delivered_at: now }).where("call_id", "=", callId).where("lease_secret_hash", "=", hash).where("seq", "<=", ack).where("delivered_at", "is", null));
  return Number(r.changes);
}

/** Every message of the call, oldest first, with its state: pending only while the lease it was sent to is the call's live lease. */
export async function loadSteers(db: Db, callId: number): Promise<SteerRecord[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.remote_steers as s").leftJoin("main.remote_calls as c", "c.id", "s.call_id")
    .select(["s.seq", "s.text", "s.sent_by", "s.created_at", "s.delivered_at", "s.lease_secret_hash", "c.state", "c.lease_secret_hash as live_hash"]).where("s.call_id", "=", callId).orderBy("s.seq"));
  return rows.map((r) => ({
    seq: Number(r.seq), text: r.text, by: r.sent_by, createdAt: Number(r.created_at), deliveredAt: r.delivered_at === null ? null : Number(r.delivered_at),
    state: r.delivered_at !== null ? "delivered" : r.state === "leased" && r.live_hash === r.lease_secret_hash ? "pending" : "not-delivered",
  }));
}

/** Deletes the messages of calls that are gone (pruneRemote deletes old calls first). */
export async function pruneSteers(db: Db): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.deleteFrom("main.remote_steers").where((eb) => eb.not(eb.exists(q.k.selectFrom("main.remote_calls as c").select(eb.lit(1).as("one")).where("c.id", "=", ref<number>("remote_steers.call_id"))))));
}
