// A PR that turns CONFLICTING with no change to its checks is a new reading the item must be re-planned for, and so is a
// reading that repeats one from before another came between; unchanged readings apply nothing. And the lines the staging run found misleading: CI that has not reported, a quota-held runner.
import assert from "node:assert/strict";
import { test } from "node:test";
import { testDatabase } from "./test-db.ts";
import { saveSettings, SETTINGS } from "../src/data/control/index.ts";
import { saveChecks, type PrChecks } from "../src/github/pr-checks.ts";
import { markChecksRerun } from "../src/data/mirror/index.ts";
import { waitLine } from "../src/item/line.ts";
import { statusText } from "../src/prstatus/status.ts";
import { ensureItemRow, loadItemRow, writeItemRow } from "../src/data/item/index.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import { TEST_OWNER } from "./helpers/repos.ts";
import type { Wait } from "../src/item/contract.ts";

const HEAD = "a".repeat(40);

test("a change of mergeable alone, a red reading again after a rerun went pending, or the first reading after a rerun was sent gives a new checks event; the same reading gives none", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await t.open({ app: true });
    const { queryDb } = await import("../src/db/query-db.ts");
    const q = queryDb(db);
    await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
    const START = "2026-12-01T08:00:00.000Z";
    await q.run(q.k.insertInto("main.tracked_repos").values({ name: "app", added_by: "op", added_at: START, pipeline: 1 }));
    await q.run(q.k.insertInto("main.repos").values({ name: "app", owner: TEST_OWNER, default_branch: "main" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER, default_branch: "main" })));
    await reloadRepoOwners(db);
    await q.run(q.k.insertInto("main.items").values({ repo: "app", number: 1, kind: "pr", state: "OPEN", title: "Fix", author: "someone", additions: 5, deletions: 0, head_oid: HEAD, head_ref: "fix", head_repo: "someone/app", base_ref: "main", created_at: START, updated_at: START }));
    const row = await ensureItemRow(db, { repo: "app", number: 1 }, "pr", START);
    assert.ok(await writeItemRow(db, { ...row, state: "working", goal: "review", started: { login: "maint", at: START, via: "github" as const } }, row.version));
    const base: PrChecks = { repo: "app", number: 1, head_oid: HEAD, state: "OPEN", is_draft: false, overall: "success", checks: [], mergeable: "MERGEABLE", merge_state: "CLEAN", maintainer_can_modify: true };
    const keys = async () => (await q.all(q.k.selectFrom("main.item_events").select("event_key").where("event_key", "like", "checks:%"))).length;
    // Clears the stored plan, so a re-plan on the next reading writes a line and a reading dropped as applied writes none.
    const clear = async () => {
      const now = (await loadItemRow(db, { repo: "app", number: 1 }))!;
      assert.ok(await writeItemRow(db, { ...now, state: "working", wait: null }, now.version));
    };
    let minute = 0;
    const read = async (r: Partial<PrChecks>) => await saveChecks(db, [{ ...base, ...r }], new Date(Date.parse(START) + ++minute * 60_000).toISOString());
    await read({});
    const first = await keys();
    await read({});
    assert.equal(await keys(), first);
    // A red reading, then the re-run of the failed check pending, then red again: a reading identical to the first red one.
    const red: Partial<PrChecks> = { overall: "failure", checks: [{ name: "ci / test", state: "failure", run: 7 }] };
    await read(red);
    const r1 = await keys();
    assert.equal(r1, first + 1);
    await read({ overall: "pending", checks: [{ name: "ci / test", state: "pending", run: 7 }] });
    await clear();
    const pending = await keys();
    await read(red);
    assert.equal(await keys(), pending + 1);
    await clear();
    const conflicting = { ...red, mergeable: "CONFLICTING", merge_state: "DIRTY" };
    await read(conflicting);
    assert.equal(await keys(), pending + 2);
    // A rerun of the failed runs (the outbox marks it on the stored checks) is settled by the next read, even one that repeats.
    await markChecksRerun(db, { repo: "app", number: 1 }, HEAD, new Date(Date.parse(START) + minute * 60_000 + 30_000).toISOString());
    await clear();
    await read(conflicting);
    assert.equal(await keys(), pending + 3);
    await clear();
    await read(conflicting);
    assert.equal(await keys(), pending + 3);
  } finally {
    await t.close();
  }
});

test("wait lines say what is true: CI not reported, a runner held for its reserve", () => {
  const since = "2026-11-23T14:02:00.000Z";
  const ci: Wait = { kind: "ci", ref: "head:abc", since, detail: { head: HEAD, running: 0, total: 0 } };
  assert.match(waitLine(ci), /to report/);
  assert.doesNotMatch(waitLine(ci), /0 of 0/);
  const runner: Wait = { kind: "runner", ref: "login:mira", since, detail: { task: "review", login: "mira", why: "quota-held" } };
  assert.match(waitLine(runner), /usage reserve/);
  assert.doesNotMatch(waitLine(runner), /slots busy/);
  const pod: Wait = { kind: "pod", ref: "workspace:r", since, detail: { pool: "workspace", unhealthy: "cluster-a" } };
  assert.match(waitLine(pod), /health check fails/);
});

test("a status comment whose line is its label prints the label once", () => {
  const v = { label: "Merged", line: "Merged.", people: {}, queue: null, parts: [], question: null } as unknown as Parameters<typeof statusText>[0];
  assert.doesNotMatch(statusText(v, { slug: null, base: null }).line, /Merged\.\*\* Merged/);
});
