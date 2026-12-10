// How a progress stop (StoppedEnd) is kept in task_runs, and what a task's runs say about its stops (design 3.5).
import { STOPS_CONTINUED_MAX, type TaskRun } from "../../task/contract.ts";

/**
 * A progress stop is stored as end_kind `infra` with one of these layers, which no InfraLayer takes, and its limit and note in
 * `end_data`: the table's end_kind check predates it. `stopped` until the task's next run starts; that run marks whether it went
 * on from the stop's workspace (`went-on`) or started at the kind's seed because the tree or session was gone (`dropped`).
 * The run after an infra end looks at a pending stop again: when it finds the workspace or session of a stop that went on gone,
 * it turns the stop into `dropped` and records `wentOnBefore` in its end_data (markStop), so triesAt still ends the infra bound
 * there while the stop counts as dropped. The layer values stay as older releases know them.
 */
export const STOP_LAYERS = { stopped: "stopped", wentOn: "stopped-went-on", dropped: "stopped-dropped" } as const;
export const STOPPED_LAYERS: readonly string[] = Object.values(STOP_LAYERS);
export const isStopLayer = (layer: string | null | undefined): boolean => layer !== null && layer !== undefined && STOPPED_LAYERS.includes(layer);
/** StoppedEnd.wentOn of a stop's layer: undefined while the next run has not started. */
export const wentOnOfLayer = (layer: string): boolean | undefined => (layer === STOP_LAYERS.wentOn ? true : layer === STOP_LAYERS.dropped ? false : undefined);

/**
 * A task's stops as its runs show them. `wentOn`: the stops a later run went on from. `pending`: the stop the task's next run
 * goes on from, when the task's last end that is not infra is a stop the retry rule let go on (fewer than STOPS_CONTINUED_MAX
 * stops went on before it) and no run found its tree gone; infra ends, own faults and unread diffs in between (a backoff, a lost run, a wait
 * for new code) keep it pending. A stop a run went on from that a later run then found gone counts as dropped: not pending and
 * not in `wentOn`, so the task's next stop goes on.
 */
export type TaskStops = { wentOn: number; pending: TaskRun | null };

/** `runs`: one task's runs, oldest first; `exclude`: a run whose end is not counted (the one being applied now). Pure. */
export function stopsOfRuns(runs: readonly TaskRun[], exclude: number | null = null): TaskStops {
  let wentOn = 0;
  let last: { run: TaskRun; goesOn: boolean } | null = null;
  for (const r of runs) {
    if (r.end === null || r.id === exclude || r.end.end === "infra" || r.end.end === "fault" || r.end.end === "unread" || r.end.end === "source-size" || r.end.end === "clone-incomplete" || r.end.end === "packages-missing" || r.end.end === "cancelled") continue;
    if (r.end.end !== "stopped") { last = { run: r, goesOn: false }; continue; }
    last = { run: r, goesOn: wentOn < STOPS_CONTINUED_MAX && r.end.wentOn !== false };
    if (r.end.wentOn === true) wentOn += 1;
  }
  return { wentOn, pending: last?.goesOn ? last.run : null };
}
