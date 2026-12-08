// Whether a ready workspace runs, or is about to run, something: the one rule the workspace launcher (which parks an idle
// ready workspace when another waits for its slot) and the item core's slot count (src/item/facts.ts workspacePool) share.
import type { Db } from "../db/index.ts";
import { loadWorkspacePass } from "../data/build/index.ts";
import type { WorkspacePass } from "../data/build/index.ts";
import { liveSessions, liveTasksMany } from "../data/task/index.ts";
import type { ItemKey } from "../item/contract.ts";
import type { ItemSession, Task, TaskRun } from "../task/contract.ts";
import { promisedSlots, unplacedRuns } from "./slot-promises.ts";
import { SESSION_LIMITS } from "./workspace-tools.ts";
import { itemSessionOf, RESUME_TRIES, type WorkspaceRow } from "./workspaces.ts";

/**
 * Grace past a background command's own limit, or past the session's shell limit for a command whose build pod is made later,
 * before the launcher stops counting it as running (the helper's kill -k 5).
 */
const BACKGROUND_GRACE_MS = 30_000;
/**
 * A ready workspace that got ready or had a call less than this long ago holds its slot: a session between two calls (an agent
 * reading a result, a run between its seed and its first call) is not parked under it.
 */
export const YIELD_IDLE_MS = 3 * 60_000;

/** Whether a call (of `tool`, when given) is running in the workspace within its time limit (plus CALL_GRACE_MS); a row past it no longer holds the pod. */
export function callRunning(pass: WorkspacePass, id: number, now: number, tool?: string): boolean {
  const at = new Date(now).toISOString();
  return !!pass.calls.get(id)?.running.some((r) => r.deadlineAt > at && (!tool || r.tool === tool));
}

/** The state of the remote call bound to the workspace while it is queued or leased (its session may still make tool calls), else null. */
export function boundCall(pass: WorkspacePass, w: Pick<WorkspaceRow, "id">): "queued" | "leased" | null {
  return pass.bound.get(w.id) ?? null;
}

/** The state of the call a parked workspace resumes for (`bound`, boundCall), while it has resumes left, or null. */
export const resumesFor = (w: Pick<WorkspaceRow, "resume_tries">, bound: "queued" | "leased" | null): "queued" | "leased" | null =>
  w.resume_tries < RESUME_TRIES ? bound : null;

/**
 * Whether a parked workspace stays parked though its bound call is queued: an item session's, while `waitPark` (workspace_wait_park
 * is on and the pool has requests waiting). It comes back once a Task Runner leases the call, or a session asks.
 */
export const waitHolds = (w: Pick<WorkspaceRow, "owner">, waitPark: boolean): boolean => waitPark && itemSessionOf(w) !== null;

/**
 * Whether the launcher brings a parked workspace back for its bound call (`bound`, boundCall): it has resumes left (resumesFor) and
 * is not held while its call is only queued (waitHolds). The one rule the launcher (src/build/workspace-launch.ts advance) and the
 * claim's slot count (src/item/facts.ts workspacePool, which counts such a row as holding a slot) share.
 */
export function resumePending(w: Pick<WorkspaceRow, "owner" | "resume_tries">, bound: "queued" | "leased" | null, waitPark: boolean): boolean {
  const b = resumesFor(w, bound);
  return b !== null && !(b === "queued" && waitHolds(w, waitPark));
}

/**
 * Whether the job `j` (undefined: gone) keeps its review's workspace: it runs, or is queued to resume. A review workspace whose job
 * does not is ended by the launcher before it resumes anything (src/build/workspace-launch.ts reviewWorkspaceDone), so the claim's
 * slot count (src/item/facts.ts resumingParked) leaves it out by this rule too.
 */
export const jobKeepsWorkspace = (j: { state: string; resumes: number } | undefined): boolean => !!j && (j.state === "running" || (j.state === "queued" && j.resumes > 0));

/**
 * Whether a background shell command the session started in the current pod may still run, by the session's bookkeeping
 * on its rows (WorkspaceSession): started, not seen ending by a shell_status or shell_kill, and within its own limit. A command
 * whose build pod is made later (`later`, waiting in line) counts until it is seen ending, for at most the session's shell limit
 * (SESSION_LIMITS.shellMs) plus the grace of wall time from its row's start, the wait in line included: its wait has no bound of
 * its own. This is not the shell time it is charged, which counts from its start in the build pod.
 */
export function backgroundRunning(pass: WorkspacePass, w: Pick<WorkspaceRow, "id">, now: number): boolean {
  const rows = pass.calls.get(w.id)?.background ?? [];
  const ended = new Set(rows.filter((r) => r.tool !== "shell" && r.ended === 1).map((r) => r.ref));
  return rows.some((r) => r.tool === "shell" && r.bg === 1 && !ended.has(r.id) && r.startedAt !== null
    && Date.parse(r.startedAt) + (r.later === 1 ? SESSION_LIMITS.shellMs : (r.limit ?? 0) * 1000) + BACKGROUND_GRACE_MS > now);
}

