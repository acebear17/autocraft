// Types of the worker API (docs/pipeline.md, "Build environments and tasks").
import type { GateConfig } from "./ext-checkouts.ts";
export type Capabilities = {
  os: "linux" | "macos" | "windows";
  arch: "x86_64" | "aarch64";
  cpus: number;
  memGb: number;
  diskGb: number;
  display: boolean;
  gpu: boolean;
  toolchains: string[];
  /** The worker holds the warm-snapshot signing key, so it takes no task that runs PR code. */
  warmSigner?: boolean;
};

export type Requires = Partial<Pick<Capabilities, "os" | "arch" | "display" | "gpu">> & {
  toolchains?: string[];
  minMemGb?: number;
  minDiskGb?: number;
};

export type TaskStep = {
  name: string;
  cmd: string[];
  network: "fetch" | "none";
  timeoutSec: number;
  artifacts?: string[];
  /** Run without the /target and /cache mounts (steps that read neither build output nor the crate cache). */
  bare?: boolean;
  /** A Postgres server runs beside the step; only build pods provide one, so the container runtime refuses it. */
  postgres?: boolean;
  /** A test runner that sets its concurrency from the pod's CPU request (Node test scripts), so build pods size it from its CPU-seconds. */
  cpuFromRequest?: boolean;
  /**
   * Consecutive offline steps with the same key run at the same time in build pods, and the next step starts when all of them
   * have ended; a runtime without pods runs them in order.
   */
  parallel?: string;
};

export type StepResult = { step: string; exitCode: number | null; durationMs: number; timedOut: boolean; peakMemBytes?: number; oomKilled?: boolean };

/**
 * What `claim` returns per task. `sourceUrl` is an anonymous tarball URL for headSha; with `source: "clone"` (a repo that is not
 * public, whose anonymous download GitHub refuses) the worker reads the source from the coordinator's clone instead
 * (WorkerApi.source), and `sourceUrl` is only for a worker of an earlier release.
 */
export type ClaimedTask = {
  id: number;
  repo: string;
  headSha: string;
  baseSha: string | null;
  requires: Requires;
  plan: TaskStep[];
  sourceUrl: string;
  source?: "clone";
  /** The largest tree the source may unpack to: the repo's source size limit (setting `source_max_mib`); absent from an older coordinator. */
  sourceMaxBytes?: number;
  /** The setting `sourceMaxBytes` comes from (`source_max_mib` or `source_max_mib:<repo>`), which a refusal over it names; absent from an older coordinator. */
  sourceSetting?: string;
  /** Every repo owner the server knows, by repo name: a worker has no database to look up the task's repo or the repos its CI gate reads. */
  owners?: Record<string, string>;
  /** The instance's gate workflow and extra checkouts (ext-checkouts.ts); absent: no gate. */
  gateConfig?: GateConfig;
  /** Unified diff (git format, at most 1 MiB) applied to the source before the first step. */
  patch?: string;
  /** Warm cargo target dir: "use" starts from a copy, "build" stores the target dir when all steps pass. */
  warm?: { key: string; role: "use" | "build" };
};

export type ClaimResponse = { tasks: ClaimedTask[]; cancel?: number[] };

export const LIMITS = {
  logChunkBytes: 64 * 1024,
  logTotalBytes: 20 * 1024 * 1024,
  artifactBytes: 50 * 1024 * 1024,
  artifactsTotalBytes: 200 * 1024 * 1024,
  artifactCount: 100,
} as const;
