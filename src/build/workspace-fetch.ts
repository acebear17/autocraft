// The fetch_dependencies tool. A workspace has no network, so a session that adds or bumps a crate asks AutoCraft to fetch
// it: a short-lived pod with network `mirror` (src/build/workspace-pods.ts workspaceFetchPodSpec) on the workspace's volume
// runs `cargo fetch`, which updates Cargo.lock and CARGO_HOME there, through the crate mirror only. The tool then returns the
// Cargo.lock changes against the base commit, read in the workspace pod. Without a crate mirror it refuses: there is no
// fallback to the public network. The pod is deleted when the fetch ends; one left behind by a job that died, or by a
// workspace parked or ended meanwhile, is deleted by the launcher's pass (fetchPodKept).
//
// A Node workspace (workspaces.toolchain node-<major>) fetches as a Node build task does (src/worker/node.ts): a pod with
// network `fetch` runs `pnpm fetch --frozen-lockfile` on a copy of the tree, scripts off and the pnpmfile removed, into the
// pnpm store on the volume; then `pnpm install --offline --frozen-lockfile` runs in the workspace pod, which has no network.
// When the session changed a package.json, the pod first runs `pnpm install --lockfile-only` (same hardening) and writes the
// resolved pnpm-lock.yaml back to the tree.
//
// Every fresh volume's CARGO_HOME, target and pnpm store start empty (or hold only a warm copy), so the launcher fetches at every
// seed of one, first start or rebuild alike (src/build/workspace-launch.ts seed); it and the harness's reseed
// (src/task/workspace.ts fetchIfNeeded) decide with seedFetchNeed. The launcher records the fetch's row before the workspace
// counts as ready (recordSeedFetch, then startSeedFetchOn), so no call that needs the dependencies runs in the tree before it;
// a Rust tree whose crates are missing and that has no crate mirror gets a failed row instead (recordNoMirror), which tells the
// session's first command that needs them (noMirrorNoted). The harness takes the launcher's row as the seed's fetch
// (latestSeedFetch) instead of starting another. Its reseed records a row for every outcome: the running fetch, the failed
// no-mirror row, or a done row when the tree needs no fetch (recordNoFetch), so the latest row always follows the current tree.
//
// The seed's fetch runs beside the session's model call: the call is made once the tree and the inputs are in place, and the
// tools that need the dependencies (NEEDS_DEPENDENCIES) wait for the fetch first (seedFetchWait). Its running
// `seed` row is the record that a fetch is in flight; a job that restarts takes the row over and fetches again on it
// (adoptSeedFetches), which finds its fetch pod again when that still runs. A row the launcher recorded carries its mark: the
// launcher's pass takes it over from a launcher that restarted, on any machine (adoptLauncherFetches), and a job's relay takes
// it over when its holder exited on the relay's machine, which drops the mark, as does a reseed's release of a row. A reseed of the workspace for the next task waits
// for a running seed fetch first (seedFetchSettled), so the tree is never swapped under a fetch pod or `pnpm install --offline`.
// A row whose job has exited (its holder is gone, or is this process's own id on a row this process does not run) usually does
// not hold the reseed until its deadline: the reseed claims the row, deletes its fetch pod and, once no offline install still
// runs in a Node workspace's pod, fails the row; a later fetch runs when the new tree needs one. The row keeps the wait, with the
// reason logged, when the fetch pod is not gone within a minute, when a Node workspace is not ready (parked: no pod to look in) or
// its install check cannot tell (an exec error or timeout, any exit but 1), when an install still runs, when another process took
// the row meanwhile, and on any other error of the release.
import type { Db } from "../db/index.ts";
import { envVar } from "../env.ts";
import { holderGone, holderId, mayTakeOver } from "./holder.ts";
import type { ExecResult, KPod, KubeApi } from "./kube-api.ts";
import { addWorkspaceCalls, loadEnvs, loadRunningSeeds, loadToolCalls, markCalls } from "../data/build/index.ts";
import { envSettings } from "./envs.ts";
import { MIRROR_WAIT_CONTAINER, PULL_REASONS } from "./pods.ts";
import { cutMiddle, seconds } from "./workspace-tool-specs.ts";
import { cargoLocksDiffer, ciLayoutOf, workspaceImages } from "./workspace-launch.ts";
import { warmOf } from "./workspace-layout.ts";
import { isNodeToolchain, LOCK_SOURCE_EXIT, NODE_OFFLINE_EXPORTS, nodeInstall, WORKSPACE_PNPM_DIRS } from "../worker/node.ts";
import {
  FETCH_CONTAINER, FETCH_DEADLINE_SEC, FETCH_LIMIT_SEC, FETCH_LOG_TAIL, FETCH_START_MS, fetchCommand, fetchPodName, fetchSelector, NODE_COPY_EXIT, nodeFetchCommand, workspaceFetchPodSpec,
} from "./workspace-pods.ts";
import { CALL_GRACE_MS, cleanOutput, execInWorkspace, getWorkspace, MAX_CALL_OUTPUT, type WorkspaceRow } from "./workspaces.ts";
import { effect } from "../db/effects.ts";
import { isFenced } from "../db/fence.ts";
import type { InfraLayer } from "../task/contract.ts";

/** How long the call may take in all: the pod's start, its deadline and the diff, as the call row's deadline. */
export const FETCH_CALL_MS = FETCH_START_MS + FETCH_DEADLINE_SEC * 1000 + 60_000;
/** The offline install's own time limit in a Node workspace's pod. */
export const NODE_INSTALL_LIMIT_SEC = 600;
/** A dependency call's deadline (the tool's, and the one at seed): the fetch and, in a Node workspace, the offline install. */
export const DEPENDENCIES_CALL_MS = FETCH_CALL_MS + (NODE_INSTALL_LIMIT_SEC + 30) * 1000;
const POLL_MS = 2000;
/** cargo's output a successful fetch returns, from its end. */
const OK_LOG_BYTES = 4 * 1024;

/**
 * A fetch's outcome. `infra`: it failed in AutoCraft's own systems (the crate mirror, the fetch pod, the cluster, the workspace),
 * not on the change's account, with the layer that failed.
 */
export type FetchResult = { text: string; isError?: boolean; infra?: { layer: InfraLayer } };
/**
 * `stable`: a name suffix the pod has instead of its call row's, one pod per workspace: a pod with that suffix from an earlier
 * call (a job that restarted, an earlier pod of the workspace) is deleted, and gone, before the new one starts.
 * `readOnly`: the session may not change the tree, so a Node fetch takes pnpm-lock.yaml as it is: no resolve, nothing written back.
 * `limitMs`: the most the wait for the pod may take, counted from before an earlier pod is removed (FETCH_CALL_MS when unset); past
 * it the pod is deleted and the call fails.
 */
export type FetchOptions = { pollMs?: number; now?: () => number; defaultImage?: string | null; stable?: string; network?: "mirror" | "fetch"; readOnly?: boolean; limitMs?: number };

const refused = (text: string): FetchResult => ({ text: `refused: ${text}`, isError: true });
const failed = (text: string): FetchResult => ({ text: `failed: ${text}`, isError: true });
/** A failure of AutoCraft's layer `layer`, not of the change. */
const infraFailed = (layer: InfraLayer, text: string): FetchResult => ({ ...failed(text), infra: { layer } });

