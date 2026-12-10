// The red-main PR (design 4.4): a repo with the Fix red main approval gets one red-main PR while its default branch is red,
// and it is closed when the branch turns green; the open is not written once the branch is green again.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { EffectRow } from "../src/effects/contract.ts";
import { effectsOf } from "../src/data/item/index.ts";
import { settleEffect } from "../src/data/effects/index.ts";
import { setMainFixApproval } from "../src/data/control/index.ts";
import { onMainCi, openRedMainPr, redMainBranch, redMainHead, redMainRepoItem } from "../src/item/red-main.ts";
import { writeRedMainClose, writeRedMainOpen, type RedMainGithub } from "../src/item/red-main-pr.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { mainWaitViolation } from "../src/item/sweep.ts";
import type { Wait } from "../src/item/contract.ts";

const T = "2026-11-29T10:00:00.000Z";
const R = "app";
const sha = (c: string) => c.repeat(40);
const failing = [{ id: "check:test", check: "test" }];

async function world(): Promise<Db> {
  const db = await connectDb(":memory:");
  await db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES (?, 'op', ?, 1)").run(R, T);
  await db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES ('other', 'op', ?, 1)").run(T);
  await db.prepare("INSERT INTO repos (name, owner, default_branch) VALUES (?, 'acme', 'main'), ('other', 'acme', 'main')").run(R);
  await setMainFixApproval(db, "mira", R, true);
  return db;
}

const mainCi = (db: Db, repo: string, red: boolean, at = T) => db.write(() => onMainCi(db, repo, sha(red ? "a" : "b"), red, failing, at));
const opens = async (db: Db, repo = R) => (await effectsOf(db, redMainRepoItem(repo))).filter((r) => r.effect.kind === "open-red-main-pr");
const closes = async (db: Db, n: number) => (await effectsOf(db, { repo: R, number: n })).filter((r) => r.effect.kind === "close-red-main-pr");

test("one red-main PR per repo while main is red; green main closes it, and only then can another open", async () => {
  const db = await world();
  await mainCi(db, R, true);
  await mainCi(db, "other", true);
  await db.write(() => onMainCi(db, R, sha("c"), true, failing, T));
  const [open, ...more] = await opens(db);
  assert.ok(open && more.length === 0, "a second red head while the first PR is being opened opens nothing");
  assert.equal(open.effect.kind === "open-red-main-pr" && redMainHead(open.effect.branch), sha("a"));
  assert.equal((await opens(db, "other")).length, 0, "a repo without the approval gets no PR");

  // The writer opened #7.
  await settleEffect(db, open.id, { state: "done", tries: 1, doneAt: T, result: { number: 7, url: "https://github.com/acme/app/pull/7" } });
  await db.prepare("INSERT INTO items (repo, number, kind, state, head_ref, head_oid) VALUES (?, 7, 'pr', 'OPEN', ?, ?)").run(R, redMainBranch(R, sha("a")), sha("e"));
  // Each default-branch head re-plans the open PR, whatever it waits on: its targets follow the branch's failures.
  assert.deepEqual(await db.write(() => onMainCi(db, R, sha("d"), true, failing, T)), { repo: R, number: 7 });
  assert.equal((await opens(db)).length, 1, "a red head while the PR is open opens no second one");
  assert.deepEqual(await openRedMainPr(db, R), { repo: R, number: 7 });

  await mainCi(db, R, false);
  await mainCi(db, R, false);
  const close = await closes(db, 7);
  assert.equal(close.length, 1, "green main closes the PR once");
  assert.equal(close[0]!.effect.kind === "close-red-main-pr" && close[0]!.effect.branch, redMainBranch(R, sha("a")));

  await db.prepare("UPDATE items SET state = 'CLOSED' WHERE repo = ? AND number = 7").run(R);
  assert.equal(await openRedMainPr(db, R), null);
  await db.write(() => onMainCi(db, R, sha("f"), true, failing, T));
  assert.equal((await opens(db)).length, 2, "the next red head after the PR closed opens a new one");
});

