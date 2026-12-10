// The process that runs a workspace's tool calls: a workspace tool host's serve lease (src/build/workspace-host.ts) and each
// running workspace_calls row (`held_by`) name it as `<machine>:<pid>`, so a takeover touches only what a process that has
// exited left running.
import { hostname } from "node:os";

/** This process as a holder: its machine and pid. */
export const holderId = (pid: number = process.pid): string => `${hostname()}:${pid}`;

/** Whether `holder` is a process on this machine that has exited (another machine's holder is waited out instead). */
export function holderGone(holder: string): boolean {
  const i = holder.lastIndexOf(":");
  if (i < 0 || holder.slice(0, i) !== hostname()) return false;
  const pid = Number(holder.slice(i + 1));
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Whether a row running under `heldBy` may be taken over by holder `self` (default this process): one it holds itself, one no
 * holder is recorded for, one whose holder has exited, or one of `gone`, a holder known to be gone (a serve lease that ran out
 * on another machine).
 */
export const mayTakeOver = (heldBy: string | null, o: { self?: string; gone?: string } = {}): boolean =>
  heldBy === null || heldBy === (o.self ?? holderId()) || heldBy === o.gone || holderGone(heldBy);
