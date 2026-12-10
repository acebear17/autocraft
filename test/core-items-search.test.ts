// The v2 Items search: pasted item references are a filter for those items; other text matches titles, whatever the case.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { PRESETS, parseItemQuery, withTerm } from "../src/core/item-query.ts";
import { readSearch, searchOf } from "../src/dash/api/v2/items.ts";
import { loadCoreList } from "../src/data/views/core-items.ts";
import { countCorePresets } from "../src/data/views/core-query.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

test("search text filters the v2 Items list by the items it names, else by title", async () => {
  const w = (current = await (await world()).repo());
  const titles = ["Crash on save", "Slow export", "save CRASHES at 50%"];
  for (const [i, title] of titles.entries()) {
    await w.issue(i + 1, { title });
    await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', ?, 'issue', 'idle', ?)").run(i + 1, T0);
  }
  const numbers = async (text: string) => {
    const page = await loadCoreList(w.db, { repos: ["app"], limit: 50, ...searchOf(text, ["app"], null) });
    return page.items.map((i) => i.number).sort();
  };
  assert.deepEqual(await numbers("crash"), [1, 3]);
  assert.deepEqual(await numbers("please look at app#2 and app#3, they crash"), [2, 3]);
  assert.deepEqual(await numbers("other#1"), []);
  assert.deepEqual(await numbers("_"), []);
});

test("qualifiers in the search filter the v2 Items list and the named searches count what they would list", async () => {
  const w = (current = await (await world()).repo());
  await w.issue(1, { title: "Crash on save" });
  await w.pr(2);
  await w.pr(3);
  await w.db.prepare("UPDATE items SET labels = '[\"bug\"]' WHERE number = 2").run();
  const rows: [number, string, string, string | null][] = [[1, "issue", "idle", null], [2, "pr", "working", "eve"], [3, "pr", "asking", null]];
  for (const [n, kind, state, by] of rows) {
    await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, goal, started_by, updated_at) VALUES ('app', ?, ?, ?, ?, ?, ?)").run(n, kind, state, by ? "review" : null, by, T0);
  }
  await w.db.prepare("INSERT INTO questions (repo, number, kind, text, recommendation, cause, asked_at, inbox, state) VALUES ('app', 3, 'decision', 'Merge?', '[]', '{}', ?, '[\"eve\"]', 'open')").run(T0);
  const eve = { login: "eve", staff: true };
  const numbers = async (text: string) => {
    const s = readSearch(text, ["app"], null, true);
    const page = await loadCoreList(w.db, { repos: ["app"], limit: 50, query: s.query, reader: eve, ...s.search });
    return page.items.map((i) => i.number).sort();
  };
  assert.deepEqual(await numbers("is:pr"), [2, 3]);
  assert.deepEqual(await numbers("is:pr label:bug"), [2]);
  assert.deepEqual(await numbers("-label:bug is:pr"), [3]);
  assert.deepEqual(await numbers("is:mine"), [2]);
  assert.deepEqual(await numbers("is:asked"), [3]);
  assert.deepEqual(await numbers("is:issue crash"), [1]);
  assert.deepEqual(await numbers("is:pr app#1 app#2"), [2], "a pasted list keeps its qualifiers");
  assert.deepEqual(readSearch("is:pr wat:x", ["app"], null, true).unknown, ["wat:x"]);
  const counts = await countCorePresets(w.db, ["app"], eve, PRESETS.map((p) => ({ id: p.id, query: parseItemQuery(p.query) })));
  for (const id of ["needs", "mine", "all"]) {
    const preset = PRESETS.find((p) => p.id === id)!;
    assert.equal(counts[id], (await numbers(preset.query)).length, id);
  }
});

