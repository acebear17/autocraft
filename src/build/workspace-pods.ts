// The pod and volume of a workspace: one session's checkout, toolchain and virtual display in a kubernetes environment.
// Pod Security `restricted` with nothing added, no credentials and no network (craft.build/network=none). The source
// arrives over exec stdin; the helper `ws` (deploy/container/ws) is copied from the AutoCraft image by an init container.
// The labels are not the build tasks': the build launcher's orphan sweep deletes every autocraft-build pod it does not own.
import { mirrorParts, POD_UID, preferWorkers, quantity, type KubeSettings } from "./pods.ts";
import type { Res } from "./capacity.ts";
import { toolchainIdParts, warmCopyParts, warmNodeVolume, warmVerifyVolume, WARM_COPY_CONTAINER, type WarmUse } from "./warm-mount.ts";
import { TOOLCHAIN_ID_CONTAINER } from "../warm/toolchain.ts";
import { WS_IMAGE_PATH, WS_POD_PATH } from "./workspace.ts";
import { ciStepEnv, LAYOUT_SH, workspaceEnvHash, type WorkspacePrepared } from "./workspace-layout.ts";
import { isNodeToolchain, nodeFetchScript, nodeWorkspaceEnv, WORKSPACE_PNPM_DIRS } from "../worker/node.ts";

export const WORKSPACE_APP = "autocraft-workspace";
/**
 * The PriorityClass of workspace pods under `workspacePriority` `craft`: above every build pod's, never preempting, so a
 * session's pod waits for room.
 */
export const WORKSPACE_CLASS = "craft-workspace-v2";
/**
 * The PriorityClass of the short-lived pods a session starts for one command (build, moved build and fetch pods) under
 * `workspacePriority` `craft`: just below workspaces.
 */
export const SESSION_BUILD_CLASS = "craft-session-build";

/** A workspace pod's priority class part: WORKSPACE_CLASS, or none under `cluster-default` (the cluster's default priority). */
export const workspacePriorityClass = (s: KubeSettings): { priorityClassName?: string } =>
  (s.workspacePriority === "cluster-default" ? {} : { priorityClassName: WORKSPACE_CLASS });
/** A session's fetch, build or moved build pod's priority class part: SESSION_BUILD_CLASS, or none under `cluster-default`. */
export const sessionBuildPriorityClass = (s: KubeSettings): { priorityClassName?: string } =>
  (s.workspacePriority === "cluster-default" ? {} : { priorityClassName: SESSION_BUILD_CLASS });
export const WS_CONTAINER = "workspace";
const COPY_CONTAINER = "ws-helper";
const LAYOUT_CONTAINER = "ws-layout";
export const DEFAULT_WORKSPACE_DEADLINE_SEC = 4 * 3600;

export type WorkspaceLimits = { deadlineSec: number };

/** The first pod and volume of workspace `id`; a resume names its new ones with `incarnation`, so an old one still shutting down never blocks them. */
export const workspaceName = (id: number, incarnation?: string): string => (incarnation ? `ws-${id}-${incarnation}` : `ws-${id}`);
export const workspaceEnvSelector = (envId: string): string => `app.kubernetes.io/name=${WORKSPACE_APP},craft.build/env=${envId}`;
export const workspaceSelector = (id: number): string => `app.kubernetes.io/name=${WORKSPACE_APP},craft.build/workspace=${id}`;

const labels = (envId: string, id: number) => ({ "app.kubernetes.io/name": WORKSPACE_APP, "craft.build/env": envId, "craft.build/workspace": String(id), "craft.build/network": "none" });

const SECURITY = { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } };

/** What the session's tools expect: a home and caches on the volume, offline cargo, software Vulkan on display :0. */
export const workspaceEnv = (arch: KubeSettings["arch"]): Record<string, string> => ({
  HOME: "/work/home", CARGO_HOME: "/work/cargo", CARGO_TARGET_DIR: "/work/target", CARGO_NET_OFFLINE: "true",
  DISPLAY: ":0", XDG_RUNTIME_DIR: "/run/user", XDG_CACHE_HOME: "/tmp/cache",
  VK_ICD_FILENAMES: `/usr/share/vulkan/icd.d/lvp_icd.${arch}.json`, WGPU_BACKEND: "vulkan", LP_NUM_THREADS: "4",
});

/**
 * Layout 2 at the CI paths (src/build/workspace-layout.ts): the env with the gate's step env and the checkout path, but
 * incremental builds on. The session rebuilds its own crates after every edit, and without incremental each rebuild of a
 * large crate starts from nothing. Cargo turns incremental off for every non-local package whatever the env says, so the
 * fingerprints of the warm dependencies stay as the CI env built them. The dev profile stays as the gate has it, since a
 * change would rebuild every dependency; only the repository's own crates build at opt-level 0, through the cargo config
 * seeding writes (memberOptConfig). sccache passes incremental crates through uncached. The gate's checks before a push run
 * on a fresh build pod with the CI env as it is (src/task/gate.ts).
 */
export function workspaceEnvCi(arch: KubeSettings["arch"], prepared: WorkspacePrepared, checkout: string): Record<string, string> {
  const { CARGO_HOME: _home, CARGO_TARGET_DIR: _target, ...own } = workspaceEnv(arch);
  return { ...ciStepEnv(prepared), ...own, CARGO_INCREMENTAL: "1", CARGO_HOME: "/cache/cargo", WS_CHECKOUT: checkout };
}

