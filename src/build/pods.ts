// Kubernetes build environments: settings, the stages of a task and the pod and volume specs.
//
// A task runs as a sequence of pods that share one volume (PVC) on a build node:
//   stage 0  task     AutoCraft image, network `api`: fetches the task with the pod key, writes /work/task.json; for a repo that is
//                     not public also the tar of its commit from AutoCraft's clone (src/build/clone-source.ts), with the same key
//   stage 1  source   AutoCraft image, network `fetch`: source (the public tarball, or unpacks the clone's tar), patch, CI gate
//                     inputs; reports them in its termination message
//   stage 2+ steps    toolchain image, one pod per run of consecutive plan steps with the same network mode (`fetch`, `mirror` or `none`);
//                     each step is a container (ordered init containers, the last one the pod's container), so the runner
//                     reads exit codes, OOM kills and times from pod status and output from the pod log. A parallel run (offline
//                     steps with one `parallel` key) ends its pod: its steps are the pod's regular containers, which start together
//                     after the init containers, and the next step gets a new pod once all of them have ended
//   last     upload   AutoCraft image, network `api`: uploads the artifacts of the steps that ran (only when a step names any)
// The pod key reaches only the `api` pods, which run no repository code; it can fetch the task and upload artifacts,
// never report a result. `none` pods have no egress; `fetch` pods reach DNS and public 80/443; `mirror` pods reach only the
// crate mirror, which stands in for crates.io and GitHub (the cluster's NetworkPolicies).
// A warm producer environment (`warmWriter`) runs step `warm` tasks: its offline pod restores the previous warm version,
// builds at the CI paths with compile-cache writes, and publishes the result (warmPod below).
import { createHash } from "node:crypto";
import type { Capabilities, KubeSettings, TaskStep } from "../../web/src/api/types.ts";
export type { KubeSettings };
import { BuildError } from "./envs.ts";
import { parallelRuns } from "./plan-runs.ts";
export { parallelRuns };
import { slugOf } from "../owners.ts";
import { CACHE_VERSION, MAX_WARM_COMMAND } from "../worker/gate.ts";
import { checkoutsOf, isMount, MAX_CHECKOUTS, type CheckoutRef } from "../worker/ext-checkouts.ts";
import { SOURCE_SUMMARY_MAX } from "../worker/tarball.ts";
import { toolchainIdParts, WARM_COPY_CONTAINER, WARM_MEMORY_FACTOR, WARM_MEMORY_MAX_BYTES, WARM_MOUNT, WARM_VERIFY_CONFIGMAP, warmCopyParts, warmNodeVolume, warmTmpfsBytes, warmVerifyVolume, type WarmUse } from "./warm-mount.ts";
import { TOOLCHAIN_ID_CONTAINER } from "../warm/toolchain.ts";


export const DEFAULT_SETTINGS: KubeSettings = {
  namespace: "craft-builds", image: null, toolchainImages: {}, workerUrl: "http://autocraft-worker-api.craft.svc:8981",
  cpuRequest: "4", cpuLimit: "16", memoryRequest: "4Gi", memoryLimit: "8Gi", ephemeralRequest: "4Gi", ephemeralLimit: "16Gi",
  maxPodMemory: "64Gi", capacity: "cluster", nodeReserveCpu: "0", nodeReserveMemory: "0", priorityClassName: null, workspacePriority: "craft",
  storage: "40Gi", storageClass: "local-path", deadlineSec: 3 * 3600, maxStepSec: 7200, testTargetSec: 120, testCpuMax: 8, runtimeClassName: null, arch: "x86_64",
  workspaceSlots: 12, workspaceCpuRequest: "2", workspaceCpuLimit: "16", workspaceMemoryRequest: "12Gi", workspaceMemoryLimit: "40Gi",
  workspaceEphemeralRequest: "4Gi", workspaceEphemeralLimit: "16Gi", workspaceStorage: "40Gi", sccacheUrl: null,
  warmWriter: false, display: false, cacheWriteUrl: null, writerSecret: null, signingSecret: null, crateMirror: null,
  postgresImage: null,
};

export const APP_LABEL = { "app.kubernetes.io/name": "autocraft-build" } as const;
/** The uid of the AutoCraft image; the toolchain images run as the same uid. */
export const POD_UID = 10001;
export const envSelector = (envId: string): string => `app.kubernetes.io/name=autocraft-build,craft.build/env=${envId}`;

const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]{0,299}$/;
const QUANTITY = /^([0-9]+(\.[0-9]+)?)(m|k|M|G|T|Ki|Mi|Gi|Ti)?$/;
const TOOLCHAIN_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
const URL_RE = /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~/-]*)?$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const UNITS: Record<string, number> = { "": 1, m: 1e-3, k: 1e3, M: 1e6, G: 1e9, T: 1e12, Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4 };

/** A Kubernetes quantity as a number (cores or bytes). */
export function quantity(q: string): number {
  const m = QUANTITY.exec(q);
  return m ? Number(m[1]) * UNITS[m[3] ?? ""]! : NaN;
}

function checkQuantity(v: unknown, name: string): string {
  if (typeof v !== "string" || !QUANTITY.test(v) || !(quantity(v) > 0)) throw new BuildError(400, `${name} must be a Kubernetes quantity such as 4, 500m or 8Gi`);
  return v;
}

/** A quantity that may be zero (a reserve). */
function checkReserve(v: unknown, name: string): string {
  if (typeof v !== "string" || !QUANTITY.test(v) || !(quantity(v) >= 0)) throw new BuildError(400, `${name} must be a Kubernetes quantity such as 0, 2 or 8Gi`);
  return v;
}

function checkImage(v: unknown, name: string): string {
  if (typeof v !== "string" || !IMAGE_RE.test(v)) throw new BuildError(400, `${name} must be an image reference`);
  return v;
}

