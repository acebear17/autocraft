// Writes that declare writer-lock domains (src/db/domains.ts) and may also run inside a caller's open write transaction.
import type { Db, WriteOptions } from "./index.ts";

/**
 * A write under the domains `locks`. Inside an open write transaction it joins that transaction instead of failing the
 * nested-domain check: a transaction holding the writer lock shared under domains that do not cover `locks` runs again under
 * the writer lock exclusive (Db.requireWriter); one under the writer lock exclusive, or whose domains cover them, just goes on;
 * a serializable one takes their locks and goes on.
 * `why` names the state for that restart. `o` applies to a write of its own.
 */
export async function domainWrite<T>(db: Db, locks: readonly string[], why: string, fn: () => Promise<T>, o: Pick<WriteOptions, "afterCommit" | "pipeline"> = {}): Promise<T> {
  if (!db.inTransaction("write")) return await db.write(fn, { ...o, locks });
  db.requireWriter(why, locks);
  // Past requireWriter the open transaction holds the writer lock exclusive or covers `locks`, and joins; a serializable
  // one takes `locks` as it joins (src/db/write-mode.ts).
  return await db.write(fn, { locks });
}
