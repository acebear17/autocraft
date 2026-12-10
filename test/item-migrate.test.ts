// The core v2 cut-over on a seeded database, through the real reducer and next(): every row of the design 10.4 table gets
// the state it should, the automatic rule's work goes on only where its conditions hold, an implementation PR takes its
// issue's approval, the old core's clean review is not made again, a second run changes nothing, the dry run reports what
// the run writes, a real run refuses while old work is in flight, and `core export-intent` writes back only applied answers,
// a yes included.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTO_RULE, type ItemKey, type State } from "../src/item/contract.ts";
import { reduceItem } from "../src/item/reduce.ts";
import { openQuestion } from "../src/data/item/index.ts";
import { MIGRATE_EVENT, migrate, type MigrationReport } from "../src/item/migrate.ts";
import { exportIntent } from "../src/item/export-intent.ts";
import { testDatabase } from "./test-db.ts";
import type { Db } from "./helpers/raw-db.ts";

const T = "2026-11-29T10:00:00.000Z";
const DAY_AGO = "2026-11-28T10:00:00.000Z";
const APP = "acme/app";
const LIB = "acme/lib";

type Wf = { state: string; kind?: "pr" | "issue"; entry?: string; approved?: boolean; startedBy?: string; startedVia?: string; startedAt?: string; prNumber?: number; plan?: unknown[]; rec?: unknown; blockerParams?: unknown; stopped?: boolean };