export function settingsOf(json: string | null): KubeSettings {
  try {
    const stored = json ? (JSON.parse(json) as Partial<KubeSettings>) : {};
    // Environments stored before capacity existed keep their fixed slots until an operator switches them.
    return { ...DEFAULT_SETTINGS, ...stored, ...(json && stored.capacity === undefined ? { capacity: "fixed" as const } : {}) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** Applies a partial settings object to `base`; anything unknown or malformed is refused. */
export function parseSettings(input: unknown, base: KubeSettings = DEFAULT_SETTINGS): KubeSettings {
  if (input === undefined) return { ...base };
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new BuildError(400, "settings must be an object");
  const o = input as Record<string, unknown>;
  const out: KubeSettings = { ...base, toolchainImages: { ...base.toolchainImages } };
  for (const [k, v] of Object.entries(o)) {
    switch (k) {
      case "namespace":
        if (typeof v !== "string" || !DNS_LABEL.test(v)) throw new BuildError(400, "namespace must be a Kubernetes namespace name");
        out.namespace = v;
        break;
      case "image":
        out.image = v === null ? null : checkImage(v, "image");
        break;
      case "toolchainImages": {
        if (!v || typeof v !== "object" || Array.isArray(v)) throw new BuildError(400, "toolchainImages must map toolchain names to images");
        const m: Record<string, string> = {};
        for (const [t, img] of Object.entries(v as Record<string, unknown>)) {
          if (!TOOLCHAIN_RE.test(t)) throw new BuildError(400, `toolchain name ${t} is not valid`);
          if (img !== null) m[t] = checkImage(img, `toolchainImages.${t}`);
        }
        if (Object.keys(m).length > 20) throw new BuildError(400, "at most 20 toolchain images");
        out.toolchainImages = m;
        break;
      }
      case "workerUrl":
        if (typeof v !== "string" || !/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(v)) throw new BuildError(400, "workerUrl must be http(s)://host[:port]");
        out.workerUrl = v;
        break;
      case "cpuRequest": case "cpuLimit": case "memoryRequest": case "memoryLimit": case "ephemeralRequest": case "ephemeralLimit": case "storage": case "maxPodMemory":
      case "workspaceCpuRequest": case "workspaceCpuLimit": case "workspaceMemoryRequest": case "workspaceMemoryLimit":
      case "workspaceEphemeralRequest": case "workspaceEphemeralLimit": case "workspaceStorage":
        out[k] = checkQuantity(v, k);
        break;
      case "nodeReserveCpu": case "nodeReserveMemory":
        out[k] = checkReserve(v, k);
        break;
      case "capacity":
        if (v !== "cluster" && v !== "fixed") throw new BuildError(400, "capacity must be cluster or fixed");
        out.capacity = v;
        break;
      case "priorityClassName":
        if (v !== null && (typeof v !== "string" || !/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(v))) throw new BuildError(400, "priorityClassName must be a priority class name or null");
        out.priorityClassName = v as string | null;
        break;
      case "workspacePriority":
        if (v !== "craft" && v !== "cluster-default") throw new BuildError(400, "workspacePriority must be craft or cluster-default");
        out.workspacePriority = v;
        break;
      case "workspaceSlots":
        if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 200) throw new BuildError(400, "workspaceSlots must be 0 to 200");
        out.workspaceSlots = v;
        break;
      case "storageClass":
        if (typeof v !== "string" || !/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(v)) throw new BuildError(400, "storageClass must be a storage class name");
        out.storageClass = v;
        break;
      case "deadlineSec":
        if (typeof v !== "number" || !Number.isInteger(v) || v < 300 || v > 48 * 3600) throw new BuildError(400, "deadlineSec must be 300 to 172800");
        out.deadlineSec = v;
        break;
      case "maxStepSec":
        if (typeof v !== "number" || !Number.isInteger(v) || v < 60 || v > 7200) throw new BuildError(400, "maxStepSec must be 60 to 7200");
        out.maxStepSec = v;
        break;
      case "testTargetSec":
        if (typeof v !== "number" || !Number.isInteger(v) || v < 30 || v > 3600) throw new BuildError(400, "testTargetSec must be 30 to 3600");
        out.testTargetSec = v;
        break;
      case "testCpuMax":
        if (typeof v !== "number" || !Number.isInteger(v) || v < 2) throw new BuildError(400, "testCpuMax must be a whole number of cores, at least 2");
        out.testCpuMax = v;
        break;
      case "runtimeClassName":
        if (v !== null && (typeof v !== "string" || !DNS_LABEL.test(v))) throw new BuildError(400, "runtimeClassName must be a runtime class name or null");
        out.runtimeClassName = v as string | null;
        break;
      case "sccacheUrl": case "cacheWriteUrl":
        if (v !== null && (typeof v !== "string" || !URL_RE.test(v))) throw new BuildError(400, `${k} must be http(s)://host[:port][/path] or null`);
        out[k] = v as string | null;
        break;
      case "writerSecret": case "signingSecret":
        if (v !== null && (typeof v !== "string" || !/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(v))) throw new BuildError(400, `${k} must be a Secret name or null`);
        out[k] = v as string | null;
        break;
      case "crateMirror":
        if (v !== null && (typeof v !== "string" || !IPV4.test(v))) throw new BuildError(400, "crateMirror must be the mirror's ClusterIP (IPv4) or null");
        out.crateMirror = v as string | null;
        break;
      case "postgresImage":
        out.postgresImage = v === null ? null : checkImage(v, "postgresImage");
        break;
      case "warmWriter":
        if (typeof v !== "boolean") throw new BuildError(400, "warmWriter must be true or false");
        out.warmWriter = v;
        break;
      case "display":
        if (typeof v !== "boolean") throw new BuildError(400, "display must be true or false");
        out.display = v;
        break;
      case "arch":
        if (v !== "x86_64" && v !== "aarch64") throw new BuildError(400, "arch must be x86_64 or aarch64");
        out.arch = v;
        break;
      default:
        throw new BuildError(400, `settings.${k} cannot be set`);
    }
  }
  for (const [req, lim] of [["cpuRequest", "cpuLimit"], ["memoryRequest", "memoryLimit"], ["ephemeralRequest", "ephemeralLimit"],
    ["workspaceCpuRequest", "workspaceCpuLimit"], ["workspaceMemoryRequest", "workspaceMemoryLimit"], ["workspaceEphemeralRequest", "workspaceEphemeralLimit"]] as const) {
    if (quantity(out[req]) > quantity(out[lim])) throw new BuildError(400, `${req} must not exceed ${lim}`);
  }
  if ("testCpuMax" in o && out.testCpuMax > quantity(out.cpuLimit)) throw new BuildError(400, "testCpuMax must not exceed cpuLimit");
  if (quantity(out.memoryLimit) > quantity(out.maxPodMemory)) throw new BuildError(400, "memoryLimit must not exceed maxPodMemory");
  if (out.warmWriter) {
    const missing = (["sccacheUrl", "cacheWriteUrl", "writerSecret", "signingSecret"] as const).filter((k) => !out[k]);
    if (missing.length) throw new BuildError(400, `a warm writer needs ${missing.join(", ")}`);
  }
  return out;
}

/** What a task's pods offer, for claim matching: `display` when the toolchain images render in software (settings.display), no GPU, and only the toolchains that have an image. */
export function kubeCapabilities(s: KubeSettings): Capabilities {
  return {
    os: "linux", arch: s.arch, cpus: Math.max(1, Math.floor(quantity(s.cpuLimit))), memGb: Math.floor(quantity(s.memoryLimit) / 1024 ** 3),
    diskGb: Math.floor(quantity(s.storage) / 1024 ** 3), display: s.display, gpu: false, toolchains: Object.keys(s.toolchainImages).sort(),
    ...(s.postgresImage ? { services: ["postgres"] } : {}),
  };
}

// ---- pod timing (build and workspace pods) -----------------------------------

/** A pod not yet started after this long shows in the environment's health. */
export const PENDING_WARN_MS = 3 * 60_000;
/** A pod no node takes within this long is given up. */
export const PENDING_LIMIT_MS = 15 * 60_000;
/** An image that cannot be pulled for this long fails the pod. */
export const PULL_LIMIT_MS = 3 * 60_000;
/** A pod still being deleted after this long, or whose node has not reported for this long, is given up. */
export const STUCK_MS = 5 * 60_000;
/** Creates of a pod that fail (or whose pod vanishes before it starts) are tried at most this many times. */
export const CREATE_TRIES = 6;
/** A pod just created may be missing from a list for a moment. */
export const LIST_GRACE_MS = 30_000;
export const PULL_REASONS = new Set(["ErrImagePull", "ImagePullBackOff", "InvalidImageName", "ErrImageNeverPull", "CreateContainerConfigError", "CreateContainerError"]);

// ---- stages ------------------------------------------------------------------

export type Group = { network: TaskStep["network"]; steps: number[] };

/**
 * Runs of consecutive steps with the same network mode; a parallel run (parallelRuns) ends its group, so the step after it
 * starts in a new pod only when every step of the run has ended.
 */
export function groupsOf(plan: TaskStep[]): Group[] {
  const ends = new Set(parallelRuns(plan).map((r) => r[r.length - 1]!));
  const out: Group[] = [];
  plan.forEach((s, i) => {
    const last = out[out.length - 1];
    if (last && last.network === s.network && !ends.has(i - 1)) last.steps.push(i);
    else out.push({ network: s.network, steps: [i] });
  });
  return out;
}

/** The plan indexes of the parallel run that ends `group` (its steps run at the same time, as the pod's containers); null when it has none. */
export function parallelRun(plan: TaskStep[], group: Group): number[] | null {
  const last = group.steps[group.steps.length - 1];
  const run = parallelRuns(plan).find((r) => r[r.length - 1] === last);
  const steps = run?.filter((i) => group.steps.includes(i)) ?? [];
  return steps.length >= 2 ? steps : null;
}

export const STAGE_TASK = 0;
export const STAGE_SOURCE = 1;
export const FIRST_GROUP = 2;
export const uploadStage = (plan: TaskStep[]): number => FIRST_GROUP + groupsOf(plan).length;

/** The toolchain image of a task: the first of its toolchains that has one, or the only image when it names none. */
export function toolchainImage(s: KubeSettings, toolchains: string[] | undefined): string | null {
  return toolchainOf(s, toolchains)?.image ?? null;
}

/** The toolchain toolchainImage picks for a task, by its name, with its image; null when none has one. */
export function toolchainOf(s: KubeSettings, toolchains: string[] | undefined): { name: string; image: string } | null {
  const names = toolchains?.length ? toolchains : Object.keys(s.toolchainImages).sort();
  for (const t of names) if (s.toolchainImages[t]) return { name: t, image: s.toolchainImages[t]! };
  return null;
}

/** What the source pod found, from its termination message. */
export type Prepared = {
  env: Record<string, string>; mounts: { sub: string; target: string }[]; packages: string[];
  /** One per configured checkout, in the configured order, with the commit the gate gave (null: none). */
  checkouts: CheckoutRef[];
  /** The CI gate's cache-version; null (or absent, in a run prepared before it was reported) when the repo has no gate. */
  cacheVersion?: string | null;
  /** The CI gate's warm-command, reported for warm tasks only; null: the default warm build. */
  warmCommand?: string | null;
  /** sha256 of the checkout's Cargo.lock (after the patch); null when it has none or the source pod did not report it. */
  cargoLock?: string | null;
};

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MOUNT_SUB = /^ext\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[0-9a-f]{40}$/;
const PKG_RE = /^[a-z0-9][a-z0-9+.-]{0,99}$/;

/** Reads the source pod's termination message (or a stored copy of it); anything malformed is a failure with that reason. */
export function parsePrepared(message: string | undefined): { ok: true; prepared: Prepared } | { ok: false; summary: string } {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(message ?? "") as Record<string, unknown>;
  } catch {
    return { ok: false, summary: "source: the source pod ended without a report" };
  }
  if (!o || typeof o !== "object") return { ok: false, summary: "source: the source pod's report is not valid" };
  if (o.ok !== true) return { ok: false, summary: typeof o.summary === "string" ? o.summary.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, SOURCE_SUMMARY_MAX) : "source failed" };
  const env = o.env as Record<string, unknown> | undefined;
  const mounts = o.mounts as { sub?: unknown; target?: unknown }[] | undefined;
  const packages = o.packages as unknown[] | undefined;
  const checkouts = checkoutsOf(o);
  const cacheVersion = o.cacheVersion === undefined || o.cacheVersion === null ? null : typeof o.cacheVersion === "string" && CACHE_VERSION.test(o.cacheVersion) ? o.cacheVersion : undefined;
  const cargoLock = o.cargoLock === undefined || o.cargoLock === null ? null : typeof o.cargoLock === "string" && /^[0-9a-f]{64}$/.test(o.cargoLock) ? o.cargoLock : undefined;
  const warmCommand = o.warmCommand === undefined || o.warmCommand === null ? null : typeof o.warmCommand === "string" && o.warmCommand.length <= MAX_WARM_COMMAND && !o.warmCommand.includes("\0") ? o.warmCommand : undefined;
  const bad =
    !env || typeof env !== "object" || Array.isArray(env) || Object.keys(env).length > 40 || Object.entries(env).some(([k, v]) => !ENV_NAME.test(k) || typeof v !== "string" || v.length > 1000 || v.includes("\0")) ||
    !Array.isArray(mounts) || mounts.length > MAX_CHECKOUTS || mounts.some((m) => typeof m.sub !== "string" || !MOUNT_SUB.test(m.sub) || typeof m.target !== "string" || !isMount(m.target)) ||
    !Array.isArray(packages) || packages.length > 100 || packages.some((p) => typeof p !== "string" || !PKG_RE.test(p)) || checkouts === undefined || cacheVersion === undefined || warmCommand === undefined || cargoLock === undefined;
  if (bad) return { ok: false, summary: "source: the source pod's report is not valid" };
  return { ok: true, prepared: { env: env as Record<string, string>, mounts: mounts as Prepared["mounts"], packages: packages as string[], checkouts: checkouts!, cacheVersion, warmCommand, cargoLock } };
}

// ---- specs -------------------------------------------------------------------

/**
 * `memory`: the repository's step memory (src/build/sizing.ts); absent, the environment's. `cpu`: the cores the repository's plan
 * steps typically use (stepCpu). `node`: the node the run is placed on. A later stage's pod may run only there (its volume is
 * bound there); the task pod prefers it (nodeAffinity). `cpuCap`: millicores no step container requests more than, and that
 * the containers of a parallel run share (runCpu): the run's reservation, or less after a pod shrank its request because its
 * node had no room for more. `runCap`: what the containers of a parallel run share beside CPU (shareRun).
 */
export type PodCtx = { s: KubeSettings; envId: string; taskId: number; stage: number; name: string; pvc: string; deadlineSec: number; /** When the pod's deadline passes at the latest, in epoch seconds: warm steps bound themselves to it. */ endsAt?: number; memory?: StepMemory | null; cpu?: StepCpu; node?: string | null; cpuCap?: number; runCap?: RunCap; lane?: BuildLane };
/**
 * The most the containers of a parallel run and their sidecar may add up to, per resource beside CPU requests: the memory the
 * run reserved, and the namespace quota's hard totals of what else it counts. A resource left out is not capped.
 */
export type RunCap = { memBytes?: number; limCpuM?: number; limMemBytes?: number; ephRequest?: number; ephLimit?: number };

/** The PriorityClasses of build pods (buildPriorityClass). Workspaces and their session pods have their own, or none, as `workspacePriority` says (workspace-pods.ts). */
export const BUILD_CLASSES = { continue: "craft-build-continue", merge: "craft-merge", build: "craft-build" } as const;
/** The value of `craft-build`, the lowest build class (the cluster defines the classes). */
export const BUILD_CLASS_FLOOR = 1000;
/**
 * `merge`: a task on the merge path (priority 0 or above: gate, merge, AutoCraft CI, red main fix) or for an urgent item;
 * `build`: the rest (PR builds, warm producers, nightly).
 */
export type BuildLane = "merge" | "build";
/** The lane of a task: `priority` is its claim priority (src/build/choose.ts), `urgent` whether its item is started work of urgent weight. */
export const laneOf = (priority: number, urgent: boolean): BuildLane => (priority >= 0 || urgent ? "merge" : "build");

/**
 * A build pod's PriorityClass: the environment's `priorityClassName` when an operator set one; otherwise a stage after the task
 * pod's (its volume is bound to a node, so a started run finishes before new runs start) gets the continue class, and the task
 * pod its lane's.
 */
export function buildPriorityClass(s: KubeSettings, stage: number, lane: BuildLane = "build"): string {
  return s.priorityClassName ?? (stage > STAGE_TASK ? BUILD_CLASSES.continue : BUILD_CLASSES[lane]);
}

