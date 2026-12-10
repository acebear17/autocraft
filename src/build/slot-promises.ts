// The workspace slots a claim promised: a task run claimed for a model task holds a slot of the session environment from its claim
// (src/item/facts.ts workspaceSlotFree checks it inside the claim's write transaction) until its workspace is requested, which
// happens only after the run's start work (its kind's beforeRun, the session lookup). The item core counts such runs as slot users
// (workspacePool), as it counts the parked workspaces the launcher is about to resume (src/build/workspace-idle.ts
// resumePending), and the workspace launcher keeps the same number of slots free from any requester that is not an item session
// (src/build/workspace-launch.ts envPass), so the run's workspace finds its slot when it is requested.
import type { Db } from "../db/index.ts";
import type { EnvRecord } from "../data/build/index.ts";
import { liveRuns, liveSessions, unplacedRunTasks } from "../data/task/index.ts";
import { HARNESS_KINDS, type ItemSession, type Task, type TaskRun } from "../task/contract.ts";
import { itemId } from "../item/contract.ts";
import { envSettings } from "./envs.ts";

/** The environments item sessions may run in (src/task/workspace.ts sessionEnv): enabled, kubernetes, neither confidential nor a warm producer. */
export const sessionEnvs = (envs: readonly EnvRecord[]): EnvRecord[] =>
  envs.filter((e) => e.enabled && e.kind === "kubernetes" && !e.confidential && !envSettings(e).warmWriter);

/** The claimed runs with no workspace recorded yet: a run's workspace is recorded on it only once it is ready. */
export const unplacedRuns = (runs: readonly TaskRun[]): TaskRun[] => runs.filter((r) => r.runner !== null && r.workspaceId === null);

/**
 * How many slots the claimed model runs among `unplaced` (unplacedRuns) were promised beyond the workspaces counted already
 * (`counted`, the rows that hold a slot): one per run of a non-harness task whose session holds none of those rows and whose item
 * has no live session of the task's form (pushing or read-only) that holds one, since such a run reuses (or is making) a counted
 * workspace. `runTasks`: the runs' tasks by id (unplacedRunTasks).
 */
export function promisedSlots(counted: Iterable<{ id: number }>, unplaced: readonly TaskRun[], sessions: readonly ItemSession[], runTasks: ReadonlyMap<number, Task>): number {
  const ids = new Set([...counted].map((w) => String(w.id)));
  const holding = new Set(sessions.filter((s) => s.workspaceId !== null && ids.has(s.workspaceId)).map((s) => s.id));
  const formHolding = new Set(sessions.filter((s) => holding.has(s.id)).map((s) => `${itemId(s.item)} ${s.form}`));
  let n = 0;
  for (const r of unplaced) {
    const t = runTasks.get(r.taskId);
    if (!t || HARNESS_KINDS.includes(t.kind)) continue;
    if ((t.sessionId !== null && holding.has(t.sessionId)) || formHolding.has(`${itemId(t.item)} ${t.pushes ? "push" : "read-only"}`)) continue;
    n++;
  }
  return n;
}

/** promisedSlots over the runs, sessions and tasks as they are now, read in one wave; `counted`: the rows that hold a slot. */
export async function loadPromisedSlots(db: Db, counted: Iterable<{ id: number }>): Promise<number> {
  const [runs, sessions, runTasks] = await db.together(() => Promise.all([liveRuns(db), liveSessions(db), unplacedRunTasks(db)]));
  const unplaced = unplacedRuns(runs);
  return unplaced.length ? promisedSlots(counted, unplaced, sessions, runTasks) : 0;
}
