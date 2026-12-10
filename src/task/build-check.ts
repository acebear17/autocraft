// The gate's build-pod steps (design 3.2 steps 3 and 4): the licences of new dependencies (cargo metadata) and the lint (rustfmt
// and clippy on the changed files and crates) each run as a build task on a fresh build pod, never in the session's pod. The
// gate waits for the task's end as an event (src/data/build/ended.ts) and also reads the task again every PARK_LOOK_MS, which
// keeps the job process alive and sees an end another process wrote on SQLite (no NOTIFY there); then it reads the result.
// In a repo with no CI (design Q5) AutoCraft's build and test is the check: the gate runs it on every push, and a PR head no
// gated push made gets its own build task (`queueBuildCheck`, sent as a `build-check` effect), whose end the facts read.
import type { Db } from "../db/index.ts";
import { NO_ROOM, type CannotBlock, type GateInput, type GateProblem, type InfraLayer, type LicenceFailure } from "./contract.ts";
import type { TreeReader } from "./protected.ts";
import { BuildError } from "../build/envs.ts";
import { createTask, createTaskOnce, MAX_PATCH_BYTES, sourceRefusalOf, warmKeyOf, type SourceRefusal } from "../build/tasks.ts";
import { SOURCE_SUMMARY_MAX } from "../worker/tarball.ts";
import { parsePackagesMissing, type PackagesMissing } from "../build/pods.ts";
import { BUILD_CHECK_STEP, cancelTasks, markTaskRead, type NewTask, loadLogTails, loadOpenTasks, loadStepTasks, loadTasks, TERMINAL, type TaskRecord } from "../data/build/index.ts";
import { onTaskEnded } from "../data/build/index.ts";
import { tasksOf } from "../data/task/index.ts";
import { PARK_LEASED_RECHECK_MS, PARK_LOOK_MS, parkBackoffMs, parkPoint, parkWith, wakeKey } from "../runner/park.ts";
import { scoped } from "../runner/job-scope.ts";
import { currentStage } from "./journal.ts";
import { loadLatestMainHeads } from "../data/mirror/index.ts";
import { InfraError } from "../effects/infra.ts";
import { slugOf } from "../owners.ts";
import { gh } from "./review/diff.ts";
import { artifactText, capText, changedRsFiles, FETCH_STEP, lintPlan, lintTimeoutOf, LOCKED_REFUSAL, readLint, STEP_TAIL_BYTES } from "./lint/index.ts";
import { buildManifestOf, buildTestPlanOf, DEFAULT_TOOLCHAIN, isNodeToolchain, isRustToolchain, repoToolchain, type ToolchainChoice } from "../build/toolchain-choice.ts";
import {
  licenceKey, LOCK_SOURCE_EXIT, NODE_LICENCES_ARTIFACT, NODE_LICENCES_ERR_ARTIFACT, NODE_LINT_SCRIPTS, nodeLicencePlan, nodeLintCode, nodeLintLog, nodeLintPlan, nodePlan,
  SOURCE_REFUSED, type NpmLicenceTarget,
} from "../worker/node.ts";
import { itemId, type ItemKey } from "../item/contract.ts";

/**
 * A gate build task that ran no step because the build layer refused its source for good (sourceRefusalOf): the commit the change
 * is applied on cannot be built in AutoCraft, and another try gets the same answer. It stays its layer's failure for the gate;
 * only a caller that knows the commit is not the work's own (a merge train car's conflict, built on the car's base) reads more.
 */
export class SourceRefusedError extends InfraError {
  readonly source: SourceRefusal;
  constructor(layer: InfraLayer, message: string, source: SourceRefusal) {
    super(layer, message);
    this.name = "SourceRefusedError";
    this.source = source;
  }
}

/**
 * A gate build task that ran no step because its toolchain image lacks packages the repo's CI gate installs (parsePackagesMissing):
 * build pods cannot install packages, so every try fails the same way until the toolchain's image changes. The run ends on the
 * `packages-missing` hold (src/task/session.ts), not on the layer's retry series.
 */
export class PackagesMissingError extends InfraError {
  readonly packages: PackagesMissing;
  constructor(layer: InfraLayer, message: string, packages: PackagesMissing) {
    super(layer, message);
    this.name = "PackagesMissingError";
    this.packages = packages;
  }
}

/**
 * A gate build task's failure on `layer`: PackagesMissingError when its toolchain image lacks packages, SourceRefusedError when its
 * source was refused for good, else InfraError.
 */
const notRun = (layer: InfraLayer, reason: string, source: SourceRefusal | null | undefined, packages?: PackagesMissing | null): InfraError =>
  packages ? new PackagesMissingError(layer, reason, packages) : source ? new SourceRefusedError(layer, reason, source) : new InfraError(layer, reason);

/** The build step names of the gate's tasks. */
export const LINT_STEP = "gate-lint";
export const LICENCES_STEP = "gate-licences";
export { BUILD_CHECK_STEP };
const METADATA_ARTIFACT = "metadata.json";
const METADATA_ERR_ARTIFACT = "metadata-err.txt";
// Without --locked: the session may have added a dependency, which Cargo resolves and fetches through the crate mirror here.
const METADATA_SCRIPT = `cargo metadata --format-version 1 > /out/${METADATA_ARTIFACT} 2> /out/${METADATA_ERR_ARTIFACT}`;

/**
 * This execution of the job's run (a process, or a worker's turn at the job; a resumed job is a new one): when it first asked for
 * a gate build task, and the tasks whose end its waits returned, whose results it has read. The read is also kept on the task
 * (build_tasks.read_by) when a task run's stage read it (src/task/journal.ts), so a later execution knows it too.
 */
const execution = scoped(() => ({ began: new Date().toISOString(), read: new Set<number>() }));

