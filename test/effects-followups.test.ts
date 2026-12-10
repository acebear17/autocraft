// Follow-ups after the merge (design 4.5): a listed part never holds a merge, and is filed once, keyed by its part.
import type { Db } from "../src/db/index.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureItemRow, loadItemRow, postMergeFindingOf, writeItemRow } from "../src/data/item/index.ts";
import { FollowUpCapError, followUpEffects, postMergeEffects, postMergeReviewDue } from "../src/effects/followups.ts";
import type { ItemRow } from "../src/item/contract.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import { addTrackedRepo, setRepoSwitches, writeSetting } from "../src/data/control/index.ts";
import { enqueue, FOLLOW_UP_CAPPED, installEffectWriters, mayHaveSent, outboxBatch, runOutbox, sendEffect } from "../src/effects/outbox.ts";
import { StoppedError } from "../src/agents/call.ts";
import { sameDefect } from "../src/effects/followup-dupes.ts";
import { issueBody, locationOf } from "../src/effects/followup-template.ts";
import { coreWriters } from "../src/effects/writers.ts";
import { effectsOf } from "../src/data/item/index.ts";
import type { EffectRow } from "../src/effects/contract.ts";
import type { Exec } from "../src/github/git.ts";
import { queryDb } from "../src/db/query-db.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import { putRepos, TEST_OWNER } from "./helpers/repos.ts";
import { findingsOf } from "../src/task/kinds/review.ts";
import { testDatabase } from "./test-db.ts";

const AT = "2026-11-29T10:00:00.000Z";
const ITEM = { repo: "acme/widget", number: 7 };
const MIRA = { login: "mira", at: AT, via: "github" as const };

async function approvedRow(db: Db): Promise<ItemRow> {
  const r = await ensureItemRow(db, ITEM, "pr", AT);
  const row: ItemRow = {
    ...r, state: "merged", goal: "merge", approved: MIRA, started: MIRA,
    parts: [{ n: 1, title: "Rename the helper", source: "review", blocking: false, state: "listed" }],
  };
  assert.ok(await writeItemRow(db, row, r.version));
  return (await loadItemRow(db, ITEM))!;
}

test("a listed part is filed once and a post-merge review is due only after AutoCraft pushed", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  const row = await approvedRow(db);
  const first = await followUpEffects(db, ITEM, AT);
  const again = await followUpEffects(db, ITEM, AT);
  assert.equal(first.length, 1);
  assert.equal(first[0]!.kind, "open-issue");
  assert.equal(first[0]!.key, again[0]!.key);
  assert.equal(await postMergeReviewDue(db, row, "abc"), null);
  const t = await insertTask(db, { item: ITEM, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "aaa" }, AT);
  await moveTask(db, t.id, ["queued"], { state: "done", at: "2026-11-29T11:00:00.000Z", outcome: "pushed", pushedHead: "bbb" });
  assert.deepEqual(await postMergeReviewDue(db, row, "abc"), {});
  await tdb.close();
});

test("no post-merge review runs when the merge landed the head the pre-merge review covered; one reads the difference when it landed more", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  const row = await approvedRow(db);
  // AutoCraft changed the code after the approval: without a covering pre-merge review the whole merge is reviewed, as before.
  const t = await insertTask(db, { item: ITEM, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: "aaa" }, AT);
  await moveTask(db, t.id, ["queued"], { state: "done", at: "2026-11-29T11:00:00.000Z", outcome: "pushed", pushedHead: "bbb" });
  assert.deepEqual(await postMergeReviewDue(db, row, "m1", { reviewed: null }), {});
  // The merge landed exactly the reviewed head: nothing is reviewed after it.
  assert.equal(await postMergeReviewDue(db, row, "m1", { reviewed: "bbb" }), null);
  // A conflict resolution or a car fix landed with it: only what it landed beyond the reviewed head is reviewed.
  assert.deepEqual(await postMergeReviewDue(db, row, "m1", { reviewed: "bbb", combined: true }), { reviewed: "bbb" });
  assert.deepEqual(await postMergeReviewDue(db, row, "m1", { reviewed: "bbb", carFixed: true }), { reviewed: "bbb" });
  // A finding the pre-merge review planned and no fix-up made yet is filed by nobody at a hand merge: the whole merge is reviewed.
  const planned = { ...row, parts: [{ n: 2, title: "Drops the last row", source: "review" as const, blocking: true, state: "planned" as const }] };
  assert.deepEqual(await postMergeReviewDue(db, planned, "m1", { reviewed: "bbb" }), {});
  await tdb.close();
});

test("a clean update or a hand-merged item starts no post-merge review and files no listed part", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  const row = await approvedRow(db);
  const t = await insertTask(db, { item: ITEM, kind: "update", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "aaa" }, AT);
  await moveTask(db, t.id, ["queued"], { state: "done", at: "2026-11-29T11:00:00.000Z", outcome: "pushed", pushedHead: "bbb" });
  assert.equal(await postMergeReviewDue(db, row, "abc"), null);
  const cur = (await loadItemRow(db, ITEM))!;
  assert.ok(await writeItemRow(db, { ...cur, approved: null }, cur.version));
  assert.equal((await followUpEffects(db, ITEM, AT)).length, 0);
  await tdb.close();
});

