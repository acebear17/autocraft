// Fixtures of the data modules' tests: a migrated database on each engine.
import { test } from "node:test";
import type { Db, Dialect } from "../../src/db/index.ts";
import { TEST_PG_URL, testDatabase, type TestDatabase } from "../test-db.ts";

export type Opened = { t: TestDatabase; db: Db };

export async function openApp(dialect: Dialect): Promise<Opened> {
  const t = await testDatabase("", dialect);
  return { t, db: await t.open({ app: true }) };
}

/** Runs `fn` on SQLite, and on Postgres when AUTOCRAFT_TEST_PG_URL names a server. */
export function both(name: string, fn: (o: Opened) => Promise<unknown>): void {
  for (const dialect of ["sqlite", ...(TEST_PG_URL ? ["postgres"] : [])] as Dialect[]) {
    test(`${name} (${dialect})`, async () => {
      const o = await openApp(dialect);
      try { await fn(o); } finally { await o.t.close(); }
    });
  }
}

export const AT = "2026-01-01T00:00:00.000Z";

