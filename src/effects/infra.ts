// Infra classes by layer (design 3.5): the layer that raised a failure says what it is, never the message text. T1.7.
// Each layer with a health check has a probe here; the item step runs them and stores what they find
// (src/runner/core-health.ts), and an infra wait reads the stored result, so every job sees the same health.
import type { Db } from "../db/index.ts";
import { KubeError, passingStatus, type KubeApi } from "../build/kube-api.ts";
import { AnswerTimeout, hasConnectionLost, isLockTimeout, isConflict } from "../db/errors.ts";
import type { HealthLayer, InfraLayer } from "../task/contract.ts";

/** An error raised by one of AutoCraft's layers, carrying that layer. Layers throw it; nothing parses messages. */
export class InfraError extends Error {
  readonly layer: InfraLayer;
  constructor(layer: InfraLayer, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InfraError";
    this.layer = layer;
  }
}

/** The layer of a failure, or null for a work failure. */
export function infraLayerOf(error: unknown): InfraLayer | null {
  if (error instanceof InfraError) return error.layer;
  // The workspace's pod or the exec connection to it failed (src/build/workspaces.ts WorkspaceInfraError, named so this module loads no layer).
  if (error instanceof Error && error.name === "WorkspaceInfraError") return "workspace";
  // A cluster API call that failed for a moment (no connection, a timeout, a refused connection, a 5xx or 429): the cluster's;
  // a refusal (403, 404, 422) is not.
  if (error instanceof KubeError) return passingStatus(error.status) ? "cluster" : null;
  // A lock timeout, serialization failure or deadlock that outlasted the write's own retries: contention a later try outlives.
  if (isLockTimeout(error) || isConflict(error)) return "database";
  // A database connection that broke (ConnectionLost) or a statement whose answer never came (AnswerTimeout), or an error one
  // caused: the database's for a moment, never AutoCraft's own fault. Matched by type: other clients fail with the same socket codes.
  if (hasConnectionLost(error) || answerTimedOut(error)) return "database";
  // A write GitHub's write budget held back (src/github/write.ts WritePacedError, named so this module loads no writer): the
  // github layer's, never a failed try of the work.
  if (error instanceof Error && error.name === "WritePacedError") return "github";
  // A git command ended by any signal (src/github/git.ts GitKilledError, named likewise): the github layer's, the layer mergeSource
  // and authorChanges already use for git failures, never the work's. Other non-zero git exits are plain Errors, not covered here.
  if (error instanceof Error && error.name === "GitKilledError") return "github";
  // A serializable write that kept meeting other writes (src/db/write-mode.ts SerializationGaveUp): contention, which a later
  // try outlives, never AutoCraft's own fault.
  return error instanceof Error && error.name === "SerializationGaveUp" ? "database" : null;
}

/** Whether `e` is an AnswerTimeout or was caused by one. */
function answerTimedOut(e: unknown): boolean {
  for (let x = e, depth = 0; x && depth < 5; x = (x as { cause?: unknown }).cause, depth++) if (x instanceof AnswerTimeout) return true;
  return false;
}

/** A layer's health check: true when the layer works now. A throw, or no answer within PROBE_TIMEOUT_MS, counts as failing. */
export type LayerProbe = (db: Db) => Promise<boolean>;

/** Longest a health check may take. */
export const PROBE_TIMEOUT_MS = 15_000;

// The checks load their layer's code when they run: the modules that raise InfraError sit below this one.

/** The environment item sessions run in resolves (exactly one) and its own health check does not fail. */
async function sessionEnvUsable(db: Db): Promise<boolean> {
  const [{ sessionEnv }, { loadEnvs }] = await Promise.all([import("../task/workspace.ts"), import("../data/build/index.ts")]);
  const id = await sessionEnv(db);
  const env = (await loadEnvs(db, { enabled: true })).find((e) => e.id === id);
  return !!env && env.health?.state !== "fail";
}

/**
 * Longest the workspace check gives one workspace, over the pod check, the exec connection and the command together; two fit
 * in PROBE_TIMEOUT_MS.
 */
const WORKSPACE_TRY_MS = 6_000;

/**
 * Runs `true` in workspace `id`. True when it ran; false when the workspace's infrastructure failed (isWorkspaceInfra, a lost
 * exec stream, or no answer within WORKSPACE_TRY_MS); null when the workspace failed for its own reasons (its pod ran out of
 * memory, was evicted or is not the one its row names), which says nothing about the layer.
 */