test("a post-merge review's classed blocking findings, security and data loss too, file issues and go to the automatic fix", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  await writeSetting(db, "core_v2", "1");
  await approvedRow(db);
  // A blocking finding neither Jev nor Haiku could class is filed only (src/task/review/classify.ts).
  const effects = await postMergeEffects(db, ITEM, 5, {
    summary: "s", findings: [
      { title: "Drops the last row", detail: "The loop stops one early.", blocking: true, class: "regression" },
      { title: "Token printed in the log", detail: "The token reaches the log.", blocking: true, class: "security" },
      { title: "Deletes drafts on quit", detail: "Quit removes unsaved drafts.", blocking: true, class: "data-loss" },
      { title: "Rename it", detail: "Naming.", blocking: false },
      { title: "Odd lock order", detail: "Unclear.", blocking: true },
    ],
  });
  assert.equal(effects.length, 5);
  const issues = effects.flatMap((e) => (e.kind === "open-issue" ? [e] : []));
  assert.deepEqual(issues.map((e) => e.regression === true), [true, true, true, false, false], "every classed blocking finding goes to the automatic fix");
  const plain = issues.find((e) => e.body.includes("The loop stops one early."))!;
  const security = issues.find((e) => e.body.includes("The token reaches the log."))!;
  const loss = issues.find((e) => e.body.includes("Quit removes unsaved drafts."))!;
  assert.ok(security.title.startsWith("Security:") && security.title.includes("Token printed in the log"), "the security issue names its class in the title");
  assert.ok(loss.title.startsWith("Data loss:"), "so does the data-loss issue");
  assert.ok(/security/i.test(security.body.split("\n")[0]!) && security.body.split("\n")[0]!.includes(`#${ITEM.number}`), "its first line names the class and links the merged PR");
  assert.ok(/data loss/i.test(loss.body.split("\n")[0]!));
  assert.ok(!/security|data loss/i.test(plain.title + plain.body.split("\n")[0]!), "a regression's issue reads as before");
  await enqueue(db, effects, AT);
  // The repo is tracked and the mirror has the issues as they are filed, so the reducer applies each automatic fix's command.
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.tracked_repos").values({ name: ITEM.repo, added_by: "op", added_at: AT, pipeline: 1 }));
  for (let i = 41; i <= 45; i++) await q.run(q.k.insertInto("main.items").values({ repo: ITEM.repo, number: i, kind: "issue", state: "OPEN", author: "lee", title: `Issue ${i}`, body: "" }));
  let n = 40;
  const numbers = new Map<string, number>();
  await runOutbox(db, AT, { send: async (_db, row) => {
    const num = ++n;
    if (row.effect.kind === "open-issue") numbers.set(row.effect.title, num);
    return { ok: true, result: { number: num, url: "u" } };
  } });
  // onPostMergeFinding got past its gates (setting on, an approver to run as) and took the filed issue: its row exists. The
  // implement command itself is applied by the reducer once the mirror has the issue.
  const securityIssue = { repo: ITEM.repo, number: numbers.get(security.title)! };
  assert.ok(await loadItemRow(db, securityIssue), "the security issue is taken up for the automatic fix");
  assert.deepEqual(await postMergeFindingOf(db, securityIssue), { merged: ITEM, class: "security" }, "its fix finds the merged PR and the class");
  assert.equal(await postMergeFindingOf(db, { repo: ITEM.repo, number: numbers.get(issues[3]!.title)! }), null, "an unclassed finding's issue is no automatic fix");
  // A classed filing in another repo whose issue has the same numbers belongs to that repo's issues only.
  const OTHER = { repo: "acme/other", number: 3 };
  for (const num of [securityIssue.number, numbers.get(issues[3]!.title)!]) {
    const other = { item: OTHER, as: null, key: `followup:${OTHER.repo}#${OTHER.number}:postmerge:${num}`, kind: "open-issue", title: "t", body: "b", regression: true, class: "regression" };
    await q.run(q.k.insertInto("main.effects").values({
      repo: OTHER.repo, number: OTHER.number, kind: "open-issue", effect_key: other.key, payload: JSON.stringify(other), state: "done", next_at: AT, created_at: AT, done_at: AT,
      result: JSON.stringify({ number: num, url: "u" }),
    }));
    assert.deepEqual(await postMergeFindingOf(db, { repo: OTHER.repo, number: num }), { merged: OTHER, class: "regression" }, "the other repo's issue finds its own filing");
  }
  assert.deepEqual(await postMergeFindingOf(db, securityIssue), { merged: ITEM, class: "security" }, "another repo's filing does not answer for this repo's issue");
  assert.equal(await postMergeFindingOf(db, { repo: ITEM.repo, number: numbers.get(issues[3]!.title)! }), null, "nor makes this repo's unclassed issue an automatic fix");
  // A later review of the item repeating a classed finding's text without its class files nothing again.
  const later = await postMergeEffects(db, ITEM, 6, { summary: "s", findings: [{ title: "Token printed in the log", detail: "Again.", blocking: false }] });
  assert.equal(later.length, 0, "the class prefix does not make the same finding new");
  await tdb.close();
});

