// `autocraft-server periodic [--no-backup] [command ...]`: the periodic process of an install, run while this copy leads the
// periodic role (src/db/leader.ts), so of two replicas only one runs it. Without a command it runs the sync lanes in this process
// (src/sync/lanes.ts): webhook re-reads and new items, the poll with its catch-up and the daily reconcile, and the chores with the
// default-branch CI poll and, on SQLite unless `--no-backup`, the daily snapshot. Its writes are fenced to this copy's epoch. A
// given command runs instead, as a child in a process group of its own.
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { elect, LOST_LEADER_EXIT } from "./db/leader.ts";
import { setFence } from "./db/fence.ts";
import { closeDb, openDb, setDbRole } from "./db/open.ts";
import { startPathFlush } from "./db/path-meter.ts";
import type { Db } from "./db/index.ts";

/**
 * How long a stop lets the lanes' rounds (a poll page, a re-read batch, a chore, a backup) or the command finish before the
 * process ends, so the lease is released before the pod's termination grace period (40 s) ends and the standby takes over at once
 * instead of after the lease expires. Interrupted work is simply run again by the next leader.
 */
const STOP_GRACE_MS = 20_000;

const killGroup = (pid: number, signal: NodeJS.Signals): void => {
  try { process.kill(-pid, signal); } catch { /* already gone */ }
};

async function periodic(args: string[]): Promise<void> {
  const backup = args[0] !== "--no-backup";
  const command = backup ? args : args.slice(1);
  setDbRole("periodic");
  const db = await openDb();
  const ac = new AbortController();
  process.once("SIGTERM", () => ac.abort());
  process.once("SIGINT", () => ac.abort());
  const lease = await elect(db, "periodic", { signal: ac.signal });
  if (!lease) {
    await closeDb();
    console.log("periodic: stopped while standby");
    process.exit(0);
  }
  if (lease.epoch) setFence({ role: "periodic", epoch: lease.epoch });
  const code = command.length ? await runCommand(command, lease.lost, ac.signal) : await runInProcess(db, lease.lost, ac.signal, backup);
  await lease.release();
  await closeDb();
  process.exit(ac.signal.aborted ? 0 : code);
}

/**
 * The sync lanes in this process. A lost lease exits at once (the container restarts as a standby); a stop ends the lanes, whose
 * rounds in progress get STOP_GRACE_MS to finish. A failed round is logged by its lane and the lane goes on; only a fenced write
 * (or a failure to start the lanes) ends the process with 1, so its supervisor starts it again.
 */
async function runInProcess(db: Db, lost: AbortSignal, stop: AbortSignal, backup: boolean): Promise<number> {
  lost.addEventListener("abort", () => {
    writeSync(2, `periodic: lost the leader lease (${String((lost.reason as Error | undefined)?.message ?? "")}); exiting\n`);
    process.exit(LOST_LEADER_EXIT);
  }, { once: true });
  const grace = new Promise<void>((resolve) => {
    stop.addEventListener("abort", () => setTimeout(() => {
      console.log(`periodic: work still running ${STOP_GRACE_MS / 1000} s after the stop; ending it`);
      resolve();
    }, STOP_GRACE_MS).unref(), { once: true });
  });
  let code = 0;
  let paths: ReturnType<typeof startPathFlush> | null = null;
  // Inside the try, so a failure to load or start the lanes still lets the caller release the lease and close the database.
  try {
    const { runLanes } = await import("./sync/lanes.ts");
    // The lanes' paths (re-reads, poll and reconcile pages, the lanes' rounds), written once a minute and at the end.
    paths = startPathFlush(db, "periodic");
    await Promise.race([runLanes(db, { signal: stop, backup }), grace]);
  } catch (e) {
    console.error(`periodic: ${(e as Error)?.stack ?? String(e)}`);
    code = 1;
  }
  await paths?.stop();
  return code;
}

/** A given command as a child in a process group of its own; it is killed with the lease, and on a stop after STOP_GRACE_MS. */
async function runCommand(command: string[], lost: AbortSignal, stop: AbortSignal): Promise<number> {
  const [cmd, ...rest] = command;
  const child = spawn(cmd!, rest, { detached: true, stdio: "inherit", env: process.env });
  // Fencing: the command stops at once and this process exits, so the container restarts as a standby.
  lost.addEventListener("abort", () => {
    if (child.pid) killGroup(child.pid, "SIGKILL");
    writeSync(2, `periodic: lost the leader lease (${String((lost.reason as Error | undefined)?.message ?? "")}); ${cmd} killed, exiting\n`);
    process.exit(LOST_LEADER_EXIT);
  }, { once: true });
  // A stop reaches the command alone, which may finish what it is doing; one still running after STOP_GRACE_MS is killed.
  stop.addEventListener("abort", () => {
    try { child.kill("SIGTERM"); } catch { /* gone */ }
    setTimeout(() => { if (child.pid && child.exitCode === null && child.signalCode === null) killGroup(child.pid, "SIGKILL"); }, STOP_GRACE_MS).unref();
  }, { once: true });
  return await new Promise<number>((resolve) => {
    child.on("error", (e) => (console.error(`periodic: ${cmd} did not start: ${e.message}`), resolve(1)));
    child.on("exit", (c, sig) => resolve(c ?? (sig === "SIGTERM" || (sig === "SIGKILL" && stop.aborted) ? 0 : 1)));
  });
}

export const commands = {
  periodic: {
    summary: "periodic [--no-backup] [command ...]: while this copy leads the periodic role (another copy waits as a standby), run the sync lanes (webhook re-reads and new items; poll, catch-up and reconcile; chores, main CI and, on SQLite unless --no-backup, the daily snapshot), or the given command instead",
    run: periodic,
  },
};
