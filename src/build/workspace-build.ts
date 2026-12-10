// A session's heavy shell commands (workspace-cpu.ts isHeavyCommand) run in build pods of their own, so the workspace pod keeps
// its idle size for its whole life. The build pod (workspace-pods.ts workspaceBuildPodSpec) mounts the workspace's volume at
// the workspace's paths, on the workspace's node (the volume is local-path), and runs the command through the helper as
// `ws run <n> ... --build-pod`: the call's files (start, log, exit) are on the volume, so the workspace pod's helper reads the
// command's status and output exactly as for a command of its own, and the session's tool result is the same. The pod
// requests the repository's build size (buildSize) and ends when the command does.
//
// A command waits for its pod while the node has no room: the scheduler places it when room frees, and the wait is named in
// the call's progress and in its result ("waiting for cluster room on <node>"); no limit of the job's fails it. One workspace
// runs one build pod at a time: a heavy command waits for the workspace's other one to end. A heavy command of an agent
// workspace (opened through the MCP Connector) first waits for a slot of the agent build share (agent-build-slots.ts), named
// with its place in line; its pod carries the agent's label and, under `workspacePriority` `craft`, a priority class above
// AutoCraft's own build pods (under `cluster-default` it names none and waits behind them). A command
// that starts an app or a server (`cargo run`) stays in the workspace pod, raised in place as before (workspace-cpu.ts), since
// the session reaches what it starts from the workspace: windows on its display, ports on its localhost. So does every heavy
// command while the setting workspace_build_pods is off, in a workspace pod whose helper predates build pods, and when the
// session passes in_workspace.
//
// A build pod that cannot start on the workspace's node (Unschedulable for a minute, or the node cordoned or not ready when the
// command starts) may run on another node instead: workspace-move.ts copies a snapshot of the working tree into a pod pinned to
// a node that holds the repository's warm cache and copies the call's files back (and a Cargo.lock cargo rewrote), for cargo
// check, clippy, test and `fmt --check` commands. AutoCraft picks that node because the warm cache's claim pins every pod that mounts it to its node. startBuildPod starts the
// watch of each pod it makes; the waits it names show in the call's progress like the waits for the workspace's node.
import type { Db } from "../db/index.ts";
import { envVar } from "../env.ts";
import { loadEnvs } from "../data/build/index.ts";
import type { RepoSizing } from "../data/build/index.ts";
import { readConfig, SETTINGS } from "../data/control/index.ts";
import { effect } from "../db/effects.ts";
import { envSettings } from "./envs.ts";
import { KubeError, type KPod, type KubeApi } from "./kube-api.ts";
import { PULL_LIMIT_MS, PULL_REASONS, quantity, stepMemory, type KubeSettings } from "./pods.ts";
import { repoSizing } from "./sizing.ts";
import { WS_POD_PATH } from "./workspace.ts";
import { heavyCpuM, isHeavyCommand } from "./workspace-cpu.ts";
import { ciLayoutOf, workspaceImages } from "./workspace-launch.ts";
import { haltMove, finishMoved, moveNote, moveWait, remakeWait, remakingCalls, watchBuild, watched } from "./workspace-move.ts";
import { BUILD_CALL_LABEL, BUILD_CONTAINER, buildPodName, buildReseeds, buildSelector, MOVED_LABEL, workspaceBuildPodSpec, workspacePriorityClass, type BuildPodSize } from "./workspace-pods.ts";
import { agentLoginOf, keepAgentBuildSlot, releaseAgentBuildSlot, slotWaitText, takeAgentBuildSlot } from "./agent-build-slots.ts";
import { cleanOutput, execHelper, getWorkspace, splitHeader, type WorkspaceRow, type WsRaw } from "./workspaces.ts";

const POLL_MS = 2000;