/** The pod's terminated container named `name`, init containers included. */
const terminated = (p: KPod, name: string) =>
  [...(p.status?.initContainerStatuses ?? []), ...(p.status?.containerStatuses ?? [])].find((x) => x.name === name)?.state?.terminated;

/**
 * Fetches the dependencies of the tree at `dir` (a path in the workspace) for workspace call `row`: cargo fetch, or in a Node
 * workspace the pnpm fetch and offline install (nodeDependencies). Never throws for an outcome of the fetch.
 */
export async function fetchDependencies(db: Db, api: KubeApi, workspaceId: number, row: number, dir: string, o: FetchOptions = {}): Promise<FetchResult> {
  const w = await getWorkspace(db, workspaceId);
  if (w && isNodeToolchain(w.toolchain)) return await nodeDependencies(db, api, w, row, dir, o);
  const r = await runMirrorPod(db, api, workspaceId, row, fetchCommand(dir), o);
  if ("text" in r) return r;
  if (r.pod.status?.phase !== "Succeeded") return failure(r.pod, r.log, r.ms);
  return await lockDiff(db, api, r.w, r.log, r.ms);
}

/**
 * A Node workspace's packages: `pnpm fetch` of pnpm-lock.yaml in a pod with network `fetch` (nodeFetchCommand), then the offline
 * install in the workspace pod, so node_modules matches the lockfile. When a package.json differs from the base commit (or
 * is new), the pod resolves pnpm-lock.yaml again first and writes it back to the tree, so a package the change adds is
 * fetched; otherwise a lockfile that does not match package.json fails here as it does in CI. A read-only session's fetch never
 * resolves: it fetches pnpm-lock.yaml as the tree has it.
 */
async function nodeDependencies(db: Db, api: KubeApi, w: WorkspaceRow, row: number, dir: string, o: FetchOptions): Promise<FetchResult> {
  const resolve = o.readOnly ? false : await packageJsonChanged(db, api, w, dir);
  if (typeof resolve === "string") return failed(`whether package.json changed could not be read: ${resolve}`);
  const r = await runMirrorPod(db, api, w.id, row, nodeFetchCommand(dir, resolve), { ...o, network: "fetch" });
  if ("text" in r) return r;
  if (r.pod.status?.phase !== "Succeeded") return nodeFetchFailure(r.pod, r.log, r.ms, resolve);
  const head = resolve
    ? `package.json differs from the base commit: pnpm install --lockfile-only resolved pnpm-lock.yaml again (written to the tree), then pnpm fetch finished, in ${seconds(r.ms)}.`
    : `pnpm fetch finished in ${seconds(r.ms)}.`;
  // node_modules goes in the repository's exclude file too, so the tree's diff never takes it for the session's change.
  const install = ["sh", "-c", `cd "$1" || exit 2; ${EXCLUDE_NODE_MODULES}; ${NODE_OFFLINE_EXPORTS}; exec timeout -k 10 ${NODE_INSTALL_LIMIT_SEC} ${nodeInstall(WORKSPACE_PNPM_DIRS)}`, "install", dir];
  let x: ExecResult;
  try {
    x = await execInWorkspace(db, api, r.w.id, install, { maxOut: 256 * 1024, timeoutMs: (NODE_INSTALL_LIMIT_SEC + 30) * 1000 });
  } catch (e) {
    return infraFailed("workspace", `${head} The offline install could not run: ${cleanOutput(Buffer.from((e as Error).message)).slice(0, 300)}`);
  }
  const out = cleanOutput(Buffer.concat([x.stdout, x.stderr]).subarray(-OK_LOG_BYTES));
  if (x.exitCode === 124) return failed(`${head} pnpm install --offline did not finish within ${NODE_INSTALL_LIMIT_SEC / 60} min\n${out}`);
  if (x.exitCode !== 0) return failed(`${head} pnpm install --offline exited ${x.exitCode}${LOCKFILE_REFUSAL.test(out) ? ` (${LOCKFILE_HINT})` : ""}\n${out || "(no output)"}`);
  return { text: `${head} pnpm install --offline installed node_modules from pnpm-lock.yaml.${out ? `\n${out}` : ""}` };
}

const PACKAGE_JSON = ":(glob)**/package.json";

/**
 * Whether a tracked package.json in the tree at `dir` differs from the workspace's base commit, or a package.json is new
 * (untracked, not ignored, outside node_modules); read with git in the workspace pod. A string: why git could not tell.
 */
async function packageJsonChanged(db: Db, api: KubeApi, w: WorkspaceRow, dir: string): Promise<boolean | string> {
  const git = async (args: string[]): Promise<ExecResult | string> =>
    await execInWorkspace(db, api, w.id, ["git", "-C", dir, ...args], { maxOut: 64 * 1024, timeoutMs: 60_000 })
      .catch((e: unknown) => cleanOutput(Buffer.from((e as Error).message)).slice(0, 300));
  const d = await git(["diff", "--quiet", "--no-ext-diff", "--no-textconv", w.base_commit ?? "HEAD", "--", PACKAGE_JSON]);
  if (typeof d === "string") return d;
  if (d.exitCode === 1) return true;
  if (d.exitCode !== 0) return `git exited ${d.exitCode}\n${cleanOutput(d.stderr).slice(0, 2000)}`;
  const n = await git(["ls-files", "--others", "--exclude-standard", "--exclude=node_modules", "--", PACKAGE_JSON]);
  if (typeof n === "string") return n;
  if (n.exitCode !== 0) return `git exited ${n.exitCode}\n${cleanOutput(n.stderr).slice(0, 2000)}`;
  return n.stdout.toString().trim() !== "";
}

const EXCLUDE_NODE_MODULES = 'f=$(git rev-parse --git-path info/exclude 2>/dev/null) && mkdir -p "$(dirname "$f")" && { grep -qxF node_modules "$f" 2>/dev/null || echo node_modules >> "$f"; }';

/** pnpm's refusal under `--frozen-lockfile` of a lockfile that does not match package.json, or of none. */
const LOCKFILE_REFUSAL = /ERR_PNPM_(OUTDATED_LOCKFILE|NO_LOCKFILE|LOCKFILE_MISSING|LOCKFILE_CONFIG_MISMATCH)/;
const LOCKFILE_HINT = "pnpm-lock.yaml does not match package.json or is missing";
/** Why the lockfile still does not match when package.json is unchanged: the base commit's own lockfile is out of date. */
const BASE_LOCKFILE = "package.json is unchanged since the base commit, so the base's pnpm-lock.yaml is out of date and CI fails the same way";

/**
 * What a failed Node fetch pod says: the time limit or the pod failing (AutoCraft's network or pod layer), or pnpm's error and
 * the refusals (the change's).
 */
function nodeFetchFailure(p: KPod, log: string, ms: number, resolved: boolean): FetchResult {
  const t = terminated(p, FETCH_CONTAINER);
  if (t?.exitCode === 124) return infraFailed("network", `pnpm fetch did not finish within ${FETCH_LIMIT_SEC / 60} min\n${log}`);
  if (p.status?.reason === "DeadlineExceeded") return infraFailed("network", `the fetch pod passed its ${FETCH_DEADLINE_SEC / 60} min deadline\n${log}`);
  if (!t) return infraFailed("pod", `the fetch pod failed before pnpm ran${p.status?.message ? `: ${cleanOutput(Buffer.from(p.status.message)).slice(0, 300)}` : ""}`);
  return failed(nodeExitFailure(t.exitCode, log, ms, resolved));
}