/**
 * Resolves once build task `id` is in a terminal state or gone: each end signal (or any-task wake) reads it again, and so does
 * the wait on its own every PARK_LOOK_MS whether or not it can park, with a timer that keeps the process alive. In a task run
 * whose job parks (src/runner/park.ts) the wait parks on the task's end: at once while the task is queued (the build queue waits
 * for tens of minutes), after PARK_AFTER_MS once it runs, with a `wake_at` backstop that grows with the job's parks. A park from
 * a wait beside it (the gate's lint and build-test) waits for this task's end too. The end wakes the job, and its resumed run
 * asks for the same task (queue, createTaskOnce) and reads the result here. Inside a task run's stage the task is then marked
 * read by that stage; outside one only this execution knows it read it.
 */
export async function awaitBuildTask(db: Db, id: number): Promise<void> {
  const stage = currentStage();
  const key = wakeKey.build(id);
  const park = parkPoint([key]);
  const beside = parkWith([key]);
  // Read here, in the run: the end signals call back outside it.
  const backstop = park ? parkBackoffMs(PARK_LEASED_RECHECK_MS) : 0;
  await new Promise<void>((resolve, reject) => {
    let busy = false, again = false, done = false, queued = false;
    const finish = (e?: unknown): void => {
      if (done) return;
      done = true;
      off();
      beside();
      clearInterval(timer);
      if (e !== undefined) reject(e);
      else {
        execution().read.add(id);
        resolve();
      }
    };
    // Throws ParkedError when the wait parks now.
    const look = async (): Promise<void> => { await park?.(Date.now() + backstop, { long: queued }); };
    const check = (): void => {
      if (done) return;
      if (busy) { again = true; return; }
      busy = true;
      void (async () => {
        const t = (await loadTasks(db, [id])).get(id);
        // A run that parked from another of its waits goes no further, though this task ended.
        if (!t || TERMINAL.includes(t.state)) return finish(park?.parked() ?? undefined);
        queued = t.state === "queued";
        await look();
      })().then(() => {
        busy = false;
        if (again) { again = false; check(); }
      }, (e: unknown) => { busy = false; finish(e); });
    };
    // Subscribed before the first read, so an end between the two is not missed.
    const off = onTaskEnded(db, (ended) => { if (ended === null || ended === id) check(); });
    // Reads the task again on its own, parkable or not: an end another process wrote reaches no end signal on SQLite (no
    // NOTIFY, and the runner's wakeWaiters only reaches its own process), and the referenced timer keeps the job process alive
    // while the wait is pending, where an empty event loop would exit it (code 13). A parkable wait also parks here once it ran
    // long enough, or at once when its job stops or parked.
    const timer = setInterval(() => { if (!busy && !done) check(); }, PARK_LOOK_MS);
    check();
  });
  if (stage !== null) await markTaskRead(db, id, stage);
}

/**
 * The commit a build task checks out before it applies the change: the task's base, or for a merge (update, conflict, a ci-fix
 * seeded at a merge) its default-branch parent. That parent is on GitHub, where the pod fetches from, and the patch from it is
 * the PR's own change plus the session's, not every default-branch change since the PR branched.
 */
const podBaseOf = (input: GateInput): string => input.parents?.[0] ?? input.base;

/** The change as one patch on the pod's base (podBaseOf), as AutoCraft's clone has it: what the build task applies before its steps. */
async function patchOf(tree: TreeReader, input: GateInput): Promise<string> {
  const r = await tree.git(["diff", "--no-renames", "--binary", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", podBaseOf(input), input.commit]);
  if (r.code !== 0) throw new Error(`the change ${input.commit.slice(0, 8)} could not be read from AutoCraft's clone`);
  return r.stdout;
}

/**
 * A change whose patch on the pod's base is over the build layer's limit (MAX_PATCH_BYTES): a problem of the work, which the
 * session can make smaller, not AutoCraft's own fault. `detail` is written for the session.
 */
class ChangeTooLarge extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super(detail);
    this.name = "ChangeTooLarge";
    this.detail = detail;
  }
}

/** A size in exact bytes, with MiB in brackets, so a change just over the limit does not read as the limit's own size. */
const sizeOf = (bytes: number): string => `${bytes.toLocaleString("en-US")} bytes (${(bytes / (1024 * 1024)).toFixed(1)} MiB)`;

function tooLargeDetail(input: GateInput, bytes: number): string {
  const merge = input.parents?.[0] ? " (for a merge, the pull request's own change against its default-branch parent counts too)" : "";
  return `The change is ${sizeOf(bytes)} as one patch on ${podBaseOf(input).slice(0, 8)}${merge}, and a build task takes at most ${sizeOf(MAX_PATCH_BYTES)}, so AutoCraft could not lint, build or check it. Make the change smaller: leave out generated, vendored or build-output files and large data files.`;
}

/**
 * A gate build task of input `t` (createTaskOnce): the job's own ended task only when this execution of its run had not asked
 * before it ended and no one but the stage it runs in read it, so a resumed run reads the result it waited for, while a run that
 * read a result and asks again for the same input (a flaky failure, a later gate pass) gets a new task, also after a restart.
 */
export async function gateTaskOnce(db: Db, t: NewTask, passed: (id: number) => Promise<boolean>): Promise<number> {
  const e = execution();
  return (await createTaskOnce(db, t, passed, { endedBefore: e.began, read: e.read, stage: currentStage() })).id;
}

/**
 * Queues a gate build task on the change's tree (with `base`, on the pod's base alone), in the repo's CI environment as the default branch's latest head defines it
 * (the pod reads the CI gate at `baseSha`, never at the PR's own commits). A task of the same input that is open, or that finished
 * and `passed` (the step's own read) reads as a clear pass, is used instead (createTaskOnce): a run that starts again after a
 * restart waits for the task it queued before rather than queueing behind the whole build queue again. So is the job's own task
 * that ended before this execution first asked and that it has not read: the task a resumed run parked or was stopped on. A full
 * build queue is the lint layer's failure, which passes.
 * A patch over the build layer's limit throws ChangeTooLarge before any task is queued: the callers turn it into a problem of the change.
 */