/**
 * Each step copies the pristine tree into its own /src (the container runtime's "writes are dropped after the step") and runs
 * under `timeout`: exit 124 is a timeout, 137 a kill after the 10 s grace.
 */
// The children are copied, not `/pristine/.`: /src is a mount point the pod's user doesn't own, so cp could not set its times.
const COPY_SOURCE = 'find /pristine -mindepth 1 -maxdepth 1 -exec cp -a -t /src/ {} + || { echo "could not copy the source tree" >&2; exit 125; }';
/**
 * The step's peak anonymous memory (cgroup v2 `memory.stat` anon of the container, sampled once a second): page cache and
 * memory-backed volumes are left out, so it measures what the step's processes need (src/build/sizing.ts). The sampler
 * keeps the peak in its own shell and writes it to the termination message as `autocraft-peak-anon <bytes>` (stepPeak)
 * only when the wrapper stops it, after the step ended, with the container's CPU time so far (`cpu.stat` usage_usec) as
 * `autocraft-cpu-usec <usec>` (stepCpuMs). The step runs as the same user and could still write that file; the launcher
 * caps a reading at the container's limits. The container's own cgroup has a `memory.max`; the root one does not, so a pod
 * without its own cgroup namespace reports nothing.
 */
const PEAK_START = [
  "pk=; if [ -r /sys/fs/cgroup/memory.stat ] && [ -e /sys/fs/cgroup/memory.max ]; then",
  "  ( m=0; fin() { u=; if [ -r /sys/fs/cgroup/cpu.stat ]; then while read -r k v; do if [ \"$k\" = usage_usec ]; then u=$v; break; fi; done < /sys/fs/cgroup/cpu.stat; fi",
  '      { echo "autocraft-peak-anon $m"; if [ -n "$u" ]; then echo "autocraft-cpu-usec $u"; fi; } 2>/dev/null > /dev/termination-log; exit 0; }; trap fin TERM',
  '    while :; do a=0; while read -r k v; do if [ "$k" = anon ]; then a=$v; break; fi; done < /sys/fs/cgroup/memory.stat',
  '    if [ "$a" -gt "$m" ] 2>/dev/null; then m=$a; fi; sleep 1; done ) & pk=$!',
  "fi",
].join("\n");
const PEAK_END = 'if [ -n "$pk" ]; then kill "$pk" 2>/dev/null; wait "$pk" 2>/dev/null; fi';
/**
 * Runs the step under `timeout` in the background, so the wrapper can stop the sampler afterwards; a TERM to the wrapper
 * (the pod's deadline or deletion) is passed on to `timeout`, which passes it to the step.
 */
const RUN_STEP = [
  't=$1; shift; timeout -k 10 "$t" "$@" & c=$!',
  "trap 'kill -TERM \"$c\" 2>/dev/null' TERM",
  'wait "$c"; s=$?; while kill -0 "$c" 2>/dev/null; do wait "$c"; s=$?; done; trap - TERM',
].join("\n");
export const PEAK_LINE = /^autocraft-peak-anon ([0-9]{1,15})$/m;
/** A step's peak from its termination message (PEAK_LINE), at most `max` (the container's memory limit); 0 without one. */
export function stepPeak(message: string | undefined, max: number): number {
  const n = Number(PEAK_LINE.exec(message ?? "")?.[1]);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : 0;
}
const CPU_LINE = /^autocraft-cpu-usec ([0-9]{1,18})$/m;
/**
 * A step's CPU time in ms from its termination message (CPU_LINE), at most what `limitCores` allow over `durationMs` (the
 * container's CPU limit for its run time); 0 without one.
 */
export function stepCpuMs(message: string | undefined, limitCores: number, durationMs: number): number {
  const n = Number(CPU_LINE.exec(message ?? "")?.[1]);
  return Number.isFinite(n) && n > 0 && durationMs > 0 ? Math.round(Math.min(n / 1000, limitCores * durationMs)) : 0;
}
export const STEP_WRAPPER = [COPY_SOURCE, PEAK_START, RUN_STEP, PEAK_END, "exit $s"].join("\n");
/**
 * A step that reads the compile cache: rustc runs through sccache, and the cache's hit counts end the step's output. sccache
 * keys a compile on every CARGO_* variable, and the CI gate builds with CARGO_TERM_COLOR set; the wrapper gives that value to
 * rustc alone, because cargo would colour the step's output and artifacts with it. An image without sccache or bash builds uncached. The wrapper is a bash script because dash drops environment variables whose names contain a hyphen, such as CARGO_BIN_EXE_<bin>.
 */
export const CACHE_STEP_WRAPPER = [
  COPY_SOURCE,
  "if command -v sccache >/dev/null 2>&1; then",
  '  if b=$(command -v bash); then',
  `    printf '%s\\n' "#!$b" 'if [ -n "\${AUTOCRAFT_RUSTC_DROP_JOBS:-}" ] && [ "\${CARGO_BUILD_JOBS:-}" = "$AUTOCRAFT_RUSTC_DROP_JOBS" ]; then unset CARGO_BUILD_JOBS; fi' 'exec env "CARGO_TERM_COLOR=$AUTOCRAFT_CI_TERM_COLOR" sccache "$@"' > /tmp/.rustc-wrapper && chmod 755 /tmp/.rustc-wrapper && export RUSTC_WRAPPER=/tmp/.rustc-wrapper`,
  '  else echo "the toolchain image has no bash: the compile cache wrapper cannot run, so this step builds without the compile cache" >&2; fi',
  'else echo "the toolchain image has no sccache: this step builds without the compile cache" >&2; fi',
  PEAK_START,
  RUN_STEP,
  PEAK_END,
  'if [ -n "${RUSTC_WRAPPER:-}" ]; then echo "compile cache (sccache, read-only):"; timeout 60 sccache --show-stats; fi',
  "exit $s",
].join("\n");
/**
 * A warm producer's build step: as CACHE_STEP_WRAPPER, with compile-cache writes. The step runs with CARGO_NET_OFFLINE (the gate's warm-command does not say --offline); the rustc wrapper drops
 * it, because sccache keys on CARGO_* variables and the CI runners whose entries the build shares do not set it. The wrapper is a
 * bash script because dash drops environment variables whose names contain a hyphen, such as CARGO_BIN_EXE_<bin>.
 */
export const WARM_STEP_WRAPPER = [
  COPY_SOURCE,
  'if [ -z "${SCCACHE_WEBDAV_ENDPOINT:-}" ]; then echo "the CI gate names no cache version: this step builds without the compile cache" >&2',
  "elif command -v sccache >/dev/null 2>&1; then",
  '  if b=$(command -v bash); then',
  `    printf '%s\n' "#!$b" 'if [ -n "\${AUTOCRAFT_RUSTC_DROP_JOBS:-}" ] && [ "\${CARGO_BUILD_JOBS:-}" = "$AUTOCRAFT_RUSTC_DROP_JOBS" ]; then unset CARGO_BUILD_JOBS; fi' 'exec env -u CARGO_NET_OFFLINE "CARGO_TERM_COLOR=$AUTOCRAFT_CI_TERM_COLOR" sccache "$@"' > /tmp/.rustc-wrapper && chmod 755 /tmp/.rustc-wrapper && export RUSTC_WRAPPER=/tmp/.rustc-wrapper`,
  '  else echo "the toolchain image has no bash: the compile cache wrapper cannot run, so this step builds without the compile cache" >&2; fi',
  'else echo "the toolchain image has no sccache: this step builds without the compile cache" >&2; fi',
  PEAK_START,
  RUN_STEP,
  PEAK_END,
  'if [ -n "${RUSTC_WRAPPER:-}" ]; then echo "compile cache (sccache, read-write):"; timeout 60 sccache --show-stats; fi',
  "exit $s",
].join("\n");
/**
 * What the packages check's message and a task's summary begin with when the toolchain image lacks packages the repo's CI gate
 * installs: the check writes `<prefix> <name>…`, and the launcher makes the task's summary (packagesMissingText), which the gate's
 * readers parse back (parsePackagesMissing) to hold the item until the toolchain's image changes.
 */
export const PACKAGES_MISSING = "packages missing:";
/** Fails before any step when the toolchain image lacks a package the repo's CI gate installs: pod mode cannot add packages. */
export const PACKAGES_CHECK = "missing=''; for p in \"$@\"; do dpkg-query -W -f='${Status}' \"$p\" 2>/dev/null | grep -q 'install ok installed' || missing=\"$missing $p\"; done; " +
  `if [ -n "$missing" ]; then echo "${PACKAGES_MISSING}$missing" | tee /dev/termination-log >&2; exit 3; fi`;
export const PACKAGES_CONTAINER = "packages";
/**
 * The toolchain (its name in toolchainImages), the image reference a task's pods ran and the packages that image lacks; `more` is
 * how many further packages the summary counted but did not name (packagesMissingText).
 */
export type PackagesMissing = { toolchain: string; image: string; packages: string[]; more?: number };
/**
 * The most characters of a task summary that names missing packages: the build layer keeps 500 (finishTask). packagesMissingText
 * keeps to it except that it always names the first package, so a summary whose toolchain, image and first name are long
 * enough alone can pass it; the cut then drops the tail, and the head and the names before the cut still parse.
 */
const PACKAGES_TEXT_MAX = 500;
const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]{0,99}(?::[a-z0-9]+)?$/;
const PACKAGES_TAIL = "; build pods cannot install packages";
/**
 * A task's summary for packages its toolchain image lacks. Each field is one word, so parsePackagesMissing reads it back; names
 * that do not fit the summary's length are counted, not named.
 */
