// Query-count tests: a unit of work must issue the same number of statements whatever its size, apart from a fixed
// number per external effect (conventions 2.7: a guard read and a write around each GitHub write, model call or launch).
import assert from "node:assert/strict";
import type { Db, DbStats } from "../../src/db/index.ts";

/** One size of a unit: the handle it runs on, the work to meter, and what to close afterwards. */
export interface FlatUnit {
  db: Db;
  run(): Promise<unknown>;
  close?(): Promise<void>;
}

export interface FlatOptions {
  /** Statements each effect may add (default 2: the guard read before it and the write after it). */
  perEffect?: number;
}

/** What one metered run did: the handle's counts, how often each statement text was sent from each site, and its wall time. */
export type Measured = DbStats & { texts: Map<string, number>; wallMs: number };

/** A statement's text with its lists of parameters folded, and the site it came from, as `measure` keys them. */
const textOf = (sql: string, site: string): string =>
  `${sql.replace(/\s+/g, " ").replace(/\((?:(?:\?|\$\d+), )*(?:\?|\$\d+)\)/g, "(..)").replace(/\(\.\.\)(?:, \(\.\.\))+/g, "(..)").slice(0, 160)} <- ${site.replace(/\(?file:\S*\/(?=src\/)/, "")}`;

/** Runs `run` inside `db.meter` and returns its counts, the texts it sent with their sites, and the wall time it took. */
export async function measure(db: Db, run: () => Promise<unknown>): Promise<Measured> {
  const texts = new Map<string, number>();
  const stop = db.observe((e) => {
    if (e.kind !== "query") return;
    const text = textOf(e.sql, e.site);
    texts.set(text, (texts.get(text) ?? 0) + 1);
  }, { sites: true });
  try {
    const start = performance.now();
    const { stats } = await db.meter(run);
    return { ...stats, texts, wallMs: performance.now() - start };
  } finally {
    stop();
  }
}

/** The texts the `after` run sent more often than the `before` one, most grown first (at most 12), one per line. */
export const grownSites = (before: Map<string, number>, after: Map<string, number>): string =>
  [...after].map(([t, n]) => [t, n - (before.get(t) ?? 0)] as const).filter(([, d]) => d > 0).sort((x, y) => y[1] - x[1])
    .slice(0, 12).map(([t, d]) => `\n  +${d} ${t}`).join("");

/**
 * Runs `unit(small)` and `unit(large)` inside `db.meter` and asserts that the large run's statements, less `perEffect`
 * for each effect it counted, are no more than the small run's on the same terms. `unit(size)` prepares its data outside
 * the meter and should give both sizes the same starting state (a fresh database, or the same warm caches). Returns the
 * two counts for further relations.
 */
export async function expectFlat(unit: (size: number) => Promise<FlatUnit>, small: number, large: number, opts: FlatOptions = {}): Promise<{ small: DbStats; large: DbStats }> {
  assert.ok(large > small, `expectFlat: the large size (${large}) must exceed the small one (${small})`);
  const perEffect = opts.perEffect ?? 2;
  const sized = async (size: number): Promise<Measured> => {
    const u = await unit(size);
    try {
      return await measure(u.db, () => u.run());
    } finally {
      await u.close?.();
    }
  };
  const a = await sized(small);
  const b = await sized(large);
  const net = (s: DbStats): number => s.statements - perEffect * s.effects;
  assert.ok(
    net(b) <= net(a),
    `statements grow with size: ${b.statements} at size ${large} (${b.effects} effects) against ${a.statements} at size ${small} (${a.effects} effects), allowing ${perEffect} per effect; sent more often:${grownSites(a.texts, b.texts)}`,
  );
  return { small: a, large: b };
}