async function queue(db: Db, input: GateInput, step: string, plan: BuildPlan, tree: TreeReader, toolchain: string, passed: (id: number) => Promise<boolean>, o: { base?: boolean } = {}): Promise<number> {
  const main = (await loadLatestMainHeads(db, [input.repo])).get(input.repo)?.head_sha ?? await remoteHead(tree, input.repo);
  // `base`: the pod's base as it is, without the change (what the change is compared with).
  const patch = o.base ? "" : await patchOf(tree, input);
  const bytes = Buffer.byteLength(patch);
  if (bytes > MAX_PATCH_BYTES) throw new ChangeTooLarge(tooLargeDetail(input, bytes));
  try {
    return await gateTaskOnce(db, {
      step, repo: input.repo, number: input.task.item.number, headSha: podBaseOf(input), baseSha: main, requires: { os: "linux", toolchains: [toolchain] },
      warm: { key: warmKeyOf(input.repo), role: "use" }, plan, ...(patch && { patch }),
    }, passed);
  } catch (e) {
    if (e instanceof BuildError && e.status === 429) throw new InfraError("lint", `${NO_ROOM} ${e.message}`, { cause: e });
    throw e;
  }
}

type BuildPlan = NonNullable<ReturnType<typeof lintPlan>>;

/** A too-large change (ChangeTooLarge) as the lint step's problem; any other error is thrown again. */
const tooLargeProblem = (e: unknown): GateProblem[] => {
  if (e instanceof ChangeTooLarge) return [{ step: "lint", code: "too-large", detail: e.detail }];
  throw e;
};

/** A too-large change (ChangeTooLarge) as a licence lookup's `failed`, marked `tooLarge`; any other error is thrown again. */
const tooLargeFailed = (e: unknown): LicenceFailure => {
  if (e instanceof ChangeTooLarge) return { failed: e.detail, tooLarge: true };
  throw e;
};

/** An artifact's JSON object, or null when it is missing or not one: a licence task that finished is reused only when its list reads. */
function parsed(text: string | null): object | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

/** The Rust lint and licence steps run in the repo's toolchain when it is a Rust one, else in the default Rust toolchain. */
const rustToolchainOf = (c: ToolchainChoice): string => (isRustToolchain(c.toolchain) ? c.toolchain : DEFAULT_TOOLCHAIN);

/**
 * Whether `commit` in AutoCraft's clone has the build AutoCraft runs in `toolchain` (buildTestPlanOf): a tree without its manifest
 * at the root has no build and test of AutoCraft's, so in a repo with no CI it has no check at all.
 */
export async function hasKnownBuild(tree: TreeReader, commit: string, toolchain: string): Promise<boolean> {
  return (await tree.git(["cat-file", "-e", `${commit}:${buildManifestOf(toolchain)}`])).code === 0;
}

/** Whether a commit has `manifest` (buildManifestOf) at its root, from GitHub; null when GitHub could not be read now. */
export type KnownBuildRead = (repo: string, head: string, manifest: string) => Promise<boolean | null>;

export const readKnownBuild: KnownBuildRead = async (repo, head, manifest) => {
  const r = await gh(["api", `repos/${slugOf(repo)}/contents/${manifest}?ref=${head}`, "--jq", ".type"]);
  if (r.code === 0) return r.out.trim() === "file";
  return /\b404\b|Not Found/i.test(r.err) ? false : null;
};

/**
 * Queues AutoCraft's build and test of a PR head in a repo with no CI, in the CI environment the default branch's latest head
 * defines; a task already queued or running at the head is reused. A full build queue, or a default branch the mirror has not
 * read, fails as a layer's failure, which the outbox sends again.
 */
export async function queueBuildCheck(db: Db, item: ItemKey, head: string): Promise<number> {
  const open = (await loadOpenTasks(db, [item])).get(itemId(item))?.find((t) => t.step === BUILD_CHECK_STEP && t.headSha === head);
  if (open) return open.id;
  const main = (await loadLatestMainHeads(db, [item.repo])).get(item.repo)?.head_sha;
  if (!main) throw new InfraError("github", `the default branch head of ${item.repo} is not read yet`);
  const tc = await repoToolchain(db, item.repo);
  try {
    return await createTask(db, {
      step: BUILD_CHECK_STEP, repo: item.repo, number: item.number, headSha: head, baseSha: main, requires: { os: "linux", toolchains: [tc.toolchain] },
      warm: { key: warmKeyOf(item.repo), role: "use" }, plan: buildTestPlanOf(tc),
    });
  } catch (e) {
    if (e instanceof BuildError && e.status === 429) throw new InfraError("pod", `${NO_ROOM} ${e.message}`, { cause: e });
    throw e;
  }
}

/**
 * How a build-and-test task ended. `lost`: it could not run its steps (no step ran, a step ran out of memory, a dependency fetch
 * the tree did not break), the layer's failure; `failed`: a build or test step failed or timed out, cargo or pnpm refused a stale
 * lock file, or the fetch's source check refused a package source (sourceRefused), with the step's log tail when `tail` is asked
 * for, and always for the fetch step.
 */
export type BuildTestRead = { kind: "pending" } | { kind: "lost"; layer: InfraLayer; reason: string; source?: SourceRefusal; packages?: PackagesMissing } | { kind: "passed" } | { kind: "failed"; step: string; tail: string | null };