export function packagesMissingText(p: PackagesMissing): string {
  const head = `${PACKAGES_MISSING} toolchain ${p.toolchain}, image ${p.image}, packages`;
  const named: string[] = [];
  for (const [i, name] of p.packages.entries()) {
    const more = p.packages.length - i - 1;
    const rest = more ? ` (and ${more} more)` : "";
    if (`${head} ${[...named, name].join(" ")}${rest}${PACKAGES_TAIL}`.length > PACKAGES_TEXT_MAX && named.length) break;
    named.push(name);
  }
  const more = p.packages.length - named.length;
  return `${head} ${named.join(" ")}${more ? ` (and ${more} more)` : ""}${PACKAGES_TAIL}`;
}
/** The fields of a summary packagesMissingText wrote; null for any other text. */
export function parsePackagesMissing(summary: string | null | undefined): PackagesMissing | null {
  const m = /^packages missing: toolchain ([A-Za-z0-9][A-Za-z0-9._+-]{0,39}), image ([A-Za-z0-9][A-Za-z0-9._\-/:@]{0,299}), packages ([^;(]+)(?:\(and (\d+) more\))?/.exec(summary ?? "");
  if (!m || !summary!.startsWith(PACKAGES_MISSING)) return null;
  const packages = m[3]!.trim().split(" ").filter((n) => PACKAGE_NAME.test(n));
  const more = m[4] ? Number(m[4]) : 0;
  return packages.length ? { toolchain: m[1]!, image: m[2]!, packages, ...(more > 0 && { more }) } : null;
}
/** The package names the packages check's message names (after PACKAGES_MISSING); null for a message without the prefix. */
export function missingNamesOf(message: string | undefined): string[] | null {
  const s = (message ?? "").trim();
  if (!s.startsWith(PACKAGES_MISSING)) return null;
  const names = s.slice(PACKAGES_MISSING.length).split(/\s+/).filter((n) => PACKAGE_NAME.test(n));
  return names.length ? [...new Set(names)] : null;
}
/** First in every step pod: the AutoCraft image measures the task's volume, which local-path does not cap (`worker pod disk`). */
export const DISK_CONTAINER = "disk";
/** After `disk` in a mirror pod: waits until the crate mirror accepts connections (`worker pod mirror-wait`). */
export const MIRROR_WAIT_CONTAINER = "mirror-wait";
/** The Postgres server of a pod with a `postgres` step: a native sidecar (an init container that keeps running) before that step. */
export const POSTGRES_CONTAINER = "postgres";
/**
 * After the sidecar: waits until the server accepts connections over TCP, then creates one database per `postgres` step of the
 * pod, so the steps start against a ready server and their own databases.
 */
export const POSTGRES_WAIT_CONTAINER = "postgres-wait";
export const WARM_RESTORE_CONTAINER = "warm-restore";
export const WARM_PUBLISH_CONTAINER = "warm-publish";
export const WARM_GC_CONTAINER = "warm-gc";
/** Hosts a `mirror` pod reaches through the crate mirror (hostAliases); nothing else resolves there. */
export const MIRROR_HOSTS = ["index.crates.io", "static.crates.io", "github.com", "api.github.com"];
/** ConfigMap in the build namespace with the mirror's CA certificate (`ca.crt`). */
export const MIRROR_CA_CONFIGMAP = "craft-mirror-ca";
const MIRROR_CA = "/etc/craft-mirror/ca.crt";
// CARGO_NET_RETRY: a 503 from the mirror (its queue full) is retried instead of failing the fetch.
const MIRROR_ENV = { CARGO_HTTP_CAINFO: MIRROR_CA, GIT_SSL_CAINFO: MIRROR_CA, SSL_CERT_FILE: MIRROR_CA, CARGO_NET_RETRY: "10" };

/**
 * What a `mirror` pod adds to its spec: the mirror's CA (volume, mount and env), the `mirror-wait` container that runs before
 * the containers that fetch, and the hostAliases that send crates.io and GitHub to the mirror. Without `crateMirror` there is
 * no wait and no alias: nothing resolves, so a fetch fails. `tmpVolume` is an emptyDir the wait mounts at /tmp.
 */
export function mirrorParts(s: KubeSettings, appImage: string, tmpVolume: string) {
  return {
    volume: { name: "mirror-ca", configMap: { name: MIRROR_CA_CONFIGMAP, items: [{ key: "ca.crt", path: "ca.crt" }] } },
    mount: { name: "mirror-ca", mountPath: "/etc/craft-mirror", readOnly: true },
    env: MIRROR_ENV,
    wait: s.crateMirror
      ? [container(MIRROR_WAIT_CONTAINER, appImage, waitResources(s), { args: ["worker", "pod", "mirror-wait"], env: envList({ HOME: "/tmp", AUTOCRAFT_MIRROR_ADDR: s.crateMirror }), volumeMounts: [{ name: tmpVolume, mountPath: "/tmp" }] })]
      : [],
    spec: s.crateMirror ? { hostAliases: [{ ip: s.crateMirror, hostnames: MIRROR_HOSTS }] } : {},
  };
}
/** The database `postgres-wait` creates for the `postgres` step at plan index `i`. */
export const postgresDatabase = (i: number): string => `step_${i}`;
/**
 * What the `postgres` step at plan index `i` gets: libpq's variables and DATABASE_URL naming its own database, as the sidecar's
 * superuser, which may create and drop others.
 */
export function postgresEnv(i: number): Record<string, string> {
  const db = postgresDatabase(i);
  return { DATABASE_URL: `postgres://postgres@127.0.0.1:5432/${db}`, PGHOST: "127.0.0.1", PGPORT: "5432", PGUSER: "postgres", PGDATABASE: db };
}
/** The sidecar's room, held beside every step after it in its pod (taskRequest, taskLimits, runCpu and shareRun add it). */
const POSTGRES_RESOURCES: Resources = {
  requests: { cpu: "500m", memory: "1Gi", "ephemeral-storage": "1Gi" },
  limits: { cpu: "4", memory: "4Gi", "ephemeral-storage": "8Gi" },
};
const postgresCpuM = (): number => Math.ceil(quantity(POSTGRES_RESOURCES.requests.cpu!) * 1000);
// The data is thrown away with the pod, so nothing is written for a crash, a replica or a vacuum (as scripts/pg-test.sh runs it).
const POSTGRES_ARGS = [
  "listen_addresses=127.0.0.1", "fsync=off", "synchronous_commit=off", "full_page_writes=off", "wal_level=minimal", "max_wal_senders=0",
  "autovacuum=off", "jit=off", "checkpoint_timeout=1d", "max_wal_size=2GB", "shared_buffers=512MB", "max_connections=400",
].flatMap((a) => ["-c", a]);
const POSTGRES_WAIT_SEC = 120;
// The image's init runs a server on its Unix socket only, then restarts it on TCP: an answer over TCP means the init is done.
// Then it creates the databases its arguments name, one per `postgres` step of the pod; a createdb that does not answer within
// POSTGRES_CREATE_SEC fails like one that errors, so a hang is reported with its termination message, not by the pod's deadline.
const POSTGRES_CREATE_SEC = 60;
const POSTGRES_WAIT = `i=0; until pg_isready -q -h 127.0.0.1 -p 5432 -U postgres -t 2; do i=$((i+1)); if [ "$i" -ge ${POSTGRES_WAIT_SEC} ]; then ` +
  `echo "the Postgres service did not accept connections within ${POSTGRES_WAIT_SEC} s" | tee /dev/termination-log >&2; exit 4; fi; sleep 1; done; ` +
  `for d in "$@"; do timeout ${POSTGRES_CREATE_SEC} createdb -h 127.0.0.1 -p 5432 -U postgres "$d" || { echo "could not create the database $d for a postgres step" | tee /dev/termination-log >&2; exit 5; }; done`;

/**
 * The Postgres sidecar of a pod with a `postgres` step and the wait after it, which also creates `databases` (one per `postgres`
 * step of the pod, postgresDatabase). The server runs the image's entrypoint as the pod's uid with a read-only root: its data,
 * socket and temp dirs are emptyDirs. It listens on 127.0.0.1 only and trusts every local connection, so nothing outside the pod
 * reaches it and the steps' superuser needs no password.
 */
function postgresParts(image: string, s: KubeSettings, databases: readonly string[]) {
  return {
    volumes: [{ name: "pg-data", emptyDir: { sizeLimit: POSTGRES_RESOURCES.limits["ephemeral-storage"] } }, { name: "pg-run", emptyDir: { sizeLimit: "1Mi" } }, { name: "pg-tmp", emptyDir: { sizeLimit: "64Mi" } }],
    server: container(POSTGRES_CONTAINER, image, POSTGRES_RESOURCES, {
      restartPolicy: "Always",
      args: ["postgres", ...POSTGRES_ARGS],
      env: envList({ POSTGRES_HOST_AUTH_METHOD: "trust", PGDATA: "/var/lib/postgresql/data", POSTGRES_INITDB_ARGS: "--no-sync" }),
      volumeMounts: [{ name: "pg-data", mountPath: "/var/lib/postgresql" }, { name: "pg-run", mountPath: "/var/run/postgresql" }, { name: "pg-tmp", mountPath: "/tmp" }],
    }),
    wait: container(POSTGRES_WAIT_CONTAINER, image, waitResources(s), { command: ["/bin/sh", "-c", POSTGRES_WAIT, "postgres-wait", ...databases] }),
  };
}

const SIGNING_KEY = "/keys/signing/private.pem";
/** ConfigMap in the build namespace with the public half of the signing key (`public.pem`): restore and gc verify with it, so only the publish holds the private key. */
export { WARM_VERIFY_CONFIGMAP };
const VERIFY_KEY = "/keys/verify/public.pem";
/** The producer's toolchain-id output (src/warm/toolchain.ts), for the restore's match and the publish's manifest. */
const TOOLCHAIN_DIR = "/meta/toolchain";
const BAD_BLOBS_FILE = "/meta/bad-blobs";
/** The build start warm-restore records for the publish's trim (src/warm/trim.ts). */
const STAMP_FILE = "/meta/build-start.json";
export const ARCH_LABEL: Record<KubeSettings["arch"], string> = { x86_64: "amd64", aarch64: "arm64" };
export const stepContainer = (i: number): string => `step-${i}`;

/** A repository's step memory in bytes (src/build/sizing.ts). */
export type StepMemory = { requestBytes: number; limitBytes: number };

/** The task, source and upload pods and the disk and package checks: a small request, so they hold little room on a node. */
export const APP_CPU_REQUEST = "500m";
export const APP_MEMORY_REQUEST = "1Gi";
const APP_CPU_LIMIT = "4";
const APP_MEMORY_LIMIT = "8Gi";

type Resources = { requests: Record<string, string>; limits: Record<string, string> };

/** The mirror wait only polls an address; a small request lets it start on a node whose CPU its workspace already holds. */
function waitResources(s: KubeSettings): Resources {
  return {
    requests: { cpu: "50m", memory: "64Mi", "ephemeral-storage": s.ephemeralRequest },
    limits: { cpu: APP_CPU_LIMIT, memory: APP_MEMORY_LIMIT, "ephemeral-storage": s.ephemeralLimit },
  };
}

function appResources(s: KubeSettings): Resources {
  return {
    requests: { cpu: APP_CPU_REQUEST, memory: APP_MEMORY_REQUEST, "ephemeral-storage": s.ephemeralRequest },
    limits: { cpu: APP_CPU_LIMIT, memory: APP_MEMORY_LIMIT, "ephemeral-storage": s.ephemeralLimit },
  };
}

/** A step container's memory request and limit: the repository's size, or the environment's without one, each at most maxPodMemory. */
export function stepMemory(s: KubeSettings, m: StepMemory | null | undefined): { request: string; limit: string } {
  if (!m) return { request: s.memoryRequest, limit: s.memoryLimit };
  const max = quantity(s.maxPodMemory);
  const limit = Math.min(Math.ceil(m.limitBytes), max);
  return { request: String(Math.min(Math.ceil(m.requestBytes), limit)), limit: String(limit) };
}

/** Per plan step name, the millicores the step asks for before the environment's bounds (stepCpuOf). */
export type StepCpu = Record<string, number>;
/** A plan step as CPU sizing reads it; a bare name is a step without `cpuFromRequest`. */
export type CpuStep = string | Pick<TaskStep, "name" | "cpuFromRequest" | "parallel">;
const keyed = (plan: readonly CpuStep[]): { parallel?: string }[] => plan.map((p) => (typeof p === "string" ? {} : p));
const stepName = (step: CpuStep): string => (typeof step === "string" ? step : step.name);
const fromRequest = (step: CpuStep): boolean => typeof step !== "string" && !!step.cpuFromRequest;
/**
 * A `cpuFromRequest` step's millicores from the CPU-seconds its runs typically took: the cores that finish them within the
 * environment's testTargetSec (a soft target, never a limit), rounded up to a power of two of at least 2.
 */
export function testStepCpu(s: Pick<KubeSettings, "testTargetSec">, cpuSeconds: number): number {
  const cores = Math.ceil(cpuSeconds / s.testTargetSec);
  return 2 ** Math.ceil(Math.log2(Math.max(2, cores))) * 1000;
}
/**
 * The repository's per-step CPU for `plan`: the cores each step's runs typically used, except that a `cpuFromRequest` step (a test
 * runner that sets its concurrency from the CPU request) is sized from its CPU-seconds (testStepCpu). The cores of such a run are
 * what its pod allowed, so they would keep a small request small.
 */
export function stepCpuOf(s: KubeSettings, sizing: { cpu: Record<string, number>; cpuSeconds: Record<string, number> }, plan: readonly CpuStep[]): StepCpu {
  const out: StepCpu = { ...sizing.cpu };
  for (const step of plan) {
    if (!fromRequest(step)) continue;
    const name = stepName(step);
    if (Object.hasOwn(sizing.cpuSeconds, name)) out[name] = testStepCpu(s, sizing.cpuSeconds[name]!);
    else delete out[name];
  }
  return out;
}
/**
 * A plan step's CPU request in millicores: its stepCpuOf entry, at least the environment's cpuRequest (also what a step without
 * history gets) and at most its cpuLimit. A `cpuFromRequest` step without history gets half the cpuLimit, and asks for at most
 * testCpuMax cores, since test runs stop getting faster above a few cores; the cpuRequest still wins.
 */
export function stepCpu(s: KubeSettings, cpu: StepCpu | null | undefined, step: CpuStep): number {
  const floor = Math.ceil(quantity(s.cpuRequest) * 1000), cap = Math.ceil(quantity(s.cpuLimit) * 1000);
  const name = stepName(step), sized = fromRequest(step);
  let used = cpu && Object.hasOwn(cpu, name) ? cpu[name]! : sized ? cap / 2 : 0;
  if (sized) used = Math.min(used, s.testCpuMax * 1000);
  return Math.min(cap, Math.max(floor, Number.isFinite(used) ? Math.ceil(used) : 0));
}
/** The least CPU request (millicores) the pinned-stage shrink goes down to. */
export const SHRINK_MIN_CPU_M = 1000;
/**
 * The CPU request (millicores) of a pinned step pod of group `index` that its node had no room for, which requested `oldM`: half
 * of it, at least SHRINK_MIN_CPU_M and at least what the `cpuFromRequest` steps of this and every later group request (stepCpu),
 * since the run's reservation drops to it and caps every later stage's steps (with the Postgres sidecar's room for a step that
 * runs beside it); null when that is not below `oldM`. A parallel run with such steps needs what they keep their size in
 * (runCpu): their sum, its other steps' least and its Postgres sidecar. When `reservedM`, the run's reservation, is already
 * below that (capped to what a node holds), only its largest such step counts.
 */
export function shrunkCpu(s: KubeSettings, cpu: StepCpu | null | undefined, plan: TaskStep[], index: number, oldM: number, reservedM = oldM): number | null {
  const groups = groupsOf(plan);
  const first = groups[index]?.steps[0];
  if (first === undefined) return null;
  const runs = parallelRuns(plan);
  const need = (i: number): number => {
    const run = runs.find((r) => r.includes(i));
    const group = groups.find((g) => g.steps.includes(i))!.steps;
    // Alone, a step runs beside the sidecar from its group's first `postgres` step on (stepPod takes it off the reservation).
    if (!run) return stepCpu(s, cpu, plan[i]!) + (group.some((j) => j <= i && plan[j]!.postgres) ? postgresCpuM() : 0);
    const pg = group.some((j) => plan[j]!.postgres) ? postgresCpuM() : 0;
    const kept = run.map((j) => runKeepM(plan[j]!, stepCpu(s, cpu, plan[j]!)));
    const all = kept.reduce((n, m) => n + m, pg);
    return all <= reservedM ? all : pg + Math.max(...kept.filter((_, k) => plan[run[k]!]!.cpuFromRequest));
  };
  const sized = plan.map((x, i) => i).filter((i) => i >= first && plan[i]!.cpuFromRequest);
  const request = Math.max(SHRINK_MIN_CPU_M, Math.floor(oldM / 2), ...sized.map((i) => Math.min(oldM, need(i))));
  return request < oldM ? request : null;
}
/**
 * The memory (bytes) a pinned parallel run's steps share when its node had no room for `oldBytes` of it: half, never below
 * `leastBytes`, what the plan needs with its steps one at a time; null when that is not below `oldBytes`.
 */
export function shrunkMemory(oldBytes: number, leastBytes: number): number | null {
  const bytes = Math.max(Math.ceil(leastBytes), Math.floor(oldBytes / 2));
  return bytes < oldBytes ? bytes : null;
}
/**
 * The largest CPU request (millicores) a stage of the plan makes: its largest step's (stepCpu), or a parallel run's sum, whose
 * steps run at the same time; the environment's cpuRequest for an empty plan.
 */
export const planCpu = (s: KubeSettings, cpu: StepCpu | null | undefined, plan: readonly CpuStep[]): number =>
  Math.max(stepCpu(s, null, ""), ...plan.map((p) => stepCpu(s, cpu, p)), ...parallelRuns(keyed(plan)).map((r) => r.reduce((n, i) => n + stepCpu(s, cpu, plan[i]!), 0)));
/** The least CPU request (millicores) a step of a parallel run gets when the run's reservation is short (runCpu). */
export const RUN_MIN_CPU_M = 100;
/** What a step of a parallel run that asks for `wantM` keeps in a shorter reservation: all of it for a `cpuFromRequest` step. */
const runKeepM = (step: CpuStep, wantM: number): number => (fromRequest(step) ? wantM : Math.min(wantM, SHRINK_MIN_CPU_M));
/**
 * The CPU requests (millicores) of the steps of a parallel run, which run at the same time beside a Postgres sidecar of `pgM`
 * millicores: each step's own (stepCpu) while with the sidecar they come to at most `capM` (the run's reservation, cpuCap). In
 * a shorter one the `cpuFromRequest` steps keep theirs and the others, each at least SHRINK_MIN_CPU_M, share the rest; when
 * even that does not fit, every step is scaled down in proportion, to at least RUN_MIN_CPU_M.
 */
export function runCpu(s: KubeSettings, cpu: StepCpu | null | undefined, steps: readonly CpuStep[], capM: number | undefined, pgM = 0): number[] {
  const want = steps.map((x) => stepCpu(s, cpu, x));
  const total = want.reduce((n, m) => n + m, 0);
  if (capM === undefined || total + pgM <= capM) return want;
  const room = Math.max(0, capM - pgM);
  const kept = want.map((m, i) => runKeepM(steps[i]!, m));
  const keptSum = kept.reduce((n, m) => n + m, 0);
  if (keptSum <= room) {
    const share = (room - keptSum) / (total - keptSum);
    return want.map((m, i) => kept[i]! + Math.floor((m - kept[i]!) * share));
  }
  return want.map((m) => Math.max(RUN_MIN_CPU_M, Math.floor(m * (room / total))));
}
/**
 * What a plan's step containers hold at once in their pods: the most steps of one parallel run (one without a run), and the
 * largest CPU limit (stepCpuLimitM of stepCpu) of them: one step's, or the sum of one run's.
 */
export function widestRun(s: KubeSettings, cpu: StepCpu | null | undefined, plan: readonly CpuStep[]): { steps: number; cpuLimitM: number } {
  const runs = parallelRuns(keyed(plan));
  const limit = (step: CpuStep): number => stepCpuLimitM(s, stepCpu(s, cpu, step));
  return {
    steps: Math.max(1, ...runs.map((r) => r.length)),
    cpuLimitM: Math.max(0, ...plan.map(limit), ...runs.map((r) => r.reduce((n, i) => n + limit(plan[i]!), 0))),
  };
}

/**
 * A plan step container's CPU limit in millicores for a request of `requestM`: twice the request, at most the environment's
 * cpuLimit and never below the request. Builds and test runs stop getting faster a little above the cores they ask for, and an
 * unbounded step takes CPU its node promised to other pods.
 */
export const stepCpuLimitM = (s: KubeSettings, requestM: number): number =>
  Math.max(requestM, Math.min(2 * requestM, Math.ceil(quantity(s.cpuLimit) * 1000)));
/**
 * The cargo job and Rust test-thread counts of a plan step container with a request of `requestM` millicores: the request's
 * cores, for each variable the step's own env (`env`) does not set, so a repository that pins one keeps its value. (nextest
 * follows the container's CPU quota by itself.) With CARGO_BUILD_JOBS set here, AUTOCRAFT_RUSTC_DROP_JOBS carries the same
 * value: the rustc wrappers drop CARGO_BUILD_JOBS while it still equals it, because sccache keys a compile on every CARGO_*
 * variable and a pod-size-dependent value would split the compile cache from the CI runners' entries and between pod sizes;
 * the launcher reads it back as the job count the run had (stepJobs).
 */
export function stepThreadEnv(requestM: number, env: Record<string, string>): Record<string, string> {
  const n = String(Math.max(1, Math.ceil(requestM / 1000)));
  const out: Record<string, string> = {};
  if (!Object.hasOwn(env, "CARGO_BUILD_JOBS")) Object.assign(out, { CARGO_BUILD_JOBS: n, AUTOCRAFT_RUSTC_DROP_JOBS: n });
  if (!Object.hasOwn(env, "RUST_TEST_THREADS")) out.RUST_TEST_THREADS = n;
  return out;
}
/** The cargo job count a step container's env gave it (stepThreadEnv); null when the repository set its own. */
export function stepJobs(env: readonly { name: string; value?: string }[] | undefined): number | null {
  const v = (name: string) => env?.find((e) => e.name === name)?.value;
  const n = Number(v("AUTOCRAFT_RUSTC_DROP_JOBS"));
  return Number.isInteger(n) && n > 0 && v("CARGO_BUILD_JOBS") === String(n) ? n : null;
}
/**
 * A container's resources in a step pod; `extraMemory` bytes (the in-memory warm target) are added to its memory request and
 * limit. `cpuM`: a plan step's CPU request in millicores (stepCpu, at most the pod's cpuCap), whose limit is stepCpuLimitM;
 * without one (the AutoCraft-image warm containers), the environment's cpuRequest (at most `cap`) and cpuLimit.
 */
function stepResources(s: KubeSettings, m: StepMemory | null | undefined, extraMemory = 0, cpuM?: number, cap?: number): Resources {
  const mem = stepMemory(s, m);
  const memory = (q: string) => (extraMemory ? String(Math.ceil(quantity(q) + extraMemory)) : q);
  const ephemeral = { requests: s.ephemeralRequest, limits: s.ephemeralLimit };
  if (cpuM !== undefined) {
    return {
      requests: { cpu: `${cpuM}m`, memory: memory(mem.request), "ephemeral-storage": ephemeral.requests },
      limits: { cpu: `${stepCpuLimitM(s, cpuM)}m`, memory: memory(mem.limit), "ephemeral-storage": ephemeral.limits },
    };
  }
  const requestCpu = cap === undefined ? s.cpuRequest : `${Math.min(cap, Math.ceil(quantity(s.cpuRequest) * 1000))}m`;
  return {
    requests: { cpu: requestCpu, memory: memory(mem.request), "ephemeral-storage": ephemeral.requests },
    limits: { cpu: s.cpuLimit, memory: memory(mem.limit), "ephemeral-storage": ephemeral.limits },
  };
}

// Above WARM_MEMORY_MAX_BYTES of expected target (the same threshold as for consumers) the producer's target lives on the volume.
export { WARM_MEMORY_FACTOR, WARM_MEMORY_MAX_BYTES };
/** The memory a producer's pod adds for an in-memory target, or null when the target goes on the volume: no published version is known yet (the first build), or it is large. */
export function warmMemory(warm: WarmPod): number | null {
  if (warm.volume || !warm.bytes || warm.bytes <= 0) return null;
  const bytes = Math.ceil(warm.bytes * WARM_MEMORY_FACTOR);
  return bytes > WARM_MEMORY_MAX_BYTES ? null : bytes;
}
/** The memory a consumer's pod adds for a memory-backed warm target of a version of `bytes`, or null when it is too large for memory. */
export function warmCopyMemory(bytes: number | null | undefined): number | null {
  if (!bytes || bytes <= 0) return null;
  const n = warmTmpfsBytes(bytes);
  return n > WARM_MEMORY_MAX_BYTES ? null : n;
}

/**
 * The most CPU (millicores) and memory (bytes) one stage of a task requests: what its run holds on its node while it lives.
 * Stages run one at a time and a pod's request is its largest container's (steps are init containers), except that the steps of
 * a parallel run run at the same time and add up, so this is the larger of an app pod and a step pod. `extra` is an in-memory
 * warm target's bytes (warmMemory for a producer, warmCopyMemory for a consumer), which the offline pod's step containers add.
 * `stepCpuM`: the largest stage's CPU request (planCpu, which adds up a parallel run); the environment's cpuRequest without one.
 * `concurrent`: the most steps one parallel run of the plan has (widestRun), whose memory adds up.
 */
export function taskRequest(s: KubeSettings, memory?: StepMemory | null, extra = 0, postgres = false, stepCpuM?: number, concurrent = 1): { cpuM: number; memBytes: number } {
  const pg = (k: "cpu" | "memory") => (postgres ? quantity(POSTGRES_RESOURCES.requests[k]!) : 0);
  return {
    cpuM: Math.ceil(Math.max(quantity(APP_CPU_REQUEST), (stepCpuM === undefined ? quantity(s.cpuRequest) : stepCpuM / 1000) + pg("cpu")) * 1000),
    memBytes: Math.ceil(Math.max(quantity(APP_MEMORY_REQUEST), concurrent * (quantity(stepMemory(s, memory).request) + extra) + pg("memory"))),
  };
}

/**
 * The limits and ephemeral storage one stage counts against a quota, beside taskRequest's requests: the largest container's,
 * since a pod runs its init containers one after another, or a parallel run's sum, whose containers run at the same time.
 * `run`: the plan's widest parallel run and its step containers' largest CPU limit (widestRun). The CPU limit is that or the
 * AutoCraft-image containers' own; with `warm`, the run may have warm containers, which are limited at the environment's cpuLimit.
 */
export function taskLimits(s: KubeSettings, memory?: StepMemory | null, extra = 0, postgres = false, run: { steps: number; cpuLimitM: number } = { steps: 1, cpuLimitM: 0 }, warm = false): { cpuM: number; memBytes: number; ephRequest: number; ephLimit: number } {
  const pg = (side: "requests" | "limits", k: "cpu" | "memory" | "ephemeral-storage") => (postgres ? quantity(POSTGRES_RESOURCES[side][k]!) : 0);
  const n = run.steps;
  return {
    cpuM: Math.ceil(Math.max(quantity(APP_CPU_LIMIT), Math.max(warm ? quantity(s.cpuLimit) : 0, run.cpuLimitM / 1000) + pg("limits", "cpu")) * 1000),
    memBytes: Math.ceil(Math.max(quantity(APP_MEMORY_LIMIT), n * (quantity(stepMemory(s, memory).limit) + extra) + pg("limits", "memory"))),
    ephRequest: Math.ceil(n * quantity(s.ephemeralRequest) + pg("requests", "ephemeral-storage")), ephLimit: Math.ceil(n * quantity(s.ephemeralLimit) + pg("limits", "ephemeral-storage")),
  };
}

/**
 * The room (bytes) a run that reserved `reservedBytes` has for one memory-backed warm copy in a pod whose `concurrent` step
 * containers run at the same time, each requesting `stepBytes`. Each of them adds the copy to its own request, so the steps of
 * a parallel run (with a Postgres sidecar when `postgres`) share what is left.
 */
export function copyRoom(reservedBytes: number, stepBytes: number, concurrent = 1, postgres = false): number {
  const pg = postgres && concurrent > 1 ? quantity(POSTGRES_RESOURCES.requests.memory!) : 0;
  return Math.max(0, Math.floor((reservedBytes - pg - concurrent * stepBytes) / concurrent));
}

/**
 * Scales the requests and limits of the containers of a parallel run down in proportion where, with the sidecar's (`postgres`),
 * they add up to more than `cap` holds. A request never stays above its limit.
 */
function shareRun(containers: readonly Resources[], cap: RunCap, postgres: boolean): void {
  const share = (side: keyof Resources, key: string, max: number | undefined, unit: "m" | "") => {
    if (max === undefined || !Number.isFinite(max)) return;
    const of = (q: string) => quantity(q) * (unit === "m" ? 1000 : 1);
    const sum = containers.reduce((n, r) => n + of(r[side][key]!), 0);
    const room = max - (postgres ? of(POSTGRES_RESOURCES[side][key]!) : 0);
    if (sum <= room) return;
    for (const r of containers) r[side][key] = `${Math.max(1, Math.floor(of(r[side][key]!) * (room / sum)))}${unit}`;
  };
  share("limits", "cpu", cap.limCpuM, "m");
  share("limits", "memory", cap.limMemBytes, "");
  share("limits", "ephemeral-storage", cap.ephLimit, "");
  share("requests", "memory", cap.memBytes, "");
  share("requests", "ephemeral-storage", cap.ephRequest, "");
  for (const r of containers) {
    for (const key of Object.keys(r.requests)) if (quantity(r.requests[key]!) > quantity(r.limits[key]!)) r.requests[key] = r.limits[key]!;
  }
}

function container(name: string, image: string, resources: Resources, extra: Record<string, unknown>) {
  return {
    name, image, imagePullPolicy: "IfNotPresent", resources,
    securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
    ...extra,
  };
}

const envList = (o: Record<string, string>) => Object.entries(o).map(([name, value]) => ({ name, value }));

/** The label of step pods that compile and test (offline groups), which an unplaced task pod keeps away from (AWAY_FROM_HEAVY). */
export const HEAVY_LABEL = { "craft.build/heavy": "true" } as const;
/**
 * An unplaced task pod (no capacity view, so the scheduler picks its node, and its volume binds there for every later stage)
 * prefers nodes without other runs' heavy step pods, in any namespace. A preference: a node that has them still takes it.
 */
export const CONTROL_PLANE_LABEL = "node-role.kubernetes.io/control-plane";
/**
 * Control-plane nodes run etcd: pods the scheduler places lean towards workers, a light preference that the scheduler's
 * resource scoring and a pod's other preferences outweigh, so the control-plane nodes' cores are used too (k3s keeps its own
 * reserve there). Merge this into a pod's affinity with `preferWorkers`.
 */
export const PREFER_WORKERS = {
  weight: 10,
  preference: { matchExpressions: [{ key: CONTROL_PLANE_LABEL, operator: "DoesNotExist" }] },
};

/** `affinity` (any existing node, pod and anti-affinity terms kept) plus the preference for worker nodes. */
export function preferWorkers(affinity: { nodeAffinity?: Record<string, unknown>; [k: string]: unknown } = {}) {
  const node = affinity.nodeAffinity ?? {};
  const prefs = (node.preferredDuringSchedulingIgnoredDuringExecution as unknown[] | undefined) ?? [];
  return { ...affinity, nodeAffinity: { ...node, preferredDuringSchedulingIgnoredDuringExecution: [...prefs, PREFER_WORKERS] } };
}

/**
 * Where a pod with a node goes. A task pod's volume binds where the pod lands (WaitForFirstConsumer; a volume bound by an
 * earlier task pod holds a recreated one on its node by itself), so the runner's choice is a preference: the runner sees
 * only the build namespace's pods, and the scheduler, which sees every pod, has the final say; the run's reservation
 * follows the node it picks. A later stage's volume is on its node, so the node is required.
 */
const hostname = (node: string) => ({ matchExpressions: [{ key: "kubernetes.io/hostname", operator: "In", values: [node] }] });
const nodeAffinity = (stage: number, node: string) => stage === STAGE_TASK
  ? { nodeAffinity: { preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 100, preference: hostname(node) }] } }
  : { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [hostname(node)] } } };

