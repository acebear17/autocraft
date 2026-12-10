// The car repin. Members of one car may pin one upstream (a tracked repo, e.g. a shared library) at different commits; merged as
// plain git they leave mixed pins or a conflict. Per upstream that the car base and the members that change its pin pin at more than
// one commit, the car pins it once, at the oldest commit of the upstream's default-branch first-parent history that holds every one
// of those pins (src/deps/history.ts highestNeeded), so never older than the base's. One repin commit on the car tip sets the pins
// (the reader's setPin) and the lockfile, which a build task rebuilds with the reader's lock command against the fixed source; no
// model takes part. The commit is dated like the car tip, so a rebuild of the same car is the same commit.
//
// A car whose repin waits for its lockfile stays `checking`: its CI starts once the repin commit is written (pass.ts startPending).
// A repin that fails rebuilds the car without the members that change the moved pins; they go back to the queue with the reason.
// A failed try counts against a car that moves every upstream the try moved, until a later done repin and a later yes to a
// repin-failed question have covered them. A lockfile rebuild whose step exited with an error counts with the others of the same
// error, whatever the target commit: from the second, a car queues no lockfile rebuild but fails at once. Any failure counts with
// the others to the same target commit. The second of either asks the repo's maintainers on one of those PRs (a `cannot` question,
// repin-failed), unless one is open about those upstreams already; while it is, cars are built without the members that move them.
// An upstream whose reader has no repin, or whose pins are not commits on its default branch, merges as plain git.
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cancelTasks, loadArtifactFiles } from "../../data/build/index.ts";
import { loadTrackedRepos } from "../../data/control/index.ts";
import { answeredQuestionsSince, openQuestionsIn } from "../../data/item/index.ts";
import { addCarRepin, loadCarRepin, loadEndedRepins, updateCarRepin, type CarRepin, type RepinPlan, type RepinTarget } from "../../data/merge/index.ts";
import type { Db } from "../../db/index.ts";
import { blankCargoRevs } from "../../deps/cargo.ts";
import { highestNeeded } from "../../deps/history.ts";
import { pinCommit } from "../../deps/on-default.ts";
import { READERS, type DepPin, type DepReader } from "../../deps/reader.ts";
import { absolute } from "../../build/artifacts.ts";
import { createTask, failureTail, getTask, MAX_PATCH_BYTES, TERMINAL } from "../../build/tasks.ts";
import { outcomeOf } from "../../build/outcome.ts";
import { scrub } from "../../runner/scrub.ts";
import { REPIN_MANY_TARGETS } from "../../item/contract.ts";
import type { TaskResult } from "../../../web/src/api/types.ts";
import { DEFAULT_TOOLCHAIN, isRustToolchain, repoToolchain } from "../../build/toolchain-choice.ts";
import { branchOf } from "../../github/fork.ts";
import { pipelineActor } from "../../github/pipeline-account.ts";
import { Git } from "../../github/git.ts";
import { ownerOf, slugOf } from "../../owners.ts";
import { REPIN_LOCK_MAX_MS } from "../../stages/registry.ts";
import { fetchScript } from "../../worker/rust.ts";
import type { TaskStep } from "../../data/build/types.ts";
import type { BatchGit } from "../batch-git.ts";
import type { BuildPr, CarRepinHook, RepinStep } from "./build.ts";
import type { PassCtx } from "./types.ts";

/** The build task step name of a repin's lockfile rebuild. */
export const REPIN_STEP = "merge-repin";
/**
 * The `refused` reason start of the question a repeated repin failure asks (src/item: CannotRule repin-failed, which the refusal's
 * `repin` picks, not this text). Reasons stored before the rename say "the merge train could not repin"; src/item/next.ts
 * (REPIN_ASK_BEFORE) reads those with these words.
 */
export const REPIN_ASK = "the landing queue could not repin";

const short = (sha: string): string => sha.slice(0, 8);
const oneLine = (s: string, n = 200): string => s.replace(/\s+/g, " ").trim().slice(0, n);
const CRATE = /^[A-Za-z0-9_-]{1,64}$/;

// ---- per ecosystem ---------------------------------------------------------------

/**
 * What the train needs to move an ecosystem's pins beyond its reader's `repin`: the toolchain the lock command runs in, the step
 * that runs it (fixed command lines; the repository's tree is the only input), and how pins and the lockfile's git sources read
 * when their commits are blanked (a conflict that is gone once they are is only in pins). `blankManifest` blanks only the pins
 * `setPin` moves, and keeps the text's lines (it changes only their insides).
 */
type Ecosystem = {
  toolchain(repoToolchain: string): string;
  step(command: readonly string[], lock: string): TaskStep;
  blankManifest(text: string): string;
  blankLock(text: string): string;
};