/** First line of the cargo config seeding writes into the workspace's CARGO_HOME (memberOptConfig). */
export const MEMBER_OPT_MARK = "# AutoCraft: the repository's own crates build at opt-level 0 in this workspace; every other package keeps its profile";
/** Cargo's package names; anything else is left out of the config. */
const CRATE_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The cargo config that builds the workspace members of `metadata` (`cargo metadata --no-deps --format-version 1` output)
 * at opt-level 0: a named profile override per member. Every other package keeps exactly the settings it has, so warm
 * dependency builds stay fresh. A `package."*"` override would not do: it outranks `build-override`, so the build scripts and
 * proc macros of every dependency would be rebuilt whenever the dev profile's opt-level is not theirs. Null when the output
 * names no member.
 */
export function memberOptConfig(metadata: string): string | null {
  let m: { packages?: { id?: unknown; name?: unknown }[]; workspace_members?: unknown[] };
  try { m = JSON.parse(metadata) as typeof m; } catch { return null; }
  const members = new Set(Array.isArray(m.workspace_members) ? m.workspace_members : []);
  const names = [...new Set((Array.isArray(m.packages) ? m.packages : []).filter((p) => members.has(p?.id)).map((p) => p.name)
    .filter((n): n is string => typeof n === "string" && CRATE_NAME.test(n)))].sort();
  if (!names.length) return null;
  return [MEMBER_OPT_MARK, ...names.flatMap((n) => ["", `[profile.dev.package."${n}"]`, "opt-level = 0"]), ""].join("\n");
}

/** Writes stdin (memberOptConfig) to $CARGO_HOME/config.toml; exits 3 and writes nothing when a config there does not start with `$1` (MEMBER_OPT_MARK). */
export const MEMBER_OPT_SH = 'set -eu; h=${CARGO_HOME:?}; f="$h/config.toml"; if [ -e "$h/config" ] || { [ -e "$f" ] && [ "$(head -n 1 "$f")" != "$1" ]; }; then exit 3; fi; mkdir -p "$h"; cat > "$f.tmp"; mv "$f.tmp" "$f"';

/** `storageBytes`: a size that overrides the environment's (a warm target on the volume). */
export function workspacePvcSpec(s: KubeSettings, envId: string, id: number, name = workspaceName(id), storageBytes?: number) {
  return {
    apiVersion: "v1", kind: "PersistentVolumeClaim",
    metadata: { name, namespace: s.namespace, labels: labels(envId, id) },
    spec: { accessModes: ["ReadWriteOnce"], storageClassName: s.storageClass, resources: { requests: { storage: storageBytes ? String(storageBytes) : s.workspaceStorage } } },
  };
}

/** A layout-2 pod: the checkout path, the gate's inputs and the warm version it copies first (the target is always on the volume). */
export type WorkspaceCiLayout = { checkout: string; prepared: WorkspacePrepared; copy: WarmUse | null };

/** `toolchain`: the one the workspace was made with (workspaces.toolchain); a Node one adds the pnpm settings (nodeWorkspaceEnv). */
export type WorkspacePodCtx = { s: KubeSettings; envId: string; id: number; appImage: string; toolchainImage: string; toolchain: string; limits: WorkspaceLimits; pod?: string; pvc?: string; ci?: WorkspaceCiLayout };

/** Layout 2's mounts of the workspace volume at the CI paths, beside /work. */
const ciMounts = (ci: WorkspaceCiLayout | undefined): object[] => (ci ? [
  { name: "work", mountPath: ci.checkout, subPath: "checkout" },
  { name: "work", mountPath: `${ci.checkout}/target`, subPath: "cargo-target" },
  { name: "work", mountPath: "/cache", subPath: "cache" },
  ...ci.prepared.checkouts.filter((x) => x.ref).map((x) => ({ name: "work", mountPath: x.mount, subPath: `ext/${x.repo}`, readOnly: true })),
] : []);

const podEnv = (s: KubeSettings, ci: WorkspaceCiLayout | undefined, toolchain: string): Record<string, string> =>
  ({ ...(ci ? workspaceEnvCi(s.arch, ci.prepared, ci.checkout) : workspaceEnv(s.arch)), ...(isNodeToolchain(toolchain) ? nodeWorkspaceEnv() : {}) });

/**
 * What one workspace pod asks of a node and counts against a quota (src/build/capacity.ts Res): its main container's requests,
 * limits and ephemeral storage. The init containers run before it and ask for less.
 */
export function workspaceRequest(s: KubeSettings): Res {
  const cpu = (q: string) => Math.round(quantity(q) * 1000) || 0, bytes = (q: string) => Math.round(quantity(q)) || 0;
  return {
    cpu: cpu(s.workspaceCpuRequest), mem: bytes(s.workspaceMemoryRequest), limCpu: cpu(s.workspaceCpuLimit), limMem: bytes(s.workspaceMemoryLimit),
    ephReq: bytes(s.workspaceEphemeralRequest), ephLim: bytes(s.workspaceEphemeralLimit),
  };
}