const AWAY_FROM_HEAVY = {
  podAntiAffinity: {
    preferredDuringSchedulingIgnoredDuringExecution: [{
      weight: 100,
      podAffinityTerm: { topologyKey: "kubernetes.io/hostname", namespaceSelector: {}, labelSelector: { matchLabels: { ...APP_LABEL, ...HEAVY_LABEL } } },
    }],
  },
};

function pod(c: PodCtx, network: "api" | TaskStep["network"], volumes: object[], initContainers: object[], containers: object[], labels: Record<string, string> = {}, spec: Record<string, unknown> = {}) {
  return {
    apiVersion: "v1", kind: "Pod",
    metadata: {
      name: c.name, namespace: c.s.namespace,
      labels: { ...APP_LABEL, "craft.build/env": c.envId, "craft.build/task": String(c.taskId), "craft.build/stage": String(c.stage), "craft.build/network": network, ...labels },
    },
    spec: {
      restartPolicy: "Never", automountServiceAccountToken: false, enableServiceLinks: false, activeDeadlineSeconds: Math.max(60, Math.round(c.deadlineSec)),
      terminationGracePeriodSeconds: 5,
      nodeSelector: { "kubernetes.io/arch": ARCH_LABEL[c.s.arch] },
      affinity: preferWorkers(c.node ? nodeAffinity(c.stage, c.node) : c.stage === STAGE_TASK ? AWAY_FROM_HEAVY : {}),
      priorityClassName: buildPriorityClass(c.s, c.stage, c.lane),
      ...(c.s.runtimeClassName ? { runtimeClassName: c.s.runtimeClassName } : {}),
      securityContext: { runAsNonRoot: true, runAsUser: POD_UID, runAsGroup: POD_UID, fsGroup: POD_UID, seccompProfile: { type: "RuntimeDefault" } },
      volumes: [{ name: "work", persistentVolumeClaim: { claimName: c.pvc } }, ...volumes],
      ...(initContainers.length ? { initContainers } : {}),
      containers,
      ...spec,
    },
  };
}