const ECOSYSTEMS: Record<string, Ecosystem> = {
  cargo: {
    toolchain: (tc) => (isRustToolchain(tc) ? tc : DEFAULT_TOOLCHAIN),
    // The networked fetch environment of a Rust build (no repository cargo config, credential helper or toolchain file).
    step: (command, lock) => ({
      name: "repin lockfile", network: "fetch", timeoutSec: 900, artifacts: [artifactOf(lock)],
      cmd: ["sh", "-c", fetchScript([command.map(quote).join(" "), `cp ${quote(lock)} ${quote(`/out/${artifactOf(lock)}`)}`])],
    }),
    // Only the pins setPin moves: a `rev` elsewhere (package metadata, a source not on GitHub) is not a pin the repin can restore.
    blankManifest: blankCargoRevs,
    blankLock: (text) => text.split(/(?=^\[\[package\]\]\s*$)/m).filter((b) => !/^source\s*=\s*"git\+/m.test(b)).join("").replace(/git\+[^"\s)]*/g, "git"),
  },
};

const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const artifactOf = (lock: string): string => lock.split("/").pop()!;

/** The readers whose pins the train moves. */
const movers = (): DepReader[] => READERS.filter((r) => r.repin && ECOSYSTEMS[r.ecosystem]);

// ---- the seams ---------------------------------------------------------------------

/** Tracked repos by `owner/name` (lower case), and an upstream's default branch read into a cache (null: it could not be read now). */
export type Upstreams = {
  tracked: ReadonlyMap<string, string>;
  history(name: string): Promise<{ git: Git; head: string } | null>;
};

/** A lockfile rebuild as the train sees it: queued as a build task, then read. */
export type LockJobs = {
  queue(input: { repo: string; root: string; steps: TaskStep[]; patch: string; toolchain: string }): Promise<number>;
  read(taskId: number, locks: readonly string[]): Promise<
    | { state: "running"; queuedAt: string }
    | { state: "passed"; locks: Map<string, string> }
    | { state: "failed"; why: string }>;
  cancel(taskId: number): Promise<void>;
};

export type RepinEnv = {
  db: Db; repo: string; git: BatchGit; now: Date; dryRun: boolean;
  /** The default-branch head under the car stack: on GitHub, so the build task checks it out and applies the car as a patch. */
  root: string;
  upstreams: Upstreams;
  jobs: LockJobs;
  /** The repo's toolchain (repoToolchain), for the lock command's image. */
  toolchain: string;
  /** The author and committer of the repin commit. */
  who: { name: string; email: string };
};

// ---- planning -----------------------------------------------------------------------

/** The pins of the reader's files and of the manifests at `paths` (those that exist at `sha`), read together. */
async function pinsAt(git: BatchGit, sha: string, reader: DepReader, paths: ReadonlySet<string>): Promise<DepPin[]> {
  const files = new Map<string, string>();
  for (const path of new Set([...reader.files, ...paths])) {
    const f = await git.file(sha, path);
    if (f.ok) files.set(path, f.content);
  }
  return reader.repin!.pins(files);
}

/** The paths between two commits that `reader` reads pins from: its own files and every manifest its repin edits. */
async function pinPathsChanged(git: BatchGit, from: string, to: string, reader: DepReader): Promise<string[]> {
  const changed = (await git.must(["diff", "--name-only", "--no-renames", "-z", from, to])).split("\0").filter(Boolean);
  return changed.filter((p) => reader.files.includes(p) || reader.repin!.manifest(p));
}

/** The commits `pins` build `slug` at; a pin with no known commit (a short `rev` with no lockfile) stands as `?<ref>`, so a change of it shows. */
const commitsOn = (pins: readonly DepPin[], slug: string): string[] => [...new Set(pins.filter((p) => p.repo === slug).map((p) => pinCommit(p) ?? `?${p.ref ?? ""}`))].sort();

/**
 * What the repin of a car moves: per reader with a repin, per tracked upstream that the base and the members that change its pin
 * (against their merge base with the car base, in the reader's files or any manifest they change, nested ones included: the
 * manifests any member changes are read at the base and the tip too) pin at more than one commit, every one a `rev` pin on a
 * commit of the upstream's default branch, the target its highest needed commit, when the tip does not already pin exactly
 * that. `movers`: the members that
 * change a moved pin. `uncovered`: car-side members (merged with the car's side of their pin conflicts) whose own pins the plan
 * does not move, so their pins would be lost.
 */