test("one merged item starts at most the set number of automatic follow-up fixes, of any class", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  await writeSetting(db, "core_v2", "1");
  await writeSetting(db, "postmerge_followup_implement_max", "1");
  await approvedRow(db);
  const effects = await postMergeEffects(db, ITEM, 5, {
    summary: "s", findings: [{ title: "Drops the last row", detail: "Stops early.", blocking: true, class: "regression" }, { title: "Loses the cache", detail: "Never kept.", blocking: true, class: "data-loss" }],
  });
  await enqueue(db, effects, AT);
  let n = 40;
  await runOutbox(db, AT, { send: async () => ({ ok: true, result: { number: ++n, url: "u" } }) });
  const fixes = (await effectsOf(db, ITEM)).map((r) => (r.result as { fix?: { started: boolean } }).fix?.started);
  assert.deepEqual(fixes, [true, false]);
  assert.equal(await loadItemRow(db, { repo: ITEM.repo, number: 42 }), null, "the issue over the cap is left for a person");
  await tdb.close();
});

test("a comment effect sent again after its lease ran out finds the comment its first send posted", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  await writeSetting(db, "core_v2", "1");
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.tracked_repos").values({ name: "app", added_by: "op", added_at: AT, pipeline: 1 }));
  await q.run(q.k.insertInto("main.repos").values({ name: "app", owner: TEST_OWNER, default_branch: "main" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER, default_branch: "main" })));
  await reloadRepoOwners(db);
  const item = { repo: "app", number: 1 };
  const r = await ensureItemRow(db, item, "issue", AT);
  assert.ok(await writeItemRow(db, { ...r, state: "working", goal: "review", started: MIRA }, r.version));
  const posts: string[][] = [];
  const exec: Exec = async (_cmd, args) => {
    if (args[0] === "api") return { code: 0, stdout: `https://github.com/${TEST_OWNER}/app/issues/1#issuecomment-9\n`, stderr: "" };
    posts.push(args);
    return { code: 0, stdout: "", stderr: "" };
  };
  const effect = { item, as: null, key: "reply:1", kind: "comment" as const, body: "The fix is in." };
  const row: EffectRow = { id: 3, effect, state: "pending", tries: 0, nextAt: "2026-11-29T10:10:00.000Z", createdAt: AT, doneAt: null, error: null, result: null };
  const got = await coreWriters({ exec }).comment!(db, effect, row);
  assert.deepEqual(got, { url: `https://github.com/${TEST_OWNER}/app/issues/1#issuecomment-9` });
  assert.deepEqual(posts, [], "nothing was posted a second time");
  await tdb.close();
});

test("the same follow-ups from several tries are filed once, and filing again files nothing", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  await writeSetting(db, "core_v2", "1");
  const r = await ensureItemRow(db, ITEM, "pr", AT);
  assert.ok(await writeItemRow(db, { ...r, state: "merged" }, r.version));
  const tryWith = async (n: number): Promise<void> => {
    const t = await insertTask(db, { item: ITEM, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "aaa" }, AT);
    await moveTask(db, t.id, ["queued"], { state: "done", at: AT, outcome: "pushed", result: { summary: "s", followUps: [
      { title: n === 2 ? "Unused test file: fixture.rs is reached by no module." : "Unused test file fixture.rs is reached by no module", body: `Seen in try ${n}.` },
      { title: "The unreached-file check can compare against a stale base", body: `Try ${n} saw it.` },
    ] } });
  };
  for (const n of [1, 2, 3]) await tryWith(n);
  const sent: string[] = [];
  let number = 100;
  const send = async (_db: Db, row: EffectRow) => { sent.push(row.effect.kind === "open-issue" ? row.effect.body : ""); return { ok: true as const, result: { number: ++number, url: "u" } }; };
  await enqueue(db, await followUpEffects(db, ITEM, AT), AT);
  await runOutbox(db, AT, { send });
  assert.equal(sent.length, 2, "two findings, two issues");
  assert.ok(sent.every((b) => b.includes("3")), "the latest try's text is filed");
  await tryWith(4);
  await enqueue(db, await followUpEffects(db, ITEM, AT), AT);
  await runOutbox(db, AT, { send });
  assert.equal(sent.length, 2, "a finding already filed for the item is not filed again");
  await tdb.close();
});