export async function readBuildTest(db: Db, t: TaskRecord, o: { tail?: boolean } = {}): Promise<BuildTestRead> {
  if (!TERMINAL.includes(t.state)) return { kind: "pending" };
  if (t.state === "done") return { kind: "passed" };
  if (t.results.length === 0) {
    const source = sourceRefusalOf(t);
    // The toolchain image lacks packages the CI gate installs (`packages`): the pod check failed before any step.
    const packages = parsePackagesMissing(t.summary);
    // A refused source keeps its whole summary, which ends with the setting that raises the limit; so do missing packages.
    return { kind: "lost", layer: "pod", reason: `build task ${t.id} ${t.state} before any step ran${t.summary ? `: ${t.summary.slice(0, source || packages ? SOURCE_SUMMARY_MAX : 200)}` : ""}`, ...(source && { source }), ...(packages && { packages }) };
  }
  const oom = t.results.find((r) => r.oomKilled);
  if (oom) return { kind: "lost", layer: "pod", reason: `build task ${t.id}: the ${oom.step} step ran out of memory` };
  const bad = t.results.find((r) => r.exitCode !== 0 || r.timedOut);
  if (!bad) return { kind: "lost", layer: "pod", reason: `build task ${t.id} ${t.state} outside its steps${t.summary ? `: ${t.summary.slice(0, 200)}` : ""}` };
  const fetch = bad.step === FETCH_STEP;
  const tail = fetch || o.tail ? await stepTail(db, t.id, bad.step) : null;
  if (fetch && !LOCKED_REFUSAL.test(tail ?? "") && !sourceRefused(bad.exitCode, tail ?? "")) {
    const last = (tail ?? "").split("\n").filter((l) => l.trim()).slice(-3).join(" / ").slice(0, 300);
    return { kind: "lost", layer: "network", reason: `build task ${t.id}: the dependency fetch failed${last ? `: ${last}` : ""}` };
  }
  return { kind: "failed", step: bad.step, tail: o.tail || fetch ? tail : null };
}

/**
 * Whether a fetch step ended because its source check (SOURCE_CHECK_JS) refused a package source or setting: it exits
 * LOCK_SOURCE_EXIT with its SOURCE_REFUSED lines last, so they are in the step's tail. The exit code alone could be cargo's.
 */
export const sourceRefused = (exitCode: number | null, tail: string): boolean => exitCode === LOCK_SOURCE_EXIT && tail.includes(`${SOURCE_REFUSED}\t`);

/** A source or setting the fetch's source check refused: the file (from the repository root), the value and why. */
export type RefusedSource = { file: string; value: string; why: string };

/** The refusals a fetch's log names (SOURCE_REFUSED lines). */
export function refusedSources(log: string): RefusedSource[] {
  return log.split("\n").filter((l) => l.startsWith(`${SOURCE_REFUSED}\t`)).map((l) => {
    const [, file = "", value = "", why = ""] = l.split("\t");
    return { file, value, why };
  });
}

/** A gate step found what only a person can change: the gate ends the try with this `cannot` instead of a problem the session could fix. */
export class GateCannot extends Error {
  readonly cannot: CannotBlock;
  constructor(cannot: CannotBlock) {
    super(cannot.detail);
    this.cannot = cannot;
  }
}

/**
 * A fetch the source check refused, judged against the pod's base: a source or setting the base does not have (by its file's
 * text there; a file the check could not read, by the file being the same) is the change's, a problem that names each of them
 * and goes back to the session. When the base has every one, the repository cannot be built in AutoCraft that way at all,
 * which no session can fix: GateCannot with rule `package-sources`, naming them.
 */
export async function judgeSourceRefusal(tree: TreeReader, input: GateInput, log: string, step: "lint" | "dependencies"): Promise<GateProblem[]> {
  const refused = refusedSources(log);
  const at = async (sha: string, path: string): Promise<string | null> => {
    const r = await tree.file(sha, path);
    return r.ok ? r.content : null;
  };
  const line = (r: RefusedSource): string => `${r.file}: ${r.value ? `${r.value}: ` : ""}${r.why}`;
  const base = podBaseOf(input);
  const fresh: RefusedSource[] = [];
  for (const r of refused) {
    const was = await at(base, r.file);
    if (was === null || !(r.value ? was.includes(r.value) : was === await at(input.commit, r.file))) fresh.push(r);
  }
  const allowed = "AutoCraft fetches packages only from the default registry (https://registry.npmjs.org/), https://registry.yarnpkg.com/, GitHub and paths inside the repository, and with no pnpm-workspace.yaml setting for registries, proxies, TLS, another lockfile, config dependencies or a pnpmfile";
  if (!refused.length) return [{ step, code: "package-source", detail: `The package fetch was refused before it ran. ${allowed}:\n${log.trim().split("\n").slice(-10).join("\n") || "(no output)"}`.slice(0, 6000) }];
  if (fresh.length) return [{ step, code: "package-source", path: fresh[0]!.file, detail: `The change names package sources or settings AutoCraft does not fetch with. ${allowed}:\n${fresh.map(line).join("\n")}`.slice(0, 6000) }];
  throw new GateCannot({ rule: "package-sources", detail: `the default branch already names package sources or settings AutoCraft does not fetch with, so AutoCraft cannot install this repository's packages (${refused.map(line).join("; ")})`.slice(0, 1000) });
}

async function stepTail(db: Db, id: number, step: string): Promise<string> {
  return ((await loadLogTails(db, [{ id, step }], { maxBytes: STEP_TAIL_BYTES })).get(id)?.text ?? "").slice(-STEP_TAIL_BYTES).trim();
}

/** The failed step's log of a build-and-test task, for a CI fix in a repo with no CI; empty when it passed or is gone. */
export async function buildTestLog(db: Db, id: number, maxBytes: number): Promise<{ step: string; text: string } | null> {
  const t = (await loadTasks(db, [id])).get(id);
  const bad = t?.results.find((r) => r.exitCode !== 0 || r.timedOut);
  if (!t || !bad) return null;
  const text = ((await loadLogTails(db, [{ id, step: bad.step }], { maxBytes })).get(id)?.text ?? "").slice(-maxBytes);
  return { step: bad.step, text };
}