// Commands that start an app or a server, which the session reaches from the workspace (windows on its display, ports on its
// localhost), and commands that send something to the shell's background (`&`, not `&&`, `>&` or `&>`).
const STARTS_APP: readonly RegExp[] = [
  /\bcargo(?:\s+(?:\+\S+|-\S+))*\s+(?:run|r)\b/,
  /\b(?:npm|pnpm|yarn|bun)(?:\s+-\S+)*\s+(?:run\s+)?(?:start|dev|serve|preview|watch)\b/,
  /(?:^|[\s;&|(])(?:make|just)(?:\s+-\S+)*\s+(?:run|serve|dev|start|watch)\b/,
  /\bgo\s+run\b/,
  /(?:^|[^&>|<0-9])&(?![&>])/,
];

/**
 * Whether a shell command runs in a build pod: a heavy one that starts no app or server and sends nothing to the background,
 * unless the session asked for the workspace (`in_workspace`).
 */
export const runsInBuildPod = (command: string, inWorkspace = false): boolean =>
  !inWorkspace && isHeavyCommand(command) && !STARTS_APP.some((re) => re.test(command));

/** Whether heavy commands run in build pods now (the setting workspace_build_pods). */
export async function buildPodsOn(db: Db): Promise<boolean> {
  return (await readConfig(db, [SETTINGS.workspaceBuildPods.name])).workspaceBuildPods;
}

/**
 * A build pod's size from the repository's measured builds: the CPU request is heavyCpuM (its largest measured step, at least
 * the environment's step cpuRequest), the limit twice that, at most the environment's cpuLimit; the memory request is the
 * repository's step memory and the limit the larger of its step limit and the workspace's memory limit, so a command has at
 * least the room it had in the workspace. Jobs and test threads: the request's cores.
 */
export function buildSize(s: KubeSettings, sizing: Pick<RepoSizing, "cpu" | "memory">): BuildPodSize {
  const cpuM = heavyCpuM(s, sizing.cpu);
  const cpuLimitM = Math.max(cpuM, Math.min(2 * cpuM, Math.ceil(quantity(s.cpuLimit) * 1000)));
  const mem = stepMemory(s, sizing.memory ?? { requestBytes: quantity(s.memoryRequest), limitBytes: quantity(s.memoryLimit) });
  const limit = Math.max(quantity(mem.limit), quantity(s.workspaceMemoryLimit), quantity(mem.request));
  return { cpuM, cpuLimitM, memoryRequest: mem.request, memoryLimit: String(Math.ceil(limit)), threads: Math.max(1, Math.ceil(cpuM / 1000)) };
}

export type BuildIo = { db: Db; api: KubeApi; workspaceId: number };
/** Called with what a command waits for, each time the job looks; the caller records it (the call's progress). */
export type OnWait = (why: string) => Promise<void>;
/** A failure before the command ran: `infra` when AutoCraft's systems failed, not the session's command. */
export type BuildFailure = { text: string; isError: true; infra?: true };

const failed = (text: string, infra = true): BuildFailure => ({ text: `failed: ${text}`, isError: true, ...(infra && { infra: true as const }) });
const errText = (e: unknown): string => cleanOutput(Buffer.from(e instanceof Error ? e.message : String(e))).slice(0, 300);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const live = (p: KPod): boolean => !p.metadata.deletionTimestamp && p.status?.phase !== "Succeeded" && p.status?.phase !== "Failed";
/** A `--since` past any log's end: a status call that returns only the header. */
export const NO_OUTPUT = "999999999999";

/** How long a build pod's call read as running is not read again (callsRunning). */
export const STATUS_EVERY_MS = 15_000;
/**
 * Per workspace, its build pods this process has seen Running, by name: their call number `n`, when their call's status was last
 * read (null: not yet) and whether it read as ended. Kept to the pods the workspace's last look listed as running; a workspace
 * that is gone or not ready has none.
 */
const runningPods = new Map<number, Map<string, { n: number; readAt: number | null; ended: boolean }>>();

/** Notes the pods of workspace `id` that run. */
function sawRunning(id: number, pods: readonly KPod[]): void {
  for (const p of pods) {
    if (p.status?.phase !== "Running" || p.metadata.deletionTimestamp) continue;
    let seen = runningPods.get(id);
    if (!seen) runningPods.set(id, seen = new Map());
    if (!seen.has(p.metadata.name)) seen.set(p.metadata.name, { n: Number(p.metadata.labels?.[BUILD_CALL_LABEL]), readAt: null, ended: false });
  }
}

/** Forgets the build pods this process saw running for workspace `id` (it ended, or its session is dropped). */
export function forgetBuildPods(id: number): void {
  runningPods.delete(id);
}

/** For tests: how many build pods of workspace `id` this process keeps as seen running. */
export const seenBuildPods = (id: number): number => runningPods.get(id)?.size ?? 0;

/**
 * Of `pods`, the build pods of workspace `io.workspaceId` that have not ended, the call numbers of those whose command may still
 * run. A pod whose command has ended stays Running until the kubelet sees its container exit, a few seconds after the session
 * read the end; it has nothing left to run, so it does not hold the next command back. Its call's status is read only for a pod
 * this process saw Running on an earlier look, at most every STATUS_EVERY_MS, so a long build waited behind costs few reads.
 * Only an exit the command wrote ends it: a workspace pod that starts again marks its unfinished calls killed (`ws init`) while
 * their build pods may still run them, so a killed call, and a status that cannot be read, count as running.
 */
async function callsRunning(io: BuildIo, pods: readonly KPod[], now: number = Date.now()): Promise<number[]> {
  const before = runningPods.get(io.workspaceId);
  const kept = new Map([...(before ?? [])].filter(([name]) => pods.some((p) => p.metadata.name === name)));
  // Updated in place before the reads below, which a forget of the workspace's pods may overtake: nothing is written back after them.
  if (before) {
    for (const name of [...before.keys()]) if (!kept.has(name)) before.delete(name);
    if (!before.size) runningPods.delete(io.workspaceId);
  }
  sawRunning(io.workspaceId, pods);
  const out: number[] = [];
  for (const p of pods) {
    const n = Number(p.metadata.labels?.[BUILD_CALL_LABEL]);
    const look = kept.get(p.metadata.name);
    if (p.status?.phase !== "Running" || !(n > 0) || !look) {
      out.push(n);
      continue;
    }
    if (look.ended) continue;
    if (look.readAt !== null && now - look.readAt < STATUS_EVERY_MS) {
      out.push(n);
      continue;
    }
    const st = await execHelper(io.db, io.api, io.workspaceId, ["status", String(n), "--since", NO_OUTPUT], { maxOut: 64 * 1024, timeoutMs: 30_000 }).catch(() => null);
    look.readAt = now;
    if (st?.header?.kind === "status" && (st.header.state === "exited" || st.header.state === "timed-out")) look.ended = true;
    else out.push(n);
  }
  return out;
}

/** The namespace of workspace `id`'s environment, its row, and the build pod of call `n`, or null. */
async function where(io: BuildIo) {
  const w = await getWorkspace(io.db, io.workspaceId);
  // A workspace that is gone or not ready has no build pods running (they end with its pod).
  if (!w || w.state !== "ready") forgetBuildPods(io.workspaceId);
  if (!w) return null;
  const s = envSettings((await loadEnvs(io.db, { ids: [w.env_id] }))[0] ?? { settings: null });
  return { w, s, ns: s.namespace };
}

/**
 * The build pod of call `n` of the workspace, or null (none, or one being deleted): its moved pod (workspace-move.ts) when it
 * has one, which takes over from the on-node pod.
 */
export async function buildPodOf(io: BuildIo, n: number): Promise<{ ns: string; pod: KPod; node: string | null } | null> {
  const at = await where(io);
  if (!at) return null;
  const pods = (await io.api.listPods(at.ns, buildSelector(io.workspaceId, n))).filter((p) => !p.metadata.deletionTimestamp);
  // Call n's pods that no longer run are forgotten, and with them a workspace whose last pod ended.
  const seen = runningPods.get(io.workspaceId);
  if (seen) {
    for (const [name, look] of seen) {
      if (look.n === n && !pods.some((p) => p.metadata.name === name && p.status?.phase === "Running")) seen.delete(name);
    }
    if (!seen.size) runningPods.delete(io.workspaceId);
  }
  sawRunning(io.workspaceId, pods);
  // A live moved pod has taken over; an ended one has not when the on-node pod still waits.
  const ended = (p: KPod) => p.status?.phase === "Succeeded" || p.status?.phase === "Failed";
  const moved = pods.find((p) => p.metadata.labels?.[MOVED_LABEL]);
  const onNode = pods.find((p) => !p.metadata.labels?.[MOVED_LABEL]);
  const pod = (moved && !ended(moved) ? moved : onNode) ?? moved;
  return pod ? { ns: at.ns, pod, node: pod.spec?.nodeName ?? pod.metadata.labels?.[MOVED_LABEL] ?? at.w.node } : null;
}

/** What a build pod that has not started its command waits for, or null once its main container runs or it ended. */
export function buildWait(p: KPod, node: string | null): string | null {
  if (p.status?.phase !== "Pending") return null;
  const sched = p.status.conditions?.find((c) => c.type === "PodScheduled");
  if (!p.spec?.nodeName && sched?.status !== "True") {
    const why = sched?.message ? ` (${cleanOutput(Buffer.from(sched.message)).slice(0, 200)})` : "";
    return `waiting for cluster room on ${node ?? "the workspace's node"}${why}`;
  }
  return `the build pod is starting on ${p.spec?.nodeName ?? node ?? "the workspace's node"}`;
}

/**
 * What call `n` waits for while its build pod `found` has not started it, or null once it runs: the move's wait for a moved
 * pod, else buildWait, with why the command does not move when it waits for the workspace's node.
 */
export function buildCallWait(io: BuildIo, n: number, found: { pod: KPod; node: string | null }): string | null {
  const moving = moveWait(io, n, found.pod);
  if (moving !== undefined) return moving;
  const why = buildWait(found.pod, found.node);
  const note = moveNote(io, n);
  return why && note ? `${why}; not moved to another node: ${note}` : why;
}

/** Starts the mover of call `n` again when `pod` is its moved pod and no mover in this process follows it (it gave up, or the job restarted). */
export function keepMoving(io: BuildIo, n: number, pod: KPod | undefined): void {
  if (pod?.metadata.labels?.[MOVED_LABEL] && !watched(io, n)) watchBuild(io, n);
}

/** For call `n` whose files show it running: a moved pod no mover in this process follows (the job restarted) gets one, so its files keep being copied back. */
export async function resumeMoved(io: BuildIo, n: number): Promise<void> {
  if (watched(io, n)) return;
  const found = await buildPodOf(io, n).catch(() => null);
  if (found?.pod.metadata.labels?.[MOVED_LABEL]) watchBuild(io, n);
}

// One heavy command of a workspace at a time: the cluster check in startBuildPod, the lane that keeps this process's check and
// create together, and the call per workspace whose create the namespace's quota holds back (it has no pod yet).
const lanes = new Map<number, Promise<unknown>>();
const quotaHeld = new Map<number, number>();
export async function inLane<T>(id: number, f: () => Promise<T>): Promise<T> {
  const prev = lanes.get(id) ?? Promise.resolve();
  const mine = prev.catch(() => {}).then(f);
  lanes.set(id, mine);
  try {
    return await mine;
  } finally {
    if (lanes.get(id) === mine) lanes.delete(id);
  }
}

/** A pod create the namespace's ResourceQuota refused: a wait for capacity, as the build launcher counts it. */
const quotaRefused = (e: unknown): boolean => e instanceof KubeError && e.status === 403 && /exceeded quota/i.test(e.message);
/** A pod create refused because the cluster has no such priority class. */
const noPriorityClass = (e: unknown): boolean => e instanceof KubeError && /no PriorityClass with name/i.test(e.message);

/** A build call as its pod runs it (buildCallOf): call number, limit, working directory, command text and stdin file on the volume. */
export type BuildCall = { n: number; limitSec: number; cwd: string; command: string; stdinFile: string | null };

/**
 * The on-node build pod of `call` of workspace `w`: its name (buildPodName), its spec (the workspace's images, the repository's
 * build size, the CI layout and an agent workspace's label and priority class) and `create`, which makes it, at the workspace's
 * priority on a cluster without the agent build pods' class. startBuildPod makes a command's pod with it, and the mover
 * (workspace-move.ts) makes the pod again when a move falls back to the workspace's node. Why not, when the workspace is not
 * ready or its environment has no image.
 */
export async function onNodeBuildPod(db: Db, w: WorkspaceRow, s: KubeSettings, call: BuildCall): Promise<{ name: string; spec: ReturnType<typeof workspaceBuildPodSpec>; agent: string | null; create(api: KubeApi, ns: string): Promise<void> } | string> {
  if (w.state !== "ready" || !w.pod || !w.pvc) return `the workspace is ${w.state}`;
  const images = workspaceImages(s, envVar("IMAGE") ?? null, w.toolchain);
  if (typeof images === "string") return images;
  const name = buildPodName(w.pod, call.n);
  const size = buildSize(s, await repoSizing(db, w.repo));
  const agent = agentLoginOf(w);
  const ci = ciLayoutOf(w);
  const spec = workspaceBuildPodSpec({ s, envId: w.env_id, id: w.id, ...images, toolchain: w.toolchain, name, pvc: w.pvc, ...(ci ? { ci } : {}), ...call, size, ...(agent !== null && { agent }) });
  // A cluster without the agent build pods' priority class runs them at the workspace's. A pod that names no class
  // (`workspacePriority` cluster-default) is never given one.
  const create = async (api: KubeApi, ns: string): Promise<void> => {
    try {
      await api.createPod(ns, spec);
    } catch (e) {
      if (agent === null || !spec.spec.priorityClassName || !noPriorityClass(e)) throw e;
      await api.createPod(ns, { ...spec, spec: { ...spec.spec, ...workspacePriorityClass(s) } });
    }
  };
  return { name, spec, agent, create };
}

/**
 * A heavy shell command: call number, limit, working directory, command text and stdin, as the shell tool got them. `stdinKept`:
 * the command has stdin, which an earlier look already wrote to the volume (a command a restarted job makes the pod of again).
 */
export type BuildCommand = { n: number; limitSec: number; cwd: string; command: string; stdin?: string; stdinKept?: true };

/**
 * A wait handed back at its bound: what it waits for; behind the workspace's other build command, `behind` holds that command's
 * call numbers; for quota, `quota` is set, and for a slot of the agent build share `slot`: the caller may go on creating the pod
 * (startBuildPod with no bound), and the command keeps its place in line; `at` is then the tree it was queued for.
 */
export type Bounded = { bound: string; behind?: number[]; quota?: true; slot?: true; at?: BuildTree };
/**
 * The tree a handed-off command (quota, agent build slot) was queued for: the workspace's pod and the base commit and restore
 * time of its tree. A park and resume, or a restore, gives the workspace a new pod; a reseed a new restore time.
 */
export type BuildTree = { pod: string; baseCommit: string | null; restoredAt: string | null };

/**
 * Why a command queued for tree `at` of workspace `io` must not run now, or null: the workspace is gone or not ready, it moved
 * to a new pod, or it was set to a new commit. A wait lost in a restart did not see the change happen.
 */
export async function buildTreeChange(io: BuildIo, at: BuildTree): Promise<string | null> {
  const w = await getWorkspace(io.db, io.workspaceId);
  if (!w || w.state !== "ready") return `not run: the workspace was ${w?.state ?? "removed"} before the command's build pod was made`;
  if (w.pod !== at.pod) return "not run: the workspace moved to a new pod before the command's build pod was made";
  if (w.base_commit !== at.baseCommit || w.restored_at !== at.restoredAt) return "not run: the workspace was set to a new commit before the command's build pod was made";
  return null;
}
/** A build pod made (or found): `slot` when it holds a slot of the agent build share, which the command's end gives back. */
export type BuildStarted = { ns: string; name: string; slot?: true };

/**
 * Starts the build pod of command `c` (or finds the one a job that restarted made). Waits first, naming each wait, while another
 * build pod of the workspace has not ended, while an agent workspace's command has no slot of the agent build share (it asks
 * again at each look, keeping its place), and while the namespace's quota refuses the pod (the create is tried again at each
 * look). At `until` (ms) such a wait ends without a pod (Bounded); `stop` ends it at once. Returns once the pod exists;
 * awaitBuildStart waits for it to run. A command that ends here without a pod, other than by a handoff, gives its slot or place back.
 */
export async function startBuildPod(io: BuildIo, c: BuildCommand, onWait: OnWait, until = Infinity, stop: () => boolean = () => false): Promise<BuildStarted | BuildFailure | Bounded> {
  const at = await where(io);
  if (!at) return failed(`there is no workspace ${io.workspaceId}`);
  const { w, s, ns } = at;
  if (w.state !== "ready" || !w.pod || !w.pvc) return failed(`the workspace is ${w.state}`);
  const stdinFile: string | null = c.stdinKept || c.stdin !== undefined ? `/work/.ws/tmp/build-${c.n}.in` : null;
  const pod = await onNodeBuildPod(io.db, w, s, { n: c.n, limitSec: c.limitSec, cwd: c.cwd, command: c.command, stdinFile });
  if (typeof pod === "string") return failed(pod);
  if (c.stdin !== undefined && stdinFile) {
    const put = await execHelper(io.db, io.api, w.id, ["put", stdinFile], { stdin: Buffer.from(c.stdin), maxOut: 64 * 1024, timeoutMs: 60_000 });
    if (put.header?.kind !== "ok") return failed(`the command's stdin could not be written for its build pod: ${put.header?.kind === "error" ? put.header.message : put.error ?? "no answer"}`);
  }
  const { name, agent } = pod;
  const create = () => pod.create(io.api, ns);
  const made = (): BuildStarted => ({ ns, name, ...(agent !== null && { slot: true as const }) });
  const reseed = buildReseeds.get(w.id) ?? 0;
  let out: BuildStarted | BuildFailure | Bounded | null = null;
  let readFailing: number | null = null;
  // The last create ended in an answer that does not say whether the pod exists.
  let mayExist = false;
  try {
    for (;;) {
      if (stop()) {
        out = { text: "killed before its build pod was made; it never started", isError: true };
        break;
      }
      if ((buildReseeds.get(w.id) ?? 0) !== reseed) {
        out = { text: "not run: the workspace was set to a new commit before the command's build pod was made", isError: true };
        break;
      }
      let step: BuildStarted | BuildFailure | { others: number[] } | { quota: true } | { slot: string };
      try {
        step = await inLane(w.id, async (): Promise<typeof step> => {
          const pods = await io.api.listPods(ns, buildSelector(w.id));
          if ((buildReseeds.get(w.id) ?? 0) !== reseed) return { text: "not run: the workspace was set to a new commit before the command's build pod was made", isError: true };
          if (pods.some((p) => (p.metadata.name === name || p.metadata.labels?.[BUILD_CALL_LABEL] === String(c.n)) && !p.metadata.deletionTimestamp)) return made();
          const held = quotaHeld.get(w.id);
          const others = await callsRunning(io, pods.filter((p) => live(p) && p.metadata.name !== name));
          if (held !== undefined && held !== c.n) others.push(held);
          // A call whose mover makes its on-node pod again has no live pod meanwhile, yet holds the workspace's one build pod.
          for (const r of remakingCalls(io)) if (r !== c.n && !others.includes(r)) others.push(r);
          if (others.length) {
            // Still in line (or holding a granted slot until the other pod ends): the row's last ask moves on.
            if (agent !== null) await keepAgentBuildSlot(io.db, w.id, c.n);
            return { others: others.filter((x) => x > 0) };
          }
          if (agent !== null) {
            const t = await takeAgentBuildSlot(io.db, { workspaceId: w.id, n: c.n, envId: w.env_id, login: agent });
            if (!t.granted) return { slot: slotWaitText(t, agent) };
            // The grant was a database write: a reseed during it must still stop the pod.
            if ((buildReseeds.get(w.id) ?? 0) !== reseed) return { text: "not run: the workspace was set to a new commit before the command's build pod was made", isError: true };
          }
          effect("build-launch");
          try {
            await create();
          } catch (e) {
            if (quotaRefused(e)) {
              quotaHeld.set(w.id, c.n);
              return { quota: true };
            }
            if (!(e instanceof KubeError && e.status === 409)) {
              // An answer that is no refusal (a timeout, a dropped connection, a server error) may follow a create the API accepted:
              // the slot stays with the possible pod, and the launcher's pass gives it back once the pod ended or never came.
              if (!(e instanceof KubeError && e.status >= 400 && e.status < 500)) mayExist = true;
              return failed(`the build pod could not be started: ${errText(e)}`);
            }
          }
          return made();
        });
        readFailing = null;
      } catch (e) {
        // A failed read (the API server or the database busy or restarting) is read again; ten minutes of failures end the wait.
        readFailing ??= Date.now();
        if (Date.now() - readFailing > 10 * 60_000) {
          out = failed(`the build pods could not be read: ${errText(e)}`);
          break;
        }
        await pause(POLL_MS);
        continue;
      }
      if ("name" in step || "text" in step) {
        out = step;
        break;
      }
      const why = "quota" in step ? "waiting for build quota (the namespace's resource quota is used up)" : "slot" in step ? step.slot : "waiting for the workspace's other build command to end";
      if (Date.now() >= until) {
        const tree: BuildTree = { pod: w.pod, baseCommit: w.base_commit, restoredAt: w.restored_at };
        out = "quota" in step ? { bound: why, quota: true, at: tree } : "slot" in step ? { bound: why, slot: true, at: tree } : { bound: why, behind: step.others };
        break;
      }
      await onWait(why);
      const cur = await getWorkspace(io.db, w.id).catch(() => w);
      if (cur?.state !== "ready" || cur.pod !== w.pod) {
        out = failed(`the workspace was ${cur?.state ?? "removed"} while the command waited`);
        break;
      }
      await pause(POLL_MS);
    }
  } finally {
    // Kept only for a quota handoff, whose caller goes on creating; anything else (a result, a throw) lets the next command in.
    if (!(out && "quota" in out) && quotaHeld.get(w.id) === c.n) quotaHeld.delete(w.id);
    // The agent build share: a command with a pod keeps its slot until it ends, and a handoff keeps its slot or place; any other
    // end (stopped, reseeded, the workspace gone, a failure, a throw) gives them back.
    const handoff = !!out && "bound" in out && (out.quota === true || out.slot === true);
    if (agent !== null && !handoff && !mayExist && !(out && "name" in out)) {
      await releaseAgentBuildSlot(io.db, w.id, c.n).catch((e: unknown) => console.error(`workspace ${w.id} command ${c.n}: the agent build slot was not given back (the launcher's pass does): ${errText(e)}`));
    }
  }
  if (out && "name" in out) watchBuild(io, c.n);
  return out;
}

/**
 * Waits until build pod `name` runs its command (or ended), naming each wait through `onWait`. No limit of its own: a pod the
 * node has no room for waits until the scheduler places it. Fails when the pod is gone (other than while a move makes it
 * again, remakeWait), its image cannot be pulled, or the workspace left the pod the build pod was made for. `waitedMs`: how
 * long it waited, 0 when it was already running. At `until` (ms) a pod still waiting is left to start on its own and the wait
 * is handed back (Bounded).
 */
export async function awaitBuildStart(io: BuildIo, n: number, onWait: OnWait, until = Infinity, now: () => number = Date.now): Promise<{ waitedMs: number; lastWait: string | null } | BuildFailure | Bounded> {
  const from = now();
  let lastWait: string | null = null;
  let readFailing: number | null = null;
  for (;;) {
    let found: Awaited<ReturnType<typeof buildPodOf>>;
    let w: Awaited<ReturnType<typeof getWorkspace>>;
    try {
      found = await buildPodOf(io, n);
      w = await getWorkspace(io.db, io.workspaceId);
      readFailing = null;
    } catch (e) {
      // A failed read (the API server or the database busy or restarting) is read again; ten minutes of failures end the wait.
      readFailing ??= now();
      if (now() - readFailing > 10 * 60_000) return failed(`the build pod could not be read: ${errText(e)}`);
      await pause(POLL_MS);
      continue;
    }
    if (!found) {
      const remaking = remakeWait(io, n);
      if (remaking === null) return failed("the build pod is gone before the command started (the workspace was parked or ended, or the pod was deleted)");
      lastWait = remaking;
      if (now() >= until) return { bound: remaking };
      await onWait(remaking);
      await pause(POLL_MS);
      continue;
    }
    const why = buildCallWait(io, n, found);
    if (why === null) return { waitedMs: lastWait === null ? 0 : now() - from, lastWait };
    const pull = [...(found.pod.status?.initContainerStatuses ?? []), ...(found.pod.status?.containerStatuses ?? [])].find((x) => PULL_REASONS.has(x.state?.waiting?.reason ?? ""));
    const startedAt = Date.parse(found.pod.status?.startTime ?? "");
    // A moved pod's pulls are its mover's to judge: it falls back to the on-node pod or the next node.
    if (pull && !found.pod.metadata.labels?.[MOVED_LABEL] && Number.isFinite(startedAt) && now() - startedAt > PULL_LIMIT_MS) {
      await deleteCallPods(io, found.ns, n);
      return failed(`the build pod's container ${pull.name} could not start: ${pull.state!.waiting!.reason}`);
    }
    if (w?.state !== "ready" || !w.pod || !found.pod.metadata.name.startsWith(`${w.pod}-build-`)) {
      await deleteCallPods(io, found.ns, n);
      return failed(`the workspace was ${w?.state ?? "removed"} while the command waited for its build pod`);
    }
    lastWait = why;
    if (now() >= until) return { bound: why };
    await onWait(why);
    await pause(POLL_MS);
  }
}

/** Deletes every pod of call `n` (its on-node and moved pods). */
async function deleteCallPods(io: BuildIo, ns: string, n: number): Promise<void> {
  const pods = await io.api.listPods(ns, buildSelector(io.workspaceId, n)).catch(() => [] as KPod[]);
  for (const p of pods) await io.api.deletePod(ns, p.metadata.name).catch(() => {});
}

/** Why build pod `p` ended or is ending, for a command it did not finish. */
export const buildEnd = (p: KPod | undefined): string =>
  !p ? "the build pod is gone" : p.status?.reason === "DeadlineExceeded" ? "the build pod passed its deadline"
    : p.status?.reason === "Evicted" ? `the build pod was evicted${p.status.message ? ` (${cleanOutput(Buffer.from(p.status.message)).slice(0, 200)})` : ""}`
      : [...(p.status?.containerStatuses ?? [])].some((s) => s.state?.terminated?.reason === "OOMKilled") ? "the build pod ran out of memory (OOMKilled)"
        : p.metadata.deletionTimestamp ? "the build pod was deleted" : `the build pod ended (${p.status?.phase ?? "unknown"})`;

/** Marks call `n` killed on the volume unless it has an exit (`ws mark-killed` in the workspace pod), and returns its status. */
export async function markKilled(io: BuildIo, n: number): Promise<WsRaw> {
  return await execHelper(io.db, io.api, io.workspaceId, ["mark-killed", String(n)], { maxOut: 64 * 1024, timeoutMs: 30_000 });
}

/**
 * Stops the command of call `n` in its build pod: `ws kill` there while the pod runs (a moved pod's call end is then copied
 * back to the workspace, and any other pod of the call deleted). When the pod still waits, or its helper gives no status (the
 * call not started yet, a lost exec), every pod of the call is deleted at once and the call marked killed on the volume, so it
 * never runs on and its status says so. "none": the call has no live build pod. A move under way stops first; a call it left
 * with no pod (haltMove) is marked killed too.
 */
export async function stopBuildCall(io: BuildIo, n: number): Promise<WsRaw | "none"> {
  const podless = await haltMove(io, n);
  const at = await where(io);
  if (!at) return "none";
  const pods = (await io.api.listPods(at.ns, buildSelector(io.workspaceId, n))).filter((p) => !p.metadata.deletionTimestamp && live(p));
  if (!pods.length) return podless ? await markKilled(io, n) : "none";
  const running = pods.find((p) => p.metadata.labels?.[MOVED_LABEL] && p.status?.phase === "Running") ?? pods.find((p) => p.status?.phase === "Running");
  if (running) {
    try {
      const r = await io.api.exec(at.ns, running.metadata.name, BUILD_CONTAINER, [WS_POD_PATH, "kill", String(n)], { maxOut: 64 * 1024, timeoutMs: 30_000 });
      const raw: WsRaw = { ...splitHeader(r.stdout), stderr: cleanOutput(r.stderr).slice(0, 8192), truncated: r.truncated, ...(r.error !== undefined ? { error: r.error } : {}) };
      if (raw.header?.kind === "status" && (!running.metadata.labels?.[MOVED_LABEL] || await finishMoved(io, at.ns, running, n))) {
        for (const p of pods) if (p !== running) await io.api.deletePod(at.ns, p.metadata.name, { graceSec: 1 }).catch(() => {});
        return raw;
      }
    } catch {
      // Deleted below.
    }
  }
  // One second of grace: the pod object stays until its containers have stopped, so it is gone only when the command is.
  for (const p of pods) await io.api.deletePod(at.ns, p.metadata.name, { graceSec: 1 });
  return await markKilled(io, n);
}

// The workspace pods whose helper runs build pods' calls (`ws features` names build-pod), by pod name. A pod made before the
// helper had them keeps its commands in place: its helper could not mark a gone build pod's call ended.
const helperBuilds = new Map<string, boolean>();

/** Whether the helper in workspace `io`'s pod supports build pods; asked once per pod. */
export async function workspaceHelperBuilds(io: BuildIo): Promise<boolean> {
  const w = await getWorkspace(io.db, io.workspaceId);
  if (!w?.pod) return false;
  const known = helperBuilds.get(w.pod);
  if (known !== undefined) return known;
  const r = await execHelper(io.db, io.api, w.id, ["features"], { maxOut: 4096, timeoutMs: 30_000 });
  const yes = r.header?.kind === "ok" && r.header.fields.includes("build-pod");
  // A transport failure is asked again next time; a helper's answer (an old one refuses the subcommand) is kept.
  if (r.header) helperBuilds.set(w.pod, yes);
  return yes;
}
