import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";
import { SHADOWED_TABLES } from "../src/repos.ts";

test("a scoped handle sees tracked repos only and writes through main. to every repo", async () => {
  // A file, so reads outside a transaction run on SQLite's reader connections, which carry the views too.
  const db = await connectDb(join(SCRATCH, `scoped-${process.pid}.db`));
  try {
    await db.run(db.k.insertInto("tracked_repos").values({ name: "app", pipeline: 1 }));
    const item = db.prepare("INSERT INTO main.items (repo, number, kind, state, title, updated_at) VALUES (?, ?, 'issue', 'OPEN', 't', '2026-01-01')");
    await item.run("app", 1);
    await item.run("other", 2);
    for (const repo of ["app", "other"]) await db.run(db.k.insertInto("main.item_state").values({ repo, number: 1, kind: "issue", state: "idle", updated_at: "2026-01-01" }));
    await db.scope();

    const repos = async (sql: string) => (await db.prepare(sql).all() as { repo: string }[]).map((r) => r.repo).sort();
    assert.deepEqual(await repos("SELECT repo FROM items"), ["app"]);
    assert.deepEqual(await repos("SELECT repo FROM main.items"), ["app", "other"]);
    assert.deepEqual(await repos("SELECT repo FROM item_state"), ["app"], "an item's core state follows the item's repo");

    await item.run("other", 3);
    assert.deepEqual(await repos("SELECT repo FROM main.items WHERE number = 3"), ["other"]);
    assert.deepEqual(await repos("SELECT repo FROM items WHERE number = 3"), []);
    await db.run(db.k.insertInto("main.tracked_repos").values({ name: "other", pipeline: 0 }));
    assert.deepEqual(await repos("SELECT repo FROM items"), ["app", "other", "other"]);

    if (db.dialect === "postgres") {
      const views = (await db.prepare("SELECT table_name AS t FROM information_schema.views WHERE table_schema = 'scoped' ORDER BY 1").all()).map((r) => r.t);
      assert.deepEqual(views, [...SHADOWED_TABLES].sort(), "the Postgres views are the tables SQLite shadows");
    }
  } finally {
    await db.close();
  }
});

test("a SQLite read snapshot open while the handle is scoped sees tracked repos only from then on", async (t) => {
  const db = await connectDb(join(SCRATCH, `scoped-snapshot-${process.pid}.db`));
  try {
    if (db.dialect !== "sqlite") return t.skip("SQLite reader connections");
    await db.run(db.k.insertInto("tracked_repos").values({ name: "app", pipeline: 1 }));
    const item = db.prepare("INSERT INTO main.items (repo, number, kind, state, title, updated_at) VALUES (?, ?, 'issue', 'OPEN', 't', '2026-01-01')");
    await item.run("app", 1);
    await item.run("other", 2);
    const repos = async () => (await db.prepare("SELECT repo FROM items").all() as { repo: string }[]).map((r) => r.repo).sort();
    let opened!: () => void, scoped!: () => void;
    const isOpen = new Promise<void>((r) => (opened = r)), isScoped = new Promise<void>((r) => (scoped = r));
    const seen = db.read(async () => {
      const before = await repos();
      opened();
      await isScoped;
      return [before, await repos()];
    });
    await isOpen;
    await db.scope();
    scoped();
    assert.deepEqual(await seen, [["app", "other"], ["app"]]);
  } finally {
    await db.close();
  }
});