async function seed(db: Db): Promise<void> {
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
  await run("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES (?, 'op', ?, 1)", APP, T);
  await run("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES (?, 'op', ?, 1)", LIB, T);
  // A maintainer's Task Runner that can review now, opted in for acme/app only; another opted in for acme/lib reports no model.
  const runner = async (login: string, repo: string, models: Record<string, string>) => {
    await run("INSERT INTO access (login, role) VALUES (?, 'maintainer')", login);
    await run("INSERT INTO mcp_tokens (login, token_hash, created_at, expires_at, kind, can_run) VALUES (?, ?, ?, '2027-11-29T00:00:00.000Z', 'runner', 1)", login, `hash-${login}`, DAY_AGO);
    await run("INSERT INTO user_settings (login, key, value, updated_at) VALUES (?, 'repos', ?, ?)", login, JSON.stringify([repo]), DAY_AGO);
    const token = (await db.prepare("SELECT id FROM mcp_tokens WHERE login = ?").get(login)) as { id: number };
    await run("INSERT INTO remote_helpers (token_id, login, readiness, harness, models, reserve, reported_at, slots, busy, idle_claim_at) VALUES (?, ?, 'ready', 'claude', ?, '{}', ?, 4, 0, ?)",
      token.id, login, JSON.stringify(models), Date.parse(T), Date.parse(T));
  };
  await runner("rob", APP, { top: "claude-opus-4-5", mid: "claude-sonnet-4-5", small: "claude-haiku-4-5" });
  await runner("sam", LIB, {});

  const item = (repo: string, n: number, kind: "pr" | "issue", state = "OPEN") =>
    run("INSERT INTO items (repo, number, kind, state, head_oid, author, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'ann', 'Change', ?, ?)", repo, n, kind, state, kind === "pr" ? `h${n}` : null, DAY_AGO, DAY_AGO);
  const wf = (n: number, w: Wf) => run(
    `INSERT INTO item_workflows (repo, number, kind, entry, state, started_by, started_at, started_via, base_head, accepted_head, approved_by, approved_at, approved_via,
      stopped_by, stopped_at, blocker_params, rec, rec_head, plan, pr_number, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    APP, n, w.kind ?? "pr", w.entry ?? "merge", w.state, w.startedBy ?? "mira", w.startedAt ?? DAY_AGO, w.startedVia ?? "github",
    w.kind === "issue" ? null : `h${n}`, w.kind === "issue" ? null : `h${n}`,
    w.approved ? "mira" : null, w.approved ? DAY_AGO : null, w.approved ? "github" : null,
    w.stopped ? "lee" : null, w.stopped ? DAY_AGO : null, w.blockerParams ? JSON.stringify(w.blockerParams) : null,
    w.rec ? JSON.stringify(w.rec) : null, w.rec && w.kind !== "issue" ? `h${n}` : null, JSON.stringify(w.plan ?? []), w.prNumber ?? null, DAY_AGO);
  const status = async (repo: string, n: number, state: string, auto: boolean) => {
    await run("INSERT INTO item_status (repo, number, kind, state, label, key, since) VALUES (?, ?, 'pr', ?, 'Working', 'k', ?)", repo, n, state, DAY_AGO);
    await run("INSERT INTO item_plans (repo, number, kind, state, actions, reasons, view, planned_at) VALUES (?, ?, 'pr', 'reviewing', '[]', '[]', ?, ?)", repo, n, JSON.stringify(auto ? { auto: true } : {}), DAY_AGO);
  };
  const part = { n: 1, title: "Null check", source: "review", major: true, state: "planned" };

  for (const n of [1, 2, 4, 5, 6, 7, 8, 9, 12, 13, 14, 15, 17, 18, 19, 21]) await item(APP, n, "pr");
  for (const n of [10, 11, 16]) await item(APP, n, "issue");
  await item(APP, 20, "pr", "CLOSED");
  await item(LIB, 3, "pr");
  await run("INSERT INTO items (repo, number, kind, state) VALUES ('other/untracked', 1, 'pr', 'OPEN')");

  // 1: no workflow. 2: the automatic rule's work with an opted-in runner that can review; 3: the same with one that cannot;
  // 4: an automatic review.
  await status(APP, 2, "running", true);
  await status(LIB, 3, "running", true);
  await status(APP, 4, "queued", false);
  await wf(5, { state: "running", approved: true });
  await wf(6, { state: "running", entry: "review" });
  await wf(7, { state: "blocked", approved: true, rec: { text: "CI is red." } });
  await wf(8, { state: "recommending", entry: "review", plan: [part], rec: { text: "Fix 1, then merge.", parts: { fix: [1] }, merges: true } });
  await wf(9, { state: "recommending", entry: "review", startedVia: "cli", startedAt: "2026-11-25T12:00:00.000Z", rec: { text: "Merge." } });
  await wf(10, { state: "recommending", kind: "issue", entry: "implement", rec: { text: "Try again?", answer: { question: { implementation: 4, round: 1 }, option: "retry" } } });
  await wf(11, { state: "recommending", kind: "issue", entry: "implement", rec: { text: "Which API?", question: { implementation: 5, round: 2 } } });
  await wf(12, { state: "waiting", approved: true, blockerParams: { author: { login: "ann", head: "h12", text: "Please add a test.", by: "mira", at: DAY_AGO } } });
  await wf(13, { state: "stopped", approved: true, stopped: true, plan: [part] });
  await wf(14, { state: "backlog", stopped: true });
  await wf(15, { state: "done", approved: true });
  // 16: an approved implementation whose PR (17) has no workflow row and no stored link: the attempt row links it.
  await wf(16, { state: "running", kind: "issue", entry: "implement", approved: true });
  await run("INSERT INTO implementations (repo, number, queued_by, state, attempt, text_hash, pr_number, created_at, updated_at) VALUES (?, 16, 'mira', 'pr-open', 1, 'x', 17, ?, ?)", APP, T, T);
  await status(APP, 17, "running", false);
  // 18: the automatic rule stopped for a person.
  await wf(18, { state: "recommending", startedBy: AUTO_RULE, startedVia: "cli", rec: { text: "Unsure: merge?", merges: true } });
  // 21: the bulk CLI start, recorded under the rule's name.
  await wf(21, { state: "recommending", entry: "review", startedBy: AUTO_RULE, startedVia: "cli", startedAt: "2026-11-28T01:00:00.000Z", rec: { text: "Merge." } });
  // 19: approved, and the old core reviewed its head cleanly since.
  await wf(19, { state: "running", approved: true });
  await run("INSERT INTO opus_reviews (repo, number, head_oid, at, mode, verdict) VALUES (?, 19, 'h19', ?, 'full', 'take')", APP, "2026-11-28T22:00:00.000Z");
  // A live fix session of the old core, which the run ends.
  await run("INSERT INTO fix_sessions (kind, repo, number, state, created_at, updated_at) VALUES ('pr', ?, 5, 'live', ?, ?)", APP, DAY_AGO, DAY_AGO);
}

const n = (r: MigrationReport, k: number, repo = APP) => r.rows.find((x) => x.item.repo === repo && x.item.number === k);
const stateOf = async (db: Db, k: number, repo = APP) => ((await db.prepare("SELECT state, goal, approved_by FROM item_state WHERE repo = ? AND number = ?").get(repo, k)) ?? null) as { state: State; goal: string | null; approved_by: string | null } | null;
const countOf = async (db: Db, table: string) => Number(((await db.prepare(`SELECT count(*) AS n FROM ${table}`).get()) as { n: number | string }).n);

test("core migrate maps every row of the 10.4 table through next(), once, and the dry run shows what it writes", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    await seed(db);

    // Old work in flight refuses a real run and writes nothing.
    await db.prepare("INSERT INTO jobs (step, params, requested_by, requested_at, state) VALUES ('fixup', '{}', 'pipeline', ?, 'running')").run(T);
    const blocked = await migrate(db, { dryRun: false, now: T });
    assert.ok(blocked.refused.some((x) => /job \d+ \(fixup/.test(x)));
    assert.equal(await countOf(db, "item_state"), 0);
    await db.prepare("UPDATE jobs SET state = 'done'").run();

    // A PR head read that marked a check bad for its several runs is read again; another head's read stays.
    const headRead = (sha: string, bad: string | null) => db.prepare("INSERT INTO pr_head_failures (repo, head_sha, state, keys, reason, read_at) VALUES (?, ?, 'read', ?, NULL, ?)")
      .run(APP, sha, JSON.stringify({ build: { steps: [], tests: [], summary: null, bad, runId: 1 } }), DAY_AGO);
    await headRead("dup", "more than one check run carries its name");
    await headRead("plain", null);

    const dry = await migrate(db, { dryRun: true, now: T });
    assert.deepEqual(dry.failed, []);
    assert.equal(dry.rereadHeads, 1);
    assert.equal(await countOf(db, "pr_head_failures"), 2);
    assert.equal(await countOf(db, "item_state"), 0);
    assert.equal(await countOf(db, "item_events"), 0);
    assert.equal(await countOf(db, "tasks"), 0);
    assert.equal(dry.fixSessions.length, 1);

    const real = await migrate(db, { dryRun: false, now: T });
    assert.deepEqual(real.failed, []);
    assert.deepEqual(real.refused, []);
    assert.deepEqual(dry.rows, real.rows);
    assert.deepEqual(dry.byState, real.byState);
    assert.deepEqual(real.noLine, []);
    assert.equal(real.rereadHeads, 1);
    assert.deepEqual((await db.prepare("SELECT head_sha FROM pr_head_failures").all()).map((r) => (r as { head_sha: string }).head_sha), ["plain"]);
    assert.equal(((await db.prepare("SELECT state FROM fix_sessions").get()) as { state: string }).state, "ended");

    // Open items of tracked repos only, each with one row.
    assert.equal(await countOf(db, "item_state"), 20);
    assert.equal(await stateOf(db, 20), null);

    const live: readonly State[] = ["working", "waiting"];
    // No workflow, or an ended one: idle.
    for (const k of [1, 15]) assert.equal((await stateOf(db, k))?.state, "idle");
    // The automatic rule: goal merge by the rule only with an opted-in runner; an automatic review is not the rule's.
    assert.equal(n(real, 2)?.goal, null);
    assert.deepEqual([(await stateOf(db, 2))?.goal, (await stateOf(db, 2))?.approved_by], ["merge", AUTO_RULE]);
    assert.ok(live.includes((await stateOf(db, 2))!.state));
    assert.equal((await stateOf(db, 3, LIB))?.state, "idle");
    assert.equal((await stateOf(db, 4))?.state, "idle");
    assert.deepEqual(real.notEligible.map((x) => x.item.number).sort(), [3, 4]);
    // Running and blocked rows: their goal, derived from the facts; the blocked row's old question is not copied.
    for (const k of [5, 6, 7, 19]) assert.ok(live.includes((await stateOf(db, k))!.state), `#${k}`);
    assert.equal((await stateOf(db, 6))?.goal, "review");
    assert.equal(await openQuestion(db, { repo: APP, number: 7 }), null);
    // A person's recommendation, and the session's question of an implementation: asking.
    for (const k of [8, 11]) assert.equal((await stateOf(db, k))?.state, "asking", `#${k}`);
    // The bulk CLI start: idle. A stuck implementation: derived again.
    for (const k of [9, 21]) assert.equal((await stateOf(db, k))?.state, "idle", `#${k}`);
    assert.equal((await stateOf(db, 18))?.state, "asking");
    assert.equal((await stateOf(db, 10))?.goal, "implement");
    assert.notEqual((await stateOf(db, 10))?.state, "asking");
    assert.equal((await stateOf(db, 12))?.state, "waiting");
    for (const k of [13, 14]) assert.equal((await stateOf(db, k))?.state, "parked", `#${k}`);
    // The implementation PR with no workflow row takes the issue's approval, over its old status; the issue keeps the link.
    assert.deepEqual([(await stateOf(db, 17))?.goal, (await stateOf(db, 17))?.approved_by], ["merge", "mira"]);
    assert.equal(Number(((await db.prepare("SELECT pr_number FROM item_state WHERE repo = ? AND number = 16").get(APP)) as { pr_number: number }).pr_number), 17);
    // The rule's unsure review asks a person, with no approval to merge on.
    assert.equal((await stateOf(db, 18))?.state, "asking");
    assert.equal((await stateOf(db, 18))?.approved_by, null);
    // The old core's clean review counts; an approved item with none is reviewed.
    assert.ok(n(real, 19)?.carried);
    assert.equal(n(real, 19)?.reviewAgain, false);
    assert.equal(n(real, 5)?.reviewAgain, true);

    // A second run finds every item migrated and changes nothing.
    const lines = await countOf(db, "item_events");
    const again = await migrate(db, { dryRun: false, now: "2026-11-29T11:00:00.000Z" });
    assert.equal(again.rows.length, 0);
    assert.equal(again.already, real.rows.length);
    assert.deepEqual(again.byState, {});
    assert.equal(again.existing, real.items - real.rows.length);
    assert.equal(await countOf(db, "item_events"), lines);
    assert.equal(Number(((await db.prepare("SELECT count(*) AS n FROM item_events WHERE event_key = ?").get(MIGRATE_EVENT)) as { n: number | string }).n), real.rows.length);

    // Rollback: a yes to the migrated recommendation writes its approval back; a refused second answer writes nothing.
    const pr8: ItemKey = { repo: APP, number: 8 };
    const q = (await openQuestion(db, pr8))!;
    const at = (min: number) => new Date(Date.parse(T) + min * 60_000).toISOString();
    await reduceItem(db, { kind: "answer", item: pr8, at: at(1), by: { login: "kai", at: at(1), via: "github" }, questionId: q.id, text: "yes", commands: [{ word: "yes" }] });
    await reduceItem(db, { kind: "answer", item: pr8, at: at(2), by: { login: "zed", at: at(2), via: "github" }, questionId: q.id, text: "merge", commands: [{ word: "merge", fullReview: false }] });
    const out = await exportIntent(db, { since: T, dryRun: false });
    assert.deepEqual(out.failed, []);
    const w8 = (await db.prepare("SELECT state, approved_by FROM item_workflows WHERE repo = ? AND number = 8 ORDER BY id DESC").get(APP)) as { state: string; approved_by: string | null };
    assert.equal(w8.approved_by, "kai");
    assert.equal((await exportIntent(db, { since: T, dryRun: false })).items, 0);
  } finally {
    await t.close();
  }
});
