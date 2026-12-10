// What the idle-while-waiting check (src/sched/idle.ts) reads beside the dispatchers' own readings: whether build tasks wait, the
// requests that wait at a workspace claim and in the effect outbox, and the live workspaces with their bound call. One wave of 4
// statements. Below them, the queues the wait line (src/sched/wait-read.ts) places a waiting item in.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";

export * from "./estimates.ts";
export * from "./scores.ts";

/** An item waiting on `pod` (src/item/contract.ts WaitRefs): `ref` workspace:<repo> or build:<repo>, `detail` the wait's JSON. */
export type IdlePodWait = { ref: string; since: string; detail: string | null };
/** A pending effect whose last try GitHub's write budget held back (src/effects/paced.ts): its result JSON names the budget. */
export type IdlePacedEffect = { id: number; createdAt: string; nextAt: string; result: string | null };
/** A workspace that holds or wants a slot, with the state of the remote call bound to it (null: none). */
export type IdleWorkspace = { id: number; envId: string; state: string; stateAt: string; lastCallAt: string | null; unprepared: boolean; callState: string | null; owner: string | null };

export type IdleRows = {
  /** Build tasks queued since before the cutoff: how many. */
  build: { n: number };
  podWaits: IdlePodWait[];
  paced: IdlePacedEffect[];
  workspaces: IdleWorkspace[];
};

/** `waitedBefore`: requests count from this time back (ISO). */
export async function loadIdleRows(db: Db, o: { waitedBefore: string }): Promise<IdleRows> {
  const q = queryDb(db);
  const [count, podWaits, paced, workspaces] = await db.together(() => Promise.all([
    q.get(q.k.selectFrom("build_tasks").select((eb) => eb.fn.countAll<number>().as("n")).where("state", "=", "queued").where("queued_at", "<=", o.waitedBefore)),
    q.all(q.k.selectFrom("item_state").select(["wait_ref", "wait_since", "wait_detail"])
      .where("state", "=", "waiting").where("wait_kind", "=", "pod").where("wait_since", "<=", o.waitedBefore)),
    q.all(q.k.selectFrom("effects").select(["id", "created_at", "next_at", "result"]).where("state", "=", "pending").where("result", "like", "%\"paced\"%")),
    q.all(q.k.selectFrom("main.workspaces as w").leftJoin("main.remote_calls as c", "c.id", "w.remote_call_id")
      .select((eb) => ["w.id", "w.env_id", "w.state", "w.state_at", "w.last_call_at", "w.owner", eb.case().when("w.prepared", "is", null).then(1).else(0).end().as("unprepared"), "c.state as call_state"])
      .where("w.state", "in", ["requested", "starting", "seeding", "ready"])),
  ]));
  return {
    build: { n: Number(count?.n ?? 0) },
    podWaits: podWaits.map((r) => ({ ref: r.wait_ref as string, since: r.wait_since as string, detail: r.wait_detail })),
    paced: paced.map((r) => ({ id: Number(r.id), createdAt: r.created_at, nextAt: r.next_at, result: r.result })),
    workspaces: workspaces.map((r) => ({
      id: Number(r.id), envId: r.env_id, state: r.state, stateAt: r.state_at, lastCallAt: r.last_call_at, unprepared: Number(r.unprepared) === 1, callState: r.call_state ?? null, owner: r.owner ?? null,
    })),
  };
}

// ---- what the wait line reads (src/sched/wait-read.ts) ----------------------------------------------------------------------

/** A queued build task as the claim orders it (src/build/choose.ts byClaimOrder): src/sched/wait-read.ts gives the claim's own candidates. */
export type WaitBuildTask = { id: number; repo: string; number: number | null; priority: number; queuedAt: string };
/** An item waiting for a slot of the workspace pool at its claim (a `pod` wait on workspace:<repo> with no workspace and no unhealthy pool). */
export type WaitClaim = { repo: string; number: number; since: string };
/** A pending effect a limit held back, with the limit its last try named (src/effects/paced.ts). */
export type WaitPaced = { id: number; repo: string; number: number; nextAt: string; createdAt: string; ref: string | null };

export type WaitRows = { claims: WaitClaim[]; paced: WaitPaced[] };

/** Only the parts asked for are read: one wave of at most 2 statements. */
export async function loadWaitRows(db: Db, o: { claims: boolean; paced: boolean }): Promise<WaitRows> {
  const q = queryDb(db);
  const [claims, paced] = await db.together(() => Promise.all([
    o.claims ? q.all(q.k.selectFrom("item_state").select(["repo", "number", "wait_since", "wait_detail"])
      .where("state", "=", "waiting").where("wait_kind", "=", "pod").where("wait_ref", "like", "workspace:%")) : Promise.resolve([]),
    o.paced ? q.all(q.k.selectFrom("effects").select(["id", "repo", "number", "next_at", "created_at", "result"]).where("state", "=", "pending").where("result", "like", "%\"paced\"%")) : Promise.resolve([]),
  ]));
  return {
    claims: claims.flatMap((r) => (slotClaim(r.wait_detail) ? [{ repo: r.repo, number: Number(r.number), since: String(r.wait_since ?? "") }] : [])),
    paced: paced.map((r) => ({ id: Number(r.id), repo: r.repo, number: Number(r.number), nextAt: r.next_at, createdAt: r.created_at, ref: pacedRef(r.result) })),
  };
}

/** A pod wait's detail that waits for a slot: no workspace of its own and no unhealthy pool named (data/item workspaceSlotWaiters). */
function slotClaim(detail: string | null): boolean {
  try {
    const d = JSON.parse(detail ?? "{}") as { workspaceId?: unknown; unhealthy?: unknown };
    return d.workspaceId == null && d.unhealthy == null;
  } catch { return false; }
}

/** The limit a paced effect's result names (PacedResult), or null. */
function pacedRef(result: string | null): string | null {
  try {
    const ref = (JSON.parse(result ?? "null") as { paced?: { ref?: unknown } } | null)?.paced?.ref;
    return typeof ref === "string" ? ref : null;
  } catch { return null; }
}