/**
 * The gate's build and test in a repo with no CI: the change on its base, built and tested on a fresh build pod. A build or test
 * step that fails is a problem that goes back to the session with its log tail; a task that could not run is its layer's failure.
 * A changed tree without the build AutoCraft runs has nothing to build. A change too large for a build task is a `too-large` problem.
 */
export async function buildTestOnPod(db: Db, input: GateInput, tree: TreeReader): Promise<GateProblem[]> {
  return await buildTest(db, input, tree).catch(tooLargeProblem);
}

async function buildTest(db: Db, input: GateInput, tree: TreeReader): Promise<GateProblem[]> {
  const tc = await repoToolchain(db, input.repo);
  if (!(await hasKnownBuild(tree, input.commit, tc.toolchain))) return [];
  // A Node repo's lint scripts are the lint step's (nodeLintOnPod), which compares them with the base.
  const plan = isNodeToolchain(tc.toolchain) ? nodePlan(tc.scripts.filter((s) => !(NODE_LINT_SCRIPTS as readonly string[]).includes(s))) : buildTestPlanOf(tc);
  const id = await queue(db, input, BUILD_CHECK_STEP, plan, tree, tc.toolchain, async (id) => {
    const t = (await loadTasks(db, [id])).get(id);
    return !!t && (await readBuildTest(db, t)).kind === "passed";
  });
  await awaitBuildTask(db, id);
  const t = (await loadTasks(db, [id])).get(id);
  if (!t) throw new InfraError("pod", `build task ${id} is gone`);
  const r = await readBuildTest(db, t, { tail: true });
  if (r.kind === "pending") throw new InfraError("pod", `build task ${id} ended without a result`);
  if (r.kind === "lost") throw notRun(r.layer, r.reason, r.source, r.packages);
  if (r.kind === "passed") return [];
  if (r.step === FETCH_STEP && sourceRefused(t.results.find((x) => x.step === FETCH_STEP)?.exitCode ?? null, r.tail ?? "")) return await judgeSourceRefusal(tree, input, r.tail ?? "", "lint");
  return [{ step: "lint", code: "build-test", detail: `The repo has no CI, so AutoCraft builds and tests every push: the ${r.step} step failed on the changed tree:\n${r.tail || "(no output)"}`.slice(0, 6000) }];
}

/** The default branch head on GitHub, for a repo whose main CI the mirror has not polled yet. */
async function remoteHead(tree: TreeReader, repo: string): Promise<string> {
  const r = await tree.git(["ls-remote", `https://github.com/${slugOf(repo)}.git`, "HEAD"]);
  const sha = r.stdout.split(/\s/)[0] ?? "";
  if (r.code !== 0 || !/^[0-9a-f]{40}$/.test(sha)) throw new InfraError("github", `the default branch head of ${repo} could not be read`);
  return sha;
}

/** The paths a formatter diff (git format) changes. */
const formatPaths = (diff: string): string[] => [...new Set([...diff.matchAll(/^\+\+\+ b\/(\S+)/gm)].map((m) => m[1]!))];

/**
 * Step 4: rustfmt on the changed `.rs` files and clippy on the patched tree, on a fresh build pod. A file rustfmt would change is
 * a `fmt` problem; a clippy diagnostic on a line the session changed, a build the change broke or a step it made fail is a
 * `clippy` problem; each goes back to the session. A change with no `.rs` file passes. Only a task that could not run its steps
 * is the lint layer's failure; a step stopped at its time cap is too the first time, so a busy node gets one backoff, but when an
 * earlier lint task of the item at the same pod base and PR head was stopped for time as well (earlierLintTimeout), another try stops the
 * same way, and the gate ends with GateCannot rule `lint-timeout` for a person. A dependency fetch cargo refused because
 * Cargo.lock at the pod base is missing or does not match its manifests, when the change touches no Cargo file, ends it with GateCannot rule
 * `stale-lock` instead of a network retry. A Node repo
 * runs its check and lint scripts instead (nodeLintOnPod). A change too large for a build task is a `too-large` problem.
 */
export async function lintOnPod(db: Db, input: GateInput, tree: TreeReader): Promise<GateProblem[]> {
  return await lint(db, input, tree).catch(tooLargeProblem);
}

async function lint(db: Db, input: GateInput, tree: TreeReader): Promise<GateProblem[]> {
  const tc = await repoToolchain(db, input.repo);
  if (isNodeToolchain(tc.toolchain)) return await nodeLintOnPod(db, input, tree, tc);
  const own = input.diff.map((f) => f.patch).join("");
  const plan = lintPlan(changedRsFiles(own));
  if (!plan) return [];
  const id = await queue(db, input, LINT_STEP, plan, tree, rustToolchainOf(tc), async (id) => {
    const r = await readLint(db, id, { against: own });
    return r.kind === "result" && !r.formatDiff && !r.findings.length;
  });
  await awaitBuildTask(db, id);
  // Findings count on the session's own lines: for a conflict those of its resolution, not the merge's.
  const r = await readLint(db, id, { against: own });
  if (r.kind === "pending") throw new InfraError("lint", `lint task ${id} ended without a result`);
  if (r.kind === "infra-failed" && r.timedOut) {
    const earlier = await earlierLintTimeout(db, input, id);
    if (earlier !== null) {
      const at = (input.task.headAtStart ?? podBaseOf(input)).slice(0, 8);
      throw new GateCannot({ rule: "lint-timeout", detail: `the ${r.timedOut.step} step of lint task ${id} hit its ${capText(r.timedOut.timeoutSec)} at ${at}, as lint task ${earlier} did before`.slice(0, 1000) });
    }
  }
  // A lock file stale at the pod's base, which the change did not touch, is refused the same way on every try: a person updates it.
  if (r.kind === "infra-failed" && r.staleLock)
    // A merge's pod base is the default-branch head the run fetched: the cause records it, not the default head at the run's end.
    throw new GateCannot({ rule: "stale-lock", detail: `Cargo.lock at ${podBaseOf(input).slice(0, 8)} is missing or does not match its manifests under --locked, and the change does not touch it, so cargo refused the dependency fetch of lint task ${id}: ${r.reason}`.slice(0, 1000), ...(input.parents?.[0] && { defaultHead: input.parents[0] }) });
  if (r.kind === "infra-failed") throw notRun(r.infra === "network" ? "network" : "lint", `lint task ${id}: ${r.reason}`, r.source, r.packages);
  const out: GateProblem[] = [];
  for (const path of r.formatDiff ? formatPaths(r.formatDiff) : [])
    out.push({ step: "lint", code: "fmt", path, detail: `rustfmt changes ${path}: run cargo fmt on it` });
  for (const f of r.findings)
    out.push({ step: "lint", code: "clippy", path: f.file, line: f.line, detail: (f.rendered || f.message).slice(0, 2000) });
  return out;
}