export async function planRepin(git: BatchGit, car: { base: string; tip: string; members: readonly BuildPr[]; carSide: ReadonlySet<number> }, up: Upstreams): Promise<RepinPlan & { uncovered: number[] }> {
  const targets: RepinTarget[] = [];
  const moved = new Set<number>();
  const uncovered = new Set<number>();
  for (const reader of movers()) {
    // One read per car when no member touched the reader's files or manifests: a car-side merge may leave them as the base has them.
    if (!car.carSide.size && !(await pinPathsChanged(git, car.base, car.tip, reader)).length) continue;
    const covered = new Set<string>();
    const members: { number: number; pins: DepPin[]; changes: Set<string> }[] = [];
    // Every manifest a member changed, nested ones included: their pins are read at the base and the tip as well.
    const paths = new Set<string>();
    for (const m of car.members) {
      const mb = (await git.git(["merge-base", car.base, m.head])).stdout.trim();
      const own = new Set(mb ? await pinPathsChanged(git, mb, m.head, reader) : []);
      // A member that does not touch the reader's files or any manifest changes no pin.
      if (mb && !own.size) continue;
      for (const p of own) paths.add(p);
      const pins = await pinsAt(git, m.head, reader, own);
      const before = mb ? await pinsAt(git, mb, reader, own) : [];
      const slugs = new Set([...pins, ...before].map((p) => p.repo));
      members.push({ number: m.number, pins, changes: new Set([...slugs].filter((s) => commitsOn(pins, s).join() !== commitsOn(before, s).join())) });
    }
    const slugs = new Set(members.flatMap((m) => [...m.changes]));
    if (!slugs.size) continue;
    const base = await pinsAt(git, car.base, reader, paths);
    const tip = await pinsAt(git, car.tip, reader, paths);
    for (const slug of [...slugs].sort()) {
      const name = up.tracked.get(slug);
      const changers = members.filter((m) => m.changes.has(slug));
      const all = [...base, ...tip, ...changers.flatMap((m) => m.pins)].filter((p) => p.repo === slug);
      if (!name || all.some((p) => p.how !== "rev" || pinCommit(p) === null)) continue;
      const commits = new Set([...commitsOn(base, slug), ...changers.flatMap((m) => commitsOn(m.pins, slug))]);
      let target: string | null = commits.size === 1 ? [...commits][0]! : null;
      if (commits.size > 1) {
        const h = await up.history(name);
        // An upstream whose history cannot be read stays a plain git merge, like one with no target.
        if (!h) continue;
        // A pin on a commit the upstream cache lacks gets no target either, and so stays a plain git merge.
        target = await highestNeeded(h.git, h.head, [...commits]);
      }
      if (!target) continue;
      covered.add(slug);
      if (commitsOn(tip, slug).join() === target) continue;
      targets.push(targetOf(reader, name, slug, target, all));
      for (const m of changers) moved.add(m.number);
    }
    for (const m of members) if (car.carSide.has(m.number) && [...m.changes].some((s) => !covered.has(s))) uncovered.add(m.number);
  }
  return { targets, movers: [...moved].sort((a, b) => a - b), uncovered: [...uncovered].sort((a, b) => a - b) };
}

/**
 * The target's crates are the names its lock command updates. A crate a [patch] entry names is left out: once setPin moves the
 * patch's rev, the lockfile's entry no longer matches its source and `cargo update -p` refuses the name ("did not match any
 * packages"), while the update re-resolves the patched crate on its new source anyway.
 */
function targetOf(reader: DepReader, upstream: string, slug: string, commit: string, pins: readonly DepPin[]): RepinTarget {
  const patched = new Set(pins.flatMap((p) => p.patched ?? []));
  return { ecosystem: reader.ecosystem, upstream, slug, commit, crates: [...new Set(pins.flatMap((p) => p.crates))].filter((c) => !patched.has(c)).sort() };
}

// ---- the repin commit -----------------------------------------------------------------

/** The tree of `tip` with every manifest's pins on each target's upstream set to the target. */
async function pinnedTree(git: BatchGit, tip: string, targets: readonly RepinTarget[], extra: { path: string; content: string }[] = []): Promise<string> {
  const paths = (await git.must(["ls-tree", "-r", "-z", "--name-only", tip])).split("\0").filter(Boolean);
  const files: { path: string; mode: string; content: string }[] = [];
  for (const reader of movers()) {
    const mine = targets.filter((t) => t.ecosystem === reader.ecosystem);
    if (!mine.length) continue;
    for (const path of paths) {
      if (!reader.repin!.manifest(path)) continue;
      const f = await git.file(tip, path);
      if (!f.ok) continue;
      const text = mine.reduce((acc, t) => reader.repin!.setPin(acc, t.slug, t.commit), f.content);
      if (text !== f.content) files.push({ path, mode: f.mode, content: text });
    }
  }
  for (const e of extra) {
    const f = await git.file(tip, e.path);
    files.push({ path: e.path, mode: f.ok ? f.mode : "100644", content: e.content });
  }
  const index = join(git.dir, `repin-index-${randomUUID()}`);
  try {
    return await git.withFiles(await git.treeOf(tip), files, index);
  } finally {
    rmSync(index, { force: true });
  }
}

/** The repin commit on `tip`: the pins set and the rebuilt lockfiles, dated like `tip`. */
async function repinCommit(git: BatchGit, tip: string, plan: RepinPlan, locks: ReadonlyMap<string, string>, who: { name: string; email: string }): Promise<string> {
  const tree = await pinnedTree(git, tip, plan.targets, [...locks].map(([path, content]) => ({ path, content })));
  const lines = plan.targets.map((t) => `- ${t.slug} at ${t.commit}`);
  const message = `Repin ${plan.targets.map((t) => `${t.upstream} to ${short(t.commit)}`).join(", ")}\n\nThe landing queue pins each upstream that this car's pull requests pin at different commits once, at the oldest default-branch commit that holds all of them:\n\n${lines.join("\n")}\n`;
  return await git.mergeCommit(tree, [tip], message, who, await git.fixedDate([tip]));
}

/** The lockfile paths a plan's lock commands rebuild. */
const locksOf = (plan: RepinPlan): string[] => [...new Set(plan.targets.map((t) => READERS.find((r) => r.ecosystem === t.ecosystem)!.repin!.lock))];

