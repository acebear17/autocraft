// The merge train's car builder (src/merge/train/build.ts) on a real bare repository: contributors' commits land unchanged, a PR that
// conflicts goes last with AutoCraft's resolution, and a rebuild of the same base and PRs is the same commit.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { test } from "node:test";
import { join } from "node:path";
import { addResolution } from "../src/data/landing/index.ts";
import { exec, Git } from "../src/github/git.ts";
import type { RepairFetch } from "../src/build/clone-repair.ts";
import { BatchGit } from "../src/merge/batch-git.ts";
import { buildBurst, type BuildPr } from "../src/merge/train/build.ts";
import { answerQuestion, insertQuestion } from "../src/data/item/index.ts";
import { insertTask, liveOwnSideResolutions, moveTask } from "../src/data/task/index.ts";
import { addCarRepin, loadCarRepin, type RepinPlan } from "../src/data/merge/index.ts";
import { REPIN_MANY_TARGETS } from "../src/item/contract.ts";
import { advanceRepin, lockFailure, reasonKey, repinFailedText, repinHook, type RepinEnv, type RepinProgress } from "../src/merge/train/repin.ts";
import { resolutionAsks, resolutionLookup } from "../src/merge/train/resolve.ts";
import { AT, both } from "./data/app-db.ts";
import { SCRATCH } from "./scratch.ts";

const WHO = { name: "AutoCraft", email: "autocraft@invalid" };
const LATER = "2026-01-01T01:00:00.000Z";
const ENV = { GIT_AUTHOR_NAME: "dev", GIT_AUTHOR_EMAIL: "dev@invalid", GIT_COMMITTER_NAME: "dev", GIT_COMMITTER_EMAIL: "dev@invalid" };