test("code that belongs upstream is a non-blocking finding filed in the upstream, or in the PR's repo when that would leave a private repo or the upstream's switch is off", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  const app = { repo: "widget", number: 9 };
  await putRepos(db, [{ name: "widget", visibility: "public" }, { name: "corelib", visibility: "public" }]);
  for (const name of ["widget", "corelib"]) await addTrackedRepo(db, { name, by: "mira" });
  await writeSetting(db, "pipeline_enabled", "1");
  await setRepoSwitches(db, [{ repo: "corelib", on: true }], "op");
  const reported = [
    { title: "Move the colour parser to corelib", detail: "A general parser added here.", class: null, placement: { upstream: "CoreLib", issue_in: "upstream" }, file: "src/colour.rs", line: 3 },
    { title: "The colour parser drops the alpha channel", detail: "Broken here.", class: "regression", placement: { upstream: "corelib", issue_in: "upstream" } },
    { title: "Move the grid maths to elsewhere", detail: "Not a listed upstream.", class: null, placement: { upstream: "elsewhere", issue_in: "upstream" } },
  ];
  const [moved, broken, other] = findingsOf(reported, undefined, ["corelib"]);
  assert.deepEqual([moved!.blocking, moved!.placement], [false, { upstream: "corelib", issueIn: "upstream" }], "a placement never blocks");
  assert.deepEqual([broken!.blocking, broken!.placement], [true, undefined], "a blocking class keeps the finding blocking, without its placement");
  assert.equal(other!.placement, undefined, "an upstream the task did not list is no placement");
  const r = await ensureItemRow(db, app, "pr", AT);
  const parts = [{ n: 1, title: moved!.title, detail: moved!.detail, source: "review" as const, blocking: false, file: moved!.file, line: moved!.line, placement: moved!.placement!, state: "listed" as const }];
  assert.ok(await writeItemRow(db, { ...r, state: "merged", goal: "merge", approved: MIRA, started: MIRA, parts }, r.version));
  const [up] = await followUpEffects(db, app, AT);
  assert.ok(up?.kind === "open-issue" && up.repo === "corelib" && up.body.includes(`${TEST_OWNER}/widget#9`), "filed upstream, naming the PR across repos");
  await setRepoSwitches(db, [{ repo: "corelib", on: false }], "op");
  const [off] = await followUpEffects(db, app, AT);
  assert.ok(off?.kind === "open-issue" && off.repo === undefined, "an upstream whose switch is off gets no issue of AutoCraft's: it is filed in the PR's repo");
  await setRepoSwitches(db, [{ repo: "corelib", on: true }], "op");
  await putRepos(db, { name: "widget", visibility: "private" });
  const [here] = await followUpEffects(db, app, AT);
  assert.ok(here?.kind === "open-issue" && here.repo === undefined && here.body.startsWith("Follow-up to #9."), "a private repo's code is not described in a public upstream");
  await putRepos(db, [{ name: "widget", visibility: "public" }, { name: "corelib", visibility: "private" }]);
  const [hidden] = await followUpEffects(db, app, AT);
  assert.ok(hidden?.kind === "open-issue" && !hidden.body.includes("in corelib"), "a public repo's follow-up never names a private upstream");
  await tdb.close();
});

async function mergedWith(db: Db, parts: ItemRow["parts"]): Promise<void> {
  const r = await ensureItemRow(db, ITEM, "pr", AT);
  assert.ok(await writeItemRow(db, { ...r, state: "merged", goal: "merge", approved: MIRA, started: MIRA, parts }, r.version));
}

async function doneTask(db: Db, followUps: unknown[]): Promise<number> {
  const t = await insertTask(db, { item: ITEM, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "aaa" }, AT);
  await moveTask(db, t.id, ["queued"], { state: "done", at: AT, outcome: "pushed", result: { summary: "s", followUps: followUps as never } });
  return t.id;
}

test("a low-severity part, task follow-up or post-merge finding is noted, not filed; a medium one is filed with its location", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  await mergedWith(db, [
    { n: 1, title: "Reword the retry log line", source: "review", blocking: false, severity: "low", file: "src/log.ts", line: 4, state: "listed" },
    { n: 2, title: "The queue drain stalls on an empty batch", source: "review", blocking: false, severity: "medium", file: "src/queue.ts", line: 80, state: "listed" },
  ]);
  await doneTask(db, [{ title: "Rename the helper", body: "Naming.", file: "src/util.ts", line: 9, severity: "low" }]);
  const lows: string[] = [];
  const effects = await followUpEffects(db, ITEM, AT, lows);
  assert.deepEqual(effects.map((e) => e.kind === "open-issue" && e.title), ["The queue drain stalls on an empty batch"]);
  assert.ok(effects[0]!.kind === "open-issue" && effects[0]!.body.includes("Location: `src/queue.ts:80`"));
  assert.equal(lows.length, 2, "both low ones are noted for the item's history");
  assert.ok(lows.some((l) => l.includes("Reword the retry log line") && l.includes("src/log.ts:4")));

  const pmLows: string[] = [];
  const pm = await postMergeEffects(db, ITEM, 9, { summary: "s", findings: [
    { title: "Comment says seconds, code uses ms", detail: "Wording.", blocking: false, severity: "low", file: "src/time.ts", line: 3 },
    { title: "Drops the last row", detail: "Stops early.", blocking: true, class: "regression", severity: "low", file: "src/rows.ts", line: 7 },
  ] }, pmLows);
  assert.deepEqual(pm.map((e) => e.kind === "open-issue" && e.title), ["Drops the last row"], "a blocking finding is filed whatever its severity");
  assert.equal(pmLows.length, 1);
  await tdb.close();
});

test("follow-ups of one item in the same file within 20 lines are filed once, the part first; one further away is filed too", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  await writeSetting(db, "core_v2", "1");
  await mergedWith(db, [{ n: 1, title: "The drain loops when the lease ends", source: "review", blocking: false, file: "src/a.ts", line: 10, state: "listed" }]);
  await doneTask(db, [
    { title: "Lease expiry makes the drain repeat its batch", body: "Same place.", file: "src/a.ts", line: 25, severity: "high" },
    { title: "The cache read fails on a cold start", body: "Elsewhere.", file: "src/a.ts", line: 60 },
  ]);
  const effects = await followUpEffects(db, ITEM, AT);
  const titles = effects.map((e) => e.kind === "open-issue" ? e.title : "");
  assert.deepEqual(titles.sort(), ["The cache read fails on a cold start", "The drain loops when the lease ends"]);
  await enqueue(db, effects, AT);
  // A post-merge review's non-blocking finding next to one filed already is not filed again; a blocking one always is.
  const later = await postMergeEffects(db, ITEM, 9, { summary: "s", findings: [
    { title: "The drain retries forever", detail: "Again.", blocking: false, file: "src/a.ts", line: 15 },
    { title: "The drain drops a batch", detail: "Broken.", blocking: true, file: "src/a.ts", line: 12 },
  ] });
  assert.deepEqual(later.map((e) => e.kind === "open-issue" && e.title), ["The drain drops a batch"]);
  await tdb.close();
});