/** The build task input: the car's tip with the pins set, as a patch on `root`; a tree too large for one is cut to its manifests. */
async function jobInput(env: RepinEnv, tip: string, plan: RepinPlan): Promise<{ steps: TaskStep[]; patch: string; toolchain: string } | { why: string }> {
  const steps: TaskStep[] = [];
  let toolchain = env.toolchain;
  for (const reader of movers()) {
    const mine = plan.targets.filter((t) => t.ecosystem === reader.ecosystem);
    if (!mine.length) continue;
    const names = [...new Set(mine.flatMap((t) => t.crates))];
    const bad = names.find((n) => !CRATE.test(n));
    if (bad !== undefined) return { why: `the dependency name ${JSON.stringify(bad.slice(0, 40))} cannot go on the lock command` };
    const eco = ECOSYSTEMS[reader.ecosystem]!;
    toolchain = eco.toolchain(env.toolchain);
    steps.push(eco.step(reader.repin!.lockCommand(names), reader.repin!.lock));
  }
  const tree = await pinnedTree(env.git, tip, plan.targets);
  const diff = async (paths: string[]): Promise<string> => await env.git.must(["diff", "--no-renames", "--binary", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", env.root, tree, ...(paths.length ? ["--", ...paths] : [])]);
  let patch = await diff([]);
  if (Buffer.byteLength(patch) > MAX_PATCH_BYTES) {
    // The lock command reads the manifests and the lockfile, and the targets of crates new since `root`.
    const added = (await env.git.must(["diff", "--name-only", "-z", "--diff-filter=A", env.root, tree])).split("\0").filter(Boolean);
    const locks = movers().map((r) => r.repin!.lock);
    const all = (await env.git.must(["ls-tree", "-r", "-z", "--name-only", tree])).split("\0").filter(Boolean);
    const dirs = added.filter((p) => movers().some((r) => r.repin!.manifest(p))).map((p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ""));
    const keep = all.filter((p) => locks.includes(p) || movers().some((r) => r.repin!.manifest(p)) || dirs.some((d) => d !== "" && p.startsWith(`${d}/`)));
    patch = await diff(keep);
    if (Buffer.byteLength(patch) > MAX_PATCH_BYTES) return { why: "the car's manifests and new crates are larger than a build task's 1 MiB patch" };
  }
  return { steps, patch, toolchain };
}

// ---- at build time ----------------------------------------------------------------------

const pendingNote = (plan: RepinPlan, taskId: number | null): string =>
  `its repin of ${plan.targets.map((t) => `${t.upstream} to ${short(t.commit)}`).join(", ")} waits for the lockfile rebuild${taskId !== null ? ` in build task #${taskId}` : ""}; its CI starts once the repin is written`;

/** The car builder's repin (build.ts CarRepinHook) over `env`. */
export function repinHook(env: RepinEnv): CarRepinHook {
  return {
    // A conflict git cannot judge here is not a pin-only one: the PR takes the conflict path, so a build never stops on it.
    pinOnly: (onto, head) => pinOnlyMerge(env.git, onto, head).catch(() => null),
    async after(car): Promise<RepinStep> {
      const plan = await planRepin(env.git, car, env.upstreams);
      if (plan.uncovered.length) return { kind: "uncovered", numbers: plan.uncovered };
      if (!plan.targets.length) return { kind: "none" };
      const stored: RepinPlan = { targets: plan.targets, movers: plan.movers };
      const had = await loadCarRepin(env.db, env.repo, car.tip);
      if (had?.state === "done" && had.commit && await env.git.hasCommit(had.commit)) return { kind: "done", tip: had.commit };
      if (had?.state === "pending") return { kind: "pending", note: pendingNote(had.plan, had.taskId) };
      if (env.dryRun) return { kind: "pending", note: pendingNote(stored, null) };
      const at = env.now.toISOString();
      // A lock command that already exited twice with one error for upstreams this car moves would fail again whatever the target,
      // so no build task is queued and the car's start asks (advanceRepin, pass.ts repinFailed).
      const same = sameError(countedAgainst(await endedRepins(env), stored));
      if (same.length >= 2) {
        // While the repo's maintainers are asked about those upstreams, the members that move them wait in the queue for the answer
        // and the car goes on without them: held for a repin that is not tried, it would hold every car above it until then.
        const failing = stored.targets.filter((t) => same.some((r) => r.plan.targets.some((x) => x.slug === t.slug)));
        if (await repinAsked(env.db, env.repo, { ...stored, targets: failing })) {
          const names = [...new Set(failing.map((t) => t.upstream))].join(", ");
          return { kind: "out", numbers: stored.movers, why: `it moves the pin of ${names}, whose repin failed ${same.length} times the same way since it last worked; the repo's maintainers are asked about ${names} already: it waits for their answer` };
        }
        const last = same[0]!.reason!;
        await addCarRepin(env.db, { repo: env.repo, from: car.tip, plan: stored, taskId: null, state: "failed", reason: last.replace(/^its lockfile rebuild/, NOT_TRIED), at });
        const upstreams = [...new Set(same.flatMap((r) => r.plan.targets.map((t) => t.upstream)))].join(", ");
        return { kind: "pending", note: `its repin was not tried: the repin of ${upstreams} failed ${same.length} times the same way since it last worked: ${last}` };
      }
      const input = await jobInput(env, car.tip, stored);
      if ("why" in input) {
        // Recorded as a failed try: the car's start reads it and rebuilds the car without the members that moved the pins.
        await addCarRepin(env.db, { repo: env.repo, from: car.tip, plan: stored, taskId: null, state: "failed", reason: input.why, at });
        return { kind: "pending", note: `its repin failed: ${input.why}` };
      }
      let taskId: number | null = null;
      let reason: string | null = null;
      try {
        taskId = await env.jobs.queue({ repo: env.repo, root: env.root, ...input });
      } catch (e) {
        reason = `the lockfile rebuild could not be queued: ${oneLine(String((e as Error).message ?? e), 160)}`;
      }
      await addCarRepin(env.db, { repo: env.repo, from: car.tip, plan: stored, taskId, state: taskId === null ? "failed" : "pending", reason, at });
      return { kind: "pending", note: reason ? `its repin failed: ${reason}` : pendingNote(stored, taskId) };
    },
  };
}

// ---- while the car waits ------------------------------------------------------------------

/**
 * Where the repin of a car (at its tip before the repin) stands: `none` (no repin, or it is written: the car starts), `wait` (its
 * lockfile rebuild runs; ends when the task ends or REPIN_LOCK_MAX_MS after it was queued), `done` (the repin commit, the car's new
 * tip), `failed` (the try failed now; `failures`: the failed tries of the last 7 days that count against it (countedAgainst), this
 * one included: those with its error, or those to one of its target commits, whichever are more; `why` carries REPIN_MANY_TARGETS
 * when those with its error moved an upstream to more than one commit; `plan`: the car's, or for a try that was not made only the
 * targets whose upstreams keep failing).
 */
export type RepinProgress =
  | { kind: "none" }
  | { kind: "wait"; note: string }
  | { kind: "done"; tip: string; plan: RepinPlan }
  | { kind: "failed"; why: string; plan: RepinPlan; failures: number };

export async function advanceRepin(env: RepinEnv, tip: string): Promise<RepinProgress> {
  const row = await loadCarRepin(env.db, env.repo, tip);
  if (!row || row.from !== tip) return { kind: "none" };
  if (row.state === "done") return row.commit ? { kind: "done", tip: row.commit, plan: row.plan } : { kind: "none" };
  const at = env.now.toISOString();
  const fail = async (why: string): Promise<RepinProgress> => {
    if (row.state === "pending") await updateCarRepin(env.db, row.id, at, { state: "failed", reason: why });
    return await failedOf(env, row.plan, why);
  };
  if (row.state === "failed") {
    // Failed while the car was built (or the pass stopped before it was handled): handled once, by the car that holds it.
    return await failedOf(env, row.plan, row.reason ?? "the repin failed");
  }
  if (row.taskId === null) return fail("its lockfile rebuild has no build task");
  const r = await env.jobs.read(row.taskId, locksOf(row.plan));
  if (r.state === "running") {
    if (env.now.getTime() - Date.parse(r.queuedAt) <= REPIN_LOCK_MAX_MS) return { kind: "wait", note: pendingNote(row.plan, row.taskId) };
    await env.jobs.cancel(row.taskId);
    return fail(`its lockfile rebuild (build task #${row.taskId}) did not finish within ${REPIN_LOCK_MAX_MS / 60_000} minutes`);
  }
  if (r.state === "failed") return fail(`its lockfile rebuild (build task #${row.taskId}) failed: ${r.why}`);
  let commit: string;
  try {
    commit = await repinCommit(env.git, tip, row.plan, r.locks, env.who);
  } catch (e) {
    return fail(`the repin commit could not be written: ${oneLine(String((e as Error).message ?? e), 160)}`);
  }
  await updateCarRepin(env.db, row.id, at, { state: "done", commit });
  return { kind: "done", tip: commit, plan: row.plan };
}

/** How far back repin failures count. */
const FAILURES_MS = 7 * 86_400_000;
/** Where a repin reason's log text starts (lockFailure). */
const LOG_TAIL = "; its log ends:";
/** How the reason of a try that queued no lockfile rebuild starts: it repeats an earlier car's failure and is not one itself. */
const NOT_TRIED = "its lockfile rebuild was not tried: that of an earlier car";
/** The reason of a lockfile rebuild whose step ran and exited with a status (advanceRepin), or of a try that repeats one. */
const STEP_EXITED = new RegExp(`^(?:its lockfile rebuild|${NOT_TRIED}) \\(build task #\\d+\\) failed: (step [^;]+ exited \\d+)(?:${LOG_TAIL}(.*))?$`, "s");

/**
 * What a failed lockfile rebuild says about the lock command, as two failures compare: its step, exit status and error, without the
 * commits and versions that change with the target. Null for any other reason (not queued, timed out, cancelled, lost, a car too
 * large, a commit that could not be written): such a failure counts only with the others to its own target commit.
 */
export function reasonKey(reason: string | null): string | null {
  const m = STEP_EXITED.exec(reason ?? "");
  return m ? `${m[1]}:${(m[2] ?? "").replace(/\b[0-9a-f]{7,64}\b/g, "<commit>").replace(/\d+(?:\.\d+)+/g, "<version>")}` : null;
}

/** The ended repin tries of the last FAILURES_MS, newest first, and per upstream (tracked name) the newest yes to a repin-failed question about it. */
type Ended = { rows: CarRepin[]; yes: Map<string, string> };

async function endedRepins(env: RepinEnv): Promise<Ended> {
  const since = new Date(env.now.getTime() - FAILURES_MS).toISOString();
  const rows = await loadEndedRepins(env.db, env.repo, since);
  const yes = new Map<string, string>();
  for (const q of await answeredQuestionsSince(env.db, env.repo, "cannot", since)) {
    if (q.cause.kind !== "cannot" || q.cause.rule !== "repin-failed" || !q.answer?.commands.length) continue;
    if (!q.answer.commands.every((c) => c.word === "yes" || c.word === "merge")) continue;
    for (const name of askedUpstreams(q.cause.detail ?? "")) if ((yes.get(name) ?? "") < q.answer.by.at) yes.set(name, q.answer.by.at);
  }
  return { rows, yes };
}

/** The upstreams a repin-failed reason (repinFailedText) names. */
function askedUpstreams(reason: string): string[] {
  if (!reason.startsWith(`${REPIN_ASK} `)) return [];
  const end = reason.indexOf(" for its car:");
  if (end < 0) return [];
  return reason.slice(REPIN_ASK.length + 1, end).split(", ").map((p) => p.replace(/ to [0-9a-f?]+$/, "")).filter(Boolean);
}

/** Whether open repin-failed questions of `repo` already name every upstream of `plan`. */
export async function repinAsked(db: Db, repo: string, plan: RepinPlan): Promise<boolean> {
  const named = new Set((await openQuestionsIn(db, repo, "cannot")).flatMap((q) => (q.cause.kind === "cannot" && q.cause.rule === "repin-failed" ? askedUpstreams(q.cause.detail ?? "") : [])));
  return plan.targets.every((t) => named.has(t.upstream));
}

/**
 * The failed tries that count against a repin of `plan`, newest first: those that moved no upstream `plan` does not move (a failure
 * of several together says nothing about one of them alone), without the tries not made, and without those whose every upstream has
 * since had a done repin or a yes.
 */
function countedAgainst(ended: Ended, plan: RepinPlan): CarRepin[] {
  const slugs = new Set(plan.targets.map((t) => t.slug));
  const worked = new Set<string>();
  const out: CarRepin[] = [];
  for (const r of ended.rows) {
    const moved = r.plan.targets;
    if (r.state === "done") for (const t of moved) worked.add(t.slug);
    else if (!r.reason?.startsWith(NOT_TRIED) && moved.every((t) => slugs.has(t.slug))
      && !moved.every((t) => worked.has(t.slug)) && !moved.every((t) => (ended.yes.get(t.upstream) ?? "") >= r.updatedAt)) out.push(r);
  }
  return out;
}

/** Those of `failures` whose reasonKey is `key` (default: that of the newest that has one). */
function sameError(failures: readonly CarRepin[], key = failures.map((r) => reasonKey(r.reason)).find((k) => k !== null) ?? null): CarRepin[] {
  return key === null ? [] : failures.filter((r) => reasonKey(r.reason) === key);
}

/** The `failed` progress (RepinProgress) of a repin of `plan` that failed with `why`, already recorded. */
async function failedOf(env: RepinEnv, plan: RepinPlan, why: string): Promise<Extract<RepinProgress, { kind: "failed" }>> {
  const counted = countedAgainst(await endedRepins(env), plan);
  const same = sameError(counted, reasonKey(why));
  // A reason that differs on every run, or says nothing about the lock command, still asks when its target fails again.
  const atTarget = counted.filter((r) => r.plan.targets.some((x) => plan.targets.some((t) => t.slug === x.slug && t.commit === x.commit)));
  const many = plan.targets.filter((t) => new Set(same.flatMap((r) => r.plan.targets.filter((x) => x.slug === t.slug).map((x) => x.commit))).size >= 2);
  // A try that was not made is about the upstreams that keep failing only, so the question, and its yes, name no other.
  const failing = why.startsWith(NOT_TRIED) ? plan.targets.filter((t) => same.some((r) => r.plan.targets.some((x) => x.slug === t.slug))) : [];
  return {
    kind: "failed",
    why: many.length ? `the lockfile rebuild of ${[...new Set(many.map((t) => t.upstream))].join(", ")} ${REPIN_MANY_TARGETS}: ${why}` : why,
    plan: failing.length ? { ...plan, targets: failing } : plan,
    failures: Math.max(same.length, atTarget.length),
  };
}

/** `s` in at most `n` characters, losing its middle at word boundaries: its start and its end stay. */
function clip(s: string, n: number): string {
  if (s.length <= n) return s;
  const first = Math.floor(n / 3);
  return `${s.slice(0, first).replace(/\s*\S*$/, "")} … ${s.slice(first + 3 - n).replace(/^\S*\s*/, "")}`;
}

/**
 * The text of a repin failure for the PRs that leave the car, and of the question its repeat asks: about 400 characters. Only log
 * text is cut, so the upstreams (askedUpstreams reads them back) and what failed stay whole.
 */
export function repinFailedText(plan: RepinPlan, why: string): string {
  const head = `${REPIN_ASK} ${plan.targets.map((t) => `${t.upstream} to ${short(t.commit)}`).join(", ")} for its car: `;
  const at = why.indexOf(LOG_TAIL);
  if (at < 0) return head + why;
  const kept = `${head}${why.slice(0, at)}${LOG_TAIL} `;
  return kept + clip(why.slice(at + LOG_TAIL.length).trim(), Math.max(400 - kept.length, 120));
}

/**
 * Why a lockfile rebuild task that ran its steps failed: the first failing step with its own exit status (or timeout), and the last
 * lines of its log from the last `error` line on, scrubbed. A long one keeps the error's first words and the end of the log, cut by
 * words so that a commit or version of another length leaves the same words (reasonKey). Null when no step result failed (outcomeOf
 * says why).
 */
export function lockFailure(results: readonly TaskResult[], tail: string): string | null {
  const bad = results.find((r) => r.exitCode !== 0 || r.timedOut);
  if (!bad) return null;
  const what = `step ${bad.step} ${bad.timedOut ? "timed out" : bad.exitCode === null ? "could not be run" : `exited ${bad.exitCode}`}`;
  const lines = tail.split("\n").map((l) => l.trim()).filter(Boolean);
  const from = lines.findLastIndex((l) => /^error\b/i.test(l));
  const words = scrub(lines.slice(from >= 0 ? from : -3).join(" ")).split(/\s+/).filter(Boolean).map((w) => w.slice(0, 120));
  const said = (words.length > 36 ? [...words.slice(0, 12), "…", ...words.slice(-24)] : words).join(" ");
  return said ? `${what}${LOG_TAIL} ${said}` : what;
}

// ---- pin-only conflicts --------------------------------------------------------------------

/**
 * The tree of merging `head` onto `onto` with the car's side of every conflict, when each conflicted file is a manifest or lockfile
 * of a reader with a repin and its conflicts are gone once pins (and the lockfile's git sources) are blanked; null otherwise. Only
 * the pins the repin moves are blanked (Ecosystem.blankManifest), and planRepin reads them in every manifest a member changes, so a
 * pin that takes the car's side here is either moved by the car's repin or makes its PR uncovered (the conflict path). The
 * PR's other changes in those files are kept: the car side wins only inside conflicting hunks, and the result must blank to the
 * blanked three-way merge.
 */
export async function pinOnlyMerge(git: BatchGit, onto: string, head: string): Promise<string | null> {
  const m = await git.mergeTreeOf(onto, head);
  if (m.clean || !m.conflicted.length) return null;
  const kinds = new Map<string, { eco: Ecosystem; lock: boolean }>();
  for (const path of new Set(m.conflicted)) {
    const reader = movers().find((r) => r.repin!.lock === path || r.repin!.manifest(path));
    if (!reader) return null;
    kinds.set(path, { eco: ECOSYSTEMS[reader.ecosystem]!, lock: reader.repin!.lock === path });
  }
  const bases = (await git.git(["merge-base", "--all", onto, head])).stdout.trim().split("\n").filter(Boolean);
  if (bases.length !== 1) return null;
  const dir = mkdtempSync(join(git.dir, "repin-merge-"));
  try {
    const files: { path: string; mode: string; content: string }[] = [];
    for (const [path, k] of kinds) {
      const [o, a, b] = await Promise.all([git.file(bases[0]!, path), git.file(onto, path), git.file(head, path)]);
      if (!o.ok || !a.ok || !b.ok) return null;
      const blank = (t: string): string => (k.lock ? k.eco.blankLock(t) : k.eco.blankManifest(t));
      const plain = await mergeFile(git, dir, blank(o.content), blank(a.content), blank(b.content), false);
      if (plain === null) return null;
      // A manifest is the clean merge with each blanked pin filled from the car's side (else the PR's, else the base's). The
      // lockfile takes the car's side of each conflicting hunk: the repin's lock command rebuilds it from the manifests.
      const content = k.lock ? await mergeFile(git, dir, o.content, a.content, b.content, true) : fillPins(plain, [a.content, b.content, o.content], k.eco.blankManifest);
      if (content === null || (!k.lock && blank(content) !== plain)) return null;
      files.push({ path, mode: a.mode, content });
    }
    return await git.withFiles(m.tree, files, join(dir, "index"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * `merged` (blanked) with every blanked line filled from the first of `sides` that has the same blanked line, each used once. Each
 * side is blanked whole, since whether a line is a pin depends on the table it is in; blanking keeps the lines, so the blanked
 * text's lines pair with the side's by index.
 */
function fillPins(merged: string, sides: readonly string[], blank: (text: string) => string): string {
  const pools = sides.map((text) => {
    const pool = new Map<string, string[]>();
    const lines = text.split("\n");
    const keys = blank(text).split("\n");
    if (keys.length !== lines.length) throw new Error("blanking a manifest changed its lines");
    for (const [i, line] of lines.entries()) {
      const key = keys[i]!;
      if (key !== line) (pool.get(key) ?? pool.set(key, []).get(key)!).push(line);
    }
    return pool;
  });
  return merged.split("\n").map((line) => {
    for (const pool of pools) { const real = pool.get(line)?.shift(); if (real !== undefined) return real; }
    return line;
  }).join("\n");
}

/** `git merge-file` of three texts: the merge, or null when it conflicts (`ours`: the car side wins every conflict). */
async function mergeFile(git: Git, dir: string, base: string, a: string, b: string, ours: boolean): Promise<string | null> {
  const [pa, po, pb] = ["a", "o", "b"].map((n) => join(dir, n));
  writeFileSync(pa!, a);
  writeFileSync(po!, base);
  writeFileSync(pb!, b);
  const r = await git.git(["merge-file", "-p", ...(ours ? ["--ours"] : []), pa!, po!, pb!]);
  if (r.code < 0 || r.code > 127) throw new Error(`git merge-file failed: ${r.stderr.trim()}`);
  return r.code === 0 ? r.stdout : null;
}

// ---- the real seams --------------------------------------------------------------------------

/** The train's repin seams on the server: tracked repos, upstream caches beside the repo's, build tasks and their artifacts. */
export async function defaultRepinEnv(ctx: PassCtx, root: string, who: { name: string; email: string }): Promise<RepinEnv> {
  const tracked = new Map<string, string>();
  for (const name of (await loadTrackedRepos(ctx.db)).keys()) {
    try { tracked.set(slugOf(name).toLowerCase(), name); } catch { /* an owner not known yet: not an upstream the train can move */ }
  }
  const read = new Map<string, Promise<{ git: Git; head: string } | null>>();
  const upstreams: Upstreams = {
    tracked,
    history: (name) => {
      const had = read.get(name);
      if (had) return had;
      const p = (async () => {
        const git = new Git(ctx.deps.exec, ctx.deps.root, name);
        try {
          return { git, head: await git.fetchBase(ownerOf(name), name, await branchOf(ctx.db, name), "refs/train/upstream") };
        } catch (e) {
          ctx.log(`  the default branch of ${name} could not be fetched for a repin: ${oneLine(String((e as Error).message ?? e), 160)}`);
          return null;
        }
      })();
      read.set(name, p);
      return p;
    },
  };
  const db = ctx.db;
  const jobs: LockJobs = {
    queue: async (i) => await createTask(db, { step: REPIN_STEP, repo: i.repo, headSha: i.root, baseSha: i.root, requires: { os: "linux", toolchains: [i.toolchain] }, plan: i.steps, patch: i.patch }),
    async read(taskId, locks) {
      const task = await getTask(db, taskId);
      if (!task) return { state: "failed", why: "the build task is gone" };
      if (!TERMINAL.includes(task.state)) return { state: "running", queuedAt: task.queuedAt };
      const out = outcomeOf(task);
      // A step that ran and failed is named with its own exit status (outcomeOf words the networked step as a download failure).
      if (out.kind !== "pass" && (task.state === "failed" || task.state === "lost")) {
        const bad = task.results.find((r) => r.exitCode !== 0 || r.timedOut);
        const tail = bad ? await failureTail(db, taskId, bad.step).catch((e: unknown) => {
          ctx.log(`  the log of build task #${taskId} could not be read, so its repin's reason has none of it: ${oneLine(String((e as Error).message ?? e), 160)}`);
          return "";
        }) : "";
        const why = lockFailure(task.results, tail);
        if (why) return { state: "failed", why };
      }
      if (out.kind === "fail") return { state: "failed", why: `step ${out.step} ${out.timedOut ? "timed out" : `exited ${out.exitCode ?? "without a code"}`}` };
      if (out.kind === "error") return { state: "failed", why: out.reason };
      const files = await loadArtifactFiles(db, locks.map((l) => ({ taskId, name: artifactOf(l) })));
      const got = new Map<string, string>();
      for (const l of locks) {
        const file = files.get(`${taskId}/${artifactOf(l)}`);
        const path = file ? absolute(file) : null;
        if (!path) return { state: "failed", why: `the build task returned no ${artifactOf(l)}` };
        got.set(l, readFileSync(path, "utf8"));
      }
      return { state: "passed", locks: got };
    },
    cancel: async (taskId) => { await cancelTasks(db, { ids: [taskId] }, "batch"); },
  };
  const tc = await repoToolchain(ctx.db, ctx.repo);
  return { db, repo: ctx.repo, git: ctx.git, now: ctx.now, dryRun: ctx.dryRun, root, upstreams, jobs, toolchain: tc.toolchain, who };
}

/** The repin seams of a pass, made once per pass and root when a car needs them. */
const repinEnvs = new WeakMap<PassCtx, Map<string, Promise<RepinEnv>>>();
export async function repinEnvFor(ctx: PassCtx, root: string, who?: { name: string; email: string }): Promise<RepinEnv> {
  const byRoot = repinEnvs.get(ctx) ?? repinEnvs.set(ctx, new Map()).get(ctx)!;
  const had = byRoot.get(root);
  if (had) return had;
  const made = (async () => defaultRepinEnv(ctx, root, who ?? await pipelineActor(ctx.db, ctx.repo, ctx.deps.exec, ctx.deps.bot)))();
  byRoot.set(root, made);
  return made;
}
