import { AsyncLocalStorage } from "node:async_hooks";
import { currentScope } from "./runner/job-scope.ts";

const outside: <T>(fn: () => T) => T = AsyncLocalStorage.snapshot();

/**
 * Runs `fn` outside every async scope of its caller but its job's (src/runner/job-scope.ts): background work a request or pass
 * starts is not part of its settings snapshot, shared reads, waves, transaction or statement counts, and may outlive them; work a
 * job starts stays the job's, as it stayed in the job's process.
 */
export const apart = <T>(fn: () => T): T => {
  const job = currentScope();
  return outside(() => (job ? job.run(fn) : fn()));
};
