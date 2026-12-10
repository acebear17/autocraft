// Owner statements: what operators wrote in GitHub comments and in an item's chat, collected once, embedded and read back by repo.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db, Dialect } from "../../src/db/index.ts";
import { queryDb } from "../../src/db/query-db.ts";
import { recordMessages } from "../../src/data/chat/index.ts";
import {
  collectStatements, loadStatementPools, loadStatements, loadStatementViews, loadStatementWork, setStatementVectors, statementSources,
} from "../../src/data/memory/index.ts";
import { statementsDue } from "../../src/memory/statements.ts";
import { expectFlat, type FlatUnit } from "../helpers/query-count.ts";
import { TEST_PG_URL, testDatabase, type TestDatabase } from "../test-db.ts";

const AT = "2026-01-01T00:00:00.000Z";
const dialects = (): Dialect[] => ["sqlite", ...(TEST_PG_URL ? ["postgres"] : [])] as Dialect[];

async function openApp(dialect: Dialect): Promise<{ t: TestDatabase; db: Db }> {
  const t = await testDatabase("", dialect);
  return { t, db: await t.open({ app: true }) };
}

function both(name: string, fn: (db: Db) => Promise<unknown>): void {
  for (const dialect of dialects()) {
    test(`${name} (${dialect})`, async () => {
      const { t, db } = await openApp(dialect);
      try { await fn(db); } finally { await t.close(); }
    });
  }
}

const flat = (dialect: Dialect, seed: (db: Db, size: number) => Promise<() => Promise<unknown>>) => async (size: number): Promise<FlatUnit> => {
  const { t, db } = await openApp(dialect);
  const run = await seed(db, size);
  return { db, run, close: async () => await t.close() };
};

both("operators' comments and chat messages become statements once; a chat copy of a comment, an old turn's message and others' words do not", async (db) => {
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.access").values([{ login: "Op", role: "operator" }, { login: "mt", role: "maintainer" }]));
  await q.run(q.k.insertInto("main.items").values({ repo: "o/a", number: 1, kind: "pr", state: "OPEN", title: "The PR" }));
  await q.run(q.k.insertInto("main.comments").values({ repo: "o/a", number: 1, id: "c1", kind: "comment", author: "op", created_at: AT, body: "we never vendor dictionaries in an app" }));
  const said = { repo: "o/a", number: 1, via: "dashboard" as const, kind: "said" as const, at: AT };
  const [, , , , linked] = await recordMessages(db, [
    { ...said, author: "OP", body: "we never take generated code here" },
    { ...said, author: "op", body: "short" },
    { ...said, author: "mt", body: "a maintainer says something long enough" },
    { ...said, author: "op", via: "github", body: "we never vendor dictionaries in an app", githubCommentId: 77 },
    { ...said, author: "op", body: "a question put to the old core as a turn" },
  ]);
  await q.run(q.k.updateTable("main.chat_messages").set({ turn_id: 5 }).where("id", "=", linked!.id));
  assert.equal(await collectStatements(db), 2);
  assert.equal(await collectStatements(db), 0, "a source is collected once");
  const work = await loadStatementWork(db, "m1", 10);
  assert.deepEqual(work.map((w) => [w.source_kind, w.text, w.item_title, w.embedded]).sort(),
    [["chat", "we never take generated code here", "The PR", false], ["comment", "we never vendor dictionaries in an app", "The PR", false]]);
  await setStatementVectors(db, work.map((w, i) => ({ id: w.id, vec: new Uint8Array([i, 2, 3, 4]), model: "m1" })));
  assert.equal((await loadStatementWork(db, "m1", 10)).length, 0);
  assert.equal((await loadStatementWork(db, "m2", 10)).length, 2, "another model needs a new vector");
  const pools = await loadStatementPools(db, ["o/a", "o/b"], ["m1"]);
  assert.deepEqual([...pools.keys()], ["o/a"]);
  assert.equal(pools.get("o/a")!.length, 2);
  assert.equal((await loadStatementPools(db, ["o/a"], ["m2"])).size, 0);
  assert.equal((await loadStatements(db, [work[0]!.id])).get(work[0]!.id)!.repo, "o/a");
  assert.equal((await loadStatementViews(db, [work[0]!.id])).get(work[0]!.id)!.title, "The PR");
});