/**
 * The newest gate lint task of the item other than `id`, at the same pod base (podBaseOf) and, when the task knows its start
 * head, queued by a task of the item that started at that head too (a merge's pod base is the default-branch commit, which two
 * heads can share), that was stopped for time (lintTimeoutOf); null when there is none.
 */
async function earlierLintTimeout(db: Db, input: GateInput, id: number): Promise<number | null> {
  const head = input.task.headAtStart;
  const sameHead = head === null ? [] : [input.task, ...(await tasksOf(db, input.task.item)).filter((t) => t.id !== input.task.id && t.headAtStart === head)];
  const atHead = (queuedAt: string): boolean => head === null || sameHead.some((t) => t.createdAt <= queuedAt && (t.endedAt === null || queuedAt <= t.endedAt));
  const tasks = [...(await loadStepTasks(db, LINT_STEP, [input.task.item], LINT_TIMEOUT_LOOK, podBaseOf(input))).values()].flat();
  return tasks.find((t) => t.id !== id && TERMINAL.includes(t.state) && lintTimeoutOf(t) !== null && atHead(t.queuedAt))?.id ?? null;
}

/** How many of the item's gate lint tasks at one pod base earlierLintTimeout looks through, newest first. */
const LINT_TIMEOUT_LOOK = 50;

/**
 * Step 4 in a Node repo: the `check` and `lint` scripts of the default branch's package.json (NODE_LINT_SCRIPTS, those it
 * defines), each run to its end after the fetch and the offline install (nodeLintPlan), on the changed tree and, in a second
 * task queued right after it, on the pod's base. Red main means no new failures: a script that fails on the changed tree is a
 * `lint-script` problem when it passes on the base (or the base could not run it), and when it fails on the base too only for
 * the error lines the base does not have (tsc's `file(line,col): error`, ESLint's `file:line`), counted per file and message
 * so moved lines are not new. A refused fetch is judged by judgeSourceRefusal. A repo with neither script has no lint step;
 * a task that could not run is its layer's failure.
 */
async function nodeLintOnPod(db: Db, input: GateInput, tree: TreeReader, tc: ToolchainChoice): Promise<GateProblem[]> {
  const scripts = tc.scripts.filter((s) => (NODE_LINT_SCRIPTS as readonly string[]).includes(s));
  if (!scripts.length) return [];
  const plan = nodeLintPlan(scripts);
  const passed = async (id: number): Promise<boolean> => {
    const r = await lintRun(db, id, scripts);
    return r.kind === "ran" && [...r.scripts.values()].every((x) => x.code === 0);
  };
  // The changed tree first: a change too large for a build task (ChangeTooLarge) leaves no base task behind.
  const changed = await queue(db, input, LINT_STEP, plan, tree, tc.toolchain, passed);
  const base = await queue(db, input, LINT_STEP, plan, tree, tc.toolchain, passed, { base: true });
  await awaitBuildTask(db, changed);
  const now = await lintRun(db, changed, scripts);
  const failing = now.kind === "ran" ? [...now.scripts].filter(([, r]) => r.code !== 0) : [];
  if (now.kind !== "ran" || !failing.length) await cancelTasks(db, { ids: [base] }, "core").catch(() => []);
  if (now.kind === "lost") throw notRun(now.layer === "network" ? "network" : "lint", now.reason, now.source, now.packages);
  if (now.kind === "failed") {
    if (now.step === FETCH_STEP && sourceRefused(now.exitCode, now.tail)) return await judgeSourceRefusal(tree, input, now.tail, "lint");
    const what = now.step === FETCH_STEP ? "the package fetch (pnpm fetch --frozen-lockfile)" : "the offline install (pnpm install --offline --frozen-lockfile)";
    return [{ step: "lint", code: "lint-script", detail: `${what} failed on the changed tree:\n${now.tail || "(no output)"}`.slice(0, 6000) }];
  }
  if (!failing.length) return [];
  await awaitBuildTask(db, base);
  const was = await lintRun(db, base, scripts);
  if (was.kind === "lost") throw notRun(was.layer === "network" ? "network" : "lint", `the base's ${was.reason}`, was.source, was.packages);
  const out: GateProblem[] = [];
  for (const [s, r] of failing) {
    const b = was.kind === "ran" ? was.scripts.get(s) : undefined;
    if (!b || b.code === 0) {
      const why = b ? "it passes on the base" : "the base could not run it to compare";
      out.push({ step: "lint", code: "lint-script", detail: `pnpm run ${s} failed on the changed tree (${why}):\n${tailOf(r.log) || "(no output)"}`.slice(0, 6000) });
      continue;
    }
    const fresh = newErrors(errorLines(r.log), errorLines(b.log));
    if (fresh.length) out.push({ step: "lint", code: "lint-script", detail: `pnpm run ${s} fails on the base too; these errors are new on the changed tree:\n${fresh.join("\n")}`.slice(0, 6000) });
  }
  return out;
}