const HELPER_RESOURCES = { requests: { cpu: "100m", memory: "64Mi", "ephemeral-storage": "64Mi" }, limits: { cpu: "1", memory: "256Mi", "ephemeral-storage": "256Mi" } };

/** The init container that copies the helper `ws` from the AutoCraft image to the pod's ws-bin volume. */
const helperContainer = (appImage: string) => ({
  name: COPY_CONTAINER, image: appImage, imagePullPolicy: "IfNotPresent",
  command: ["cp", WS_IMAGE_PATH, WS_POD_PATH],
  resources: HELPER_RESOURCES,
  securityContext: SECURITY,
  volumeMounts: [{ name: "ws-bin", mountPath: "/opt/ws" }],
});

const podSecurity = { runAsNonRoot: true, runAsUser: POD_UID, runAsGroup: POD_UID, fsGroup: POD_UID, seccompProfile: { type: "RuntimeDefault" } };

/** Layout 2's init container that prepares the volume's dirs and links before anything mounts its subPaths (LAYOUT_SH). */
const layoutContainer = (ci: WorkspaceCiLayout, toolchainImage: string) => ({
  name: LAYOUT_CONTAINER, image: toolchainImage, imagePullPolicy: "IfNotPresent",
  command: ["/bin/sh", "-c", LAYOUT_SH, "layout", ci.checkout, ...ci.prepared.checkouts.filter((x) => x.ref).map((x) => x.repo)],
  resources: HELPER_RESOURCES, securityContext: SECURITY,
  volumeMounts: [{ name: "work", mountPath: "/work" }],
});

/**
 * The init containers that copy warm version `use` into the target (`target`, mounted at the checkout's target) and CARGO_HOME
 * before the checkout arrives (its mtimes are set once it does). A copy of CARGO_HOME only does not check the toolchain, so it
 * needs no toolchain-id. `cargoLock`: what the checkout's Cargo.lock must hash to for a volume-backed target.
 */
function warmCopyContainers(s: KubeSettings, use: WarmUse, o: { ci: WorkspaceCiLayout; appImage: string; toolchainImage: string; target: { name: string; subPath?: string }; cargoLock: string | null }) {
  const cargoOnly = use.cargoOnly === true;
  return [...(cargoOnly ? [] : [{
    name: TOOLCHAIN_ID_CONTAINER, image: o.toolchainImage, imagePullPolicy: "IfNotPresent",
    ...toolchainIdParts([{ name: "tmp", mountPath: "/tmp" }]),
    resources: HELPER_RESOURCES, securityContext: SECURITY,
  }]), {
    name: WARM_COPY_CONTAINER, image: o.appImage, imagePullPolicy: "IfNotPresent",
    ...warmCopyParts(use, {
      checkout: o.ci.checkout, image: o.toolchainImage, envHash: workspaceEnvHash(o.ci.prepared), targetVolume: o.target, tmpVolume: "tmp", cargoOnly,
      env: { ...(o.cargoLock ? { AUTOCRAFT_WARM_CARGO_LOCK: o.cargoLock } : {}), AUTOCRAFT_WARM_MTIMES: "later" },
    }),
    resources: {
      requests: { cpu: "500m", memory: "1Gi", "ephemeral-storage": "64Mi" },
      limits: { cpu: s.workspaceCpuLimit, memory: "2Gi", "ephemeral-storage": "256Mi" },
    },
    securityContext: SECURITY,
  }];
}

export function workspacePodSpec(c: WorkspacePodCtx) {
  const { s, ci } = c;
  const env = podEnv(s, ci, c.toolchain);
  const helper = helperContainer(c.appImage);
  const layout = ci ? [layoutContainer(ci, c.toolchainImage)] : [];
  const copy = ci?.copy ? warmCopyContainers(s, ci.copy, { ci, appImage: c.appImage, toolchainImage: c.toolchainImage, target: { name: "work", subPath: "cargo-target" }, cargoLock: ci.prepared.cargoLock }) : [];
  return {
    apiVersion: "v1", kind: "Pod",
    metadata: { name: c.pod ?? workspaceName(c.id), namespace: s.namespace, labels: labels(c.envId, c.id) },
    spec: {
      restartPolicy: "Never", automountServiceAccountToken: false, enableServiceLinks: false,
      activeDeadlineSeconds: Math.max(300, Math.round(c.limits.deadlineSec)), terminationGracePeriodSeconds: 10,
      ...workspacePriorityClass(s),
      nodeSelector: { "kubernetes.io/arch": s.arch === "aarch64" ? "arm64" : "amd64" },
      ...(s.runtimeClassName ? { runtimeClassName: s.runtimeClassName } : {}),
      securityContext: podSecurity,
      // A parked workspace's next pod lands on its volume's node by itself: local-path pins the volume there. A pod that
      // copies a warm version mounts that node's warm claim, which pins it to that node.
      affinity: preferWorkers({
        podAntiAffinity: {
          preferredDuringSchedulingIgnoredDuringExecution: [{
            weight: 50,
            podAffinityTerm: { labelSelector: { matchLabels: { "app.kubernetes.io/name": WORKSPACE_APP } }, topologyKey: "kubernetes.io/hostname" },
          }],
        },
      }),
      volumes: [
        { name: "work", persistentVolumeClaim: { claimName: c.pvc ?? workspaceName(c.id) } },
        { name: "ws-bin", emptyDir: { sizeLimit: "16Mi" } },
        { name: "tmp", emptyDir: { sizeLimit: s.workspaceEphemeralLimit } },
        { name: "run-user", emptyDir: { medium: "Memory", sizeLimit: "64Mi" } },
        ...(ci?.copy ? [warmNodeVolume(ci.copy), warmVerifyVolume()] : []),
      ],
      initContainers: [helper, ...layout, ...copy],
      containers: [{
        name: WS_CONTAINER, image: c.toolchainImage, imagePullPolicy: "IfNotPresent",
        command: [WS_POD_PATH, "init"],
        // /work, not /work/src: the runtime would create a missing working directory as root, and `ws untar` writes there.
        workingDir: "/work",
        env: Object.entries(env).map(([name, value]) => ({ name, value })),
        resources: {
          requests: { cpu: s.workspaceCpuRequest, memory: s.workspaceMemoryRequest, "ephemeral-storage": s.workspaceEphemeralRequest },
          limits: { cpu: s.workspaceCpuLimit, memory: s.workspaceMemoryLimit, "ephemeral-storage": s.workspaceEphemeralLimit },
        },
        securityContext: SECURITY,
        volumeMounts: [
          { name: "work", mountPath: "/work" },
          { name: "ws-bin", mountPath: "/opt/ws", readOnly: true },
          { name: "tmp", mountPath: "/tmp" },
          { name: "run-user", mountPath: "/run/user" },
          ...ciMounts(ci),
        ],
      }],
    },
  };
}


