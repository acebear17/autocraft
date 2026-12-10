// Writes that take only their row locks (WriteOptions.rows), and how they are run again after a lock wait ran out.
import type { Db } from "./index.ts";
import { isConflict, isLockTimeout } from "./errors.ts";

/**
 * Runs `fn`, which sends `statements` write statements, as a write that takes only its row locks (WriteOptions.rows): one
 * statement alone where a lone write takes no writer lock anyway (WriteOptions.lone), several in one transaction. Inside a
 * transaction it joins it. `lockTimeoutMs` bounds each row-lock wait (WriteOptions.lockTimeoutMs; a lone statement on a
 * rowWrites handle keeps its pool's limit).
 */
export const atomically = <T>(db: Db, statements: number, fn: () => Promise<T>, o: { lockTimeoutMs?: number } = {}): Promise<T> =>
  db.write(fn, { rows: true, lone: statements <= 1, lockTimeoutMs: o.lockTimeoutMs });

/** Pause before the next try of a row write: a growing wait with jitter, so writers that collided spread out. */
const backoffMs = (attempt: number): number => 200 * attempt + Math.floor(Math.random() * 200);

/**
 * Runs `write` (a whole write: a transaction, or one statement) again, up to `tries` times in all, while it fails on a lock
 * wait that ran out or a deadlock: both leave nothing committed. Inside a transaction it runs once, since the failure
 * ends the outer transaction too.
 */
export async function retryRows<T>(db: Db, write: () => Promise<T>, tries = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write();
    } catch (e) {
      if (attempt >= tries || db.transaction() || !(isLockTimeout(e) || isConflict(e))) throw e;
      await new Promise((r) => setTimeout(r, backoffMs(attempt)));
    }
  }
}