export function pvcSpec(s: KubeSettings, envId: string, taskId: number, name: string) {
  return {
    apiVersion: "v1", kind: "PersistentVolumeClaim",
    metadata: { name, namespace: s.namespace, labels: { ...APP_LABEL, "craft.build/env": envId, "craft.build/task": String(taskId) } },
    spec: { accessModes: ["ReadWriteOnce"], storageClassName: s.storageClass, resources: { requests: { storage: s.storage } } },
  };
}

/** A pod of the AutoCraft image running `worker pod <phase>`. */
function appPod(c: PodCtx, image: string, phase: "task" | "source" | "upload", network: "api" | "fetch", env: Record<string, string>, workReadOnly: boolean) {
  return pod(c, network, [{ name: "tmp", emptyDir: { sizeLimit: "2Gi" } }], [], [
    container(phase, image, appResources(c.s), {
      args: ["worker", "pod", phase],
      env: envList({ HOME: "/tmp", XDG_CACHE_HOME: "/tmp", AUTOCRAFT_POD_TASK: String(c.taskId), ...env }),
      volumeMounts: [{ name: "work", mountPath: "/work", readOnly: workReadOnly }, { name: "tmp", mountPath: "/tmp" }],
    }),
  ]);
}

export const taskPod = (c: PodCtx, image: string, key: string) =>
  appPod(c, image, "task", "api", { AUTOCRAFT_POD_KEY: key, AUTOCRAFT_WORKER_URL: c.s.workerUrl }, false);
