// The grooming of AutoCraft's own issues: an issue AutoCraft filed is closed once a pull request merged into the default branch
// (or a commit the default branch contains) did the work, as the confirm call judges with evidence in the checkout; a reference
// that did not land, and an issue a person opened, are never looked at; a partly verdict comments once per new reference.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { NoTakerError } from "../src/agents/call.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { loadGroomMarks, loadGroomRefs, loadReposWithDueRefs, loadReposWithNewMerges, saveGroomMark } from "../src/data/groom/index.ts";
import type { Exec } from "../src/github/git.ts";
import { BOT_FILED_MARK } from "../src/discord/limits.ts";
import { readTimelines, type GhRead } from "../src/groom/candidates.ts";
import { runGroom, type GroomDeps } from "../src/groom/index.ts";
import type { GroomInput, GroomReply } from "../src/groom/prompt.ts";
import { GROOM_MAX_FAILURES } from "../src/groom/schedule.ts";
import type { Querier } from "../src/mirror.ts";
import { leaseSkipKeys, UNITS_RAN } from "../src/runner/leases.ts";
import { OPERATOR, T0, T1, tmpdir, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

const APP = "autocraft-app";
const NOW = new Date("2026-02-01T00:00:00.000Z");
const SHA_ON = "a".repeat(40), SHA_OFF = "b".repeat(40);

async function setup(): Promise<World> {
  const w = current = await (await world()).repo();
  await writeSetting(w.db, "app_slugs", JSON.stringify([APP]));
  return w;
}

async function issue(w: World, n: number, o: { author?: string } = {}): Promise<void> {
  await w.db.prepare("INSERT INTO items (repo, number, kind, state, title, body, author, created_at, updated_at) VALUES ('app', ?, 'issue', 'OPEN', ?, ?, ?, ?, ?)")
    .run(n, `Follow-up ${n}`, `Make row() return None for an empty table (${n}).`, o.author ?? APP, T0, T0);
}

async function pr(w: World, n: number, o: { state: "OPEN" | "MERGED"; closes?: number[]; body?: string; mergedAt?: string; base?: string }): Promise<void> {
  await w.db.prepare(`INSERT INTO items (repo, number, kind, state, title, body, author, created_at, updated_at, merged_at, base_ref, closing_issues, head_oid)
    VALUES ('app', ?, 'pr', ?, ?, ?, 'regular', ?, ?, ?, ?, ?, ?)`)
    .run(n, o.state, `PR ${n}`, o.body ?? "", T1, T1, o.state === "MERGED" ? (o.mergedAt ?? T1) : null, o.base ?? "main", JSON.stringify(o.closes ?? []), `sha${n}`);
}

function checkout(): string {
  const dir = tmpdir("groom-checkout");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/table.rs"), Array.from({ length: 20 }, (_, i) => `// line ${i + 1}`).join("\n") + "\n");
  return dir;
}

type Fake = { deps: GroomDeps; asked: GroomInput[]; comments: { number: number; body: string }[] };

function fake(w: World, reply: (input: GroomInput) => GroomReply, o: { querier?: Querier; gh?: GhRead } = {}): Fake {
  const asked: GroomInput[] = [], comments: { number: number; body: string }[] = [];
  const exec: Exec = async (_cmd, args, opts) => {
    if (args[0] === "issue" && args[1] === "comment") {
      comments.push({ number: Number(args[2]), body: String((opts as { input?: string } | undefined)?.input ?? "") });
      return { code: 0, stdout: `https://github.com/storytold/app/issues/${args[2]}#issuecomment-1\n`, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const dir = checkout();
  return {
    asked, comments,
    deps: {
      now: () => NOW, querier: o.querier ?? w.gh.querier, exec,
      gh: o.gh ?? (async () => ({ code: 1, out: "", err: "no reads" })),
      diffOf: async () => ({ ok: true, text: "diff --git a/src/table.rs b/src/table.rs\n" }),
      checkout: async () => dir,
      confirm: async (input) => { asked.push(input); return { value: reply(input), model: "claude-sonnet" }; },
    },
  };
}

const DONE: GroomReply = { verdict: "done", evidence: [{ path: "src/table.rs", line: 12, change: "row() returns None for an empty table" }], missing: [] };
const run = (w: World, f: Fake, sweep = false) => runGroom(w.db, { repo: "app", sweep, by: { operator: OPERATOR } }, () => {}, f.deps);
const closes = async (w: World) => (await w.rows("SELECT target, details FROM audit WHERE action = 'act-close' ORDER BY rowid"))
  .map((r) => ({ target: r.target, ...(JSON.parse(String(r.details)) as { reason?: string }) }));

test("a merged reference with a done verdict closes the issue; an issue only an open PR names is left alone", async () => {
  const w = await setup();
  await issue(w, 5);
  await issue(w, 6);
  await pr(w, 20, { state: "MERGED", closes: [5] });
  await pr(w, 21, { state: "OPEN", closes: [6] });
  const f = fake(w, () => DONE);

  const s = await run(w, f);
  assert.deepEqual(f.asked.map((i) => i.ref), ["app#5"], "only the issue with a merged reference goes to the model");
  assert.deepEqual(f.asked[0]!.references.map((r) => r.ref), ["#20"]);
  assert.deepEqual(f.comments.map((c) => c.number), [5]);
  assert.match(f.comments[0]!.body, /#20/);
  assert.match(f.comments[0]!.body, /src\/table\.rs:12/);
  assert.deepEqual(w.gh.writesOf("close").map((x) => x.number), [5]);
  assert.deepEqual((await closes(w)).map((c) => [c.target, c.reason]), [["app#5", "COMPLETED"]]);
  assert.equal(s.closed, 1);

  // A second run neither asks nor writes again.
  await run(w, f);
  assert.equal(f.asked.length, 1);
  assert.equal(f.comments.length, 1);
  assert.equal(w.gh.writesOf("close").length, 1);
});

test("a done verdict whose evidence names a line the checkout lacks counts as no answer and writes nothing", async () => {
  const w = await setup();
  await issue(w, 5);
  await pr(w, 20, { state: "MERGED", body: "Fixes #5" });
  const f = fake(w, () => ({ ...DONE, evidence: [{ path: "src/table.rs", line: 500, change: "made up" }] }));

  const s = await run(w, f);
  assert.equal(s.noAnswer, 1);
  assert.deepEqual(f.comments, []);
  assert.deepEqual(w.gh.writesOf("close"), []);
});

test("partly comments what is missing once per new reference; a new merged reference asks again with every reference", async () => {
  const w = await setup();
  await issue(w, 5);
  await pr(w, 20, { state: "MERGED", body: "Part of #5" });
  const f = fake(w, () => ({ verdict: "partly", evidence: DONE.evidence, missing: ["A test of row() on an empty table"] }));

  await run(w, f);
  assert.equal(f.comments.length, 1);
  assert.match(f.comments[0]!.body, /A test of row\(\) on an empty table/);
  assert.deepEqual(w.gh.writesOf("close"), []);

  await run(w, f);
  assert.equal(f.asked.length, 1, "no new reference: not asked again");
  assert.equal(f.comments.length, 1, "no new reference: no second comment");

  await pr(w, 22, { state: "MERGED", closes: [5], mergedAt: "2026-01-03T00:00:00Z" });
  await run(w, f);
  assert.equal(f.asked.length, 2);
  assert.deepEqual(f.asked[1]!.references.map((r) => r.ref).sort(), ["#20", "#22"]);
  assert.equal(f.comments.length, 2);
});

test("an issue a person opened is never a candidate, nor is a merge into another branch", async () => {
  const w = await setup();
  await issue(w, 5, { author: "someone" });
  await issue(w, 6);
  await pr(w, 20, { state: "MERGED", closes: [5] });
  await pr(w, 21, { state: "MERGED", closes: [6], base: "release" });
  const f = fake(w, () => DONE);

  const s = await run(w, f);
  assert.equal(s.candidates, 0);
  assert.deepEqual(f.asked, []);
  assert.deepEqual(w.gh.writes, []);
});

test("on the sweep, a timeline commit the default branch contains is a reference; one off the default branch is not", async () => {
  const w = await setup();
  await issue(w, 5);
  await issue(w, 6);
  const node = (sha: string) => ({ createdAt: T1, isCrossRepository: false, commit: { oid: sha, messageHeadline: `commit ${sha.slice(0, 4)}`, associatedPullRequests: { nodes: [] } } });
  const querier: Querier = {
    spent: 0, remaining: 5000,
    query: async (q, v) => (q.includes("timelineItems")
      ? { repository: { i5: { timelineItems: { nodes: [node(SHA_ON)] } }, i6: { timelineItems: { nodes: [node(SHA_OFF)] } } } }
      : w.gh.querier.query(q, v)),
  };
  const compared: string[] = [];
  const gh: GhRead = async (args) => {
    const sha = /\.\.\.([0-9a-f]{40})$/.exec(args[1] ?? "")?.[1] ?? "";
    compared.push(sha);
    return { code: 0, out: sha === SHA_ON ? "behind\n" : "diverged\n", err: "" };
  };
  const f = fake(w, () => DONE, { querier, gh });

  const s = await run(w, f, true);
  assert.ok(s.swept);
  assert.deepEqual(compared.sort(), [SHA_ON, SHA_OFF].sort());
  assert.deepEqual(f.asked.map((i) => [i.ref, i.references.map((r) => r.ref)]), [["app#5", [SHA_ON]]]);
  assert.deepEqual(w.gh.writesOf("close").map((x) => x.number), [5]);
});

test("an issue the app filed for a Discord reporter is never a candidate", async () => {
  const w = await setup();
  await issue(w, 5);
  await w.db.prepare("UPDATE items SET body = body || ? WHERE repo = 'app' AND number = 5").run(`\n\nReported on Discord by \`@mira\`. ${BOT_FILED_MARK}`);
  await pr(w, 20, { state: "MERGED", closes: [5] });
  const f = fake(w, () => DONE);

  const s = await run(w, f);
  assert.equal(s.issues, 0);
  assert.deepEqual(f.asked, []);
  assert.deepEqual(w.gh.writes, []);
});

test("a sweep is recorded for a repo with no issue of its own, and when the timelines were read", async () => {
  const w = await setup();
  await issue(w, 5, { author: "someone" });
  const f = fake(w, () => DONE);
  const s = await run(w, f, true);
  assert.ok(s.swept);
  assert.equal((await loadGroomMarks(w.db)).get("app")?.sweptAt, NOW.toISOString());
});

test("a failed confirm call counts against its issue only; the other issues are still checked", async () => {
  const w = await setup();
  await issue(w, 5);
  await issue(w, 6);
  await pr(w, 20, { state: "MERGED", closes: [5, 6] });
  const f = fake(w, () => DONE);
  const ok = f.deps.confirm!;
  f.deps.confirm = async (input) => { if (input.ref === "app#5") throw new Error("boom"); return ok(input); };

  const s = await run(w, f);
  assert.equal(s.noAnswer, 1);
  assert.deepEqual(w.gh.writesOf("close").map((x) => x.number), [6]);
  assert.deepEqual((await loadGroomRefs(w.db, "app", [5])).map((r) => [r.failures, r.checkedAt]), [[1, null]]);
});

test("a check no Task Runner takes waits without a count, and its pool unit is not counted as ran", async () => {
  const w = await setup();
  await issue(w, 5);
  await pr(w, 20, { state: "MERGED", closes: [5] });
  const f = fake(w, () => DONE);
  f.deps.confirm = async () => { throw new NoTakerError("no Task Runner takes groom.confirm"); };
  // Outside a job the counts are the process's, which other tests move too: the count must not grow with this run.
  const unitsRan = () => Number(leaseSkipKeys().find((k) => k.startsWith(UNITS_RAN))?.slice(UNITS_RAN.length) ?? 0);
  const before = unitsRan();

  const s = await run(w, f);
  assert.equal(unitsRan(), before);
  assert.deepEqual([s.waiting, s.checked, s.noAnswer], [1, 0, 0]);
  assert.deepEqual((await loadGroomRefs(w.db, "app", [5])).map((r) => [r.failures, r.checkedAt]), [[0, null]]);
  assert.equal(f.comments.length, 0);
  assert.deepEqual(w.gh.writesOf("close"), []);
});

test("a reference whose diff cannot be read is not judged; the check is made again", async () => {
  const w = await setup();
  await issue(w, 5);
  await pr(w, 20, { state: "MERGED", closes: [5] });
  const f = fake(w, () => DONE);
  let up = false;
  f.deps.diffOf = async () => (up ? { ok: true, text: "diff --git a/src/table.rs b/src/table.rs\n" } : { ok: false, error: "HTTP 502" });

  await run(w, f);
  assert.equal(f.asked.length, 0);
  assert.deepEqual((await loadGroomRefs(w.db, "app", [5])).map((r) => r.checkedAt), [null]);
  up = true;
  await run(w, f);
  assert.deepEqual(f.asked.map((i) => i.ref), ["app#5"]);
  assert.deepEqual(w.gh.writesOf("close").map((x) => x.number), [5]);
});

test("a comment whose record was lost is not posted again", async () => {
  const w = await setup();
  await issue(w, 5);
  await pr(w, 20, { state: "MERGED", body: "Part of #5" });
  const f = fake(w, () => ({ verdict: "partly", evidence: DONE.evidence, missing: ["A test"] }));
  await run(w, f);
  assert.equal(f.comments.length, 1);

  await w.db.prepare("UPDATE groom_refs SET acted = 'none', comment_url = NULL").run();
  await run(w, f);
  assert.equal(f.comments.length, 1, "the write layer knows the comment");
  assert.deepEqual((await loadGroomRefs(w.db, "app", [5])).map((r) => r.acted), ["commented"]);
});

test("a partly comment on a later reference whose record was lost is not posted again", async () => {
  const w = await setup();
  await issue(w, 5);
  await pr(w, 20, { state: "MERGED", body: "Part of #5" });
  const f = fake(w, () => ({ verdict: "partly", evidence: DONE.evidence, missing: ["A test"] }));
  f.deps.now = () => new Date("2026-02-02T00:00:00.000Z");
  await run(w, f);
  assert.equal(f.comments.length, 1);

  await pr(w, 22, { state: "MERGED", closes: [5], mergedAt: "2026-01-03T00:00:00Z" });
  f.deps.now = () => new Date("2026-02-03T00:00:00.000Z");
  await run(w, f);
  assert.equal(f.comments.length, 2);
  assert.match(f.comments[1]!.body, /#22/);
  assert.doesNotMatch(f.comments[1]!.body, /#20/);

  await w.db.prepare("UPDATE groom_refs SET acted = 'none', comment_url = NULL WHERE repo = 'app' AND number = 5 AND ref_key = 'pr:22'").run();
  f.deps.now = () => new Date("2026-02-04T00:00:00.000Z");
  await run(w, f);
  assert.equal(f.comments.length, 2, "the write layer knows the comment on #22");
  assert.deepEqual((await loadGroomRefs(w.db, "app", [5])).map((r) => [r.key, r.acted]).sort(), [["pr:20", "commented"], ["pr:22", "commented"]]);
});

test("a comment GitHub keeps refusing is tried a few times, then left until a new reference", async () => {
  const w = await setup();
  await issue(w, 5);
  await pr(w, 20, { state: "MERGED", closes: [5] });
  const f = fake(w, () => DONE);
  let tries = 0;
  f.deps.exec = async () => { tries++; return { code: 1, stdout: "", stderr: "issue is locked" }; };

  for (let i = 0; i < GROOM_MAX_FAILURES + 3; i++) await run(w, f);
  assert.equal(tries, GROOM_MAX_FAILURES);
  assert.deepEqual(w.gh.writesOf("close"), []);
});

test("an issue the item core took up while the check ran is not commented or closed", async () => {
  const w = await setup();
  await issue(w, 5);
  await pr(w, 20, { state: "MERGED", closes: [5] });
  const f = fake(w, () => DONE);
  const ok = f.deps.confirm!;
  f.deps.confirm = async (input) => {
    await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, goal, started_by, started_at, started_via, updated_at) VALUES ('app', 5, 'issue', 'working', 'implement', 'op', ?, 'test', ?)").run(T0, T0);
    return ok(input);
  };

  await run(w, f);
  assert.deepEqual(f.comments, []);
  assert.deepEqual(w.gh.writes, []);
});

test("a due reference of an issue the item core holds does not make the repo due", async () => {
  const w = await setup();
  await issue(w, 5);
  await pr(w, 20, { state: "MERGED", closes: [5] });
  await w.db.prepare("INSERT INTO groom_refs (repo, number, ref_key, found_at) VALUES ('app', 5, 'pr:20', ?)").run(T0);
  assert.deepEqual([...await loadReposWithDueRefs(w.db, GROOM_MAX_FAILURES)], ["app"]);
  await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, goal, started_by, started_at, started_via, updated_at) VALUES ('app', 5, 'issue', 'working', 'implement', 'op', ?, 'test', ?)").run(T0, T0);
  assert.deepEqual([...await loadReposWithDueRefs(w.db, GROOM_MAX_FAILURES)], []);
});

test("a merge the mirror syncs late, older than the last one seen, makes the repo due", async () => {
  const w = await setup();
  await pr(w, 20, { state: "MERGED", mergedAt: "2026-01-05T00:00:00Z" });
  await saveGroomMark(w.db, "app", { mergedSeen: "2026-01-05T00:00:00Z", mergedCount: 1 });
  const due = async () => [...await loadReposWithNewMerges(w.db, ["app"], await loadGroomMarks(w.db))];
  assert.deepEqual(await due(), []);
  await pr(w, 21, { state: "MERGED", mergedAt: "2026-01-02T00:00:00Z" });
  assert.deepEqual(await due(), ["app"]);
});

test("the timeline of an issue is read page by page", async () => {
  const sha = (n: number) => n.toString(16).padStart(40, "0");
  const node = (n: number) => ({ createdAt: T1, isCrossRepository: false, commit: { oid: sha(n), messageHeadline: `c${n}`, associatedPullRequests: { nodes: [] } } });
  const afters: (string | null)[] = [];
  const querier: Querier = {
    spent: 0, remaining: 5000,
    query: async (q) => {
      const after = /after: "([^"]+)"/.exec(q)?.[1] ?? null;
      afters.push(after);
      return { repository: { i5: after ? { timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node(2), node(1)] } } : { timelineItems: { pageInfo: { hasNextPage: true, endCursor: "CUR1" }, nodes: [node(1)] } } } };
    },
  };
  const got = await readTimelines(querier, "app", [5]);
  assert.deepEqual(afters, [null, "CUR1"]);
  assert.deepEqual(got.get(5)!.map((c) => c.sha), [sha(1), sha(2)], "a commit on two pages counts once");
});

test("a commit found on an earlier sweep keeps its title when a new reference asks again", async () => {
  const w = await setup();
  await issue(w, 5);
  const node = { createdAt: T1, isCrossRepository: false, commit: { oid: SHA_ON, messageHeadline: "Return None on empty", associatedPullRequests: { nodes: [] } } };
  const querier: Querier = {
    spent: 0, remaining: 5000,
    query: async (q, v) => (q.includes("timelineItems") ? { repository: { i5: { timelineItems: { nodes: [node] } } } } : w.gh.querier.query(q, v)),
  };
  const gh: GhRead = async () => ({ code: 0, out: "behind\n", err: "" });
  const f = fake(w, () => ({ verdict: "partly", evidence: DONE.evidence, missing: ["A test"] }), { querier, gh });
  await run(w, f, true);
  await pr(w, 22, { state: "MERGED", closes: [5], mergedAt: "2026-01-03T00:00:00Z" });
  await run(w, f);
  assert.deepEqual(f.asked[1]!.references.map((r) => r.title).sort(), ["PR 22", "Return None on empty"]);
});

test("on the sweep, a follow-up whose Location file changed on the default branch after it was filed is a candidate; a later change asks again", async () => {
  const w = await setup();
  const located = "Follow-up to #3.\n\nrow() returns the first row of an empty table.\n\nLocation: `src/table.rs:12`";
  await issue(w, 5);
  await issue(w, 6);
  await issue(w, 7, { author: "someone" });
  for (const n of [5, 6, 7]) await w.db.prepare("UPDATE items SET body = ? WHERE repo = 'app' AND number = ?").run(n === 6 ? located.replace("table.rs", "grid.rs") : located, n);
  let newest = SHA_ON;
  const read: string[] = [];
  const gh: GhRead = async (args) => {
    const path = args[1] ?? "";
    if (!path.includes("/commits?")) return { code: 1, out: "", err: "no reads" };
    read.push(path);
    assert.ok(path.includes(`since=${encodeURIComponent(T0)}`), "only commits since the issue was filed");
    return { code: 0, out: path.includes(encodeURIComponent("src/table.rs")) ? `${newest}\t2026-01-10T00:00:00Z\tReturn None on empty\n` : "", err: "" };
  };
  let verdict: GroomReply = { verdict: "not-done", evidence: [], missing: [] };
  const f = fake(w, () => verdict, { gh });

  await run(w, f, true);
  assert.equal(read.length, 2, "the two own follow-ups' files are read; a person's issue is not");
  assert.deepEqual(f.asked.map((i) => [i.ref, i.references.map((r) => [r.ref, r.kind])]), [["app#5", [[SHA_ON, "change of the Location file"]]]], "a file with no change since is no candidate");
  assert.deepEqual(w.gh.writesOf("close"), []);

  await run(w, f, true);
  assert.equal(f.asked.length, 1, "the same change is not checked twice");

  newest = SHA_OFF;
  verdict = DONE;
  await run(w, f, true);
  assert.deepEqual(f.asked[1]!.references.map((r) => r.ref).sort(), [SHA_ON, SHA_OFF].sort(), "a later change is a new reference, checked with the earlier one");
  assert.deepEqual(w.gh.writesOf("close").map((x) => x.number), [5], "the defect is gone: closed as completed");
  assert.ok(!f.comments.at(-1)!.body.includes(SHA_OFF.slice(0, 12)), "the newest change of the file is not credited with the work");
});

test("a change of the Location file by a pull request that is already a reference adds no second reference", async () => {
  const w = await setup();
  await issue(w, 5);
  await w.db.prepare("UPDATE items SET body = ? WHERE repo = 'app' AND number = 5").run("Follow-up to #3.\n\nLocation: `src/table.rs:12`");
  await pr(w, 20, { state: "MERGED", body: "Part of #5" });
  const gh: GhRead = async (args) => {
    const path = args[1] ?? "";
    if (path.includes("/commits?")) return { code: 0, out: `${SHA_ON}\t2026-01-10T00:00:00Z\tReturn None on empty\n`, err: "" };
    return path.endsWith(`/commits/${SHA_ON}/pulls`) ? { code: 0, out: "20\n", err: "" } : { code: 1, out: "", err: "no reads" };
  };
  const f = fake(w, () => ({ verdict: "not-done", evidence: [], missing: [] }), { gh });
  await run(w, f, true);
  assert.deepEqual(f.asked[0]!.references.map((r) => r.ref), ["#20"]);
});
