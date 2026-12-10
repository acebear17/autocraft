// The queue read behind `loadQueue` and the claim (not exported by index.ts).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { indexedBy, inList, literal } from "../../db/kx.ts";
import type { ItemRef } from "../../../web/src/api/types.ts";
import { loadRunningCounts } from "../inference/index.ts";
import { cachedQueue, callRepos, keepParsed, laneOf, parsedOf, queueSignature, storeQueue, type Parsed } from "./calls-shared.ts";
import type { QueuedCall, QueueSnapshot, Tier } from "./types.ts";

/** The count and newest id of the queued calls: the cache's signature. */
export async function loadQueueSignature(db: Db): Promise<string> {
  const q = queryDb(db);
  const r = (await q.get(q.k.selectFrom("main.remote_calls").select((eb) => [eb.fn.countAll<number>().as("n"), eb.fn.max<number | null>("id").as("m")]).where("state", "=", literal("queued"))))!;
  return queueSignature(Number(r.n), r.m === null ? null : Number(r.m));
}

/**
 * The queue for a signature already read (`signature`; read here, when a cached queue waits for it, if not given): the cached one
 * on a hit, else one wave of 2 statements.
 */
export async function loadQueueFor(db: Db, now: number, signature?: string): Promise<QueueSnapshot> {
  const hit = cachedQueue(db, now);
  if (hit && hit.signature === (signature ?? await loadQueueSignature(db))) return hit;
  const q = queryDb(db);
  const known = parsedOf(db), seenIds = [...known.keys()];
  // Every column comes from one statement: a wave past the fuse limit is several statements, and a call queued between two would be in one only.
  const [queued, running] = await db.together(async () => await Promise.all([
    q.all(q.k.selectFrom(indexedBy(db, "main.remote_calls", "remote_calls_waiting", "c")).select(["id", "class as cls", "level", "step", "repo", "since", "seen_at", "prompt_id", "prompt_version", "tier", "parent_id", "sticky_login",
      "released_by", "released_token", "released_at", "release_wait_ms", "picked_by", "picked_at", "pick_until", "asked_model", "queued_ms", "queued_since", "error", "job_id", "for_login", "bound_slot", "fallback_login", "lane", "timeout_ms", "refused_token", "item_session", "restricted"])
      // The texts that never change, only for calls not parsed before.
      .select((eb) => [eb.case().when(inList(db, "id", seenIds, "bigint", true)).then(eb.ref("items")).end().as("items"), eb.case().when(inList(db, "id", seenIds, "bigint", true)).then(eb.ref("repos")).end().as("repos"),
        // A workspace session's call: it names its workspace (a read-only sibling too), or the workspace bound to it in the transaction
        // that queued it names the call (src/build/workspace-call.ts).
        eb.case().when(inList(db, "id", seenIds, "bigint", true)).then(eb.case().when(eb.or([eb("c.workspace_id", "is not", null), eb.exists(eb.selectFrom("main.workspaces as w").select(eb.lit(1).as("one")).whereRef("w.remote_call_id", "=", "c.id"))])).then(1).else(0).end()).end().as("workspace")])
      .where("state", "=", literal("queued"))),
    loadRunningCounts(db, now),
  ]));
  const seen = new Map<number, Parsed>();
  const calls = queued.map((r): QueuedCall => {
    const id = Number(r.id);
    let p = known.get(id);
    if (!p) {
      const refs = JSON.parse(r.items!) as ItemRef[];
      p = { refs, repos: callRepos({ repos: r.repos, refs, repo: r.repo }), workspace: Number(r.workspace) === 1 };
    }
    seen.set(id, p);
    return {
      id, promptId: r.prompt_id, promptVersion: r.prompt_version, tier: r.tier as Tier, step: r.step, parentId: r.parent_id, stickyLogin: r.sticky_login, seenAt: Number(r.seen_at),
      timeoutMs: Number(r.timeout_ms), refs: p.refs, repos: p.repos, releasedBy: r.released_by?.toLowerCase() ?? null, releasedToken: r.released_token == null ? null : Number(r.released_token), releasedAt: r.released_at, releaseWaitMs: r.release_wait_ms == null ? null : Number(r.release_wait_ms),
      forLogin: r.for_login?.toLowerCase() ?? null, boundSlot: Number(r.bound_slot) === 1, fallbackLogin: r.fallback_login?.toLowerCase() ?? null, lane: laneOf(r), refusedToken: r.refused_token == null ? null : Number(r.refused_token), pickedBy: r.picked_by?.toLowerCase() ?? null, pickedAt: r.picked_at, pickUntil: r.pick_until,
      askedModel: r.asked_model, queuedMs: Number(r.queued_ms), queuedSince: r.queued_since, error: r.error, level: Number(r.level), jobId: r.job_id, since: Number(r.since),
      cls: Number(r.cls), repo: r.repo, workspace: p.workspace, itemSession: Number(r.item_session) === 1, ...(Number(r.restricted) === 1 && { restricted: true as const }),
    };
  });
  keepParsed(db, seen);
  const withFollowUps = [...calls.filter((c) => c.parentId !== null).sort((a, b) => a.since - b.since || a.id - b.id), ...calls.filter((c) => c.parentId === null).sort((a, b) => a.since - b.since || a.id - b.id)];
  const snapshot: QueueSnapshot = { signature: queueSignature(calls.length, calls.reduce<number | null>((m, c) => (m === null || c.id > m ? c.id : m), null)), calls: withFollowUps, running };
  storeQueue(db, snapshot, now);
  return snapshot;
}