const tailOf = (log: string): string => log.slice(-STEP_TAIL_BYTES).trim();

/** A Node lint task's end: each script's exit code and output, or the step that failed before them, or why it did not run. */
type LintRun = { kind: "ran"; scripts: Map<string, { code: number; log: string }> } | { kind: "failed"; step: string; exitCode: number | null; tail: string } | { kind: "lost"; layer: InfraLayer; reason: string; source?: SourceRefusal; packages?: PackagesMissing };

async function lintRun(db: Db, id: number, scripts: string[]): Promise<LintRun> {
  const t = (await loadTasks(db, [id])).get(id);
  if (!t) return { kind: "lost", layer: "lint", reason: `lint task ${id} is gone` };
  const r = await readBuildTest(db, t, { tail: true });
  if (r.kind === "pending") return { kind: "lost", layer: "lint", reason: `lint task ${id} ended without a result` };
  if (r.kind === "lost") return r;
  if (r.kind === "failed") return { kind: "failed", step: r.step, exitCode: t.results.find((x) => x.step === r.step)?.exitCode ?? null, tail: r.tail ?? "" };
  const out = new Map<string, { code: number; log: string }>();
  for (const s of scripts) {
    const code = (await artifactText(db, id, nodeLintCode(s)))?.trim() ?? "";
    if (!/^\d+$/.test(code)) return { kind: "lost", layer: "lint", reason: `lint task ${id} returned no exit code for pnpm run ${s}` };
    out.set(s, { code: Number(code), log: (await artifactText(db, id, nodeLintLog(s))) ?? "" });
  }
  return { kind: "ran", scripts: out };
}

const TSC_ERROR = /([^\s()]+)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const ESLINT_UNIX = /^([^\s:]+):(\d+):(\d+): (.*)$/;
const ESLINT_ROW = /^\s+(\d+):(\d+)\s+error\s+(.*?)(?:\s{2,}(\S+))?\s*$/;
const ESLINT_FILE = /^\S.*\.(?:[cm]?[jt]sx?|vue|svelte|astro|json|md)$/;

/**
 * The error lines of a lint script's output, each with a key that holds its file and message but not its line, so the same
 * error moved by the change matches: tsc's `file(line,col): error TSn: message`, ESLint's unix `file:line:col: message` and its
 * default form (a file line, then `line:col  error  message  rule` rows).
 */
export function errorLines(log: string): { key: string; line: string }[] {
  const out: { key: string; line: string }[] = [];
  let file = "";
  for (const raw of log.split("\n")) {
    const l = raw.replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+$/, "");
    const ts = TSC_ERROR.exec(l);
    if (ts) { out.push({ key: `${ts[1]}\0${ts[4]}\0${ts[5]}`, line: l.trim() }); continue; }
    const unix = ESLINT_UNIX.exec(l);
    if (unix) { out.push({ key: `${unix[1]}\0${unix[4]}`, line: l }); continue; }
    if (ESLINT_FILE.test(l)) { file = l.trim(); continue; }
    const row = ESLINT_ROW.exec(l);
    if (row && file) out.push({ key: `${file}\0${row[3]}\0${row[4] ?? ""}`, line: `${file}:${row[1]}:${row[2]} ${row[3]}${row[4] ? ` ${row[4]}` : ""}` });
  }
  return out;
}

/** The lines of `now` the base's lines do not account for, each base line accounting for one of the same key. */
export function newErrors(now: { key: string; line: string }[], was: { key: string; line: string }[]): string[] {
  const left = new Map<string, number>();
  for (const w of was) left.set(w.key, (left.get(w.key) ?? 0) + 1);
  return now.filter((n) => {
    const k = left.get(n.key) ?? 0;
    if (k > 0) { left.set(n.key, k - 1); return false; }
    return true;
  }).map((n) => n.line);
}

type Package = { name?: unknown; license?: unknown };

/**
 * Step 3's licence lookup: `cargo metadata` on the change, on a fresh build pod, and each named crate's licence (an SPDX
 * expression) as Cargo resolves it; null for a crate it gives none. Of several versions of one crate the first one not on the
 * allowed list counts (`allowed`). `failed` when Cargo could not resolve the dependencies or the change is too large for a build
 * task: a problem of the change.
 */
export async function licencesOnPod(db: Db, input: GateInput, crates: string[], tree: TreeReader, allowed: (spdx: string) => boolean): Promise<Map<string, string | null> | LicenceFailure> {
  return await licences(db, input, crates, tree, allowed).catch(tooLargeFailed);
}

/**
 * A licence task's failure when it ran no step or is gone: the lint layer's, with the task's summary when its toolchain image lacks
 * packages (PackagesMissingError).
 */
function licenceNotRun(id: number, t: TaskRecord | undefined): InfraError {
  const packages = t && !t.results.length ? parsePackagesMissing(t.summary) : null;
  const why = t ? `${t.state} before it ran${packages ? `: ${t.summary!.slice(0, SOURCE_SUMMARY_MAX)}` : ""}` : "is gone";
  return notRun("lint", `licence task ${id} ${why}`, t && sourceRefusalOf(t), packages);
}