async function tryWorkspace(db: Db, api: KubeApi, id: number): Promise<boolean | null> {
  const { execInWorkspace, isWorkspaceInfra } = await import("../build/workspaces.ts");
  const ran = execInWorkspace(db, api, id, ["true"], { maxOut: 1024, timeoutMs: WORKSPACE_TRY_MS, connectTimeoutMs: WORKSPACE_TRY_MS }).then(
    (r) => (r.exitCode === 0 ? true : r.transport ? false : null),
    (e: unknown) => (isWorkspaceInfra(e) ? false : null),
  );
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), WORKSPACE_TRY_MS); });
  try {
    return await Promise.race([ran, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The workspace layer works: the session environment is usable and a command runs in a ready workspace of it. The two newest
 * ready workspaces are tried, so one parked or ended during the check does not fail it. It fails only when a try met an
 * infrastructure failure and none ran; a workspace that failed for its own reasons is skipped. With none to run in the check
 * passes, and a workspace that gets ready ends a workspace wait itself (Facts.pods.readyAt).
 */
async function workspaceExecs(db: Db): Promise<boolean> {
  if (!(await sessionEnvUsable(db))) return false;
  const [{ sessionEnv }, { loadWorkspaces }, { inClusterApi }] = await Promise.all([
    import("../task/workspace.ts"), import("../data/build/index.ts"), import("../build/kube-api.ts"),
  ]);
  const ready = [...(await loadWorkspaces(db, { env: await sessionEnv(db), states: ["ready"] })).keys()].sort((a, b) => b - a).slice(0, 2);
  if (!ready.length) return true;
  const api = inClusterApi();
  if (!api) return false;
  let failed = false;
  for (const id of ready) {
    const ran = await tryWorkspace(db, api, id);
    if (ran) return true;
    failed ||= ran === false;
  }
  return !failed;
}

/**
 * The layers the design names that have a check of their own: the database answers; the cluster API lists the pods of the
 * cluster environment and answers a create (an access review for creating pods); GitHub answers an authenticated rate read;
 * the workspace layer runs a command in a ready workspace of a usable session environment; the pod layer has a usable session
 * environment. `runner`, `call`, `lint` and `network` have none: a failure there belongs to one Task Runner, call or log, and
 * its infra wait ends by the backoff after the last failure (infraRetryMs: 15, 30, then 60 minutes), which tries the work again.
 */
const probes = new Map<InfraLayer, LayerProbe>([
  ["database", async (db) => {
    const { freshConfig, SETTINGS } = await import("../data/control/index.ts");
    await freshConfig(db, [SETTINGS.coreV2.name]);
    return true;
  }],
  ["cluster", async (db) => {
    const [{ inClusterApi }, { loadEnvs }, { envSettings }, { workspaceEnvSelector }] = await Promise.all([
      import("../build/kube-api.ts"), import("../data/build/index.ts"), import("../build/envs.ts"), import("../build/workspace-pods.ts"),
    ]);
    const api = inClusterApi();
    if (!api) return false;
    const env = (await loadEnvs(db, { enabled: true })).find((e) => e.kind === "kubernetes");
    // No cluster environment: nothing to reach (the workspace layer names that).
    if (!env) return true;
    const ns = envSettings(env).namespace;
    await api.listPods(ns, workspaceEnvSelector(env.id));
    // A SelfSubjectAccessReview is a create: the API's write path answers too, not only its reads.
    return await api.canI(ns, "create", "pods");
  }],
  ["github", async (db) => {
    const [{ loadTrackedRepos }, { coreRate }] = await Promise.all([import("../data/control/index.ts"), import("../task/review/diff.ts")]);
    const owner = [...(await loadTrackedRepos(db)).keys()].find((r) => r.includes("/"))?.split("/")[0];
    return owner === undefined || (await coreRate(owner)) !== null;
  }],
  ["workspace", workspaceExecs],
  ["pod", sessionEnvUsable],
]);

/** Replaces a layer's health check (tests and the simulator). */
export function registerLayerProbe(layer: InfraLayer, probe: LayerProbe): void {
  probes.set(layer, probe);
}

/** The layers that have a health check. */
export const probedLayers = (): InfraLayer[] => [...probes.keys()];

/** Runs the health checks of those `layers` that have one, beside each other. */
export async function probeLayers(db: Db, layers: readonly InfraLayer[]): Promise<Map<InfraLayer, boolean>> {
  const checked = [...new Set(layers)].filter((l) => probes.has(l));
  const results = await Promise.all(checked.map(async (l) => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), PROBE_TIMEOUT_MS); });
    try {
      return await Promise.race([probes.get(l)!(db).catch(() => false), late]);
    } finally {
      clearTimeout(timer);
    }
  }));
  return new Map(checked.map((l, i) => [l, results[i]!]));
}

/**
 * Whether a layer is healthy, for the end of an infra wait: `harness` while no fault of AutoCraft's own stands; any other
 * layer by what its health check found when the item step last ran it. A layer never checked passes: its wait ends by the
 * backoff after the last failure (infraRetryMs; and, for the workspace, a ready workspace), which tries the work again.
 */
export async function layerHealthy(layer: HealthLayer, db: Db): Promise<boolean> {
  const { harnessHealthy, storedLayerHealthy } = await import("../runner/core-health.ts");
  return layer === "harness" ? await harnessHealthy(db) : await storedLayerHealthy(db, layer);
}