/** What pnpm's exit `code` in the fetch pod says, all on the change's account. */
function nodeExitFailure(code: number, log: string, ms: number, resolved: boolean): string {
  if (code === NODE_COPY_EXIT) return `the tree could not be copied into the fetch pod, so nothing was fetched\n${log}`;
  if (code === LOCK_SOURCE_EXIT) return `the fetch was refused before pnpm reached the network: a package.json, pnpm-workspace.yaml or pnpm-lock.yaml names a package source outside the default registry (https://registry.npmjs.org/), https://registry.yarnpkg.com/, GitHub and the repository, or a pnpm-workspace.yaml sets a registry, proxy, TLS setting or another lockfile; change the change's own sources, or, when the base commit already has them, report blocked with them named\n${log}`;
  if (code === 3 && resolved) return `pnpm-lock.yaml was resolved but could not be written back to the tree\n${log}`;
  const hint = LOCKFILE_REFUSAL.test(log) ? ` (${LOCKFILE_HINT}${resolved ? "" : `; ${BASE_LOCKFILE}`})` : "";
  return `${resolved ? "pnpm install --lockfile-only or pnpm fetch" : "pnpm fetch"} exited ${code} after ${seconds(ms)}${hint}\n${log || "(no output)"}`;
}

/** An ended mirror pod: the pod, the end of its main container's output, how long it took, and the workspace it ran on. */
export type MirrorPodEnd = { pod: KPod; log: string; ms: number; w: WorkspaceRow };

/**
 * Runs `command` in a mirror pod (workspaceFetchPodSpec; with `network` fetch, a pod of the fetch class instead) on workspace
 * `workspaceId`'s volume for workspace call `row`, waits for it to end and deletes it: the ended pod, or why it did not run
 * (refused, failed). Never throws for an outcome of the pod.
 */
export async function runMirrorPod(db: Db, api: KubeApi, workspaceId: number, row: number, command: string[], o: FetchOptions = {}): Promise<MirrorPodEnd | FetchResult> {
  const now = o.now ?? Date.now;
  const w = await getWorkspace(db, workspaceId);
  if (!w) return refused(`there is no workspace ${workspaceId}`);
  const s = envSettings((await loadEnvs(db, { ids: [w.env_id] }))[0] ?? { settings: null });
  const network = o.network ?? "mirror";
  if (network === "mirror" && !s.crateMirror) {
    return refused(`the environment ${w.env_id} has no crate mirror (its crateMirror setting is unset), so nothing can be fetched; if the change needs a crate that is not in the workspace, report blocked with "needs dependencies"`);
  }
  if (w.state !== "ready" || !w.pod || !w.pvc) return refused(`the workspace is ${w.state}`);
  const images = workspaceImages(s, o.defaultImage === undefined ? envVar("IMAGE") ?? null : o.defaultImage, w.toolchain);
  if (typeof images === "string") return failed(images);
  const ns = s.namespace;
  const name = fetchPodName(w.pod, o.stable ?? row);
  const started = now();
  try {
    const pods = await api.listPods(ns, fetchSelector(w.id));
    // A job that restarted mid-fetch finds the pod it made and waits for it instead of fetching again; a stable pod starts anew.
    const prior = o.stable ? undefined : pods.find((p) => p.metadata.name === name && !p.metadata.deletionTimestamp);
    if (o.stable) {
      const gone = await removePods(api, ns, w.id, pods.filter((p) => p.metadata.name.endsWith(`-fetch-${o.stable}`)).map((p) => p.metadata.name), o.pollMs ?? POLL_MS, now);
      if (gone) return infraFailed("pod", gone);
    }
    if (!prior) {
      const ci = ciLayoutOf(w) ?? undefined;
      effect("build-launch");
      await api.createPod(ns, workspaceFetchPodSpec({ s, envId: w.env_id, id: w.id, ...images, toolchain: w.toolchain, name, pvc: w.pvc, ...(ci ? { ci } : {}), command, network }));
    }
  } catch (e) {
    if (isFenced(e)) throw e;
    await api.deletePod(ns, name).catch(() => {});
    return infraFailed("pod", `the fetch pod could not be started: ${cleanOutput(Buffer.from((e as Error).message ?? String(e))).slice(0, 300)}`);
  }
  try {
    const pod = await finished(db, api, w, ns, name, started, o.limitMs ?? FETCH_CALL_MS, o.pollMs ?? POLL_MS, now);
    if (!("metadata" in pod)) return pod;
    const log = cleanOutput(Buffer.from(await api.podLog(ns, name, FETCH_CONTAINER, FETCH_LOG_TAIL + 1024).catch(() => "")));
    return { pod, log, ms: now() - started, w };
  } finally {
    await api.deletePod(ns, name).catch(() => {});
  }
}

/** How long earlier pods get to be gone (removePods). */
const GONE_MS = 60_000;