test("over the daily cap the higher severity is filed first and the rest wait for the next UTC day", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  await writeSetting(db, "core_v2", "1");
  await writeSetting(db, "followup_daily_max", "2");
  const other = { repo: ITEM.repo, number: 8 };
  const issue = (item: typeof ITEM, key: string, severity?: "high" | "medium") => ({ item, as: null, key: `followup:${item.repo}#${item.number}:${key}`, kind: "open-issue" as const, title: key, body: key, ...(severity && { severity }) });
  let n = 100;
  const sent: string[] = [];
  const send = async (_db: Db, row: EffectRow) => { sent.push(row.effect.kind === "open-issue" ? row.effect.title : ""); return { ok: true as const, result: { number: ++n, url: "u" } }; };
  await enqueue(db, [issue(ITEM, "earlier")], AT);
  await runOutbox(db, AT, { send });
  const later = "2026-11-29T15:00:00.000Z";
  await enqueue(db, [issue(ITEM, "medium-a", "medium"), issue(other, "high-b", "high"), issue(other, "plain-b")], later);
  await runOutbox(db, later, { send });
  assert.deepEqual(sent, ["earlier", "high-b"], "one filed today and room for one: the high one goes");
  // One held while the high one was still pending is asked again shortly; by then the day's issues reach the cap.
  await runOutbox(db, "2026-11-29T15:05:00.000Z", { send });
  const waiting = [...await effectsOf(db, ITEM), ...await effectsOf(db, other)].filter((r) => r.state === "pending");
  assert.deepEqual(waiting.map((r) => r.nextAt), ["2026-11-30T00:00:00.000Z", "2026-11-30T00:00:00.000Z"], "the rest wait for the next UTC day");
  assert.ok(waiting.every((r) => r.tries === 0), "a held follow-up counts no try");
  const looked: boolean[] = [];
  await runOutbox(db, "2026-11-30T00:05:00.000Z", { send: async (d, row) => { looked.push(mayHaveSent(row)); return await send(d, row); } });
  assert.deepEqual(sent.slice(2).sort(), ["medium-a", "plain-b"]);
  assert.deepEqual(looked, [false, false], "a follow-up the cap held was never sent: nothing is looked up on GitHub for it");
  await tdb.close();
});

test("follow-ups ahead that end as comments leave the day's room to the lower one", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  await writeSetting(db, "core_v2", "1");
  await writeSetting(db, "followup_daily_max", "1");
  const issue = (number: number, title: string, severity: "high" | "medium") => ({ item: { repo: ITEM.repo, number }, as: null, key: `followup:${ITEM.repo}#${number}:a`, kind: "open-issue" as const, title, body: title, severity });
  const sent: string[] = [];
  const send = async (_db: Db, row: EffectRow) => {
    const title = row.effect.kind === "open-issue" ? row.effect.title : "";
    sent.push(title);
    return { ok: true as const, result: { number: 30, url: "u", ...(title === "high" && { commented: true }) } };
  };
  await enqueue(db, [issue(1, "medium", "medium"), issue(2, "high", "high")], AT);
  await runOutbox(db, AT, { send, atOnce: 1 });
  assert.deepEqual(sent, ["high"]);
  await runOutbox(db, "2026-11-29T11:00:00.000Z", { send });
  assert.deepEqual(sent, ["high", "medium"], "sent the same day: the high one filed no issue");
  await tdb.close();
});

test("follow-ups without lines in one file are all filed; one left out for its place is noted, and a low one once", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  await mergedWith(db, [{ n: 1, title: "The drain loops when the lease ends", source: "review", blocking: false, file: "src/a.ts", line: 10, state: "listed" }]);
  const low = { title: "Rename the helper", body: "Naming.", severity: "low" };
  const nolines = [{ title: "The cache read fails on a cold start", body: "x", file: "src/b.ts" }, { title: "The queue drops a batch", body: "y", file: "src/b.ts" }];
  await doneTask(db, [...nolines, low, { title: "Lease expiry repeats the batch", body: "z", file: "src/a.ts", line: 12 }]);
  await doneTask(db, [low, { title: "The drain loops when the lease ends", body: "Again.", severity: "low" }]);
  const lows: string[] = [], samePlaces: string[] = [];
  const effects = await followUpEffects(db, ITEM, AT, lows, samePlaces);
  assert.deepEqual(effects.map((e) => e.kind === "open-issue" ? e.title : "").sort(), ["The cache read fails on a cold start", "The drain loops when the lease ends", "The queue drops a batch"]);
  assert.deepEqual(lows, ["Rename the helper"], "once, and not the one that repeats a listed part");
  assert.deepEqual(samePlaces, ["Lease expiry repeats the batch (src/a.ts:12)"]);
  assert.equal(locationOf(issueBody({ number: 1, body: "long ".repeat(2000), file: "src/a.ts", line: 3 }))?.line, 3, "a long body keeps its Location line");
  const detail = Array.from({ length: 1700 }, (_, i) => `w${i}`).join(" ");
  assert.ok(issueBody({ number: 1, body: detail, file: null, line: null }).includes(detail), "a finding's detail of 20,000 characters is filed whole");
  const huge = "long ".repeat(9000);
  const cut = issueBody({ number: 1, body: huge, file: "src/a.ts", line: 3 });
  assert.ok(cut.length < huge.length && /cut here/.test(cut) && locationOf(cut)?.line === 3, "a body over the limit says it is cut and keeps its Location line");
  await tdb.close();
});