async function licences(db: Db, input: GateInput, crates: string[], tree: TreeReader, allowed: (spdx: string) => boolean): Promise<Map<string, string | null> | LicenceFailure> {
  const plan = [{ name: "metadata", cmd: ["sh", "-c", METADATA_SCRIPT], network: "fetch" as const, timeoutSec: 900, artifacts: [METADATA_ARTIFACT, METADATA_ERR_ARTIFACT] }];
  const id = await queue(db, input, LICENCES_STEP, plan, tree, rustToolchainOf(await repoToolchain(db, input.repo)), async (id) => parsed(await artifactText(db, id, METADATA_ARTIFACT)) !== null);
  await awaitBuildTask(db, id);
  const t = (await loadTasks(db, [id])).get(id);
  if (!t || t.results.length === 0 || t.state === "cancelled" || t.state === "lost") throw licenceNotRun(id, t);
  const text = t.state === "done" ? await artifactText(db, id, METADATA_ARTIFACT) : null;
  if (text === null) {
    const err = (await artifactText(db, id, METADATA_ERR_ARTIFACT)) ?? t.summary ?? "";
    return { failed: `cargo could not resolve the dependencies: ${err.trim().split("\n").slice(-3).join(" / ").slice(0, 400) || "no output"}` };
  }
  let packages: Package[];
  try {
    packages = ((JSON.parse(text) as { packages?: Package[] }).packages ?? []);
  } catch {
    throw new InfraError("lint", `licence task ${id} returned output that is not cargo metadata`);
  }
  const out = new Map<string, string | null>();
  for (const crate of crates) {
    const found = packages.filter((p) => p.name === crate).map((p) => (typeof p.license === "string" && p.license.trim() ? p.license.trim() : null));
    out.set(crate, found.find((l) => l === null || !allowed(l)) ?? found[0] ?? null);
  }
  return out;
}

/**
 * Step 3's licence lookup in a Node repo: the change's pnpm-lock.yaml files fetched and installed offline (scripts off) on a
 * fresh build pod, each in its own directory, and each package's licence (an SPDX expression) from its package.json, by name;
 * null for a package that names none. An optional dependency the install left out on linux (one for another platform) is read
 * from pnpm's metadata cache, else skipped with a note in the step's output and left out of the map. Of one name in several
 * importers the first licence not on the allowed list counts (`allowed`). A fetch that failed for the registry or the network
 * is the network layer's failure; a fetch the source check refused is judged by judgeSourceRefusal; `failed` when the
 * lockfile could not be installed, a package is not in node_modules after the install or the change is too large for a build
 * task: a problem of the change.
 */
export async function npmLicencesOnPod(db: Db, input: GateInput, packages: NpmLicenceTarget[], tree: TreeReader, allowed: (spdx: string) => boolean): Promise<Map<string, string | null> | LicenceFailure> {
  return await npmLicences(db, input, packages, tree, allowed).catch(tooLargeFailed);
}

async function npmLicences(db: Db, input: GateInput, packages: NpmLicenceTarget[], tree: TreeReader, allowed: (spdx: string) => boolean): Promise<Map<string, string | null> | LicenceFailure> {
  const tc = await repoToolchain(db, input.repo);
  if (!isNodeToolchain(tc.toolchain)) return { failed: `the change adds npm packages, but ${input.repo} builds in ${tc.toolchain}, so their licences could not be read` };
  const id = await queue(db, input, LICENCES_STEP, nodeLicencePlan(packages), tree, tc.toolchain, async (id) => {
    const v = parsed(await artifactText(db, id, NODE_LICENCES_ARTIFACT)) as { licences?: Record<string, unknown>; skipped?: Record<string, unknown> } | null;
    return !!v && packages.every((p) => Object.hasOwn(v.skipped ?? {}, licenceKey(p)) || Object.hasOwn(v.licences ?? {}, licenceKey(p)));
  });
  await awaitBuildTask(db, id);
  const t = (await loadTasks(db, [id])).get(id);
  if (!t || t.results.length === 0 || t.state === "cancelled" || t.state === "lost") throw licenceNotRun(id, t);
  const fetch = t.results.find((r) => r.step === FETCH_STEP && r.exitCode !== 0);
  if (fetch) {
    const tail = await stepTail(db, id, FETCH_STEP);
    if (sourceRefused(fetch.exitCode, tail)) {
      const problems = await judgeSourceRefusal(tree, input, tail, "dependencies");
      return { failed: problems.map((p) => p.detail).join("\n") };
    }
    if (!LOCKED_REFUSAL.test(tail)) throw new InfraError("network", `licence task ${id}: the package fetch failed: ${tail.split("\n").filter((l) => l.trim()).slice(-3).join(" / ").slice(0, 300) || "no output"}`);
    return { failed: `pnpm could not fetch the dependencies: ${tail.trim().split("\n").slice(-3).join(" / ").slice(0, 400)}` };
  }
  const text = t.state === "done" ? await artifactText(db, id, NODE_LICENCES_ARTIFACT) : null;
  if (text === null) {
    const err = (await artifactText(db, id, NODE_LICENCES_ERR_ARTIFACT)) ?? t.summary ?? "";
    return { failed: `pnpm could not install the dependencies: ${err.trim().split("\n").slice(-3).join(" / ").slice(0, 400) || "no output"}` };
  }
  let found: Record<string, string | null>, skipped: Record<string, string>;
  try {
    const v = JSON.parse(text) as { licences?: Record<string, string | null>; skipped?: Record<string, string> };
    found = v.licences ?? {};
    skipped = v.skipped ?? {};
  } catch {
    throw new InfraError("lint", `licence task ${id} returned output that is not a licence list`);
  }
  const checked = packages.filter((p) => !Object.hasOwn(skipped, licenceKey(p)));
  const missing = checked.filter((p) => !Object.hasOwn(found, licenceKey(p)));
  if (missing.length) return { failed: `${missing.map((p) => p.name).join(", ")} ${missing.length === 1 ? "is" : "are"} not in node_modules after the install, so the licence could not be read` };
  const out = new Map<string, string | null>();
  for (const name of new Set(checked.map((p) => p.name))) {
    const ls = checked.filter((p) => p.name === name).map((p) => {
      const l = found[licenceKey(p)];
      return typeof l === "string" && l.trim() ? l.trim() : null;
    });
    out.set(name, ls.find((l) => l === null || !allowed(l)) ?? ls[0] ?? null);
  }
  return out;
}