/** `warmCommit`: the warm version the task's node holds, which the source pod lists the checkout's changes against. */
export const sourcePod = (c: PodCtx, image: string, warmCommit?: string | null) =>
  appPod(c, image, "source", "fetch", warmCommit ? { AUTOCRAFT_POD_WARM_COMMIT: warmCommit } : {}, false);
export const uploadPod = (c: PodCtx, image: string, key: string, ran: number) =>
  appPod(c, image, "upload", "api", { AUTOCRAFT_POD_KEY: key, AUTOCRAFT_WORKER_URL: c.s.workerUrl, AUTOCRAFT_POD_RAN: String(ran) }, true);

/** Where the CI runners check `repo` out (GITHUB_WORKSPACE), or null when its name cannot be a path segment. */
export function ciCheckout(repo: string): string | null {
  const name = slugOf(repo).split("/").pop() ?? "";
  return /^[A-Za-z0-9._-]{1,100}$/.test(name) && name !== "." && name !== ".." ? `/home/runner/_work/${name}/${name}` : null;
}

/**
 * The env of a step that uses the compile cache. sccache's key covers the compiler, the arguments, the CARGO_* variables
 * and the working directory, so the step matches the CI gate's job: its env (CARGO_TERM_COLOR through the rustc wrapper),
 * CARGO_HOME, and the checkout and default target dir at the runner's paths (`ciCheckout`, no CARGO_TARGET_DIR). The store
 * is the gate's `sccache/<cache-version>`: read-only for build pods, which never get the cache's write credentials; a warm
 * producer's steps write it (their credentials come from the writer Secret, `writerEnv`).
 */
function ciEnv(gate: Record<string, string>): Record<string, string> {
  return { CARGO_INCREMENTAL: "0", CARGO_NET_RETRY: "10", RUST_BACKTRACE: "1", ...gate, AUTOCRAFT_CI_TERM_COLOR: gate.CARGO_TERM_COLOR ?? "always" };
}
function sccacheEnv(url: string, cacheVersion: string, write: boolean): Record<string, string> {
  return {
    SCCACHE_WEBDAV_ENDPOINT: url, SCCACHE_WEBDAV_KEY_PREFIX: `sccache/${cacheVersion}`, ...(write ? {} : { SCCACHE_WEBDAV_RW_MODE: "READ_ONLY" }),
    // A step falls back to plain rustc when the cache cannot be reached, and the server lives until the step ends.
    SCCACHE_IGNORE_SERVER_IO_ERROR: "1", SCCACHE_IDLE_TIMEOUT: "0",
  };
}
/**
 * What a step needs to render without a display server: Mesa's software Vulkan (lavapipe) and GL (llvmpipe), with the shader
 * cache on the step's writable /tmp (the root filesystem is read-only).
 */
export const renderEnv = (arch: KubeSettings["arch"]): Record<string, string> => ({
  VK_ICD_FILENAMES: `/usr/share/vulkan/icd.d/lvp_icd.${arch}.json`, WGPU_BACKEND: "vulkan", LP_NUM_THREADS: "4",
  XDG_CACHE_HOME: "/tmp/cache", MESA_SHADER_CACHE_DIR: "/tmp/cache/mesa",
});
/** The env every step at the CI paths shares: the gate's (ciEnv), HOME, CARGO_HOME and CI. */
export const gateEnvOf = (prepared: Pick<Prepared, "env">): Record<string, string> => ({ ...ciEnv(prepared.env), HOME: "/tmp", CARGO_HOME: "/cache/cargo", CI: "1" });
/**
 * What a warm tree was built with besides the image and the paths: the shared step env, the cache version, and the commit
 * of each configured checkout, in the configured order (null where the gate gave none). Those checkouts are mounted at fixed
 * paths, and a build script that reads them without a rerun-if-changed for them would otherwise count as fresh against
 * another commit's files.
 */
export const warmEnvHash = (prepared: Pick<Prepared, "env" | "cacheVersion" | "checkouts">): string =>
  createHash("sha256").update(JSON.stringify([Object.entries(gateEnvOf(prepared)).sort(), prepared.cacheVersion ?? null, ...prepared.checkouts.map((c) => c.ref)])).digest("hex");
/** The writer Secret's credentials as env references: the values never pass through the runner or the pod spec. */
const writerEnv = (secret: string, user: string, password: string) => [
  { name: user, valueFrom: { secretKeyRef: { name: secret, key: "username" } } },
  { name: password, valueFrom: { secretKeyRef: { name: secret, key: "password" } } },
];

/** What a warm producer's offline pod adds (warmWriter environments, step `warm` tasks): the key, the toolchain image, and whether the store's gc runs after the publish. */
export type WarmPod = {
  key: string; gc: boolean;
  /** Size of the key's last published version (src/build/warm-queue.ts warmBytes); absent before the first publish. */
  bytes?: number | null;
  /** Blob sha256s consumers failed on (warm-sync's status): the publish fetches and repairs them. */
  recheck?: string[];
  /** The pod's node, when its warm store's volume (`craft-warm-<node>`) is in the namespace: the restore copies from it. */
  node?: string;
  /** The nodes reflink warm copies into a pod's volume (loadWarmReflink): the target goes on the volume, never in memory. */
  volume?: boolean;
};
/** At most this many rechecked blobs go into one publish's env. */
export const MAX_RECHECK = 200;

/**
 * One group of steps, after a disk check (and, in the first group, a package check). Offline steps get the CI gate's env and
 * its extra checkouts; a `fetch` or `mirror` step gets neither, as in the container runtime. A `mirror`
 * pod resolves crates.io and GitHub to the crate mirror and trusts its CA. With `sccacheUrl` set and a CI gate, offline
 * steps that mount the build dirs read the CI runners' compile cache (`ciEnv`, `sccacheEnv`), and their pod carries the
 * `craft.build/cache=read` label that lets it reach the cache's read-only port.
 *
 * Before warm-restore or warm-copy, `toolchain-id` (toolchain image) writes the image's rustc and toolchain file for them to
 * match versions on (src/warm/toolchain.ts).
 *
 * With `warm` (an offline group of a warm producer): `warm-restore` fills a memory-backed target dir at the checkout with the
 * key's newest warm version, the steps build at the CI paths and write the compile cache, and `warm-publish` (then, when
 * due, `warm-gc`) publishes the target and CARGO_HOME. The pod carries `craft.build/cache=write`. Only the steps, the
 * publish and the gc get the writer credentials; only the publish mounts the signing key. The restore and the gc mount the
 * public key from the `warm-verify-key` ConfigMap.
 *
 * With `use` (an offline group of any other build that starts warm, src/build/warm-mount.ts): `warm-copy` fills the target
 * at the checkout from the node's warm version, in memory (`tmpfs`) or on the task's volume (`pvc`), and the steps build at
 * the CI paths, as the version was built. A `fetch` or `mirror` group with `use` (one before such an offline group) runs
 * `warm-copy` for CARGO_HOME only before its steps, so their fetch finds the version's crates in place. The copy is the
 * AutoCraft image and runs no repository code; only it mounts the node's warm dir.
 *
 * A group with a `postgres` step runs the `postgres` sidecar and `postgres-wait` right before the first such step, or before
 * the parallel run when that step is in it (postgresParts). The wait creates one database per such step, and each gets its own
 * in its env (postgresEnv). They share the pod's one server and its roles, and the steps of a parallel run share one 127.0.0.1,
 * so fixed ports, fixed database names and server-wide objects can collide. Without `postgresImage` the launcher refuses the
 * group before this.
 *
 * A group that ends with a parallel run (parallelRun, not in a warm producer's pod) has the run's steps as the pod's regular
 * containers, after its other steps as init containers: Kubernetes starts them together, ends the pod when all of them have
 * exited and fails it when any one failed. Each gets its own CPU request, limit and job counts (runCpu, stepThreadEnv).
 */