test("a follow-up that is the same defect as an open follow-up of its file becomes a comment there; otherwise a labelled issue is filed", async () => {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  await writeSetting(db, "core_v2", "1");
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.tracked_repos").values({ name: "app", added_by: "op", added_at: AT, pipeline: 1 }));
  await q.run(q.k.insertInto("main.repos").values({ name: "app", owner: TEST_OWNER, default_branch: "main" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER, default_branch: "main" })));
  await reloadRepoOwners(db);
  await q.run(q.k.insertInto("main.items").values({ repo: "app", number: 30, kind: "issue", state: "OPEN", author: "lee", title: "The drain loops", body: "Follow-up to #2.\n\nLoops.\n\nLocation: `src/a.ts:12`", labels: JSON.stringify(["autocraft-followup"]), created_at: AT }));
  await q.run(q.k.insertInto("main.items").values({ repo: "app", number: 31, kind: "issue", state: "OPEN", author: "lee", title: "Someone's note", body: "Location: `src/a.ts:12`", created_at: AT }));
  const item = { repo: "app", number: 1 };
  const r = await ensureItemRow(db, item, "pr", AT);
  assert.ok(await writeItemRow(db, { ...r, state: "merged", goal: "merge", approved: MIRA, started: MIRA }, r.version));
  const calls: string[][] = [];
  const exec: Exec = async (_cmd, args) => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "create") return { code: 0, stdout: `https://github.com/${TEST_OWNER}/app/issues/40\n`, stderr: "" };
    if (args[0] === "issue" && args[1] === "comment") return { code: 0, stdout: `https://github.com/${TEST_OWNER}/app/issues/${args[2]}#issuecomment-5\n`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const effect = { item, as: null, key: "followup:app#1:task:5:0", kind: "open-issue" as const, title: "Lease expiry repeats the drain", body: "Follow-up to #1.\n\nRepeats.\n\nLocation: `src/a.ts:14`", file: "src/a.ts", line: 14 };
  const row: EffectRow = { id: 7, effect, state: "pending", tries: 0, nextAt: AT, createdAt: AT, doneAt: null, error: null, result: null };
  const asked: number[] = [];
  const same = coreWriters({ exec, labelled: () => new Set(), followUpJudge: { jev: async (_db, a) => { asked.push(a.issue.number); return "unsure"; }, haiku: async () => true } });
  assert.deepEqual(await same["open-issue"]!(db, effect, row), { number: 30, url: `https://github.com/${TEST_OWNER}/app/issues/30#issuecomment-5`, repo: "app", commented: true });
  assert.deepEqual(asked, [30], "only the open follow-up of the same file is compared");
  assert.ok(calls.some((a) => a[0] === "issue" && a[1] === "comment" && a[2] === "30"));
  assert.ok(!calls.some((a) => a[0] === "issue" && a[1] === "create"), "no new issue");

  calls.length = 0;
  const unsure = coreWriters({ exec, labelled: () => new Set(), followUpJudge: { jev: async () => "unsure", haiku: async () => "unread" } });
  assert.equal((await unsure["open-issue"]!(db, effect, row) as { number: number }).number, 40);
  const create = calls.find((a) => a[0] === "issue" && a[1] === "create")!;
  assert.ok(create.includes("--label") && create.includes("autocraft-followup"), "a new follow-up carries the label");
  assert.ok(calls.some((a) => a[0] === "label" && a[1] === "create"), "the label is made first");

  // A resend after a comment whose answer was lost finds it, whatever the comparison would say now.
  const lost: Exec = async (cmd, args, o) => args.some((a) => a.includes("/issues/comments?"))
    ? { code: 0, stdout: ` https://github.com/${TEST_OWNER}/app/issues/30#issuecomment-5\n`, stderr: "" } : await exec(cmd, args, o);
  const again = coreWriters({ exec: lost, labelled: () => new Set(), followUpJudge: { jev: async () => false, haiku: async () => false } });
  calls.length = 0;
  assert.deepEqual(await again["open-issue"]!(db, effect, { ...row, tries: 1 }), { number: 30, url: `https://github.com/${TEST_OWNER}/app/issues/30#issuecomment-5`, repo: "app", commented: true });
  assert.ok(!calls.some((a) => a[0] === "issue"), "nothing is written again");

  const ask = { repo: "app", followup: { title: "t", body: "b", file: "src/a.ts", line: 1 }, issue: { number: 30, title: "t", body: "b" } };
  const stopped = async (): Promise<never> => { throw new StoppedError("off"); };
  await assert.rejects(sameDefect(db, ask, { jev: stopped, haiku: stopped }), StoppedError, "a stopped job files nothing");
  const never = () => new Promise<never>(() => {});
  assert.equal(await sameDefect(db, ask, { jev: never, haiku: never }, Date.now()), false, "a comparison past its time is given up");
  await tdb.close();
});