for (const dialect of dialects()) {
  test(`statement pools keep their statement count as repos grow (${dialect})`, async () => {
    await expectFlat(flat(dialect, async (db, n) => {
      const q = queryDb(db);
      await q.run(q.k.insertInto("main.owner_statements").values(Array.from({ length: n }, (_, i) => ({ source_kind: "chat", source_id: String(i), repo: `o/r${i}`, number: i + 1, author: "op", text: "text", at: AT, embedding: new Uint8Array([1]), model: "m" }))));
      return async () => { await loadStatementPools(db, Array.from({ length: n }, (_, i) => `o/r${i}`), ["m"]); await loadStatements(db, Array.from({ length: n }, (_, i) => i + 1)); await loadStatementViews(db, Array.from({ length: n }, (_, i) => i + 1)); };
    }), 2, 40);
  });
}

both("statementsDue collects what operators wrote since it last looked, also after a role change, in any letter case", async (db) => {
  const q = queryDb(db);
  const comment = (id: string, author: string) => q.run(q.k.insertInto("main.comments").values({ repo: "o/a", number: 1, id, kind: "comment", author, created_at: AT, body: "we never vendor dictionaries in an app" }));
  const collected = async () => (await q.all(q.k.selectFrom("main.owner_statements").select("source_id").orderBy("source_id"))).map((r) => r.source_id);
  await q.run(q.k.insertInto("main.access").values({ login: "Op", role: "operator" }));
  assert.equal(await statementsDue(db, "m1"), false);
  await comment("c1", "op");
  await comment("c2", "Guest");
  assert.equal(await statementsDue(db, "m1"), true);
  assert.deepEqual(await collected(), ["c1"]);
  await q.run(q.k.insertInto("main.access").values({ login: "guest", role: "operator" }));
  await statementsDue(db, "m1");
  assert.deepEqual(await collected(), ["c1", "c2"], "a new operator's earlier comments are collected");
});

if (dialects().includes("postgres")) {
  test("the owner-statement candidates reach comments and chat messages through an author lookup, not a walk of every row (postgres)", async () => {
    const { t, db } = await openApp("postgres");
    try {
      const q = queryDb(db);
      // Many rows by people who are not operators and one operator: the planner reaches the rows through the author only when the
      // statistics say the lookup is selective, so the tables are filled and analyzed first.
      const rows = Array.from({ length: 2000 }, (_, i) => i);
      await q.run(q.k.insertInto("main.access").values({ login: "Op", role: "operator" }));
      await q.run(q.k.insertInto("main.chat_conversations").values({ id: 1, repo: "o/a", number: 1, is_main: 1, title: "t", created_at: AT, created_by: "op" }));
      for (let from = 0; from < rows.length; from += 500) {
        const part = rows.slice(from, from + 500);
        await q.run(q.k.insertInto("main.comments").values(part.map((i) => ({ repo: "o/a", number: 1, id: `c${i}`, kind: "comment", author: `user${i % 200}`, created_at: AT, body: "we never vendor dictionaries in an app" }))));
        await q.run(q.k.insertInto("main.chat_messages").values(part.map((i) => ({ conversation_id: 1, author: `user${i % 200}`, via: "dashboard", kind: "said", body: "we never vendor dictionaries in an app", at: AT }))));
      }
      await q.script("ANALYZE");
      const c = statementSources(db).compile();
      // With scans disabled, the planner reaches each table through an author lookup when an index serves the join, and otherwise
      // walks them all (a disabled scan, or a full walk of another index).
      const plan = await db.write(async () => {
        await q.script("SET LOCAL enable_seqscan = off");
        return (await q.all<Record<string, string>>({ compile: () => ({ ...c, sql: `EXPLAIN ${c.sql}` }) })).map((r) => Object.values(r)[0]!);
      });
      for (const table of ["comments c", "chat_messages m"]) {
        const reads = plan.flatMap((line, i) => (new RegExp(` on ${table}\\b`).test(line) ? [plan[i + 1] ?? ""] : []));
        assert.ok(reads.length > 0 && reads.every((cond) => /Cond: .*\bauthor\b/.test(cond)), plan.join("\n"));
      }
    } finally {
      await t.close();
    }
  });
}