// ---- the dependency fetch -----------------------------------------------------------------------------------------

export const FETCH_CONTAINER = "fetch";
/** cargo fetch's own time limit in the fetch pod. */
export const FETCH_LIMIT_SEC = 600;
/** The fetch pod's deadline from its start: the mirror wait (30 s) and cargo fetch, with room to spare. */
export const FETCH_DEADLINE_SEC = FETCH_LIMIT_SEC + 120;
/** How long a fetch pod may wait to be scheduled and start. */
export const FETCH_START_MS = 3 * 60_000;
/** The launcher deletes a fetch pod older than this, whatever its workspace's state. */
export const FETCH_KEEP_MS = FETCH_START_MS + FETCH_DEADLINE_SEC * 1000 + 60_000;
/** Bytes of cargo's output the fetch pod prints: the end of it. */
export const FETCH_LOG_TAIL = 16 * 1024;
export const FETCH_LABEL = "craft.build/workspace-fetch";

/** The Node fetch pod's exit code when the tree could not be copied to its /tmp (NODE_FETCH_SH). */
export const NODE_COPY_EXIT = 5;

/**
 * A Node workspace's fetch (nodeFetchScript), `$1` the directory, `$2` the script and `$3` its virtual store: the tree without node_modules and .git
 * is copied to the pod's own /tmp and fetched there, so the pnpmfile's removal never touches the session's tree, and the
 * store and cache on the volume (WORKSPACE_PNPM_DIRS) get the packages. With `$4` = resolve the script first resolves
 * pnpm-lock.yaml, and on success that file replaces the tree's (removed first, so a symbolic link there is not followed).
 * Prints the end of pnpm's output and exits with its code (124: the time limit; NODE_COPY_EXIT: the tree was not copied).
 */
export const NODE_FETCH_SH = `rm -rf /tmp/src "$3" && mkdir /tmp/src || exit ${NODE_COPY_EXIT}
tar -C "$1" -c --exclude=node_modules --exclude=.git . | tar -C /tmp/src -x || exit ${NODE_COPY_EXIT}
timeout -k 10 ${FETCH_LIMIT_SEC} sh -c "$2" >/tmp/fetch.log 2>&1
rc=$?
rm -rf "$3"
if [ $rc -eq 0 ] && [ "$4" = resolve ]; then rm -f "$1/pnpm-lock.yaml" && cp /tmp/src/pnpm-lock.yaml "$1/pnpm-lock.yaml" || rc=3; fi
tail -c ${FETCH_LOG_TAIL} /tmp/fetch.log
exit $rc`;
/** Where a Node workspace's fetch links its packages: on the volume beside the store, so they are hard links, not copies in /tmp; removed after the fetch. */
const NODE_FETCH_VIRTUAL_STORE = "/work/pnpm/fetch-links";

/** `$1` is the directory to fetch in. Prints the end of cargo's output and exits with cargo's code (124: the time limit). */
export const FETCH_SH = `cd "$1" || exit 2
timeout -k 10 ${FETCH_LIMIT_SEC} cargo fetch >/tmp/fetch.log 2>&1
rc=$?
tail -c ${FETCH_LOG_TAIL} /tmp/fetch.log
exit $rc`;

/**
 * The fetch pod of workspace call `row` (or of a stable suffix, one pod per workspace), named after the workspace's pod: a job
 * that restarts mid-fetch finds it again.
 */
export const fetchPodName = (pod: string, row: number | string): string => `${pod}-fetch-${row}`;
export const fetchSelector = (id: number): string => `app.kubernetes.io/name=${WORKSPACE_APP},${FETCH_LABEL}=${id}`;

/**
 * Whether the launcher keeps fetch pod `p`: its workspace is ready on the pod it is named after, and it is younger than
 * FETCH_KEEP_MS. A workspace parked, ended or resumed on a new pod loses its fetch pod at the next pass.
 */
