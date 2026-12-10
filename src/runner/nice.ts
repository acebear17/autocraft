import { setPriority } from "node:os";
import type { ChildProcess } from "node:child_process";

/** Niceness of job and worker processes: the runner's event loop and lease renewal must get CPU before its jobs. */
export const JOB_NICE = 10;

let failureLogged = false;

/** Lowers a freshly spawned child's CPU priority; its own children inherit it. A failure is logged once per process lifetime. */
export function niceChild(child: ChildProcess, log: (m: string) => void): void {
  if (child.pid === undefined) return;
  try {
    setPriority(child.pid, JOB_NICE);
  } catch (e) {
    if (failureLogged) return;
    failureLogged = true;
    log(`could not lower job process priority: ${e instanceof Error ? e.message : String(e)}`);
  }
}