test("the open is not written when main is green by the time it is sent", async () => {
  const db = await world();
  await mainCi(db, R, true);
  const [row] = await opens(db) as [EffectRow];
  const calls: string[] = [];
  const github: RedMainGithub = {
    open: async () => { calls.push("open"); return { number: 9, url: "" }; },
    mirror: async () => { calls.push("mirror"); return false; },
    close: async () => "closed",
  };
  const head = (state: string, at: string, s: string) =>
    db.prepare("INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, committed_at, first_seen_at, state_changed_at, updated_at) VALUES (?, ?, 'main', ?, '[]', '[]', ?, ?, ?, ?)").run(R, s, state, at, at, at, at);
  const d = { github, now: () => new Date("2026-11-29T10:30:00.000Z") };
  const effect = row.effect as Parameters<typeof writeRedMainOpen>[1];

  await head("red", "2026-11-29T09:00:00.000Z", sha("a"));
  await head("green", "2026-11-29T10:10:00.000Z", sha("b"));
  assert.deepEqual(await writeRedMainOpen(db, effect, row, d), { skipped: "the default branch is not red any more" });
  assert.deepEqual(calls, []);

  // Red again: the PR is opened, and a PR the mirror does not have yet is retried as a GitHub-layer failure.
  await head("red", "2026-11-29T10:20:00.000Z", sha("c"));
  await assert.rejects(writeRedMainOpen(db, effect, row, d), (e: Error & { layer?: string }) => e.layer === "github");
  assert.deepEqual(calls, ["open", "mirror"]);
});

test("a close skipped because main was red again does not stop the close of a later green head", async () => {
  const db = await world();
  await mainCi(db, R, true);
  const [open] = await opens(db) as [EffectRow];
  await settleEffect(db, open.id, { state: "done", tries: 1, doneAt: T, result: { number: 7, url: "" } });
  await db.prepare("INSERT INTO items (repo, number, kind, state, head_ref, head_oid) VALUES (?, 7, 'pr', 'OPEN', ?, ?)").run(R, redMainBranch(R, sha("a")), sha("e"));
  const head = (state: string, at: string, s: string) =>
    db.prepare("INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, committed_at, first_seen_at, state_changed_at, updated_at) VALUES (?, ?, 'main', ?, '[]', '[]', ?, ?, ?, ?)").run(R, s, state, at, at, at, at);
  const github: RedMainGithub = { open: async () => ({ number: 7, url: "" }), mirror: async () => true, close: async () => "closed" };
  const d = { github, now: () => new Date("2026-11-29T10:30:00.000Z") };

  // Green, then red again before the close is sent: the writer skips it.
  await head("red", "2026-11-29T09:00:00.000Z", sha("a"));
  await db.write(() => onMainCi(db, R, sha("b"), false, [], T));
  const [first, ...rest] = await closes(db, 7);
  assert.ok(first && rest.length === 0);
  await head("green", "2026-11-29T10:05:00.000Z", sha("b"));
  await head("red", "2026-11-29T10:10:00.000Z", sha("c"));
  assert.deepEqual(await writeRedMainClose(db, first.effect as Parameters<typeof writeRedMainClose>[1], first, d), { skipped: "the default branch is red again" });
  await settleEffect(db, first.id, { state: "done", tries: 1, doneAt: T, result: { skipped: "the default branch is red again" } });

  // Green for good at a later head: a new close is queued.
  await db.write(() => onMainCi(db, R, sha("c"), true, failing, T));
  await db.write(() => onMainCi(db, R, sha("d"), false, [], T));
  const after = await closes(db, 7);
  assert.equal(after.length, 2, "the later green head queues its own close");
  assert.ok(after.some((r) => r.state === "pending"), "the new close is still to be sent");
});

test("the sweep flags a wait on the default branch's failures that names none, or that the red-main PR waits on", () => {
  const wait = (checks: string[]): Wait => ({ kind: "ci", ref: `main:${R}`, since: T, detail: { head: sha("e"), running: 0, total: 29, main: { sha: sha("a"), checks } } });
  assert.ok(mainWaitViolation(wait([]), false), "a wait with nothing to wait for");
  assert.ok(mainWaitViolation(wait(["gate (windows)"]), true), "the PR that fixes the default branch waiting for it");
  assert.equal(mainWaitViolation(wait(["gate (windows)"]), false), null);
});