export function fetchPodKept(p: { metadata: { name: string; labels?: Record<string, string>; creationTimestamp?: string } }, rows: { id: number; state: string; pod: string | null }[], now: number): boolean {
  const id = p.metadata.labels?.[FETCH_LABEL];
  const w = id ? rows.find((r) => String(r.id) === id && r.state === "ready") : undefined;
  const created = Date.parse(p.metadata.creationTimestamp ?? "");
  return !!w?.pod && p.metadata.name.startsWith(`${w.pod}-fetch-`) && now - created < FETCH_KEEP_MS;
}

/**
 * `command`: what the pod runs, `fetchCommand` (cargo fetch), `nodeFetchCommand` or the upstream clones' script (src/task/upstreams.ts).
 * `network`: `mirror` (the default) reaches the crate mirror only; `fetch` is a build task's fetch class, the public package
 * registries, for nodeFetchCommand alone, whose fetch runs no repository code.
 */
export type FetchPodCtx = { s: KubeSettings; envId: string; id: number; appImage: string; toolchainImage: string; toolchain: string; name: string; pvc: string; ci?: WorkspaceCiLayout; command: string[]; network?: "mirror" | "fetch" };

/** The fetch pod's command that runs `cargo fetch` in `dir`, a path in the workspace. */
export const fetchCommand = (dir: string): string[] => ["/bin/sh", "-c", FETCH_SH, "fetch", dir];

/**
 * The fetch pod's command that fetches the packages of the Node tree at `dir`, a path in the workspace (NODE_FETCH_SH);
 * `resolve`: pnpm-lock.yaml is resolved again first and written back to the tree.
 */
export const nodeFetchCommand = (dir: string, resolve = false): string[] =>
  ["/bin/sh", "-c", NODE_FETCH_SH, "fetch", dir, nodeFetchScript("/tmp/src", WORKSPACE_PNPM_DIRS, { virtualStore: NODE_FETCH_VIRTUAL_STORE, resolve }), NODE_FETCH_VIRTUAL_STORE, resolve ? "resolve" : ""];

/**
 * A short-lived pod with network `mirror` (or `fetch`, FetchPodCtx) on the workspace's volume, at the workspace's paths and env (without
 * CARGO_NET_OFFLINE and the display, with HOME=/tmp and no global or system git config), that runs `command`. Its mirror parts are a build pod's (mirrorParts):
 * crates.io and GitHub resolve to the crate mirror and nothing else is reachable. A `fetch` pod has no mirror parts: the
 * build namespace's policy for that class lets it reach the public registries. The volume is local-path, so the pod runs
 * on the workspace's node beside its pod.
 */