/** Deletes pods `names` of workspace `id` and waits until they are gone: null, or why they are not. */
async function removePods(api: KubeApi, ns: string, id: number, names: string[], pollMs: number, now: () => number): Promise<string | null> {
  if (!names.length) return null;
  for (const n of names) await api.deletePod(ns, n);
  const until = now() + GONE_MS;
  for (;;) {
    const left = (await api.listPods(ns, fetchSelector(id))).filter((p) => names.includes(p.metadata.name));
    if (!left.length) return null;
    if (now() > until) return `an earlier pod of the workspace (${left[0]!.metadata.name}) was not gone within ${GONE_MS / 1000} s`;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** Whether the pod failed because the crate mirror did not accept connections before its main container ran. */
export const mirrorDown = (p: KPod): boolean => {
  const wait = terminated(p, MIRROR_WAIT_CONTAINER);
  return !!wait && wait.exitCode !== 0;
};

/** A time limit as a fetch failure names it: whole minutes in min, anything else in seconds. */
const limitText = (ms: number): string => (ms % 60_000 === 0 ? `${ms / 60_000} min` : seconds(ms));

/**
 * Waits until the fetch pod has ended, at most `limitMs` after `started`; a failure says why it will not, all of them AutoCraft's
 * layers.
 */
async function finished(db: Db, api: KubeApi, w: WorkspaceRow, ns: string, name: string, started: number, limitMs: number, pollMs: number, now: () => number): Promise<KPod | FetchResult> {
  const pause = () => new Promise((r) => setTimeout(r, pollMs));
  for (;;) {
    let pods: KPod[];
    // A failed read (the API server busy or restarting) is read again until the call's limit; the pod keeps running.
    try {
      pods = await api.listPods(ns, fetchSelector(w.id));
    } catch (e) {
      if (now() - started > limitMs) return infraFailed("cluster", `the fetch pod could not be read: ${cleanOutput(Buffer.from((e as Error).message)).slice(0, 300)}`);
      await pause();
      continue;
    }
    const p = pods.find((x) => x.metadata.name === name);
    if (!p) return infraFailed("workspace", "the fetch pod is gone (the workspace was parked or ended, or the pod was deleted); call fetch_dependencies again");
    const phase = p.status?.phase;
    if (phase === "Succeeded" || phase === "Failed") return p;
    const at = now();
    const statuses = [...(p.status?.initContainerStatuses ?? []), ...(p.status?.containerStatuses ?? [])];
    const pull = statuses.find((x) => PULL_REASONS.has(x.state?.waiting?.reason ?? ""));
    if (pull && at - started > FETCH_START_MS) return infraFailed("pod", `the fetch pod's container ${pull.name} could not start: ${pull.state!.waiting!.reason}`);
    if (!p.status?.startTime && at - started > FETCH_START_MS) {
      const sched = p.status?.conditions?.find((c) => c.type === "PodScheduled" && c.status === "False");
      return infraFailed("pod", `the fetch pod did not start within ${FETCH_START_MS / 60_000} min${sched ? `: ${cleanOutput(Buffer.from(sched.message ?? sched.reason ?? "")).slice(0, 300)}` : ""}`);
    }
    if (at - started > limitMs) return infraFailed("network", `the fetch did not end within ${limitText(limitMs)}`);
    const cur = await getWorkspace(db, w.id).catch(() => w);
    if (cur?.state !== "ready" || cur.pod !== w.pod) return infraFailed("workspace", `the workspace was ${cur?.state ?? "removed"} during the fetch`);
    await pause();
  }
}

/** What a failed fetch pod says: the mirror down, the time limit or the pod failing (AutoCraft's layers), or cargo's error (the change's). */
function failure(p: KPod, log: string, ms: number): FetchResult {
  if (mirrorDown(p)) return infraFailed("network", "the crate mirror did not accept connections within 30 s (it may be down), so nothing was fetched; try again later, or report blocked with \"needs dependencies\"");
  const t = terminated(p, FETCH_CONTAINER);
  if (t?.exitCode === 124) return infraFailed("network", `cargo fetch did not finish within ${FETCH_LIMIT_SEC / 60} min\n${log}`);
  if (p.status?.reason === "DeadlineExceeded") return infraFailed("network", `the fetch pod passed its ${FETCH_DEADLINE_SEC / 60} min deadline\n${log}`);
  if (!t) return infraFailed("pod", `the fetch pod failed before cargo ran${p.status?.message ? `: ${cleanOutput(Buffer.from(p.status.message)).slice(0, 300)}` : ""}`);
  return failed(`cargo fetch exited ${t.exitCode} after ${seconds(ms)}\n${log || "(no output)"}`);
}

/** The Cargo.lock changes in the workspace against its base commit, read in the workspace pod. */
async function lockDiff(db: Db, api: KubeApi, w: WorkspaceRow, log: string, ms: number): Promise<FetchResult> {
  const argv = ["git", "-C", "/work/src", "diff", "--no-color", "--no-ext-diff", "--no-textconv", w.base_commit ?? "HEAD", "--", ":(glob)**/Cargo.lock"];
  const head = `cargo fetch finished in ${seconds(ms)} through the crate mirror.`;
  let r: ExecResult;
  try {
    r = await execInWorkspace(db, api, w.id, argv, { maxOut: 1024 * 1024, timeoutMs: 60_000 });
  } catch (e) {
    return { text: `${head}\nThe Cargo.lock diff could not be read: ${cleanOutput(Buffer.from((e as Error).message)).slice(0, 300)}`, isError: true, infra: { layer: "workspace" } };
  }
  const tail = Buffer.from(log);
  const out = log ? `\n${tail.length > OK_LOG_BYTES ? `…${cleanOutput(tail.subarray(-OK_LOG_BYTES))}` : log}` : "";
  if (r.exitCode !== 0) return { text: `${head}${out}\nThe Cargo.lock diff could not be read: git exited ${r.exitCode}\n${cleanOutput(r.stderr).slice(0, 2000)}`, isError: true };
  const diff = cleanOutput(cutMiddle(r.stdout));
  return { text: `${head}${out}\n${diff ? `Cargo.lock changes against the base commit:\n${diff}` : "No Cargo.lock changes against the base commit."}` };
}

// ---- the seed's fetch, beside the model call --------------------------------------------

/** The tools that run in the tree with its dependencies, and so wait for a seed fetch in flight. File reads and edits do not. */
export const NEEDS_DEPENDENCIES: ReadonlySet<string> = new Set(["shell", "app_start", "fetch_dependencies"]);
/** How often a wait on a fetch another process runs reads its row. */
const SEED_POLL_MS = 3000;

/** One seed fetch this process runs: `done` never rejects. `told`: a tool call has returned its failure. */
/** `startedMs`: when this process started it; `overdue`: a call was told it ran past its deadline. */
type SeedFetch = { row: number; node: boolean; done: Promise<FetchResult>; settled: boolean; told: boolean; startedMs: number; overdue: boolean };
/** By workspace id: the seed fetch this process runs, or the one that failed until a tool call has returned its failure. */
const seedFetches = new Map<number, SeedFetch>();
/**
 * The running seed rows this process runs a fetch for, from the row's record (or takeover) until its fetch has ended. A running
 * row that names this process's holder id but is not in it was left by an earlier process that had the same pid.
 */
const ownRows = new Set<number>();

/** The mark recordSeedFetch puts in the arguments of a seed fetch row the workspace launcher records (`launcher`). */
const LAUNCHER_MARK = "launcher";

/** Whether a `seed` row's arguments carry the launcher's mark: the launcher recorded the fetch, and no job has taken it over since. */
function launcherSeedFetch(args: string): boolean {
  try {
    return (JSON.parse(args) as { by?: unknown })?.by === LAUNCHER_MARK;
  } catch {
    return false;
  }
}

/** The directory a `seed` row's arguments name for a dependency fetch, or null for any other seed step. */
export function seedFetchDir(args: string): string | null {
  try {
    const a = JSON.parse(args) as { fetch?: unknown };
    return typeof a?.fetch === "string" ? a.fetch : null;
  } catch {
    return null;
  }
}

/**
 * What a session is told when the seed's fetch failed: a build that fails on a missing package or crate is not the code's
 * fault. The note a session's prompt carried when the model call was made only after the fetch.
 */
export function seedFetchFailure(text: string, node: boolean): string {
  const said = text.trim().split("\n").slice(-3).join(" / ").slice(0, 400);
  return node
    ? `Note: fetching and installing the packages of pnpm-lock.yaml failed at seed or rebuild, so node_modules may be missing or incomplete. A build, check or test that fails on a missing package is not a fault of the code. The fetch said: ${said}`
    : `Note: fetching the crates of the Cargo.lock files failed at seed or rebuild, so some may be missing. A build that fails on a missing crate is not a fault of the code. The fetch said: ${said}`;
}

/** Whether a seeded tree needs its dependencies fetched: yes, no (`unchanged`), or yes but there is no crate mirror to fetch through. */
export type FetchNeed = "fetch" | "unchanged" | "no-mirror";

/**
 * Whether the tree of workspace `w` seeded at `at` (a commit in AutoCraft's clone) needs its dependencies fetched. A Node workspace
 * always does: it has no warm version, and its packages are fetched and installed offline at every seed. A Rust one does when its
 * Cargo.lock files differ from those of the warm version the target or CARGO_HOME came from (with no warm version, whenever it
 * has any: a cold volume's CARGO_HOME holds no crates), or when `lockChanged` (a checkpoint applied on the tree changed a
 * Cargo.lock); without a crate mirror it cannot be fetched (`no-mirror`).
 */
export async function seedFetchNeed(db: Db, w: Pick<WorkspaceRow, "repo" | "toolchain" | "env_id" | "warm_commit" | "warm">, at: string, o: { lockChanged?: boolean } = {}): Promise<FetchNeed> {
  if (isNodeToolchain(w.toolchain)) return "fetch";
  if (!o.lockChanged && !await cargoLocksDiffer(w.repo, w.warm_commit ?? warmOf(w)?.crates ?? null, at)) return "unchanged";
  const s = envSettings((await loadEnvs(db, { ids: [w.env_id] }))[0] ?? { settings: null });
  return s.crateMirror ? "fetch" : "no-mirror";
}

/** A Cargo.lock in a diff's file headers: the file a section of `git diff` changes, adds, deletes or renames. */
const CARGO_LOCK_HEADER = /^(?:diff --git|---|\+\+\+|rename from|rename to) (?:.*[/ ])?"?Cargo\.lock"?$/m;

/** Whether `diff` (a checkpoint, `git diff --binary` against the base commit) changes a Cargo.lock. */
export const touchesCargoLock = (diff: Uint8Array | string): boolean =>
  CARGO_LOCK_HEADER.test(typeof diff === "string" ? diff : Buffer.from(diff).toString("utf8"));

type SeedFetchOptions = { now?: () => number; log?: (line: string) => void; defaultImage?: string | null };

/** Runs the fetch of seed row `row` in the background and records it as this process's fetch of the workspace. */
function runSeedFetch(db: Db, api: KubeApi, w: Pick<WorkspaceRow, "id" | "toolchain">, row: number, dir: string, o: SeedFetchOptions): SeedFetch {
  const now = o.now ?? Date.now;
  // A fetch of an earlier seed of the workspace still running finishes first: two fetches never write the same tree and store.
  const prior = seedFetches.get(w.id)?.done;
  ownRows.add(row);
  const f: SeedFetch = { row, node: isNodeToolchain(w.toolchain), settled: false, told: false, startedMs: now(), overdue: false, done: Promise.resolve({ text: "" }) };
  f.done = (async (): Promise<FetchResult> => {
    await prior;
    let r: FetchResult;
    try {
      r = await fetchDependencies(db, api, w.id, row, dir, { now, ...(o.defaultImage !== undefined && { defaultImage: o.defaultImage }) });
    } catch (e) {
      r = failed(`the fetch could not run: ${cleanOutput(Buffer.from((e as Error)?.message ?? String(e))).slice(0, 300)}`);
    }
    try {
      await markCalls(db, [{ id: row, set: { state: r.isError ? "failed" : "done", result: JSON.stringify({ output: r.text.slice(0, MAX_CALL_OUTPUT) }), finished_at: new Date(now()).toISOString() } }]);
      o.log?.(`workspace ${w.id}: dependencies ${r.isError ? "not fetched" : "fetched"}`);
    } catch { /* the database is closed: the process is ending, and the next job takes the row over */ }
    ownRows.delete(row);
    f.settled = true;
    // A fetch that succeeded has nothing to tell: the calls that wait hold it, later ones find no running row.
    if (!r.isError && seedFetches.get(w.id) === f) seedFetches.delete(w.id);
    return r;
  })();
  seedFetches.set(w.id, f);
  return f;
}

/**
 * Records the running `seed` row of a dependency fetch of the tree at `dir` in workspace `workspaceId`, before the fetch starts
 * (startSeedFetchOn): from then on the tools that need the dependencies wait for it. `launcher`: the workspace launcher records it,
 * and its row carries the launcher's mark (launcherSeedFetch), so a later launcher takes it over (adoptLauncherFetches). Returns the row.
 */
export async function recordSeedFetch(db: Db, workspaceId: number, dir: string, o: { now?: () => number; launcher?: boolean } = {}): Promise<number> {
  const now = o.now ?? Date.now;
  const iso = new Date(now()).toISOString();
  const row = (await addWorkspaceCalls(db, [{
    workspace_id: workspaceId, n: null, tool: "seed", args: JSON.stringify({ fetch: dir, ...(o.launcher && { by: LAUNCHER_MARK }) }), state: "running", result: null, created_at: iso, started_at: iso,
    deadline_at: new Date(now() + DEPENDENCIES_CALL_MS + CALL_GRACE_MS).toISOString(), finished_at: null, run_id: null, held_by: holderId(),
  }]))[0]!;
  ownRows.add(row);
  return row;
}

/** Starts the fetch of the running seed row `row` (recordSeedFetch) in the background; the workspace must be ready. */
export function startSeedFetchOn(db: Db, api: KubeApi, w: Pick<WorkspaceRow, "id" | "toolchain">, row: number, dir: string, o: SeedFetchOptions = {}): void {
  runSeedFetch(db, api, w, row, dir, o);
}

/** What a session is told about a Rust tree whose crates are missing and that has no crate mirror (recordNoMirror). */
export const NO_MIRROR_NOTE = "Note: this workspace's CARGO_HOME does not hold the crates its Cargo.lock files need, and its environment has no crate mirror to fetch them through, so a cargo command that needs a missing crate fails offline. A build that fails on a missing crate is not a fault of the code.";
const NO_MIRROR_OUTPUT = "not fetched: the environment has no crate mirror to fetch the crates through";

/**
 * Records that the tree at `dir` in workspace `workspaceId` needs crates it cannot get (seedFetchNeed `no-mirror`): a seed fetch
 * row that failed at once, which the harness reads as the seed's (latestSeedFetch) and the tools tell the session about
 * (src/build/workspace-tools.ts). No call waits for it.
 */
export async function recordNoMirror(db: Db, workspaceId: number, dir: string, o: { now?: () => number } = {}): Promise<void> {
  const iso = new Date((o.now ?? Date.now)()).toISOString();
  await addWorkspaceCalls(db, [{
    workspace_id: workspaceId, n: null, tool: "seed", args: JSON.stringify({ fetch: dir, mirror: "none" }), state: "failed", result: JSON.stringify({ output: NO_MIRROR_OUTPUT }),
    created_at: iso, started_at: iso, deadline_at: null, finished_at: iso, run_id: null, held_by: null,
  }]);
  forgetEndedFetch(workspaceId);
}

/** Drops this process's record of a fetch of the workspace that ended, so a failure of an earlier tree is not told to a call that runs on a tree whose row says otherwise. */
function forgetEndedFetch(workspaceId: number): void {
  if (seedFetches.get(workspaceId)?.settled) seedFetches.delete(workspaceId);
}

const NO_FETCH_OUTPUT = "not fetched: the Cargo.lock files match the crates the workspace already holds";

/**
 * Records that the tree at `dir` in workspace `workspaceId` needs no fetch (seedFetchNeed `unchanged`): a seed fetch row done at
 * once, so the workspace's latest seed fetch row (latestSeedFetch) follows this tree and not an earlier one's, such as a no-mirror
 * row of a tree whose crates were missing. No call waits for it.
 */
export async function recordNoFetch(db: Db, workspaceId: number, dir: string, o: { now?: () => number } = {}): Promise<void> {
  const iso = new Date((o.now ?? Date.now)()).toISOString();
  await addWorkspaceCalls(db, [{
    workspace_id: workspaceId, n: null, tool: "seed", args: JSON.stringify({ fetch: dir }), state: "done", result: JSON.stringify({ output: NO_FETCH_OUTPUT }),
    created_at: iso, started_at: iso, deadline_at: null, finished_at: iso, run_id: null, held_by: null,
  }]);
  forgetEndedFetch(workspaceId);
}

const DROPPED = "failed: not started: ";

/** Fails a recorded seed fetch row that will not run (its workspace did not get ready), so no call waits for it. */
export async function dropSeedFetch(db: Db, row: number, why: string, o: { now?: () => number } = {}): Promise<void> {
  ownRows.delete(row);
  await markCalls(db, [{ id: row, where: ["running"], set: { state: "failed", result: JSON.stringify({ output: `${DROPPED}${why}` }), finished_at: new Date((o.now ?? Date.now)()).toISOString() } }]);
}

/**
 * Starts the dependency fetch of a seeded tree at `dir`: records its running `seed` row, then fetches in the background, so the
 * model call is made without waiting for it. Returns the row.
 */
export async function startSeedFetch(db: Db, api: KubeApi, w: Pick<WorkspaceRow, "id" | "toolchain">, dir: string, o: SeedFetchOptions = {}): Promise<number> {
  const row = await recordSeedFetch(db, w.id, dir, o);
  runSeedFetch(db, api, w, row, dir, o);
  return row;
}

/**
 * The takeover of the workspace's seed fetch when a process starts serving the workspace's tool calls: a running fetch row whose
 * process has exited (a runner restart; src/build/holder.ts) was left behind, while one another live process runs (the job that
 * seeded the workspace, under a workspace tool host) is left to it. `gone`: a holder known to be gone, whose rows are taken over
 * too wherever it ran (mayTakeOver). The newest such row is fetched again on the same row, which waits for its fetch pod when that
 * still runs; older ones, and all of them when this process runs a later fetch or a later seed row of the workspace exists (its
 * fetch may have succeeded already), were superseded and are failed. The claim names the holder the row was read with, so of two
 * processes that read the row only one takes it. A job's takeover of a row the launcher recorded drops the launcher's mark, so the
 * launcher leaves the row to the job from then on.
 *
 * `launcher` (adoptLauncherFetches): the workspace launcher's takeover. Only rows with the launcher's mark count, never one this
 * process runs a fetch for, and a workspace that is not ready is left alone, its rows included; the row keeps its mark. In a Node
 * workspace the row is not taken while an offline install still runs in the workspace pod (installRunning), which the earlier
 * launcher's exec may have left; a later pass tries again. A check that cannot tell throws, and the row waits too.
 */
export async function adoptSeedFetches(db: Db, api: KubeApi, workspaceId: number, o: SeedFetchOptions & { gone?: string; launcher?: boolean } = {}): Promise<void> {
  const now = o.now ?? Date.now;
  const mine = seedFetches.get(workspaceId);
  const left = (await loadRunningSeeds(db, [workspaceId])).filter((r) => seedFetchDir(r.args) !== null && r.id !== mine?.row && mayTakeOver(r.held_by, o.gone === undefined ? {} : { gone: o.gone })
    && (!o.launcher || (launcherSeedFetch(r.args) && !ownRows.has(r.id))));
  if (!left.length) return;
  const newest = left.at(-1)!;
  let take: (typeof left)[number] | undefined = mine && (!mine.settled || mine.row > newest.id) ? undefined : newest;
  // A later seed row of the workspace, whatever became of it (a fetch that succeeded leaves no entry in seedFetches), supersedes the row.
  if (take && ((await latestSeedFetch(db, workspaceId))?.id ?? 0) > take.id) take = undefined;
  const w = await getWorkspace(db, workspaceId);
  // The launcher's pass read the workspace as ready; one parked or ended since has no pod to fetch beside, and keeps its rows.
  if (o.launcher && w?.state !== "ready") return;
  const old = left.filter((r) => r !== take);
  const iso = new Date(now()).toISOString();
  if (old.length) {
    await markCalls(db, old.map((r) => ({
      id: r.id, where: ["running"],
      set: { state: "failed", result: JSON.stringify({ output: `failed: a later fetch of the workspace took its place after the ${launcherSeedFetch(r.args) ? "launcher" : "job"} restarted` }), finished_at: iso },
    })));
  }
  if (!take || !w) return;
  // The dead launcher's offline install may still run in the workspace pod (its exec outlives the process): a fetch pod would
  // write the store under it and a second install run on the same node_modules. The row is left to a later pass until none runs.
  if (o.launcher && isNodeToolchain(w.toolchain)) {
    const running = await installRunning(db, api, w.id);
    if (typeof running === "string") throw new Error(running);
    if (running) return;
  }
  const dir = seedFetchDir(take.args)!;
  // Registered before the row names this process, so a reseed's wait in this process never reads it as a row left behind.
  ownRows.add(take.id);
  const set = { deadline_at: new Date(now() + DEPENDENCIES_CALL_MS + CALL_GRACE_MS).toISOString(), held_by: holderId(), ...(!o.launcher && launcherSeedFetch(take.args) && { args: JSON.stringify({ fetch: dir }) }) };
  // Only while the row still names the holder it was read with: another process's takeover, or a release's claim, wins.
  let claimed = false;
  try {
    claimed = (await markCalls(db, [{ id: take.id, where: ["running"], heldBy: take.held_by, set }])).has(take.id);
  } finally {
    if (!claimed) ownRows.delete(take.id);
  }
  if (!claimed) return;
  runSeedFetch(db, api, w, take.id, dir, o);
}

/**
 * The workspace launcher's takeover of the seed fetches an earlier launcher recorded (recordSeedFetch `launcher`) and left running
 * in workspaces `workspaceIds` (those it reads as ready): a launcher restarted mid-fetch, on this machine or another. Only the
 * runner that holds the launcher's lease runs the launcher, so a launcher row another holder still names was left by a launcher
 * that is gone, even where holderGone cannot tell (another machine): the holder of the workspace's newest such row is taken as
 * gone (adoptSeedFetches `gone`), and that row is fetched again on the same row, in a Node workspace once no offline install of
 * the earlier launcher still runs in the workspace pod. Rows a job recorded, took over or claimed for a
 * reseed's release carry no mark and are left to that job.
 */
export async function adoptLauncherFetches(db: Db, api: KubeApi, workspaceIds: number[], o: SeedFetchOptions & { fail?: (workspaceId: number, e: unknown) => void } = {}): Promise<void> {
  const left = new Map<number, string | null>();
  for (const r of await loadRunningSeeds(db, workspaceIds)) {
    if (seedFetchDir(r.args) !== null && launcherSeedFetch(r.args) && !ownRows.has(r.id)) left.set(r.workspace_id, r.held_by);
  }
  for (const [id, heldBy] of left) {
    try {
      await adoptSeedFetches(db, api, id, { ...o, launcher: true, ...(heldBy !== null && { gone: heldBy }) });
    } catch (e) {
      if (isFenced(e)) throw e;
      // One workspace's error does not skip the rest of the pass; the next pass tries it again.
      o.fail?.(id, e);
    }
  }
}

/** What a call that needs the dependencies returns when its wait for the seed's fetch ran out (seedFetchWait's `signal`). */
export const STILL_FETCHING = "not run: the workspace's dependencies are still being fetched; call it again";

/** How long a seed fetch may run before the calls that wait for it go on without it: the deadline its row is given. */
const SEED_FETCH_LIMIT_MS = DEPENDENCIES_CALL_MS + CALL_GRACE_MS;

/**
 * Waits for the workspace's seed fetch, for a tool call that needs the dependencies (NEEDS_DEPENDENCIES). Returns what the call
 * returns in place of running when the fetch failed: to every call that waited for it, and to the first call after it ended. Null:
 * run the call. A fetch row that another process runs is read until it ends, or until its deadline has passed; one this process
 * runs is waited for until the same deadline, past which the calls that waited are told and later calls run as the workspace is.
 * `noWait` (a read-only sibling call, src/build/workspace-relay.ts WorkspaceServer): while the fetch runs, the call is not run and
 * is told so at once, with how long the fetch has run, instead of waiting for it. When `signal` fires first (the call's own wait
 * limit), returns STILL_FETCHING; the fetch goes on.
 */
export async function seedFetchWait(db: Db, workspaceId: number, o: { pollMs?: number; noWait?: boolean; now?: () => number; signal?: AbortSignal } = {}): Promise<string | null> {
  const now = o.now ?? Date.now;
  const aborted = o.signal ? new Promise<"aborted">((resolve) => {
    if (o.signal!.aborted) resolve("aborted");
    else o.signal!.addEventListener("abort", () => resolve("aborted"), { once: true });
  }) : null;
  const f = seedFetches.get(workspaceId);
  if (f) {
    const waited = !f.settled;
    const left = f.startedMs + SEED_FETCH_LIMIT_MS - now();
    // Past the deadline a read-only sibling call runs as the workspace is; the workspace's own call is told once (below).
    if (waited && left <= 0 && (f.overdue || o.noWait)) return null;
    if (waited && o.noWait) return stillFetching(now() - f.startedMs);
    // Not unref'd: a call waiting for the fetch keeps the process alive until it has its answer, even while nothing else (the
    // fetch's own requests included) holds the event loop.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const r = await Promise.race([f.done, new Promise<null>((res) => { timer = setTimeout(() => res(null), Math.max(0, left)); }), ...(aborted ? [aborted] : [])]);
    clearTimeout(timer);
    if (r === "aborted") return STILL_FETCHING;
    if (r === null) {
      f.overdue = true;
      return overdueResult(now() - f.startedMs);
    }
    if (seedFetches.get(workspaceId) === f && (!r.isError || f.told)) seedFetches.delete(workspaceId);
    if (!r.isError || (!waited && f.told)) return null;
    f.told = true;
    return failureResult(seedFetchFailure(r.text, f.node));
  }
  let waited = false;
  for (;;) {
    const row = (await loadRunningSeeds(db, [workspaceId])).find((r) => seedFetchDir(r.args) !== null);
    if (!row || (row.deadline_at !== null && row.deadline_at < new Date(now()).toISOString())) break;
    if (o.noWait) return stillFetching(row.deadline_at === null ? 0 : now() - (Date.parse(row.deadline_at) - SEED_FETCH_LIMIT_MS));
    if (o.signal?.aborted) return STILL_FETCHING;
    waited = true;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([new Promise((r) => { timer = setTimeout(r, o.pollMs ?? SEED_POLL_MS); }), ...(aborted ? [aborted] : [])]);
    clearTimeout(timer);
    if (o.signal?.aborted) return STILL_FETCHING;
  }
  if (!waited) return null;
  const w = await getWorkspace(db, workspaceId);
  const last = await latestSeedFetch(db, workspaceId);
  return last?.state === "failed" ? failureResult(seedFetchFailure(last.output, !!w && isNodeToolchain(w.toolchain))) : null;
}

/**
 * Waits until no seed fetch of the workspace runs, for a reseed that would otherwise swap the tree under a fetch pod or the
 * offline install. Reads the running `seed` rows only, so it follows a fetch of this process (its row ends once the install's exec
 * has returned) and one another process runs or took over alike; a row whose deadline has passed no longer holds it. With `api`,
 * a row left behind is not waited for: one whose holder has exited, or that names this process's own holder id though this process
 * runs no fetch for it (an earlier process had the same pid; src/build/holder.ts). The row is claimed, its fetch pod is deleted
 * and, once no offline install still runs in a Node workspace's pod, it is failed (releaseOrphanSeed). A row held by a live
 * process, or by another machine's holder, holds the wait until it ends or passes its deadline, and so does a row that could not
 * be released: `log` is told why, once for each reason. Each poll first calls `stop`, which throws to give up; `onWait` is called
 * once when it has to wait. Returns whether it waited.
 */
export async function seedFetchSettled(db: Db, workspaceId: number, o: { api?: KubeApi; pollMs?: number; now?: () => number; stop?: () => Promise<void>; onWait?: () => void; log?: (line: string) => void } = {}): Promise<boolean> {
  const now = o.now ?? Date.now;
  const pollMs = o.pollMs ?? SEED_POLL_MS;
  const told = new Map<number, string>();
  let waited = false;
  for (;;) {
    await o.stop?.();
    const at = new Date(now()).toISOString();
    const rows = (await loadRunningSeeds(db, [workspaceId])).filter((r) => seedFetchDir(r.args) !== null && (r.deadline_at === null || r.deadline_at >= at));
    let running = false;
    for (const r of rows) {
      const orphan = !!o.api && r.held_by !== null && !ownRows.has(r.id) && (r.held_by === holderId() || holderGone(r.held_by));
      if (orphan) {
        const released = await releaseOrphanSeed(db, o.api!, workspaceId, r, pollMs, now);
        if (released === true) continue;
        if (typeof released === "string" && told.get(r.id) !== released) {
          told.set(r.id, released);
          o.log?.(`workspace ${workspaceId}: the seed fetch row ${r.id} of an exited job was not released, so the reseed waits for it: ${released}`);
        }
      }
      running = true;
    }
    if (!running) return waited;
    if (!waited) o.onWait?.();
    waited = true;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** What a seed fetch row whose job exited before a reseed ends with (releaseOrphanSeed). */
const ORPHAN_OUTPUT = "failed: the job that ran this fetch exited before the workspace was reseeded; a later fetch runs when the new tree needs one";

/**
 * The offline install's words as its processes' command lines hold them (nodeInstall without `pnpm`, which a node process runs),
 * as a basic regular expression whose last character is bracketed, so the probe's own command line never matches it.
 */
const INSTALL_PATTERN = (() => {
  const words = nodeInstall(WORKSPACE_PNPM_DIRS).replace(/^pnpm /, "");
  const bre = (s: string) => s.replace(/[.[\]*^$\\]/g, "\\$&");
  return `${bre(words.slice(0, -1))}[${bre(words.slice(-1))}]`;
})();
/**
 * Exits 0 while a process in the workspace pod runs the offline install, 1 when none does; any other exit (no /proc, no tr or
 * grep) means it could not tell.
 */
const INSTALL_PROBE = [
  "sh", "-c",
  `command -v tr >/dev/null 2>&1 && command -v grep >/dev/null 2>&1 && [ -d /proc/self ] || exit 3
for f in /proc/[0-9]*/cmdline; do { tr '\\0' ' ' < "$f"; } 2>/dev/null | grep -q -- '${INSTALL_PATTERN}' && exit 0; done
exit 1`,
];

/**
 * Whether the offline install runs in workspace `workspaceId`'s pod (INSTALL_PROBE), as an exec a job or launcher that exited may
 * have left; a string, why the check could not tell. Throws when the exec cannot run.
 */
async function installRunning(db: Db, api: KubeApi, workspaceId: number): Promise<boolean | string> {
  const x = await execInWorkspace(db, api, workspaceId, INSTALL_PROBE, { maxOut: 4096, timeoutMs: 30_000 });
  if (x.exitCode === 0) return true;
  if (x.exitCode === 1) return false;
  return `the check for a running install in the workspace pod could not tell (${x.exitCode === null ? "no exit status" : `exit ${x.exitCode}`}${x.error ? `: ${cleanOutput(Buffer.from(x.error)).slice(0, 200)}` : ""})`;
}

/**
 * Releases seed fetch row `r` of workspace `workspaceId`, whose holder `r.held_by` has exited (or is an earlier process of this
 * one's id), for a reseed: claims the row for this process and drops the launcher's mark, so a takeover by another process (a job's
 * relay, the launcher's pass) stops here and its fetch pod is not deleted under it; deletes the row's fetch pods (named after the workspace's pod, or an earlier one, and the row) and waits until
 * they are gone; in a Node workspace checks that no offline install still runs in the workspace pod, which the dead job's exec may
 * have left; then fails the row, unless another process took it over meanwhile. Returns true when the row no longer holds the
 * reseed; false when it still does for a reason that is no fault (the row ended, was taken over, or an install still runs); a
 * string, why it could not be released. Either keeps the wait, and the next poll reads the row again.
 */
async function releaseOrphanSeed(db: Db, api: KubeApi, workspaceId: number, r: { id: number; args: string; held_by: string | null }, pollMs: number, now: () => number): Promise<boolean | string> {
  const row = r.id;
  try {
    const w = await getWorkspace(db, workspaceId);
    if (!w) return false;
    const me = holderId();
    // The claim drops the launcher's mark: the release runs in a live job for a minute or more, and the launcher's pass must not take the row from it.
    const claim = { held_by: me, ...(launcherSeedFetch(r.args) && { args: JSON.stringify({ fetch: seedFetchDir(r.args) }) }) };
    if (!(await markCalls(db, [{ id: row, where: ["running"], heldBy: r.held_by, set: claim }])).has(row)) return false;
    const ns = envSettings((await loadEnvs(db, { ids: [w.env_id] }))[0] ?? { settings: null }).namespace;
    const pods = (await api.listPods(ns, fetchSelector(w.id))).map((p) => p.metadata.name).filter((n) => n.endsWith(`-fetch-${row}`));
    const stuck = await removePods(api, ns, w.id, pods, pollMs, now);
    if (stuck) return stuck;
    if (isNodeToolchain(w.toolchain)) {
      // A parked workspace has no pod to look in: its row keeps the deadline wait.
      if (w.state !== "ready" || !w.pod) return `the workspace is ${w.state}, so there is no pod to check for a running install`;
      const running = await installRunning(db, api, w.id);
      if (running === true) return false;
      if (typeof running === "string") return running;
    }
    // This process took the row over meanwhile (adoptSeedFetches): its fetch runs on it.
    if (ownRows.has(row)) return false;
    const moved = await markCalls(db, [{ id: row, where: ["running"], heldBy: me, set: { state: "failed", result: JSON.stringify({ output: ORPHAN_OUTPUT }), finished_at: new Date(now()).toISOString() } }]);
    return moved.has(row);
  } catch (e) {
    if (isFenced(e)) throw e;
    return cleanOutput(Buffer.from((e as Error)?.message ?? String(e))).slice(0, 300);
  }
}

/**
 * Waits until no seed fetch of the workspace runs, before something replaces its tree (a reseed): the launcher starts the fetch of
 * a rebuilt workspace in its own process, and its install, which no `ws` call stops, must not run under a reseed or beside the
 * fetch that follows it. A row left behind (its holder has exited, or names this process but runs no fetch here, as a reseed's release claims it) is not waited for (adoptSeedFetches takes it over), nor one past its deadline.
 * A launcher row whose launcher restarted on another machine is waited for until the new launcher's pass has taken it over and
 * its fetch has ended (adoptLauncherFetches).
 */
export async function seedFetchIdle(db: Db, workspaceId: number, o: { pollMs?: number; now?: () => number; stop?: () => Promise<void> } = {}): Promise<void> {
  const now = o.now ?? Date.now;
  for (;;) {
    const row = (await loadRunningSeeds(db, [workspaceId])).find((r) => seedFetchDir(r.args) !== null && !(r.held_by !== null && !ownRows.has(r.id) && (r.held_by === holderId() || holderGone(r.held_by))));
    if (!row || (row.deadline_at !== null && row.deadline_at < new Date(now()).toISOString())) return;
    await o.stop?.();
    await new Promise((r) => setTimeout(r, o.pollMs ?? SEED_POLL_MS));
  }
}

/**
 * A seed fetch row as latestSeedFetch reads it. `noMirror`: recorded by recordNoMirror; `dropped`: recorded for a seed that did not
 * make the workspace ready (dropSeedFetch). No fetch ran for either, nor for a done row recorded for a tree that needed none
 * (recordNoFetch), which reads as a fetch that succeeded.
 */
export type SeedFetchRow = { id: number; state: string; output: string; noMirror: boolean; dropped: boolean };

/** The workspace's latest seed fetch row, running or ended, or null when none was recorded. */
export async function latestSeedFetch(db: Db, workspaceId: number): Promise<SeedFetchRow | null> {
  const row = (await loadToolCalls(db, workspaceId, { tool: "seed" })).filter((r) => seedFetchDir(r.args) !== null).at(-1);
  if (!row) return null;
  let output = "";
  try {
    const o = JSON.parse(row.result ?? "{}") as { output?: unknown; text?: unknown };
    output = typeof o.output === "string" ? o.output : typeof o.text === "string" ? o.text : "";
  } catch { /* unreadable: no text */ }
  let noMirror = false;
  try {
    noMirror = (JSON.parse(row.args) as { mirror?: unknown }).mirror === "none";
  } catch { /* seedFetchDir read it */ }
  return { id: Number(row.id), state: row.state, output, noMirror, dropped: row.state === "failed" && output.startsWith(DROPPED) };
}

const failureResult = (note: string): string => `not run: AutoCraft's fetch of the workspace's dependencies failed; call it again to run it as the workspace is.\n\n${note}`;
const minutes = (ms: number): string => `${Math.max(0, Math.round(ms / 60_000))} min`;
const stillFetching = (ms: number): string =>
  `not run: the workspace's dependency install is still running (${minutes(ms)} so far), and this session shares the workspace with others, so it does not wait for it. Read the code with the other tools meanwhile, or call this again later.`;
const overdueResult = (ms: number): string =>
  `not run: AutoCraft's fetch of the workspace's dependencies did not finish within ${minutes(ms)}; call it again to run it as the workspace is, without waiting for the fetch.`;