export function stepPod(c: PodCtx, image: string, appImage: string, plan: TaskStep[], group: Group, prepared: Prepared, checkPackages: boolean, repo: string, warm?: WarmPod, use?: WarmUse) {
  const offline = group.network === "none";
  const mirror = group.network === "mirror";
  const checkout = ciCheckout(repo);
  const cacheVersion = prepared.cacheVersion;
  const writing = !!warm && offline && !!checkout;
  const starting = !writing && !!use && offline && !!checkout;
  const seeding = !writing && !!use && !offline && !!checkout;
  const cacheUrl = writing ? c.s.cacheWriteUrl : c.s.sccacheUrl;
  const cached = (step: TaskStep): boolean => offline && !step.bare && !!cacheUrl && !!cacheVersion && !!checkout;
  const atCi = (step: TaskStep): boolean => cached(step) || ((writing || starting) && !step.bare);
  const target = writing || starting ? `${checkout}/target` : null;
  const volumes: object[] = [{ name: "check-tmp", emptyDir: { sizeLimit: "64Mi" } }];
  const mp = mirror ? mirrorParts(c.s, appImage, "check-tmp") : null;
  if (mp) volumes.push(mp.volume);
  // In memory when the version's size is known and moderate (the build containers' memory limit grows by it); else on the task's volume.
  const extraMemory = writing ? warmMemory(warm!) : null;
  // A consumer's memory-backed target is charged to the pod: warm-copy and the steps get its size on top of their memory.
  const copyMemory = starting && use!.target === "tmpfs" ? warmTmpfsBytes(use!.bytes) : null;
  const targetVolume: { name: string; subPath?: string } = extraMemory !== null || copyMemory !== null
    ? { name: "warm-target" }
    : { name: "work", subPath: "target" };
  if (starting || seeding) {
    volumes.push(warmNodeVolume(use!), warmVerifyVolume());
    if (copyMemory !== null) volumes.push({ name: "warm-target", emptyDir: { medium: "Memory", sizeLimit: String(copyMemory) } });
  }
  if (writing) {
    volumes.push(
      ...(extraMemory !== null ? [{ name: "warm-target", emptyDir: { medium: "Memory", sizeLimit: String(Math.ceil(quantity(stepMemory(c.s, c.memory).limit) + extraMemory)) } }] : []),
      { name: "warm-meta", emptyDir: { sizeLimit: "1Mi" } }, { name: "warm-tmp", emptyDir: { sizeLimit: "2Gi" } },
      { name: "warm-verify", configMap: { name: WARM_VERIFY_CONFIGMAP, items: [{ key: "public.pem", path: "public.pem" }] } },
      { name: "warm-signing", secret: { secretName: c.s.signingSecret, items: [{ key: "private.pem", path: "private.pem" }], defaultMode: 0o440 } },
      ...(warm!.node ? [warmNodeVolume({ node: warm!.node })] : []),
    );
  }
  const gateEnv = gateEnvOf(prepared);
  // A warm producer's steps stay in order: its publish has to follow the build.
  const par = writing ? null : parallelRun(plan, group);
  const pgFirst = group.steps.findIndex((i) => plan[i]!.postgres);
  const pg = pgFirst >= 0 && c.s.postgresImage ? postgresParts(c.s.postgresImage, c.s, group.steps.filter((i) => plan[i]!.postgres).map(postgresDatabase)) : null;
  const pgM = pg ? postgresCpuM() : 0;
  // The steps of a parallel run share the run's reservation, beside the sidecar.
  const parCpu = par ? runCpu(c.s, c.cpu, par.map((i) => plan[i]!), c.cpuCap, pgM) : [];
  const steps = group.steps.map((i) => {
    const step = plan[i]!;
    const ci = atCi(step);
    // /tmp gets the step's ephemeral limit, as /src does: compilers and build scripts write large temporary
    // files there (a clippy run of artcraft-services passed 2Gi), and the pod's total limit still bounds both.
    volumes.push({ name: `src-${i}`, emptyDir: { sizeLimit: c.s.ephemeralLimit } }, { name: `tmp-${i}`, emptyDir: { sizeLimit: c.s.ephemeralLimit } });
    // A step at the CI paths works in the runner's checkout path; /src is the same directory, for scripts that name it.
    const mounts: object[] = [
      { name: "work", mountPath: "/pristine", subPath: "src", readOnly: true },
      { name: `src-${i}`, mountPath: "/src" },
      ...(ci ? [{ name: `src-${i}`, mountPath: checkout }] : []),
      { name: `tmp-${i}`, mountPath: "/tmp" },
      ...(step.bare ? [] : [
        target ? { ...targetVolume, mountPath: target } : { name: "work", mountPath: ci ? `${checkout}/target` : "/target", subPath: "target" },
        { name: "work", mountPath: "/cache", subPath: "cache" },
      ]),
      // Read-only: the publish signs what toolchain-id and the restore wrote there (toolchain key, build start, bad blobs).
      ...(writing ? [{ name: "warm-meta", mountPath: "/meta", readOnly: true }] : []),
      { name: "work", mountPath: "/out", subPath: `out/${i}` },
      ...(offline ? prepared.mounts.map((m) => ({ name: "work", mountPath: m.target, subPath: m.sub, readOnly: true })) : []),
      ...(mp ? [mp.mount] : []),
    ];
    const env = ci
      ? {
        ...gateEnv, ...(cached(step) ? sccacheEnv(cacheUrl!, cacheVersion!, writing) : {}),
        ...(writing ? { CARGO_NET_OFFLINE: "true", ...(c.endsAt ? { AUTOCRAFT_POD_ENDS_AT: String(c.endsAt) } : {}), ...(prepared.warmCommand ? { AUTOCRAFT_WARM_COMMAND: prepared.warmCommand } : {}) } : {}),
      }
      : { ...(offline ? prepared.env : {}), ...(mp ? mp.env : {}), HOME: "/tmp", CARGO_HOME: "/cache/cargo", CARGO_TARGET_DIR: "/target", CI: "1" };
    if (c.s.display && !writing) Object.assign(env, renderEnv(c.s.arch));
    if (step.postgres) Object.assign(env, postgresEnv(i));
    // A step from the group's first `postgres` step on runs beside the sidecar, which the reservation counts within it.
    const beside = pg && group.steps.indexOf(i) >= pgFirst ? pgM : 0;
    const cpuM = par?.includes(i) ? parCpu[par.indexOf(i)]! : Math.min(c.cpuCap === undefined ? Infinity : Math.max(RUN_MIN_CPU_M, c.cpuCap - beside), stepCpu(c.s, c.cpu, step));
    return container(stepContainer(i), image, stepResources(c.s, c.memory, extraMemory ?? copyMemory ?? 0, cpuM), {
      command: ["/bin/sh", "-c", writing && ci ? WARM_STEP_WRAPPER : cached(step) ? CACHE_STEP_WRAPPER : STEP_WRAPPER, "step", String(stepCap(c.s, step)), ...step.cmd],
      workingDir: ci ? checkout : "/src",
      env: [...envList({ ...stepThreadEnv(cpuM, env), ...env }), ...(writing && cached(step) ? writerEnv(c.s.writerSecret!, "SCCACHE_WEBDAV_USERNAME", "SCCACHE_WEBDAV_PASSWORD") : [])],
      volumeMounts: mounts,
    });
  });
  if (par && c.runCap) shareRun(par.map((i) => steps[group.steps.indexOf(i)]!.resources), c.runCap, !!pg);
  const disk = container(DISK_CONTAINER, appImage, appResources(c.s), {
    args: ["worker", "pod", "disk"],
    env: envList({ HOME: "/tmp", AUTOCRAFT_POD_DISK_LIMIT: String(Math.floor(quantity(c.s.storage))) }),
    volumeMounts: [{ name: "work", mountPath: "/work", readOnly: true }, { name: "check-tmp", mountPath: "/tmp" }],
  });
  const wait = mp?.wait ?? [];
  const check = checkPackages && prepared.packages.length
    ? [container(PACKAGES_CONTAINER, image, appResources(c.s), { command: ["/bin/sh", "-c", PACKAGES_CHECK, "check", ...prepared.packages], env: envList({ HOME: "/tmp" }), volumeMounts: [{ name: "check-tmp", mountPath: "/tmp" }] })]
    : [];
  const spec = mp?.spec ?? {};
  // The pod's regular containers: the steps of its parallel run, or its last step.
  const runAt = par ? group.steps.indexOf(par[0]!) : steps.length - 1;
  // The sidecar starts right before the group's first `postgres` step, so the steps before it run without it; when that step
  // is in the parallel run, right before the run.
  const pgAt = Math.min(pgFirst, runAt);
  if (pg) volumes.push(...pg.volumes);
  const run = pg ? [...steps.slice(0, pgAt), pg.server, pg.wait, ...steps.slice(pgAt)] : steps;
  const regular = steps.length - runAt;
  if (!writing) {
    const labels: Record<string, string> = { ...(group.steps.some((i) => cached(plan[i]!)) ? { "craft.build/cache": "read" } : {}), ...(offline ? HEAVY_LABEL : {}) };
    const copy = starting || seeding
      ? [
        container(TOOLCHAIN_ID_CONTAINER, image, appResources(c.s), toolchainIdParts([{ name: "check-tmp", mountPath: "/tmp" }])),
        container(WARM_COPY_CONTAINER, appImage, stepResources(c.s, c.memory, copyMemory ?? 0, undefined, c.cpuCap), warmCopyParts(use!, { checkout: checkout!, image, envHash: warmEnvHash(prepared), targetVolume, tmpVolume: "check-tmp", cargoOnly: seeding })),
      ]
      : [];
    return pod(c, group.network, volumes, [disk, ...wait, ...check, ...copy, ...run.slice(0, -regular)], run.slice(-regular), labels, spec);
  }
  const w = warmPhases(c, appImage, warm!, slugOf(repo), target!, checkout!, image, warmEnvHash(prepared), targetVolume, extraMemory);
  const [init, last] = warm!.gc ? [[...run, w.publish], [w.gc]] : [run, [w.publish]];
  const id = container(TOOLCHAIN_ID_CONTAINER, image, appResources(c.s), toolchainIdParts([{ name: "warm-meta", mountPath: "/meta" }, { name: "warm-tmp", mountPath: "/tmp" }], TOOLCHAIN_DIR));
  return pod(c, group.network, volumes, [disk, ...wait, ...check, id, w.restore, ...init], last, { "craft.build/cache": "write", ...HEAVY_LABEL }, spec);
}

/** The AutoCraft-image containers of a warm producer's pod (`slug` is the tracked `owner/name`, which the manifest header records) (`worker pod warm-restore|warm-publish|warm-gc`, src/worker/pod.ts). */
function warmPhases(c: PodCtx, appImage: string, warm: WarmPod, slug: string, target: string, checkout: string, image: string, envHash: string, targetVolume: { name: string; subPath?: string }, extraMemory: number | null) {
  const v = (o: Record<string, string>) => envList({ HOME: "/tmp", ...Object.fromEntries(Object.entries(o).map(([k, x]) => [`AUTOCRAFT_WARM_${k}`, x])) });
  const signing = { name: "warm-signing", mountPath: "/keys/signing", readOnly: true };
  const verify = { name: "warm-verify", mountPath: "/keys/verify", readOnly: true };
  const tmp = { name: "warm-tmp", mountPath: "/tmp" };
  const writer = writerEnv(c.s.writerSecret!, "AUTOCRAFT_WARM_STORE_USER", "AUTOCRAFT_WARM_STORE_PASSWORD");
  const phase = (name: string, env: object[], mounts: object[], extraMemory: number | null = null) =>
    container(name, appImage, stepResources(c.s, c.memory, extraMemory ?? 0), { args: ["worker", "pod", name], env, volumeMounts: [...mounts, tmp] });
  return {
    // The restore sets the checkout's mtimes (in the task's volume, before the steps copy it) for the version it restored.
    restore: phase(WARM_RESTORE_CONTAINER, v({ STORE_URL: c.s.sccacheUrl!, KEY: warm.key, TARGET: target, VERIFY_KEYS: VERIFY_KEY, IMAGE: image, ENV_HASH: envHash, TOOLCHAIN_DIR, BAD_BLOBS_FILE, STAMP_FILE, ...(warm.node ? { SOURCE: WARM_MOUNT } : {}) }),
      [{ name: "work", mountPath: "/work" }, { ...targetVolume, mountPath: target }, { name: "warm-meta", mountPath: "/meta" }, verify,
        ...(warm.node ? [{ name: "warm-node", mountPath: WARM_MOUNT, subPath: warm.key, readOnly: true }] : [])], extraMemory),
    publish: phase(WARM_PUBLISH_CONTAINER, [
      ...v({ STORE_WRITE_URL: c.s.cacheWriteUrl!, KEY: warm.key, REPO: slug, SIGNING_KEY, TARGET: target, CARGO_HOME: "/cache/cargo", CHECKOUT: checkout, IMAGE: image, ENV_HASH: envHash, TOOLCHAIN_DIR, BAD_BLOBS_FILE, STAMP_FILE,
        ...(warm.recheck?.length ? { RECHECK: warm.recheck.filter((x) => /^[0-9a-f]{64}$/.test(x)).slice(0, MAX_RECHECK).join(",") } : {}) }),
      ...writer,
    ], [
      { name: "work", mountPath: "/work", readOnly: true }, { name: "work", mountPath: "/cache", subPath: "cache", readOnly: true },
      { ...targetVolume, mountPath: target, readOnly: true }, { name: "warm-meta", mountPath: "/meta", readOnly: true }, signing,
    ]),
    gc: phase(WARM_GC_CONTAINER, [...v({ STORE_WRITE_URL: c.s.cacheWriteUrl!, VERIFY_KEYS: VERIFY_KEY }), ...writer], [verify]),
  };
}

/** A step's time limit: its own, capped by the environment's. */
export const stepCap = (s: KubeSettings, step: TaskStep): number => Math.min(step.timeoutSec, s.maxStepSec);