export function workspaceFetchPodSpec(c: FetchPodCtx) {
  const { s, ci } = c;
  const network = c.network ?? "mirror";
  const m = network === "mirror" ? mirrorParts(s, c.appImage, "tmp") : { volume: null, mount: null, env: {}, wait: [], spec: {} };
  const { CARGO_NET_OFFLINE: _offline, DISPLAY: _display, XDG_RUNTIME_DIR: _run, VK_ICD_FILENAMES: _vk, WGPU_BACKEND: _wgpu, LP_NUM_THREADS: _lp, ...own } = podEnv(s, ci, c.toolchain);
  // HOME and the global and system git config the session could have written are not read: only the repository's own
  // config is, as in a build pod's mirror step, and the network policy bounds what it can reach.
  const env = { ...own, ...m.env, HOME: "/tmp", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  return {
    apiVersion: "v1", kind: "Pod",
    metadata: { name: c.name, namespace: s.namespace, labels: { "app.kubernetes.io/name": WORKSPACE_APP, "craft.build/env": c.envId, [FETCH_LABEL]: String(c.id), "craft.build/network": network } },
    spec: {
      restartPolicy: "Never", automountServiceAccountToken: false, enableServiceLinks: false,
      activeDeadlineSeconds: FETCH_DEADLINE_SEC, terminationGracePeriodSeconds: 5,
      ...sessionBuildPriorityClass(s),
      nodeSelector: { "kubernetes.io/arch": s.arch === "aarch64" ? "arm64" : "amd64" },
      affinity: preferWorkers(),
      ...(s.runtimeClassName ? { runtimeClassName: s.runtimeClassName } : {}),
      securityContext: podSecurity,
      volumes: [{ name: "work", persistentVolumeClaim: { claimName: c.pvc } }, { name: "tmp", emptyDir: { sizeLimit: "2Gi" } }, ...(m.volume ? [m.volume] : [])],
      ...(m.wait.length ? { initContainers: m.wait } : {}),
      containers: [{
        name: FETCH_CONTAINER, image: c.toolchainImage, imagePullPolicy: "IfNotPresent",
        command: c.command,
        workingDir: "/work",
        env: Object.entries(env).map(([name, value]) => ({ name, value })),
        // A fetch pod must run on its workspace's node (the volume is node-local), where the workspace pod already holds most CPU;
        // fetching is network-bound, so a small CPU request lets it schedule there and the limit still allows bursts.
        resources: {
          requests: { cpu: "50m", memory: "1Gi", "ephemeral-storage": "256Mi" },
          limits: { cpu: "2", memory: "4Gi", "ephemeral-storage": "2Gi" },
        },
        securityContext: SECURITY,
        volumeMounts: [{ name: "work", mountPath: "/work" }, { name: "tmp", mountPath: "/tmp" }, ...(m.mount ? [m.mount] : []), ...ciMounts(ci)],
      }],
      ...m.spec,
    },
  };
}


// ---- build pods ---------------------------------------------------------------------------------------------------

export const BUILD_CONTAINER = "build";
export const BUILD_LABEL = "craft.build/workspace-build";
export const BUILD_CALL_LABEL = "craft.build/build-call";
/** On the build pod of an agent workspace (src/build/agent-build-slots.ts): the login whose agent runs it. */
export const AGENT_BUILD_LABEL = "craft.build/agent-build";
/** How far past its command's own limit a build pod's deadline lies: the helper's kill grace, the image pull and the display. */
export const BUILD_DEADLINE_ROOM_SEC = 600;

/**
 * Per workspace id, how many times this process stopped its build pods for a reseed: a build pod not yet made when the count
 * moves is never made, so an old command cannot start on the new tree.
 */
export const buildReseeds = new Map<number, number>();

/** The build pod of `ws run` call `n` of the workspace whose pod is `pod`: a job that restarts finds it again by name. */
export const buildPodName = (pod: string, n: number): string => `${pod}-build-${n}`;
/** The build pods of workspace `id`, or the one of its call `n`. */
export const buildSelector = (id: number, n?: number): string =>
  `app.kubernetes.io/name=${WORKSPACE_APP},${BUILD_LABEL}=${id}${n !== undefined ? `,${BUILD_CALL_LABEL}=${n}` : ""}`;

/**
 * The build pod's command, `$1` the helper, `$2` the file its stdin comes from (/dev/null without one) and the rest `ws run`'s
 * arguments. A display of its own starts first when the image has Xvfb, as the workspace pod's `ws init` starts one, so tests
 * that open a window run as they do in the workspace. `ws run` runs the call in the foreground, so the pod ends when the
 * command does; its own exit status is non-zero only when it could not run the call. The shell is the container's first
 * process: SIGTERM (the pod deleted) kills the command's process group through `ws kill`, which a signal to `ws run` alone
 * would not reach (the command runs in a session of its own).
 */
const BUILD_XVFB_SH = `if command -v Xvfb >/dev/null 2>&1; then
  setsid Xvfb :0 -screen 0 2880x1800x24 -dpi 96 -nolisten tcp -noreset </dev/null >/dev/null 2>&1 &
  i=0; while [ ! -S /tmp/.X11-unix/X0 ] && [ $i -lt 40 ]; do sleep 0.05; i=$((i + 1)); done
fi
`;
const BUILD_RUN_SH = `trap '"$ws" kill "$n" >/dev/null 2>&1; exit 143' TERM INT
"$ws" run "$@" <"$in" &
wait $!
rc=$?
[ "$in" = /dev/null ] || rm -f "$in"
`;
export const BUILD_SH = `ws=$1; in=$2; n=$3; shift 2
${BUILD_XVFB_SH}${BUILD_RUN_SH}exit $rc`;

/** A build pod's size: CPU in millicores, memory as quantities, and the jobs and test threads its commands get. */
export type BuildPodSize = { cpuM: number; cpuLimitM: number; memoryRequest: string; memoryLimit: string; threads: number };

/**
 * `n`: the call number; `limitSec`, `cwd`, `command`: what `ws run` gets; `stdinFile`: a file on the volume with the command's
 * stdin, or null.
 */
export type BuildPodCtx = {
  s: KubeSettings; envId: string; id: number; appImage: string; toolchainImage: string; toolchain: string; name: string; pvc: string; ci?: WorkspaceCiLayout;
  n: number; limitSec: number; cwd: string; command: string; stdinFile: string | null; size: BuildPodSize;
  /** The login of an agent workspace: its build pod carries AGENT_BUILD_LABEL. */
  agent?: string;
};

/**
 * A short-lived pod on the workspace's volume that runs one heavy shell command of its session (src/build/workspace-build.ts):
 * the workspace pod's mounts, working directory, env, uid and network class (none), the session pods' priority (sessionBuildPriorityClass; an agent workspace's build
 * pod also carries its login's AGENT_BUILD_LABEL), no credentials and no service account token, with a CPU and memory request of its own (the repository's build size), so the workspace keeps its idle
 * size. The volume is local-path, so the scheduler puts it on the workspace's node, beside its pod. The command's call
 * files are on the volume, where the workspace pod's helper reads its status and output as for a command of its own.
 * CARGO_BUILD_JOBS and the test threads follow the request, unless the workspace's env sets them (a repository's CI that
 * runs its tests on one thread keeps that).
 */
export function workspaceBuildPodSpec(c: BuildPodCtx) {
  const { s, ci, size } = c;
  const threads = String(size.threads);
  const env = { CARGO_BUILD_JOBS: threads, RUST_TEST_THREADS: threads, NEXTEST_TEST_THREADS: threads, ...podEnv(s, ci, c.toolchain) };
  return {
    apiVersion: "v1", kind: "Pod",
    metadata: {
      name: c.name, namespace: s.namespace,
      labels: {
        "app.kubernetes.io/name": WORKSPACE_APP, "craft.build/env": c.envId, [BUILD_LABEL]: String(c.id), [BUILD_CALL_LABEL]: String(c.n), "craft.build/network": "none",
        ...(c.agent !== undefined && { [AGENT_BUILD_LABEL]: c.agent }),
      },
    },
    spec: {
      restartPolicy: "Never", automountServiceAccountToken: false, enableServiceLinks: false,
      activeDeadlineSeconds: c.limitSec + BUILD_DEADLINE_ROOM_SEC, terminationGracePeriodSeconds: 10,
      ...sessionBuildPriorityClass(s),
      nodeSelector: { "kubernetes.io/arch": s.arch === "aarch64" ? "arm64" : "amd64" },
      affinity: preferWorkers(),
      ...(s.runtimeClassName ? { runtimeClassName: s.runtimeClassName } : {}),
      securityContext: podSecurity,
      volumes: [
        { name: "work", persistentVolumeClaim: { claimName: c.pvc } },
        { name: "ws-bin", emptyDir: { sizeLimit: "16Mi" } },
        { name: "tmp", emptyDir: { sizeLimit: s.workspaceEphemeralLimit } },
        { name: "run-user", emptyDir: { medium: "Memory", sizeLimit: "64Mi" } },
      ],
      initContainers: [helperContainer(c.appImage)],
      containers: [{
        name: BUILD_CONTAINER, image: c.toolchainImage, imagePullPolicy: "IfNotPresent",
        command: ["/bin/sh", "-c", BUILD_SH, "build", WS_POD_PATH, c.stdinFile ?? "/dev/null", String(c.n), String(c.limitSec), "--cwd", c.cwd, "--build-pod", "--", "bash", "-c", c.command],
        workingDir: "/work",
        env: Object.entries(env).map(([name, value]) => ({ name, value })),
        resources: {
          requests: { cpu: `${size.cpuM}m`, memory: size.memoryRequest, "ephemeral-storage": s.workspaceEphemeralRequest },
          limits: { cpu: `${size.cpuLimitM}m`, memory: size.memoryLimit, "ephemeral-storage": s.workspaceEphemeralLimit },
        },
        securityContext: SECURITY,
        volumeMounts: [
          { name: "work", mountPath: "/work" },
          { name: "ws-bin", mountPath: "/opt/ws", readOnly: true },
          { name: "tmp", mountPath: "/tmp" },
          { name: "run-user", mountPath: "/run/user" },
          ...ciMounts(ci),
        ],
      }],
    },
  };
}

// ---- moved build pods (src/build/workspace-move.ts) ------------------------------------------------------------------

/** Label of a build pod that runs its call on another node than the workspace's: the node its warm claim pins it to. */
export const MOVED_LABEL = "craft.build/build-moved";
/** On a moved build pod's own volume: the working tree has arrived; the call's end has been copied back to the workspace. */
export const MOVED_TREE_FILE = "/work/.ws/tree.ok";
export const MOVED_RELAYED_FILE = "/work/.ws/relayed";
/** How long a moved build pod waits, after its command ended, for its call's end to be copied back before it ends anyway. */
export const MOVED_RELAY_WAIT_SEC = 600;
/** How long a moved build pod waits for the working tree before it ends without running the command. */
export const MOVED_TREE_WAIT_SEC = 900;
/** A moved build pod's deadline beyond a build pod's: the warm copy, the working tree's copy and the wait for the copy back. */
const MOVED_DEADLINE_ROOM_SEC = 900 + MOVED_TREE_WAIT_SEC + MOVED_RELAY_WAIT_SEC;

/**
 * A moved build pod's command: BUILD_SH's, after `$1` (MOVED_TREE_FILE), which the command waits for (at most
 * MOVED_TREE_WAIT_SEC, then the pod ends with 125 and never runs it), and `$2` (MOVED_RELAYED_FILE), which the pod waits for
 * after the command ended, so the call's files are still there to copy back.
 */
export const MOVED_SH = `ok=$1; relayed=$2; ws=$3; in=$4; n=$5; shift 4
i=0; while [ ! -e "$ok" ]; do [ $i -ge ${MOVED_TREE_WAIT_SEC * 5} ] && { echo "the working tree did not arrive" >&2; exit 125; }; sleep 0.2; i=$((i + 1)); done
${BUILD_XVFB_SH}${BUILD_RUN_SH}i=0; while [ ! -e "$relayed" ] && [ $i -lt ${MOVED_RELAY_WAIT_SEC * 5} ]; do sleep 0.2; i=$((i + 1)); done
exit $rc`;

/**
 * `container`: the on-node build pod's main container, whose image, env and resources the moved pod keeps; `appImage`: its
 * helper's image; `use`: the warm version on the chosen node; `storageBytes`: the size of the pod's own volume; `cargoLock`: the
 * sha256 the working tree's Cargo.lock has.
 */
export type MovedBuildPodCtx = {
  s: KubeSettings; name: string; labels: Record<string, string>; appImage: string; ci: WorkspaceCiLayout; use: WarmUse; storageBytes: number; cargoLock: string;
  container: { image: string; env?: unknown; resources?: { requests?: Record<string, string>; limits?: Record<string, string> } };
  n: number; limitSec: number; cwd: string; command: string; stdinFile: string | null;
};

/**
 * A build pod that runs one call of a workspace on another node (src/build/workspace-move.ts). The warm claim pins it to
 * `use.node`. It has a volume of its own (a generic ephemeral volume, created and deleted with the pod) in layout 2's shape: the
 * layout and warm-copy init containers fill its target and CARGO_HOME from that node's warm version, as a workspace pod's do,
 * and the job copies the working tree in over exec. Otherwise it is the on-node build pod: the same mounts, env, size, image,
 * uid, network class (none) and priority, no credentials and no service account token. The volume's claim carries none of the
 * labels the launchers' sweeps select, so only the pod's end deletes it.
 */
export function movedBuildPodSpec(c: MovedBuildPodCtx) {
  const { s, ci, use } = c;
  return {
    apiVersion: "v1", kind: "Pod",
    metadata: { name: c.name, namespace: s.namespace, labels: { ...c.labels, [MOVED_LABEL]: use.node } },
    spec: {
      restartPolicy: "Never", automountServiceAccountToken: false, enableServiceLinks: false,
      activeDeadlineSeconds: c.limitSec + BUILD_DEADLINE_ROOM_SEC + MOVED_DEADLINE_ROOM_SEC, terminationGracePeriodSeconds: 10,
      ...sessionBuildPriorityClass(s),
      nodeSelector: { "kubernetes.io/arch": s.arch === "aarch64" ? "arm64" : "amd64" },
      affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: "kubernetes.io/hostname", operator: "In", values: [use.node] }] }] } } },
      ...(s.runtimeClassName ? { runtimeClassName: s.runtimeClassName } : {}),
      securityContext: podSecurity,
      volumes: [
        {
          name: "work",
          ephemeral: { volumeClaimTemplate: { metadata: { labels: { [MOVED_LABEL]: use.node } }, spec: { accessModes: ["ReadWriteOnce"], storageClassName: s.storageClass, resources: { requests: { storage: String(c.storageBytes) } } } } },
        },
        { name: "ws-bin", emptyDir: { sizeLimit: "16Mi" } },
        { name: "tmp", emptyDir: { sizeLimit: s.workspaceEphemeralLimit } },
        { name: "run-user", emptyDir: { medium: "Memory", sizeLimit: "64Mi" } },
        warmNodeVolume(use), warmVerifyVolume(),
      ],
      initContainers: [
        helperContainer(c.appImage), layoutContainer(ci, c.container.image),
        ...warmCopyContainers(s, use, { ci, appImage: c.appImage, toolchainImage: c.container.image, target: { name: "work", subPath: "cargo-target" }, cargoLock: c.cargoLock }),
      ],
      containers: [{
        name: BUILD_CONTAINER, image: c.container.image, imagePullPolicy: "IfNotPresent",
        command: ["/bin/sh", "-c", MOVED_SH, "build", MOVED_TREE_FILE, MOVED_RELAYED_FILE, WS_POD_PATH, c.stdinFile ?? "/dev/null", String(c.n), String(c.limitSec), "--cwd", c.cwd, "--build-pod", "--", "bash", "-c", c.command],
        workingDir: "/work",
        env: c.container.env,
        resources: c.container.resources,
        securityContext: SECURITY,
        volumeMounts: [
          { name: "work", mountPath: "/work" },
          { name: "ws-bin", mountPath: "/opt/ws", readOnly: true },
          { name: "tmp", mountPath: "/tmp" },
          { name: "run-user", mountPath: "/run/user" },
          ...ciMounts(ci),
        ],
      }],
    },
  };
}