/** When the ready workspace last did something: its last call, or when it got ready. */
export const lastActive = (w: Pick<WorkspaceRow, "state_at" | "last_call_at">): number =>
  Math.max(Date.parse(w.state_at), w.last_call_at ? Date.parse(w.last_call_at) : 0);

/**
 * Whether a ready workspace holds its slot: a call runs in it, a background command may still run, its bound remote call is
 * queued or leased, it got ready or had a call less than YIELD_IDLE_MS ago, or `sessionBusy` (its item session has a running
 * task that uses it). Any other ready workspace is idle: it may stay up while nothing waits, and gives its slot up when something does.
 */
export function holdsSlot(w: WorkspaceRow, pass: WorkspacePass, sessionBusy: boolean, now: number): boolean {
  return sessionBusy || !!boundCall(pass, w) || callRunning(pass, w.id, now) || backgroundRunning(pass, w, now) || now - lastActive(w) < YIELD_IDLE_MS;
}

/**
 * The ids of the ready workspaces of `envId` that do not hold their slot (holdsSlot). An item session's workspace is busy while its
 * item has a running task bound to that session, or one not bound yet whose form (pushing or read-only) is the session's: a claimed
 * run reuses its session's workspace, so this covers the time before its first call. `pass`: the launcher's own, else loaded.
 */
export async function idleReady(db: Db, envId: string, nowMs: number, pass?: WorkspacePass): Promise<Set<number>> {
  const p = pass ?? await loadWorkspacePass(db, envId, nowMs);
  const ready = p.rows.filter((w) => w.state === "ready");
  if (!ready.length) return new Set();
  const busy = new Set<number>();
  const owned = ready.flatMap((w) => {
    const session = itemSessionOf(w);
    return session === null ? [] : [{ w, session }];
  });
  if (owned.length) {
    const live = new Map((await liveSessions(db)).map((s) => [s.id, s]));
    const items = new Map<string, ItemKey>();
    for (const { session } of owned) {
      const s = live.get(session);
      if (s) items.set(`${s.item.repo}#${s.item.number}`, s.item);
    }
    const tasks = await liveTasksMany(db, [...items.values()]);
    for (const { w, session } of owned) {
      const s = live.get(session);
      if (!s || s.workspaceId !== String(w.id)) continue;
      const running = (tasks.get(`${s.item.repo}#${s.item.number}`) ?? []).filter((t) => t.state === "running");
      if (running.some((t) => t.sessionId === s.id || (t.sessionId === null && t.pushes === (s.form === "push")))) busy.add(w.id);
    }
  }
  return new Set(ready.filter((w) => !holdsSlot(w, p, busy.has(w.id), nowMs)).map((w) => w.id));
}

/**
 * Counts active workspace slots for `envId` at `nowMs`: `all` (rows in slot-holding states), less idle ready rows
 * (`idleReady`, checked only once the count could reach `slots`), plus `extra` (such as parked rows about to resume), plus
 * slots promised to unplaced model runs when `session` is given. Used by both `workspacePool` (`src/item/facts.ts`) and
 * `tryResumeWorkspace` (`src/build/workspaces.ts`) so claim and resume share one slot count.
 */
export async function countEnvSlots(
  db: Db,
  envId: string,
  slots: number,
  nowMs: number,
  all: readonly WorkspaceRow[],
  o: {
    extra?: readonly WorkspaceRow[];
    session?: {
      runs: readonly TaskRun[];
      sessions: readonly ItemSession[];
      runTasks: ReadonlyMap<number, Task>;
      /** Extra rows to count as already holding a workspace in `promisedSlots` (e.g. a parked row resuming for its own session). */
      accounted?: readonly WorkspaceRow[];
      /** Always compute the exact `promisedSlots` count even when `rows.length >= slots` or `rows.length + unplaced.length < slots`. */
      exactPromised?: boolean;
    };
  } = {},
): Promise<{ rows: WorkspaceRow[]; active: number; promised: number }> {
  const extra = o.extra ?? [];
  const unplaced = o.session ? unplacedRuns(o.session.runs) : [];
  // Leaving idle ready workspaces out matters only once the count could reach the slots: below that, skip the idle check.
  const idle = all.some((w) => w.state === "ready") && all.length + extra.length + unplaced.length >= slots
    ? await idleReady(db, envId, nowMs)
    : new Set<number>();
  const rows = [...all.filter((w) => !idle.has(w.id)), ...extra];
  if (!o.session || !unplaced.length) return { rows, active: rows.length, promised: 0 };
  if (!o.session.exactPromised && (rows.length >= slots || rows.length + unplaced.length < slots)) {
    const promised = rows.length >= slots ? 0 : unplaced.length;
    return { rows, active: rows.length + promised, promised };
  }
  const counted = o.session.accounted?.length ? [...rows, ...o.session.accounted] : rows;
  const promised = promisedSlots(counted, unplaced, o.session.sessions, o.session.runTasks);
  return { rows, active: rows.length + promised, promised };
}