async function setupCapFixture(o: { max: string; match: (title: string, issue: number) => boolean; prs: number[] }) {
  const tdb = await testDatabase();
  const db = await tdb.open({ app: true });
  await writeSetting(db, "core_v2", "1");
  await writeSetting(db, "followup_daily_max", o.max);
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.tracked_repos").values({ name: "app", added_by: "op", added_at: AT, pipeline: 1 }));
  await q.run(q.k.insertInto("main.repos").values({ name: "app", owner: TEST_OWNER, default_branch: "main" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER, default_branch: "main" })));
  await reloadRepoOwners(db);
  await q.run(q.k.insertInto("main.items").values({ repo: "app", number: 30, kind: "issue", state: "OPEN", author: "lee", title: "The drain loops", body: "Follow-up to #2.\n\nLoops.\n\nLocation: `src/a.ts:12`", labels: JSON.stringify(["autocraft-followup"]), created_at: AT }));
  for (const number of o.prs) {
    const r = await ensureItemRow(db, { repo: "app", number }, "pr", AT);
    assert.ok(await writeItemRow(db, { ...r, state: "merged", goal: "merge", approved: MIRA, started: MIRA }, r.version));
  }
  const calls: string[][] = [];
  let created = 40;
  const exec: Exec = async (_cmd, args) => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "create") return { code: 0, stdout: `https://github.com/${TEST_OWNER}/app/issues/${++created}\n`, stderr: "" };
    if (args[0] === "issue" && args[1] === "comment") return { code: 0, stdout: `https://github.com/${TEST_OWNER}/app/issues/${args[2]}#issuecomment-5\n`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const asked: number[] = [];
  const labelled = new Set(["app"]);
  installEffectWriters(coreWriters({
    exec, labelled: () => labelled,
    followUpJudge: {
      jev: async (_db, a) => { asked.push(a.issue.number); return o.match(a.followup.title, a.issue.number); },
      haiku: async () => false,
    },
  }));
  return { tdb, db, q, calls, asked, close: async () => { installEffectWriters({}); await tdb.close(); } };
}

test("over the daily cap a follow-up that duplicates an open issue of its file still comments right away", async () => {
  const f = await setupCapFixture({ max: "1", match: () => true, prs: [1, 2] });
  const pr1 = { repo: "app", number: 1 }, pr2 = { repo: "app", number: 2 };
  try {
    await enqueue(f.db, [{ item: pr1, as: null, key: "followup:app#1:task:1:0", kind: "open-issue", title: "First issue", body: "Follow-up to #1.\n\nFirst." }], AT);
    assert.equal((await runOutbox(f.db, AT)).sent, 1);
    f.calls.length = 0;

    const later = "2026-11-29T15:00:00.000Z";
    await enqueue(f.db, [{ item: pr2, as: null, key: "followup:app#2:task:2:0", kind: "open-issue", title: "Duplicate drain bug", body: "Follow-up to #2.\n\nSame.\n\nLocation: `src/a.ts:14`", file: "src/a.ts", line: 14 }], later);
    const out = await runOutbox(f.db, later);
    assert.deepEqual([out.sent, out.capped ?? 0], [1, 0]);
    assert.ok(f.calls.some((a) => a[0] === "issue" && a[1] === "comment" && a[2] === "30"), "comment posted on #30 despite the cap");
    assert.ok(!f.calls.some((a) => a[0] === "issue" && a[1] === "create"), "no new issue created over the cap");

    const [dupRow] = await effectsOf(f.db, pr2);
    assert.equal(dupRow!.state, "done");
    assert.equal((dupRow!.result as { commented?: boolean }).commented, true);
  } finally {
    await f.close();
  }
});

test("over the daily cap a distinct same-file follow-up waits until the next UTC day without counting a try", async () => {
  const f = await setupCapFixture({ max: "1", match: () => false, prs: [1, 2] });
  const pr1 = { repo: "app", number: 1 }, pr2 = { repo: "app", number: 2 };
  try {
    await enqueue(f.db, [{ item: pr1, as: null, key: "followup:app#1:task:1:0", kind: "open-issue", title: "First issue", body: "Follow-up to #1.\n\nFirst." }], AT);
    assert.equal((await runOutbox(f.db, AT)).sent, 1);
    f.calls.length = 0;

    const later = "2026-11-29T15:00:00.000Z";
    await enqueue(f.db, [{ item: pr2, as: null, key: "followup:app#2:task:2:0", kind: "open-issue", title: "Other bug in same file", body: "Follow-up to #2.\n\nDifferent.\n\nLocation: `src/a.ts:90`", file: "src/a.ts", line: 90 }], later);
    const out = await runOutbox(f.db, later);
    assert.deepEqual([out.sent, out.capped], [0, 1]);
    assert.deepEqual(f.asked, [30]);
    assert.ok(!f.calls.some((a) => a[0] === "issue" && a[1] === "create"), "no new issue created over the cap");

    const [heldRow] = await effectsOf(f.db, pr2);
    assert.equal(heldRow!.state, "pending");
    assert.equal(heldRow!.tries, 0);
    assert.equal(heldRow!.error, FOLLOW_UP_CAPPED);
    assert.equal(heldRow!.nextAt, "2026-11-30T00:00:00.000Z");
    assert.equal(mayHaveSent(heldRow!), false, "held without reaching GitHub");
  } finally {
    await f.close();
  }
});