async function repo() {
  const git = new BatchGit(exec, mkdtempSync(join(SCRATCH, "train-build-")), "app");
  await git.init();
  let n = 0;
  /** A commit on `parents` (first parent's tree) with `files` replaced, dated in order so every commit differs. */
  const commit = async (parents: string[], files: Record<string, string>, tree?: string): Promise<string> => {
    const from = tree ?? (parents.length ? await git.treeOf(parents[0]!) : "4b825dc642cb6eb9a060e54bf8d69288fbee4904");
    const t = await git.withFiles(from, Object.entries(files).map(([path, content]) => ({ path, mode: "100644", content })), join(git.dir, `index-${++n}`));
    const date = `${1_700_000_000 + n} +0000`;
    return (await git.must(["commit-tree", t, ...parents.flatMap((p) => ["-p", p]), "-m", `c${n}`], { env: { ...ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })).trim();
  };
  const isAncestor = async (a: string, b: string) => (await git.git(["merge-base", "--is-ancestor", a, b])).code === 0;
  const file = async (sha: string, path: string) => (await git.must(["cat-file", "blob", `${sha}:${path}`]));
  return { git, commit, isAncestor, file };
}

both("a conflicting PR goes last with its resolution, contributors' commits stay in, and a rebuild is the same commit", async ({ db }) => {
  const { git, commit, isAncestor, file } = await repo();
  const main = await commit([], { "a.txt": "one\ntwo\nthree\n" });
  const a1 = await commit([main], { "a.txt": "ONE-A\ntwo\nthree\n" });
  const b1 = await commit([main], { "b.txt": "b\n" });
  const b2 = await commit([b1], { "a.txt": "ONE-B\ntwo\nthree\n" });
  const c1 = await commit([main], { "c.txt": "c\n" });
  const prs: Record<string, BuildPr> = { a: { number: 1, head: a1 }, b: { number: 2, head: b2 }, c: { number: 3, head: c1 } };
  const lookup = resolutionLookup(db, "app", git);
  const input = { repo: "app", base: main, who: WHO, resolution: lookup, layers: [[prs.a!, prs.b!], [prs.c!]] };

  const first = await buildBurst(git, input);
  assert.deepEqual(first.cars.map((c) => c.merged.map((m) => m.number)), [[1], [3]], "#2 conflicts with #1 and waits for a resolution");
  const clean = first.cars.at(-1)!.tip;
  assert.deepEqual(first.unresolved, [{ number: 2, head: b2, base: clean }], "the resolution is asked for onto the tip of the clean layers");

  // The conflict task's resolution onto that tip: parents the PR head and the base, the conflict settled.
  const resolved = await commit([b2, clean], { "a.txt": "ONE-A-B\ntwo\nthree\n", "b.txt": "b\n" }, await git.treeOf(clean));
  await addResolution(db, { repo: "app", number: 2, head: b2 }, { commit: resolved, base: clean, taskId: 7, at: AT });

  const second = await buildBurst(git, input);
  assert.deepEqual(second.cars.map((c) => c.merged.map((m) => m.number)), [[1], [3, 2]], "the resolved PR goes last, after the clean ones");
  assert.deepEqual(second.unresolved, []);
  const tip = second.cars.at(-1)!.tip;
  assert.equal(second.cars.at(-1)!.merged.at(-1)!.resolved, true);
  assert.equal(await file(tip, "a.txt"), "ONE-A-B\ntwo\nthree\n");
  for (const c of [a1, b1, b2, c1]) assert.ok(await isAncestor(c, tip), `${c} reaches the car tip unchanged`);
  assert.equal((await git.must(["rev-parse", `${tip}^2`])).trim(), b2, "the PR head is the merge commit's second parent");
  assert.ok(!await isAncestor(resolved, tip), "only the resolution's tree is used, not its commit");

  const again = await buildBurst(git, input);
  assert.deepEqual(again.cars.map((c) => c.tip), second.cars.map((c) => c.tip), "a rebuild of the same base and PRs is the same commit");
  // Both builds may fall in the same second: the tip's date coming from its parents, not the clock, is what keeps it at any time.
  const dates = (await git.must(["show", "-s", "--format=%ct", tip, `${tip}^1`, `${tip}^2`])).trim().split("\n").map(Number);
  assert.ok(dates[0]! <= Math.max(dates[1]!, dates[2]!), "the car tip is dated by its parents, not the clock");
});

both("a resolution made onto a car's clean tip is reused when the car is built on more PRs", async ({ db }) => {
  const { git, commit } = await repo();
  const main = await commit([], { "a.txt": "one\ntwo\nthree\n" });
  const a1 = await commit([main], { "a.txt": "ONE-A\ntwo\nthree\n" });
  const b1 = await commit([main], { "a.txt": "ONE-B\ntwo\nthree\n" });
  const d1 = await commit([main], { "d.txt": "d\n" });
  const lookup = resolutionLookup(db, "app", git);
  const first = await buildBurst(git, { repo: "app", base: main, who: WHO, resolution: lookup, layers: [[{ number: 1, head: a1 }, { number: 2, head: b1 }]] });
  const clean = first.unresolved[0]!.base;
  const resolved = await commit([b1, clean], { "a.txt": "ONE-A-B\ntwo\nthree\n" }, await git.treeOf(clean));
  await addResolution(db, { repo: "app", number: 2, head: b1 }, { commit: resolved, base: clean, taskId: 8, at: AT });

  // A clean PR approved meanwhile goes in ahead of the resolved one: the car's clean tip is no longer the resolution's base.
  const built = await buildBurst(git, { repo: "app", base: main, who: WHO, resolution: lookup, layers: [[{ number: 1, head: a1 }, { number: 4, head: d1 }, { number: 2, head: b1 }]] });
  assert.deepEqual(built.cars.map((c) => c.merged.map((m) => [m.number, m.resolved])), [[[1, false], [4, false], [2, true]]]);
  assert.deepEqual(built.unresolved, [], "no new resolution is asked for");
});

both("PRs whose changes conflict with each other are asked for their resolutions one at a time", async ({ db }) => {
  const { git, commit } = await repo();
  const main = await commit([], { "a.txt": "one\ntwo\nthree\n", "b.txt": "x\n" });
  const a = await commit([main], { "a.txt": "ONE-A\ntwo\nthree\n", "b.txt": "X-A\n" });
  const b = await commit([main], { "a.txt": "ONE-B\ntwo\nthree\n" });
  const c = await commit([main], { "a.txt": "ONE-C\ntwo\nthree\n" });
  const d = await commit([main], { "b.txt": "X-D\n" });
  const lookup = resolutionLookup(db, "app", git);
  const pr = (number: number, head: string): BuildPr => ({ number, head });
  // Each PR entered the queue after the conflict tasks below were made, in number order.
  const queue = [1, 2, 3, 4].map((n) => ({ item: { number: n }, queuedAt: LATER }));
  const step = async (prs: BuildPr[]) => {
    const built = await buildBurst(git, { repo: "app", base: main, who: WHO, resolution: lookup, layers: [prs] });
    const r = await resolutionAsks("app", git, () => liveOwnSideResolutions(db, "app"), queue).of({ merged: built.cars.flatMap((x) => x.merged), unresolved: built.unresolved });
    return { asked: r.asks.map((e) => e.item.number), waiting: r.waits.map((w) => w.number), why: r.waits.map((w) => w.why).join("; ") };
  };

  // #2, #3 and #4 all conflict with #1; #2 and #3 also with each other, so only one of them can land on the tip its resolution is made onto.
  const first = await step([pr(1, a), pr(2, b), pr(3, c), pr(4, d)]);
  assert.deepEqual(first.asked, [2, 4], "#3 is not asked while #2's resolution comes first; #4 conflicts with neither");
  assert.deepEqual(first.waiting, [3]);

  // #2's resolution is being made (it left the queue): #3 still waits for it, and no second resolution is asked for.
  const task = await insertTask(db, { item: { repo: "app", number: 2 }, kind: "conflict", scope: null, pushes: true, instruction: null, trigger: { batchResolve: true }, requestedBy: null, headAtStart: b }, AT);
  const during = await step([pr(1, a), pr(3, c), pr(4, d)]);
  assert.deepEqual(during.waiting, [3]);
  assert.match(during.why, /#2/, "the wait names the PR whose resolution comes first");

  // Once that task ends, whatever its outcome, #3 is asked: the wait never outlives it.
  await moveTask(db, task.id, ["queued"], { state: "cancelled", at: AT });
  const after = await step([pr(1, a), pr(3, c), pr(4, d)]);
  assert.ok(after.asked.includes(3), "#3 is asked once #2's task ended");
});

both("only the PRs' own changes count, not default-branch commits between the commits they start from", async ({ db }) => {
  const { git, commit } = await repo();
  const m0 = await commit([], { "f.txt": "one\n", "g.txt": "one\n" });
  const m1 = await commit([m0], { "f.txt": "ONE-MAIN\n" });
  // #1 starts from the older commit and conflicts with the default branch's own edit of f.txt; #3 starts from the newer one and
  // conflicts with #2 in g.txt only.
  const u = await commit([m0], { "f.txt": "ONE-U\n" });
  const a = await commit([m1], { "g.txt": "ONE-A\n" });
  const c = await commit([m1], { "g.txt": "ONE-C\n" });
  const built = await buildBurst(git, { repo: "app", base: m1, who: WHO, resolution: resolutionLookup(db, "app", git), layers: [[{ number: 2, head: a }, { number: 1, head: u }, { number: 3, head: c }]] });
  assert.deepEqual(built.unresolved.map((x) => x.number).sort(), [1, 3]);
  const queue = [1, 2, 3].map((n) => ({ item: { number: n }, queuedAt: LATER }));
  const r = await resolutionAsks("app", git, () => liveOwnSideResolutions(db, "app"), queue).of({ merged: built.cars.flatMap((x) => x.merged), unresolved: built.unresolved });
  assert.deepEqual(r.asks.map((e) => e.item.number).sort(), [1, 3], "#1 and #3 change different files, so both are asked at once");
});

both("a resolved PR already in the base holds no one back, and a conflict task only holds back PRs that come after it", async ({ db }) => {
  const { git, commit } = await repo();
  const main = await commit([], { "a.txt": "one\n", "z.txt": "z\n" });
  const m = await commit([main], { "a.txt": "ONE-M\n" });
  const u = await commit([main], { "a.txt": "ONE-U\n", "z.txt": "Z-U\n" });
  const z = await commit([main], { "z.txt": "Z-MAIN\n" });
  const withM = await commit([z, m], { "a.txt": "ONE-M\n" }, await git.treeOf(z));
  const queue = [{ item: { number: 1 }, queuedAt: LATER }, { item: { number: 2 }, queuedAt: LATER }];
  const asksOf = async (base: string) => {
    const asks = resolutionAsks("app", git, () => liveOwnSideResolutions(db, "app"), queue);
    await asks.of({ merged: [{ number: 1, head: m, resolved: true }], unresolved: [] });
    return (await asks.of({ merged: [], unresolved: [{ number: 2, head: u, base }] })).asks.map((e) => e.item.number);
  };
  // #1 merged with its resolution in an earlier build of the step: #2, whose changes conflict with it, waits while #1 is not in
  // #2's base, and is asked once it is.
  assert.deepEqual(await asksOf(z), [], "#2 waits for #1's resolution to land");
  assert.deepEqual(await asksOf(withM), [2], "#1 is already in the base: #2 is asked");

  // #1's conflict task started after #2 entered the queue, and #1 ranks behind #2: it does not hold #2 back.
  const ahead = [{ item: { number: 2 }, queuedAt: AT }, { item: { number: 1 }, queuedAt: AT }];
  await insertTask(db, { item: { repo: "app", number: 1 }, kind: "conflict", scope: null, pushes: true, instruction: null, trigger: { batchResolve: true }, requestedBy: null, headAtStart: m }, LATER);
  const of = (q: typeof queue) => resolutionAsks("app", git, () => liveOwnSideResolutions(db, "app"), q).of({ merged: [], unresolved: [{ number: 2, head: u, base: z }] });
  assert.deepEqual((await of(ahead)).asks.map((e) => e.item.number), [2], "a later task of a PR ranked behind holds nothing back");
  assert.deepEqual((await of(queue)).waits.map((w) => w.number), [2], "the same task holds back a PR ranked behind its PR");
});

/** An upstream's cache holding its default branch: u1 then u2 then u3 (and on, to `n` commits), one line. */
async function upstream(n = 3) {
  const up = new Git(exec, mkdtempSync(join(SCRATCH, "train-upstream-")), "libs");
  await up.init();
  let u = "";
  const ups: string[] = [];
  for (let i = 1; i <= n; i++) {
    const t = await up.withFiles(u ? await up.must(["rev-parse", `${u}^{tree}`]).then((x) => x.trim()) : "4b825dc642cb6eb9a060e54bf8d69288fbee4904", [{ path: "lib.rs", mode: "100644", content: `// ${i}\n` }], join(up.dir, `index-${i}`));
    const date = `${1_700_000_000 + i} +0000`;
    u = (await up.must(["commit-tree", t, ...(u ? ["-p", u] : []), "-m", `u${i}`], { env: { ...ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })).trim();
    ups.push(u);
  }
  return { up, ups: ups as [string, string, string, ...string[]] };
}

both("a car whose PRs pin one upstream at different commits is repinned once, to the oldest default-branch commit holding them all", async ({ db }) => {
  const { git, commit, isAncestor, file } = await repo();
  const { up, ups: [u1, u2, u3] } = await upstream();
  const manifest = (rev: string, extra = "") => `[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nlibs = { git = "https://github.com/acme/libs", rev = "${rev}" }\n${extra}`;
  const lock = (rev: string) => `version = 4\n\n[[package]]\nname = "app"\nversion = "0.1.0"\ndependencies = [\n "libs",\n]\n\n[[package]]\nname = "libs"\nversion = "0.1.0"\nsource = "git+https://github.com/acme/libs?rev=${rev}#${rev}"\n`;
  const main = await commit([], { "Cargo.toml": manifest(u1), "Cargo.lock": lock(u1), "src/main.rs": "fn main() {}\n" });
  const a = await commit([main], { "Cargo.toml": manifest(u2), "Cargo.lock": lock(u2) });
  // #2 pins the newest commit and adds a dependency: its pin conflicts with #1's, the rest of its manifest change stays.
  const b = await commit([main], { "Cargo.toml": manifest(u3, "serde = \"1\"\n"), "Cargo.lock": lock(u3), "src/b.rs": "\n" });

  const queued: { steps: unknown[]; patch: string }[] = [];
  const env: RepinEnv = {
    db, repo: "app", git, now: new Date(AT), dryRun: false, root: main, toolchain: "rust-stable", who: WHO,
    upstreams: { tracked: new Map([["acme/libs", "libs"]]), history: async () => ({ git: up, head: u3 }) },
    jobs: {
      queue: async (i) => { queued.push({ steps: i.steps, patch: i.patch }); return 41; },
      read: async () => ({ state: "passed", locks: new Map([["Cargo.lock", lock(u3)]]) }),
      cancel: async () => {},
    },
  };
  const built = await buildBurst(git, { repo: "app", base: main, who: WHO, resolution: async () => null, repin: repinHook(env), layers: [[{ number: 1, head: a }, { number: 2, head: b }]] });
  const car = built.cars[0]!;
  assert.deepEqual(car.merged.map((m) => m.number), [1, 2], "the pin conflict does not keep #2 out of the car");
  assert.ok(car.held, "the car waits for its lockfile before its CI starts");
  assert.equal(queued.length, 1, "one lockfile rebuild for the car");
  assert.match(queued[0]!.patch, new RegExp(`rev = "${u3}"`), "the rebuild runs on the car's tree with the pin set");

  const done = await advanceRepin(env, car.tip);
  assert.equal(done.kind, "done");
  const tip = (done as { tip: string }).tip;
  assert.equal((await git.must(["rev-list", "--parents", "-n", "1", tip])).trim(), `${tip} ${car.tip}`, "one repin commit on the car tip");
  assert.equal(await file(tip, "Cargo.toml"), manifest(u3, "serde = \"1\"\n"), "pinned once at the highest needed commit, #2's other change kept");
  assert.equal(await file(tip, "Cargo.lock"), lock(u3));
  for (const c of [a, b]) assert.ok(await isAncestor(c, tip), "contributors' commits stay in");
});

both("a lockfile rebuild that fails the same way for new targets stops queueing rebuilds and asks; a yes or a repin that works counts again", async ({ db }) => {
  const { git, commit } = await repo();
  const { up, ups } = await upstream(9);
  const manifest = (rev: string) => `[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nlibs = { git = "https://github.com/acme/libs", rev = "${rev}" }\n`;
  const lock = (rev: string) => `version = 4\n\n[[package]]\nname = "libs"\nversion = "0.1.0"\nsource = "git+https://github.com/acme/libs?rev=${rev}#${rev}"\n`;
  const main = await commit([], { "Cargo.toml": manifest(ups[0]), "Cargo.lock": lock(ups[0]), "src/main.rs": "fn main() {}\n" });
  let tasks = 0;
  let passes = false;
  const env: RepinEnv = {
    db, repo: "app", git, now: new Date(AT), dryRun: false, root: main, toolchain: "rust-stable", who: WHO,
    upstreams: { tracked: new Map([["acme/libs", "libs"]]), history: async () => ({ git: up, head: ups.at(-1)! }) },
    jobs: {
      queue: async () => 100 + ++tasks,
      // The same failure whatever the target: the reasons differ only in the build task's number.
      read: async (_id, locks) => (passes ? { state: "passed", locks: new Map(locks.map((l) => [l, lock(ups.at(-1)!)])) } : { state: "failed", why: "step repin lockfile exited 101; its log ends: error: no matching package named `libs` found" }),
      cancel: async () => {},
    },
  };
  // Car k: two PRs whose pins conflict, ups[k] and ups[k+1], so it repins libs to ups[k+1]: a new target commit for every car.
  const car = async (k: number) => {
    const a = await commit([main], { "Cargo.toml": manifest(ups[k]!), "Cargo.lock": lock(ups[k]!) });
    const b = await commit([main], { "Cargo.toml": manifest(ups[k + 1]!), "Cargo.lock": lock(ups[k + 1]!) });
    const built = await buildBurst(git, { repo: "app", base: main, who: WHO, resolution: async () => null, repin: repinHook(env), layers: [[{ number: 2 * k, head: a }, { number: 2 * k + 1, head: b }]] });
    const c = built.cars[0]!;
    assert.ok(c.held, `car ${k} waits for its repin`);
    return { tip: c.tip, progress: async () => await advanceRepin(env, c.tip) };
  };
  const failed = async (k: number) => {
    const p = await (await car(k)).progress();
    assert.equal(p.kind, "failed", `car ${k}'s repin fails`);
    return p as Extract<RepinProgress, { kind: "failed" }>;
  };

  const first = await failed(1);
  assert.equal(tasks, 1);
  assert.equal(first.failures, 1, "the first failure asks nothing");
  assert.ok(!first.why.includes(REPIN_MANY_TARGETS));
  const second = await failed(2);
  assert.equal(tasks, 2, "a new target commit is tried once");
  assert.ok(second.failures >= 2, "the second failure with the same reason asks, though its target differs");
  assert.ok(second.why.includes(REPIN_MANY_TARGETS), "the reason says the rebuild fails for more than one target");

  const third = await car(3);
  assert.equal(tasks, 2, "the third car queues no lockfile rebuild");
  const row = await loadCarRepin(db, "app", third.tip);
  assert.equal(row?.state, "failed");
  assert.match(row!.reason!, /was not tried: .*build task #102.*exited 101.*no matching package/, "it fails with the earlier car's reason, named as that car's");
  assert.equal(row!.taskId, null);
  const asked = await third.progress();
  assert.ok(asked.kind === "failed" && asked.failures >= 2 && asked.why.includes(REPIN_MANY_TARGETS), "it asks at once");

  // A yes to the question about libs starts the count again.
  const q = await insertQuestion(db, {
    item: { repo: "app", number: 6 }, kind: "cannot", text: "repin", recommendation: [{ word: "merge", fullReview: false }], options: [],
    cause: { kind: "cannot", head: "h", rule: "repin-failed", detail: repinFailedText(asked.plan, asked.why) }, taskId: null, askedAt: AT, inbox: [],
  });
  // While it is open, a car is built without the PRs that move libs, which wait for the answer, and is not held for a repin.
  const other = await commit([main], { "src/other.rs": "\n" });
  const m1 = await commit([main], { "Cargo.toml": manifest(ups[4]!), "Cargo.lock": lock(ups[4]!) });
  const m2 = await commit([main], { "Cargo.toml": manifest(ups[5]!), "Cargo.lock": lock(ups[5]!) });
  const open = await buildBurst(git, { repo: "app", base: main, who: WHO, resolution: async () => null, repin: repinHook(env), layers: [[{ number: 40, head: m1 }, { number: 41, head: m2 }, { number: 42, head: other }]] });
  assert.deepEqual(open.cars.map((c) => [c.merged.map((m) => m.number), !!c.held]), [[[42], false]], "the rest of the car goes on");
  assert.deepEqual(open.later.map((l) => l.number), [40, 41]);
  assert.ok(open.later.every((l) => /asked about libs already/.test(l.why)), "the PRs left out name the open question");
  assert.equal(tasks, 2, "and no lockfile rebuild is queued");
  await answerQuestion(db, q.id, { login: "maint", at: new Date(Date.parse(AT) + 60_000).toISOString(), via: "github" }, "yes", [{ word: "merge", fullReview: false }]);
  env.now = new Date(Date.parse(AT) + 120_000);
  const afterYes = await failed(4);
  assert.equal(tasks, 3, "after a yes the lockfile is rebuilt again");
  assert.equal(afterYes.failures, 1, "and its failure counts from one");

  // A repin that works starts the count again too.
  passes = true;
  assert.equal((await (await car(5)).progress()).kind, "done");
  passes = false;
  const afterDone = await failed(6);
  assert.equal(tasks, 5);
  assert.equal(afterDone.failures, 1, "a failure after a repin that worked counts from one");

  // A try that was not made does not keep the block alive: it ends with the age of the failures that were built.
  await failed(7);
  const day = 86_400_000;
  env.now = new Date(Date.parse(AT) + 6 * day);
  await car(3);
  assert.equal(tasks, 6, "still blocked while the failed builds count");
  env.now = new Date(Date.parse(AT) + 8 * day);
  await car(4);
  assert.equal(tasks, 7, "rebuilt once they are old, though a try was not made since");
});

test("a failed lockfile rebuild names its step's own exit status and cargo's error, and failures compare by that error", () => {
  const ran = [{ step: "repin lockfile", exitCode: 101, durationMs: 1, timedOut: false }];
  const why = lockFailure(ran, "    Updating git repository `https://github.com/acme/libs`\nerror: no matching package named `libs` found\nlocation searched: Git repository\n");
  assert.ok(why?.startsWith("step repin lockfile exited 101"), "cargo's exit status, not a generic 1");
  assert.match(why!, /no matching package named `libs` found/, "with cargo's error");
  assert.equal(lockFailure([{ ...ran[0]!, exitCode: 0 }], "error: x"), null, "a task whose steps passed has no step failure");

  // A long error: its first line and the root cause at its end stay, and the commit and version of the target do not tell two apart.
  const log = (rev: string, version: string, cause: string) => `error: failed to get \`libs\` as a dependency of package \`app v${version}\`\n${"Caused by:\n  failed to load source for dependency `libs`\n".repeat(8)}Caused by:\n  Unable to update https://github.com/acme/libs?rev=${rev}\nCaused by:\n  ${cause}\n`;
  const reason = (task: number, text: string) => `its lockfile rebuild (build task #${task}) failed: ${lockFailure(ran, text)}`;
  const one = reason(3, log("a".repeat(40), "0.9.0", "revision not found"));
  assert.match(one, /failed to get `libs`.*revision not found$/);
  assert.equal(reasonKey(one), reasonKey(reason(41, log("b".repeat(40), "0.10.0", "revision not found"))));
  assert.notEqual(reasonKey(one), reasonKey(reason(41, log("a".repeat(40), "0.9.0", "network timed out"))), "two errors that exit 101 are two reasons");

  // The text of many upstreams cuts log text only.
  const targets = Array.from({ length: 12 }, (_, i) => ({ ecosystem: "cargo", upstream: `a-rather-long-upstream-name-${i}`, slug: `acme/${i}`, commit: "c".repeat(40), crates: [] }));
  const text = repinFailedText({ targets, movers: [1] }, `the lockfile rebuild of libs ${REPIN_MANY_TARGETS}: ${one}`);
  assert.ok(text.includes(" for its car: ") && text.includes(REPIN_MANY_TARGETS) && text.endsWith("revision not found"));
});

both("repin failures that say nothing about the lock command, or moved more upstreams, do not count against another target or upstream", async ({ db }) => {
  const env = { db, repo: "app", now: new Date(AT) } as RepinEnv;
  const plan = (...moves: [string, string][]): RepinPlan => ({ movers: [1], targets: moves.map(([name, commit]) => ({ ecosystem: "cargo", upstream: name, slug: `acme/${name}`, commit: commit.repeat(40), crates: [name] })) });
  let n = 0;
  const failed = async (p: RepinPlan, reason: string) => {
    const from = `tip${++n}`;
    await addCarRepin(db, { repo: "app", from, plan: p, taskId: null, state: "failed", reason, at: AT });
    return await advanceRepin(env, from) as Extract<RepinProgress, { kind: "failed" }>;
  };
  const timeout = "its lockfile rebuild (build task #1) did not finish within 60 minutes";
  assert.equal((await failed(plan(["a", "1"]), timeout)).failures, 1);
  assert.equal((await failed(plan(["a", "2"]), timeout)).failures, 1, "a timeout at another target does not count");
  assert.equal((await failed(plan(["a", "2"]), "the repin commit could not be written: other output")).failures, 2, "any second failure to one target asks");

  const error = "its lockfile rebuild (build task #2) failed: step repin lockfile exited 101";
  await failed(plan(["x", "1"], ["y", "1"]), error);
  assert.equal((await failed(plan(["x", "2"]), error)).failures, 1, "a failure of x and y together is not one of x alone");
  assert.equal((await failed(plan(["x", "3"], ["y", "2"]), error)).failures, 3);

  // Order is by update, not by id: a repin that worked before a failure, recorded after it, does not clear it.
  await failed(plan(["z", "1"]), error);
  await addCarRepin(db, { repo: "app", from: "done", plan: plan(["z", "9"]), taskId: null, state: "done", at: new Date(Date.parse(AT) - 60_000).toISOString() });
  assert.equal((await failed(plan(["z", "2"]), error)).failures, 2);
});

both("a pin conflict in a member crate's manifest, with no lockfile, is repinned rather than left at the car's side", async ({ db }) => {
  const { git, commit, file } = await repo();
  const { up, ups: [u1, u2, u3] } = await upstream();
  const root = `[workspace]\nmembers = ["crates/x"]\n`;
  const crate = (rev: string) => `[package]\nname = "x"\nversion = "0.1.0"\n\n[dependencies]\nlibs = { git = "https://github.com/acme/libs", rev = "${rev}" }\n`;
  const lock = `version = 4\n\n[[package]]\nname = "libs"\nversion = "0.1.0"\nsource = "git+https://github.com/acme/libs?rev=${u3}#${u3}"\n`;
  const main = await commit([], { "Cargo.toml": root, "crates/x/Cargo.toml": crate(u1), "crates/x/src/lib.rs": "\n" });
  const a = await commit([main], { "crates/x/Cargo.toml": crate(u2) });
  const b = await commit([main], { "crates/x/Cargo.toml": crate(u3) });
  const env: RepinEnv = {
    db, repo: "app", git, now: new Date(AT), dryRun: false, root: main, toolchain: "rust-stable", who: WHO,
    upstreams: { tracked: new Map([["acme/libs", "libs"]]), history: async () => ({ git: up, head: u3 }) },
    jobs: { queue: async () => 41, read: async () => ({ state: "passed", locks: new Map([["Cargo.lock", lock]]) }), cancel: async () => {} },
  };
  const built = await buildBurst(git, { repo: "app", base: main, who: WHO, resolution: async () => null, repin: repinHook(env), layers: [[{ number: 1, head: a }, { number: 2, head: b }]] });
  const car = built.cars[0]!;
  assert.deepEqual(car.merged.map((m) => m.number), [1, 2], "the pin conflict does not keep #2 out of the car");
  assert.ok(car.held, "the car waits for its repin");
  const done = await advanceRepin(env, car.tip);
  assert.equal(done.kind, "done");
  assert.match(await file((done as { tip: string }).tip, "crates/x/Cargo.toml"), new RegExp(`rev = "${u3}"`), "#2's pin is not lost to #1's");
});

both("a repin's lock command names the moved dependencies but not the crates a [patch] on the upstream replaces", async ({ db }) => {
  const { git, commit } = await repo();
  const { up, ups: [u1, u2, u3] } = await upstream();
  const manifest = (rev: string) => `[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nlibs = { git = "https://github.com/acme/libs", rev = "${rev}" }\n\n[patch.crates-io]\npdf = { git = "https://github.com/acme/libs", rev = "${rev}" }\n`;
  const pkg = (name: string, rev: string) => `[[package]]\nname = "${name}"\nversion = "0.1.0"\nsource = "git+https://github.com/acme/libs?rev=${rev}#${rev}"\n`;
  const lock = (rev: string) => `version = 4\n\n[[package]]\nname = "app"\nversion = "0.1.0"\n\n${pkg("libs", rev)}\n${pkg("pdf", rev)}`;
  const main = await commit([], { "Cargo.toml": manifest(u1), "Cargo.lock": lock(u1), "src/main.rs": "fn main() {}\n" });
  const a = await commit([main], { "Cargo.toml": manifest(u2), "Cargo.lock": lock(u2) });
  const b = await commit([main], { "Cargo.toml": manifest(u3), "Cargo.lock": lock(u3) });
  const queued: string[] = [];
  const env: RepinEnv = {
    db, repo: "app", git, now: new Date(AT), dryRun: false, root: main, toolchain: "rust-stable", who: WHO,
    upstreams: { tracked: new Map([["acme/libs", "libs"]]), history: async () => ({ git: up, head: u3 }) },
    jobs: { queue: async (i) => { queued.push(JSON.stringify(i.steps)); return 41; }, read: async () => ({ state: "passed", locks: new Map([["Cargo.lock", lock(u3)]]) }), cancel: async () => {} },
  };
  const built = await buildBurst(git, { repo: "app", base: main, who: WHO, resolution: async () => null, repin: repinHook(env), layers: [[{ number: 1, head: a }, { number: 2, head: b }]] });
  assert.ok(built.cars[0]!.held, "the car waits for its repin");
  assert.equal(queued.length, 1);
  // cargo refuses `-p pdf` once the patch's rev moved ("did not match any packages"); the update re-resolves it anyway.
  assert.match(queued[0]!, /'-p' 'libs'/, "the moved dependency is updated");
  assert.doesNotMatch(queued[0]!, /'pdf'/, "the patched crate is not named");
});

both("a conflicting `rev` outside the dependency tables is not taken from the car's side: the PR goes to conflict resolution", async ({ db }) => {
  const { git, commit, file } = await repo();
  const { up, ups: [, , u3] } = await upstream();
  const manifest = (rev: string) => `[package]\nname = "app"\nversion = "0.1.0"\n\n[package.metadata.x]\nrev = "${rev}"\n`;
  const main = await commit([], { "Cargo.toml": manifest("a"), "src/main.rs": "fn main() {}\n" });
  const a = await commit([main], { "Cargo.toml": manifest("b") });
  const b = await commit([main], { "Cargo.toml": manifest("c") });
  const queued: unknown[] = [];
  const env: RepinEnv = {
    db, repo: "app", git, now: new Date(AT), dryRun: false, root: main, toolchain: "rust-stable", who: WHO,
    upstreams: { tracked: new Map([["acme/libs", "libs"]]), history: async () => ({ git: up, head: u3 }) },
    jobs: { queue: async (i) => { queued.push(i); return 41; }, read: async () => ({ state: "running", queuedAt: AT }), cancel: async () => {} },
  };
  const built = await buildBurst(git, { repo: "app", base: main, who: WHO, resolution: async () => null, repin: repinHook(env), layers: [[{ number: 1, head: a }, { number: 2, head: b }]] });
  const car = built.cars[0]!;
  assert.deepEqual(car.merged.map((m) => m.number), [1], "#2 does not merge with the car's side of its `rev`");
  assert.deepEqual(built.unresolved.map((u) => u.number), [2], "#2 waits for a conflict resolution");
  assert.equal(await file(car.tip, "Cargo.toml"), manifest("b"), "the car keeps #1's value");
  assert.equal(queued.length, 0, "no repin");
});

both("a conflicting short `rev` with no lockfile cannot be repinned: the PR goes to conflict resolution", async ({ db }) => {
  const { git, commit } = await repo();
  const { up, ups: [u1, u2, u3] } = await upstream();
  const manifest = (rev: string) => `[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nlibs = { git = "https://github.com/acme/libs", rev = "${rev.slice(0, 8)}" }\n`;
  const main = await commit([], { "Cargo.toml": manifest(u1) });
  const a = await commit([main], { "Cargo.toml": manifest(u2) });
  const b = await commit([main], { "Cargo.toml": manifest(u3) });
  const env: RepinEnv = {
    db, repo: "app", git, now: new Date(AT), dryRun: false, root: main, toolchain: "rust-stable", who: WHO,
    upstreams: { tracked: new Map([["acme/libs", "libs"]]), history: async () => ({ git: up, head: u3 }) },
    jobs: { queue: async () => 41, read: async () => ({ state: "running", queuedAt: AT }), cancel: async () => {} },
  };
  const built = await buildBurst(git, { repo: "app", base: main, who: WHO, resolution: async () => null, repin: repinHook(env), layers: [[{ number: 1, head: a }, { number: 2, head: b }]] });
  assert.deepEqual(built.cars[0]!.merged.map((m) => m.number), [1], "#2's pin is not replaced by #1's");
  assert.deepEqual(built.unresolved.map((u) => u.number), [2], "#2 waits for a conflict resolution");
});

both("an upstream whose history cannot be read leaves its pins a plain git merge and does not stop the car build", async ({ db }) => {
  const { git, commit } = await repo();
  const manifest = (rev: string) => `[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nlibs = { git = "https://github.com/acme/libs", rev = "${rev}" }\n`;
  const lock = (rev: string) => `version = 4\n\n[[package]]\nname = "libs"\nversion = "0.1.0"\nsource = "git+https://github.com/acme/libs?rev=${rev}#${rev}"\n`;
  const [u1, u2, u3] = ["1", "2", "3"].map((c) => c.repeat(40)) as [string, string, string];
  const main = await commit([], { "Cargo.toml": manifest(u1), "Cargo.lock": lock(u1) });
  const a = await commit([main], { "Cargo.toml": manifest(u2), "Cargo.lock": lock(u2) });
  const b = await commit([main], { "Cargo.toml": manifest(u3), "Cargo.lock": lock(u3) });
  const queued: unknown[] = [];
  const env: RepinEnv = {
    db, repo: "app", git, now: new Date(AT), dryRun: false, root: main, toolchain: "rust-stable", who: WHO,
    upstreams: { tracked: new Map([["acme/libs", "libs"]]), history: async () => null },
    jobs: { queue: async (i) => { queued.push(i); return 41; }, read: async () => ({ state: "running", queuedAt: AT }), cancel: async () => {} },
  };
  const built = await buildBurst(git, { repo: "app", base: main, who: WHO, resolution: async () => null, repin: repinHook(env), layers: [[{ number: 1, head: a }, { number: 2, head: b }]] });
  assert.equal(queued.length, 0, "no lockfile rebuild for an upstream that cannot be read");
  assert.ok(built.cars.length > 0, "the car is built");
  assert.ok(!built.cars.some((c) => c.held), "the car does not wait for a repin");
});

both("a PR that goes car-side only once an uncovered one is put aside is put aside in turn, and the car still builds", async ({ db }) => {
  const { git, commit } = await repo();
  // The upstream's default branch u1 then u2 then u3, and x on u1 off that branch: a pin at x is not the repin's to move.
  const up = new Git(exec, mkdtempSync(join(SCRATCH, "train-upstream-")), "libs");
  await up.init();
  let n = 0;
  const upCommit = async (parent: string, content: string): Promise<string> => {
    const from = parent ? (await up.must(["rev-parse", `${parent}^{tree}`])).trim() : "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    const t = await up.withFiles(from, [{ path: "lib.rs", mode: "100644", content }], join(up.dir, `index-${++n}`));
    const date = `${1_700_000_000 + n} +0000`;
    return (await up.must(["commit-tree", t, ...(parent ? ["-p", parent] : []), "-m", `u${n}`], { env: { ...ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })).trim();
  };
  const u1 = await upCommit("", "// 1\n");
  const u2 = await upCommit(u1, "// 2\n");
  const u3 = await upCommit(u2, "// 3\n");
  const x = await upCommit(u1, "// x\n");
  const manifest = (rev: string) => `[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nlibs = { git = "https://github.com/acme/libs", rev = "${rev}" }\n`;
  const lock = (rev: string) => `version = 4\n\n[[package]]\nname = "app"\nversion = "0.1.0"\ndependencies = [\n "libs",\n]\n\n[[package]]\nname = "libs"\nversion = "0.1.0"\nsource = "git+https://github.com/acme/libs?rev=${rev}#${rev}"\n`;
  const main = await commit([], { "Cargo.toml": manifest(u1), "Cargo.lock": lock(u1), "src/l.rs": "L\n" });
  const a = await commit([main], { "Cargo.toml": manifest(x), "Cargo.lock": lock(x) });
  // #2 and #3 conflict on a line that is not a pin: with #2 in, #3 is put aside; with #2 put aside, #3 conflicts only on its pin.
  const b = await commit([main], { "Cargo.toml": manifest(u2), "Cargo.lock": lock(u2), "src/l.rs": "L-B\n" });
  const c = await commit([main], { "Cargo.toml": manifest(u3), "Cargo.lock": lock(u3), "src/l.rs": "L-C\n" });

  const env: RepinEnv = {
    db, repo: "app", git, now: new Date(AT), dryRun: false, root: main, toolchain: "rust-stable", who: WHO,
    upstreams: { tracked: new Map([["acme/libs", "libs"]]), history: async () => ({ git: up, head: u3 }) },
    jobs: { queue: async () => 41, read: async () => ({ state: "running", queuedAt: AT }), cancel: async () => {} },
  };
  const built = await buildBurst(git, { repo: "app", base: main, who: WHO, resolution: async () => null, repin: repinHook(env), layers: [[{ number: 1, head: a }, { number: 2, head: b }, { number: 3, head: c }]] });
  assert.deepEqual(built.cars.map((car) => car.merged.map((m) => m.number)), [[1]], "the car holds #1");
  assert.deepEqual(built.unresolved.map((u) => u.number).sort(), [2, 3], "#2 and #3 merge through the conflict path");
});

both("a pin on an upstream commit the upstream cache lacks gets no repin target: the car is built and the pin merges as plain git", async ({ db }) => {
  const { git, commit, file } = await repo();
  const { up, ups: [u1, , u3] } = await upstream();
  // A fork's commit, an unmerged branch, one force-pushed away or a mistyped id: the cache, which fetched the default branch, lacks it.
  const absent = "a".repeat(40);
  const manifest = (rev: string) => `[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nlibs = { git = "https://github.com/acme/libs", rev = "${rev}" }\n`;
  const lock = (rev: string) => `version = 4\n\n[[package]]\nname = "libs"\nversion = "0.1.0"\nsource = "git+https://github.com/acme/libs?rev=${rev}#${rev}"\n`;
  const main = await commit([], { "Cargo.toml": manifest(u1), "Cargo.lock": lock(u1), "src/main.rs": "fn main() {}\n" });
  const a = await commit([main], { "Cargo.toml": manifest(absent), "Cargo.lock": lock(absent) });
  const b = await commit([main], { "src/b.rs": "\n" });
  const queued: unknown[] = [];
  const env: RepinEnv = {
    db, repo: "app", git, now: new Date(AT), dryRun: false, root: main, toolchain: "rust-stable", who: WHO,
    upstreams: { tracked: new Map([["acme/libs", "libs"]]), history: async () => ({ git: up, head: u3 }) },
    jobs: { queue: async (i) => { queued.push(i); return 41; }, read: async () => ({ state: "running", queuedAt: AT }), cancel: async () => {} },
  };
  const built = await buildBurst(git, { repo: "app", base: main, who: WHO, resolution: async () => null, repin: repinHook(env), layers: [[{ number: 1, head: a }, { number: 2, head: b }]] });
  const car = built.cars[0]!;
  assert.deepEqual(car.merged.map((m) => m.number), [1, 2], "both PRs are in the car");
  assert.ok(!car.held, "the car does not wait for a repin");
  assert.equal(queued.length, 0, "no repin target is planned");
  assert.equal(await file(car.tip, "Cargo.toml"), await file(a, "Cargo.toml"), "#1's pin merges as plain git");
  assert.equal(await file(car.tip, "Cargo.lock"), await file(a, "Cargo.lock"));
});

both("a merge commit names who queued the PR as its author, with AutoCraft committing it as co-author", async ({ db }) => {
  const { git, commit } = await repo();
  const main = await commit([], { "a.txt": "a\n" });
  const b1 = await commit([main], { "b.txt": "b\n" });
  const c1 = await commit([main], { "c.txt": "c\n" });
  const d1 = await commit([main], { "d.txt": "d\n" });
  const ann = { name: "ann", email: "7+ann@users.noreply.github.com" };
  // ann queued #3 at another head than the one the car builds.
  const authors = new Map([[1, { head: b1, ...ann }], [3, { head: main, ...ann }]]);
  const built = await buildBurst(git, { repo: "app", base: main, who: WHO, authors, resolution: resolutionLookup(db, "app", git), layers: [[{ number: 1, head: b1 }, { number: 2, head: c1 }, { number: 3, head: d1 }]] });
  const [queued, ruled, stale] = built.cars[0]!.merged.map((m) => m.commit);
  const show = async (sha: string) => (await git.must(["show", "-s", "--format=%an <%ae>%n%cn <%ce>%n%(trailers:key=Co-authored-by,valueonly)", sha])).trim().split("\n");
  assert.deepEqual(await show(queued!), ["ann <7+ann@users.noreply.github.com>", "AutoCraft <autocraft@invalid>", "AutoCraft <autocraft@invalid>"]);
  assert.deepEqual(await show(ruled!), ["AutoCraft <autocraft@invalid>", "AutoCraft <autocraft@invalid>"], "a PR with no queuer stays AutoCraft's alone");
  assert.deepEqual(await show(stale!), ["AutoCraft <autocraft@invalid>", "AutoCraft <autocraft@invalid>"], "nor does a head the queuer did not queue");
});

test("a PR whose head commit is in the clone without its tree waits for the next car, and the clone's repair lets the next build take it", async () => {
  const { git, commit } = await repo();
  const main = await commit([], { "a.txt": "a\n" });
  const [a1, b1, c1] = [await commit([main], { "b.txt": "b\n" }), await commit([main], { "c.txt": "c\n" }), await commit([main], { "d.txt": "d\n" })];
  // GitHub's copy of the commits; the clone then loses #2's tree as a fetch cut off partway leaves it, the commit kept.
  const github = join(mkdtempSync(join(SCRATCH, "train-github-")), "app");
  cpSync(git.dir, github, { recursive: true });
  const tree = await git.treeOf(b1);
  rmSync(join(git.dir, "objects", tree.slice(0, 2), tree.slice(2)));
  assert.ok(await git.hasCommit(b1) && !await git.hasTree(b1));
  const fromGithub: RepairFetch = async (to, _repo, sha) => {
    execFileSync("git", ["-c", "protocol.file.allow=always", "fetch", "-q", "--depth=1", "--no-tags", `file://${github}`, `+${sha}:refs/repair/head`], { env: { ...process.env, GIT_DIR: to, GIT_CONFIG_GLOBAL: "/dev/null" } });
  };
  const input = { repo: "app", base: main, who: WHO, resolution: async () => null, layers: [[{ number: 1, head: a1 }, { number: 2, head: b1 }, { number: 3, head: c1 }]] };

  const failed = await buildBurst(git, { ...input, repairFetch: async () => { throw new Error("GitHub is down"); } });
  assert.deepEqual(failed.cars.map((c) => c.merged.map((m) => m.number)), [[1, 3]], "the car is built from the other PRs");
  assert.deepEqual(failed.later.map((l) => [l.number, l.unreadable]), [[2, true]]);
  assert.match(failed.later[0]!.why, /could not be read/);

  const repaired = await buildBurst(git, { ...input, repairFetch: fromGithub });
  assert.deepEqual(repaired.cars.map((c) => c.merged.map((m) => m.number)), [[1, 2, 3]], "the repaired head goes in");
  assert.ok(await git.hasTree(b1), "the clone holds the tree again");
});

test("a PR whose head's parent commits are missing from the clone waits for the next car, and the clone's repair lets the next build take it", async () => {
  const { git, commit } = await repo();
  const main = await commit([], { "a.txt": "a\n" });
  const a1 = await commit([main], { "b.txt": "b\n" });
  const b0 = await commit([main], { "c.txt": "c\n" });
  const b00 = await commit([b0], { "c.txt": "c2\n" });
  const b1 = await commit([b00], { "e.txt": "e\n" });
  const c1 = await commit([main], { "d.txt": "d\n" });
  // GitHub's copy of the commits; the clone then loses #2's two parent commits, its head kept.
  const github = join(mkdtempSync(join(SCRATCH, "train-github-")), "app");
  cpSync(git.dir, github, { recursive: true });
  for (const id of [b00, b0]) rmSync(join(git.dir, "objects", id.slice(0, 2), id.slice(2)));
  assert.ok(await git.hasCommit(b1) && !await git.hasCommit(b00));
  const fromGithub: RepairFetch = async (to, _repo, sha) => {
    execFileSync("git", ["-c", "protocol.file.allow=always", "fetch", "-q", "--depth=1", "--no-tags", `file://${github}`, `+${sha}:refs/repair/head`], { env: { ...process.env, GIT_DIR: to, GIT_CONFIG_GLOBAL: "/dev/null" } });
  };
  const input = { repo: "app", base: main, who: WHO, resolution: async () => null, layers: [[{ number: 1, head: a1 }, { number: 2, head: b1 }, { number: 3, head: c1 }]] };

  const failed = await buildBurst(git, { ...input, repairFetch: async () => { throw new Error("GitHub is down"); } });
  assert.deepEqual(failed.cars.map((c) => c.merged.map((m) => m.number)), [[1, 3]], "the car is built from the other PRs");
  assert.deepEqual(failed.later.map((l) => [l.number, l.unreadable]), [[2, true]]);

  const repaired = await buildBurst(git, { ...input, repairFetch: fromGithub });
  assert.deepEqual(repaired.cars.map((c) => c.merged.map((m) => m.number)), [[1, 2, 3]], "the repaired head goes in");
  assert.ok(await git.hasCommit(b0) && await git.hasCommit(b00), "the clone holds the parents again");
});