/** A build pod's call as its command names it: the call number, limit, working directory, command text and stdin file. */
export function buildCallOf(p: { spec?: { containers?: unknown[] } }): { n: number; limitSec: number; cwd: string; command: string; stdinFile: string | null } | null {
  const argv = (p.spec?.containers?.[0] as { command?: unknown } | undefined)?.command;
  if (!Array.isArray(argv) || !argv.every((a) => typeof a === "string")) return null;
  const a = argv as string[];
  const i = a.indexOf(WS_POD_PATH);
  const n = Number(a[i + 2]), limitSec = Number(a[i + 3]);
  if (i < 0 || a[i + 4] !== "--cwd" || a.at(-3) !== "bash" || a.at(-2) !== "-c" || !(n > 0) || !(limitSec > 0)) return null;
  return { n, limitSec, cwd: a[i + 5]!, command: a.at(-1)!, stdinFile: a[i + 1] === "/dev/null" ? null : a[i + 1]! };
}

/**
 * Whether the launcher keeps build pod `p`: its workspace is ready on the pod it is named after and the pod has not ended. A
 * workspace parked, ended or resumed on a new pod loses its build pods at the next pass, and an ended one is removed.
 */
export function buildPodKept(p: { metadata: { name: string; labels?: Record<string, string> }; status?: { phase?: string } }, rows: { id: number; state: string; pod: string | null }[]): boolean {
  const id = p.metadata.labels?.[BUILD_LABEL];
  const w = id ? rows.find((r) => String(r.id) === id && r.state === "ready") : undefined;
  const ended = p.status?.phase === "Succeeded" || p.status?.phase === "Failed";
  return !!w?.pod && p.metadata.name.startsWith(`${w.pod}-build-`) && !ended;
}
