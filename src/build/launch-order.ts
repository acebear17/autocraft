// The workspace launcher's start order (src/build/workspace-launch.ts envPass), apart from the launcher so the wait line
// (src/sched/wait-line.ts) places a requested workspace by the same function without loading the launcher. Pure.
import type { WorkspaceRow } from "../data/build/types.ts";

/**
 * The order a pass starts `requested` workspaces in, over its live rows: item sessions' workspaces (`session`) before any other, so
 * a claimed run's own comes to the slot its claim counted as free (src/build/slot-promises.ts), then by when each was requested
 * (`requestedAt`, its state_at: a move to requested sets it), then id: the earliest request first. A parked workspace resumed
 * after another was requested queues behind it, but a claimed run's workspace is requested only after its start work
 * (slot-promises.ts), so a parked row that comes back meanwhile without the claim counting it (a call bound after the claim, or a
 * session asking) is requested earlier and starts first: this order narrows that gap, it does not close it. With
 * workspace_wait_park (`bound` given: the state of each row's bound call), within each of the two groups a workspace whose call a
 * Task Runner already leased starts first: its session waits for it. Stable. Pure; the wait line places a requested workspace by it.
 */
export function launchOrder<W extends Pick<WorkspaceRow, "id">>(rows: readonly W[], requestedAt: (w: W) => string, bound: ((w: W) => "queued" | "leased" | null) | null, session: (w: W) => boolean): W[] {
  const byRequest = [...rows].sort((a, b) => {
    const x = requestedAt(a), y = requestedAt(b);
    return x < y ? -1 : x > y ? 1 : a.id - b.id;
  });
  const leasedFirst = bound ? byRequest.sort((a, b) => Number(bound(b) === "leased") - Number(bound(a) === "leased")) : byRequest;
  return leasedFirst.sort((a, b) => Number(session(b)) - Number(session(a)));
}
