// Reads shared by the events of one merge pass (src/runner/core-steps.ts effectsStep): each merge event the pass emits is applied
// through the reducer, which reads for every item again: in its facts (src/item/facts.ts) the repo's CI signal and the repo pins,
// before them the repo's row (prefetchReads) and for a CI summary the optional checks (ciFacts). Inside a pass such a read is
// made once and the later events share its answer for SHARED_MAX_AGE_MS, the age at which a job's settings snapshot is read
// again, so what another process writes meanwhile reaches a long pass as a setting does. Reads whose change must reach the very
// next event are not shared: the switches, trips and limits (a control change re-checks the paused items at once), and an answer
// the pass itself may change (`keep`). Outside a pass every read goes to the database as before. The facts' own repo rows and
// optional checks come from the facts context (src/item/facts-context.ts), not from here.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "../db/index.ts";

/** How long a shared answer is used: the settings snapshot's age (src/data/control/settings.ts MAX_AGE_MS). */
export const SHARED_MAX_AGE_MS = 5000;

type Entry = { at: number; read: Promise<unknown> };
type Scope = { db: Db; reads: Map<string, Entry> };

const scope = new AsyncLocalStorage<Scope>();

/** Runs `fn` with a memo of shared reads on `db` in its async context, for the length of `fn` (one merge pass). */
export async function withSharedReads<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  return await scope.run({ db, reads: new Map() }, fn);
}

/**
 * The answer of `read` under `key`: inside a `withSharedReads` scope on the same handle, the one the scope read last, unless it is
 * older than SHARED_MAX_AGE_MS; outside one, `read()` itself. A read that failed, or whose answer `keep` refuses, is forgotten, so
 * the next caller reads again. `key` names the read and its arguments.
 */
export function sharedRead<T>(db: Db, key: string, read: () => Promise<T>, keep?: (answer: T) => boolean): Promise<T> {
  const s = scope.getStore();
  if (s?.db !== db) return read();
  const now = Date.now();
  const hit = s.reads.get(key);
  if (hit && now - hit.at <= SHARED_MAX_AGE_MS) return hit.read as Promise<T>;
  const p = read();
  const entry: Entry = { at: now, read: p };
  s.reads.set(key, entry);
  const forget = (): void => { if (s.reads.get(key) === entry) s.reads.delete(key); };
  void p.then((answer) => { if (keep && !keep(answer)) forget(); }, forget);
  return p;
}

/** The key part of a list of repo names: sorted, so the same repos in another order share the read. */
export const reposKey = (repos: readonly string[]): string => [...new Set(repos)].sort().join(",");