test("wait: lists the items waiting on that kind; unmoved: the open items whose item has not been updated for that long", async () => {
  const w = (current = await (await world()).repo());
  const now = Date.now();
  const ago = (h: number) => new Date(now - h * 3_600_000).toISOString();
  // number, state, wait kind, hours since the row last changed
  const rows: [number, string, string | null, number][] = [[1, "waiting", "ci", 3], [2, "waiting", "ci", 0.5], [3, "waiting", "author", 5], [4, "working", null, 4], [5, "working", null, 1], [6, "merged", null, 9], [7, "asking", null, 3]];
  for (const [n, state, wait, h] of rows) {
    await w.pr(n);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, wait_kind, wait_ref, wait_since, updated_at) VALUES ('app', ?, 'pr', ?, ?, ?, ?, ?, ?)`)
      .run(n, state, state === "merged" ? null : "review", wait, wait ? "x" : null, wait ? ago(h) : null, ago(h));
  }
  const numbers = async (text: string) => {
    const s = readSearch(text, ["app"], null, false);
    assert.deepEqual(s.unknown, [], text);
    const page = await loadCoreList(w.db, { repos: ["app"], limit: 50, query: s.query, reader: { login: null, staff: false }, ...s.search });
    return page.items.map((i) => i.number).sort();
  };
  assert.deepEqual(await numbers("wait:ci"), [1, 2]);
  assert.deepEqual(await numbers("wait:ci,author"), [1, 2, 3]);
  assert.deepEqual(await numbers("-wait:ci"), [3, 4, 5, 6, 7], "items that wait on nothing are kept");
  assert.deepEqual(await numbers("unmoved:2h"), [1, 3, 4, 7], "fresh rows and merged items are left out");
  assert.deepEqual(await numbers("wait:ci unmoved:2h"), [1]);
  assert.deepEqual(await numbers("unmoved:2h -autocraft:running"), [1, 3, 7]);
  assert.deepEqual(readSearch("wait:nothing unmoved:0h unmoved:999h", ["app"], null, false).unknown, ["wait:nothing", "unmoved:0h", "unmoved:999h"]);
});

test("updated: matches GitHub's last update by UTC day and sort:activity orders by it, while sort:updated keeps the state-change order", async () => {
  const q = parseItemQuery("updated:>=2026-11-02 sort:activity");
  assert.deepEqual(q.terms, [{ key: "updated", values: [">=2026-11-02"], not: false }]);
  assert.deepEqual(q.sort, { by: "activity", asc: false, given: true });
  assert.deepEqual(parseItemQuery("updated:2026-02-30 updated:>=yesterday -sort:activity").unknown, ["updated:2026-02-30", "updated:>=yesterday", "-sort:activity"]);
  assert.equal(withTerm("is:open updated:<2026-01-01 crash", "updated", [">=2026-11-02"]), "is:open crash updated:>=2026-11-02");

  const w = (current = await (await world()).repo());
  // number, GitHub's last update, the state row's last change: the two orders disagree.
  const rows: [number, string, string][] = [[1, "2026-11-03T08:00:00Z", "2026-11-05T01:00:00Z"], [2, "2026-11-01T23:59:59Z", "2026-11-05T03:00:00Z"], [3, "2026-11-02T00:00:00Z", "2026-11-05T02:00:00Z"]];
  for (const [n, gh, state] of rows) {
    await w.issue(n);
    await w.db.prepare("UPDATE items SET updated_at = ? WHERE number = ?").run(gh, n);
    await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', ?, 'issue', 'idle', ?)").run(n, state);
  }
  const page = async (text: string, limit = 50, cursor?: string) => {
    const s = readSearch(text, ["app"], null, false);
    assert.deepEqual(s.unknown, [], text);
    const p = await loadCoreList(w.db, { repos: ["app"], limit, cursor, query: s.query, reader: { login: null, staff: false }, ...s.search });
    return { numbers: p.items.map((i) => i.number), next: p.next };
  };
  const numbers = async (text: string) => (await page(text)).numbers.sort();
  assert.deepEqual(await numbers("updated:>=2026-11-02"), [1, 3]);
  assert.deepEqual(await numbers("updated:<2026-11-02"), [2]);
  assert.deepEqual(await numbers("updated:2026-11-02"), [3]);
  assert.deepEqual(await numbers("updated:>2026-11-02"), [1]);
  assert.deepEqual(await numbers("updated:<=2026-11-02"), [2, 3]);
  assert.deepEqual(await numbers("-updated:>=2026-11-02"), [2]);
  // The last day a year of four digits holds: the day after it still bounds as text.
  assert.deepEqual(await numbers("updated:<=9999-12-31"), [1, 2, 3]);
  assert.deepEqual(await numbers("updated:>9999-12-31"), []);
  assert.deepEqual((await page("sort:activity")).numbers, [1, 3, 2], "newest GitHub update first");
  assert.deepEqual((await page("sort:activity-asc")).numbers, [2, 3, 1]);
  assert.deepEqual((await page("sort:updated")).numbers, [2, 3, 1], "the state change order");
  const first = await page("sort:activity", 2);
  assert.ok(first.next);
  const second = await page("sort:activity", 2, first.next);
  assert.deepEqual([...first.numbers, ...second.numbers], [1, 3, 2], "offset pages do not overlap");
  assert.equal(second.next, null);
});
