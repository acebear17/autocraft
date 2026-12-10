// The event inbox keeps one row per event (item_event_inbox.event_key). The upgrade keys the rows an older release stored and
// deletes the copies a failing event's retries added, keeping the oldest; distinct events that share their item, kind and time
// stay apart. After it, storing an event that has a row returns that row.
import assert from "node:assert/strict";
import { test } from "node:test";
import { dbFor } from "./helpers/raw-db.ts";
import { needsPg, testDatabase } from "./test-db.ts";
import { connect } from "../src/db.ts";
import { loadPg } from "../src/db/open.ts";
import { inboxKeysPg, inboxKeysSqlite } from "../src/db/inbox-keys.ts";
import { addInbox, claimDueInbox, retryInbox } from "../src/data/item/inbox.ts";
import { queryDb } from "../src/db/query-db.ts";
import type { Db } from "../src/db/index.ts";
import type { Event } from "../src/item/contract.ts";

const AT = "2026-12-08T22:33:00.000Z";
const item = { repo: "app", number: 1 };
const ended: Event = { item, at: AT, kind: "run-ended", taskId: 10, runId: 13 };
// Two events of one item, kind and time that differ in what they say: distinct events.
const distinct: Event[] = [
  { item, at: AT, kind: "checks-changed", head: "a".repeat(40) },
  { item, at: AT, kind: "checks-changed", head: "b".repeat(40) },
];
// The rows as an older release left them: three copies of one failing event, then two distinct events; no keys.
const OLD = [ended, ended, ended, ...distinct];

type Row = { id: number; event: string; key: string | null };

async function rows(db: Db): Promise<Row[]> {
  const q = queryDb(db);
  return (await q.all(q.k.selectFrom("main.item_event_inbox").select(["id", "event", "event_key"]).orderBy("id")))
    .map((r) => ({ id: Number(r.id), event: r.event, key: r.event_key }));
}

async function assertUpgraded(db: Db, before: Row[]): Promise<void> {
  const after = await rows(db);
  // The oldest copy of the failing event stays, the later copies go, and both distinct events stay.
  assert.deepEqual(after.map((r) => r.id), [before[0]!.id, before[3]!.id, before[4]!.id]);
  assert.ok(after.every((r) => r.key), JSON.stringify(after));
  assert.equal(new Set(after.map((r) => r.key)).size, after.length);
  // Storing the failing event again finds its row and adds none.
  const ids = await db.write(() => addInbox(db, [ended, distinct[1]!], AT, AT));
  assert.deepEqual(ids, [before[0]!.id, before[4]!.id]);
  assert.deepEqual((await rows(db)).map((r) => r.id), after.map((r) => r.id));
  // A row failed for good that is stored again is due, so the drain applies it if its emitter dies after the commit.
  await retryInbox(db, before[0]!.id, { tries: 4, nextAt: null, at: AT, error: "refused" });
  await db.write(() => addInbox(db, [ended], AT, AT));
  assert.ok((await claimDueInbox(db, AT, AT, 10)).some((r) => r.id === before[0]!.id));
}

test("at the upgrade, the copies of one inbox event go and the oldest stays keyed; distinct events stay", async () => {
  const sync = connect(":memory:");
  const db = await dbFor(sync);
  const insert = sync.prepare("INSERT INTO main.item_event_inbox (event, tries, next_at, created_at, error) VALUES (?, 1, ?, ?, 'refused')");
  for (const e of OLD) insert.run(JSON.stringify(e), AT, AT);
  const before = await rows(db);
  inboxKeysSqlite(sync);
  const once = await rows(db);
  inboxKeysSqlite(sync); // a second run changes nothing
  assert.deepEqual(await rows(db), once);
  await assertUpgraded(db, before);
});

test("Postgres: the upgrade keys the inbox the same way", { skip: needsPg, timeout: 120_000 }, async () => {
  const t = await testDatabase("", "postgres");
  const pg = await loadPg();
  let client: InstanceType<typeof pg.Client> | undefined;
  try {
    const db = await t.open({ app: true });
    const c = new pg.Client({ connectionString: t.target, application_name: "test-inbox-keys" });
    client = c;
    await c.connect();
    for (const e of OLD) await c.query("INSERT INTO item_event_inbox (event, tries, next_at, created_at, error) VALUES ($1, 1, $2, $2, 'refused')", [JSON.stringify(e), AT]);
    const before = await rows(db);
    await inboxKeysPg(c);
    const once = await rows(db);
    await inboxKeysPg(c);
    assert.deepEqual(await rows(db), once);
    await assertUpgraded(db, before);
  } finally {
    try {
      await client?.end();
    } finally {
      await t.close();
    }
  }
});
