// Turns queued before `remote_calls.item_session` existed get the flag from their stored bundle's `itemSession`, so the no-taker sweep
// keeps them for their runner's known hold as it keeps a turn queued after the upgrade. Only queued calls are read: no other state
// is loaded by the sweep. The bundle is matched as text, not parsed (an escaped NUL fails a Postgres jsonb cast): the bundle is
// compact JSON, in which a string value holds its quotes escaped, so `"itemSession":true` is the key itself. One statement, which a
// second run finds nothing for. Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg (src/db/pg-triggers.ts).
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

const STATEMENT = (main: string): string => `UPDATE ${main}remote_calls SET item_session = 1
  WHERE item_session = 0 AND state = 'queued' AND bundle LIKE '%"itemSession":true%'`;

export function backfillItemSessionsSqlite(db: DatabaseSync): void {
  db.exec(STATEMENT("main."));
}

export async function backfillItemSessionsPg(client: PgClient): Promise<void> {
  await client.query(STATEMENT(""));
}
