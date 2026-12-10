// Writes of one kind asked for side by side (a pool's calls beginning or ending together) go into the database as one: what is
// asked for while a write is under way joins the next.
import type { Db } from "../db/index.ts";
import { currentJobLease, isFenced, type JobFence, leaseKey, withJobFences } from "../db/fence.ts";
import { outsideJob } from "../runner/job-scope.ts";

/** The event loop's setImmediate as the module found it, so tests that mock timers do not hold a batch back. */
const immediate = globalThis.setImmediate.bind(globalThis);

/** A queued row with the lease of the job that asked for it (null: none, outside a leased job). */
type Entry<T, R> = { row: T; lease: JobFence | null; resolve: (r: R) => void; reject: (e: unknown) => void };

/** `entries` grouped by their lease, in the order each lease first comes; the rows of no lease are a group of their own. */
function byLease<E extends { lease: JobFence | null }>(entries: readonly E[]): E[][] {
  const groups = new Map<string, E[]>();
  for (const e of entries) {
    const key = e.lease ? leaseKey(e.lease) : "";
    const g = groups.get(key);
    if (g) g.push(e);
    else groups.set(key, [e]);
  }
  return [...groups.values()];
}

export class WriteBatch<T, R> {
  readonly #write: (db: Db, rows: T[]) => Promise<R[]>;
  readonly #queues = new WeakMap<Db, { waiting: Entry<T, R>[]; running: boolean }>();

  /** `write` stores the rows in one transaction and gives one result per row, in order. */
  constructor(write: (db: Db, rows: T[]) => Promise<R[]>) { this.#write = write; }

  /** Resolves once the row is committed. Inside a transaction it is written at once, as part of it. */
  async add(db: Db, row: T): Promise<R> {
    if (db.inTransaction()) return (await this.#write(db, [row]))[0]!;
    let q = this.#queues.get(db);
    if (!q) this.#queues.set(db, (q = { waiting: [], running: false }));
    const queue = q;
    const lease = currentJobLease();
    return await new Promise<R>((resolve, reject) => {
      queue.waiting.push({ row, lease, resolve, reject });
      if (queue.running) return;
      queue.running = true;
      // The rows of several jobs of a worker go in one write: as no job's, so the end of the job that queued first fails none,
      // and under each row's lease (#writeUnder), so a row of a job another holder claimed is refused as inside its job.
      immediate(() => void outsideJob(() => this.#drain(db, queue)));
    });
  }

  /** Writes `entries` in one write fenced by their leases alone. */
  async #writeUnder(db: Db, entries: readonly Entry<T, R>[]): Promise<R[]> {
    const leases = byLease(entries).flatMap((g) => (g[0]!.lease ? [g[0]!.lease] : []));
    return await withJobFences(leases, () => this.#write(db, entries.map((e) => e.row)));
  }

  async #drain(db: Db, queue: { waiting: Entry<T, R>[]; running: boolean }): Promise<void> {
    while (queue.waiting.length) {
      const entries = queue.waiting.splice(0);
      try {
        const results = await this.#writeUnder(db, entries);
        entries.forEach((e, i) => e.resolve(results[i]!));
      } catch (e) {
        const groups = byLease(entries);
        // The fence refused a lease: each lease's rows go again on their own, so only those of the stale one fail.
        if (isFenced(e) && groups.length > 1) {
          for (const g of groups) {
            try {
              const results = await this.#writeUnder(db, g);
              g.forEach((x, i) => x.resolve(results[i]!));
            } catch (ge) {
              await this.#alone(db, g, ge);
            }
          }
        } else await this.#alone(db, entries, e);
      }
    }
    queue.running = false;
  }

  /** After the write of `entries` failed with `e`: one bad row must not fail the others, so each row goes again alone. */
  async #alone(db: Db, entries: readonly Entry<T, R>[], e: unknown): Promise<void> {
    if (entries.length === 1 || isFenced(e)) for (const x of entries) x.reject(e);
    else for (const x of entries) await this.#writeUnder(db, [x]).then((r) => x.resolve(r[0]!), x.reject);
  }
}