test("a capped follow-up files on the next UTC day without re-comparing already checked issues", async () => {
  const f = await setupCapFixture({ max: "1", match: () => false, prs: [1, 2] });
  const pr1 = { repo: "app", number: 1 }, pr2 = { repo: "app", number: 2 };
  try {
    await enqueue(f.db, [{ item: pr1, as: null, key: "followup:app#1:task:1:0", kind: "open-issue", title: "First issue", body: "Follow-up to #1.\n\nFirst." }], AT);
    assert.equal((await runOutbox(f.db, AT)).sent, 1);
    const later = "2026-11-29T15:00:00.000Z";
    await enqueue(f.db, [{ item: pr2, as: null, key: "followup:app#2:task:2:0", kind: "open-issue", title: "Other bug in same file", body: "Follow-up to #2.\n\nDifferent.\n\nLocation: `src/a.ts:90`", file: "src/a.ts", line: 90 }], later);
    assert.equal((await runOutbox(f.db, later)).capped, 1);

    f.calls.length = 0;
    f.asked.length = 0;
    const nextDay = await runOutbox(f.db, "2026-11-30T00:05:00.000Z");
    assert.equal(nextDay.sent, 1);
    assert.deepEqual(f.asked, [], "#30 was already compared before the cap held it");
    assert.ok(!f.calls.some((a) => a[0] === "api"), "no marker lookup on GitHub");
    assert.ok(f.calls.some((a) => a[0] === "issue" && a[1] === "create"), "new issue filed once the next day opens");
  } finally {
    await f.close();
  }
});

test("open-issue enforces the daily cap when sent without a batch clock", async () => {
  const f = await setupCapFixture({ max: "0", match: () => false, prs: [1] });
  const pr1 = { repo: "app", number: 1 };
  try {
    await enqueue(f.db, [{ item: pr1, as: null, key: "followup:app#1:task:1:0", kind: "open-issue", title: "Other bug in same file", body: "Follow-up to #1.\n\nDifferent.\n\nLocation: `src/a.ts:90`", file: "src/a.ts", line: 90 }], AT);
    const [row] = await effectsOf(f.db, pr1);
    await assert.rejects(sendEffect(f.db, row!), FollowUpCapError, "direct sendEffect without a batch still enforces the cap");
    await assert.rejects(sendEffect(f.db, row!, outboxBatch([row!], f.db)), FollowUpCapError, "a batch built without now still enforces the cap");
    assert.ok(!f.calls.some((a) => a[0] === "issue" && a[1] === "create"), "no new issue created over the cap");
  } finally {
    await f.close();
  }
});

test("a capped follow-up skips open issues it already compared, and comments if a newly opened one matches", async () => {
  const f = await setupCapFixture({ max: "1", match: (_t, issue) => issue === 35, prs: [1, 2] });
  const pr1 = { repo: "app", number: 1 }, pr2 = { repo: "app", number: 2 };
  try {
    // A high-severity follow-up due later holds the medium one behind it for 5 minutes on each pass.
    await enqueue(f.db, [{ item: pr1, as: null, key: "followup:app#1:task:1:0", kind: "open-issue", title: "High blocker", body: "High.", severity: "high" }], "2026-11-29T12:00:00.000Z");
    await enqueue(f.db, [{ item: pr2, as: null, key: "followup:app#2:task:2:0", kind: "open-issue", title: "Medium bug", body: "Follow-up to #2.\n\nBug.\n\nLocation: `src/a.ts:40`", file: "src/a.ts", line: 40, severity: "medium" }], AT);

    assert.equal((await runOutbox(f.db, AT)).capped, 1);
    assert.deepEqual(f.asked, [30]);
    const [afterFirst] = await effectsOf(f.db, pr2);
    assert.equal(afterFirst!.nextAt, "2026-11-29T10:05:00.000Z");

    // Five minutes later, still held behind the high one: #30 is not asked again.
    assert.equal((await runOutbox(f.db, "2026-11-29T10:05:00.000Z")).capped, 1);
    assert.deepEqual(f.asked, [30]);

    // A new open follow-up #35 in the same file matches: only #35 is asked, and it comments immediately while still behind the high one.
    await f.q.run(f.q.k.insertInto("main.items").values({ repo: "app", number: 35, kind: "issue", state: "OPEN", author: "lee", title: "Matching issue", body: "Follow-up to #9.\n\nSame.\n\nLocation: `src/a.ts:42`", labels: JSON.stringify(["autocraft-followup"]), created_at: "2026-11-29T10:08:00.000Z" }));
    const third = await runOutbox(f.db, "2026-11-29T10:10:00.000Z");
    assert.equal(third.sent, 1);
    assert.deepEqual(f.asked, [30, 35]);
    assert.ok(f.calls.some((a) => a[0] === "issue" && a[1] === "comment" && a[2] === "35"));
    assert.ok(!f.calls.some((a) => a[0] === "api"), "still never looked up markers on GitHub");
    const [doneRow] = await effectsOf(f.db, pr2);
    assert.equal(doneRow!.state, "done");
    assert.equal((doneRow!.result as { commented?: boolean; number?: number }).commented, true);
  } finally {
    await f.close();
  }
});
