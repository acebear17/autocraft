// Which queued tasks an environment takes: the rules of the claim over what `loadClaimInputs` read. No statements run here.
import type { Capabilities, Requires, TaskStep } from "../../web/src/api/types.ts";
import type { ClaimInputs, ClaimPick, EnvRecord, TaskRecord } from "../data/build/index.ts";
import { AUTOCRAFT_CI_STEP, PRIVATE_STEPS, WARM_STEP } from "../data/build/index.ts";
import type { Config } from "../data/control/index.ts";
import { envSettings } from "./envs.ts";
import { taskInScope } from "../core/scope.ts";
import { warmClaim } from "./warm-queue.ts";
import { t } from "../i18n/index.ts";

/** A task as the fit check and the head's hold see it: `plan` is the one the environment would run. */
export type FitTask = { id: number; priority: number; repo: string; step: string; warmKey: string | null; requires: Requires; plan: TaskStep[] };

/**
 * Whether an environment has room for a task it would claim (the pod launcher's cluster capacity): "fit" claims it, "misfit"
 * leaves it queued for want of room now while later tasks that fit are still taken (backfill; the first misfit is the head, whose
 * room is held once it has waited ChooseOptions.holdAfterMs, when a node could take it), "skip" passes over a task this environment can never run but
 * another may, and `fail` ends the task at once with that summary (no environment can run it).
 */
export type ClaimFit = (t: FitTask) => Promise<"fit" | "misfit" | "skip" | { fail: string }>;

/**
 * The build claim's order: the highest priority first, then the oldest task (lowest id). The claim reads its candidates in this
 * order (src/data/build/claim.ts, index build_tasks_queue) and chooseTasks takes them in it; the wait line places a queued task by it
 * among the queued tasks some environment would take (claimable).
 */
export const byClaimOrder = (a: Pick<TaskRecord, "id" | "priority">, b: Pick<TaskRecord, "id" | "priority">): number => b.priority - a.priority || a.id - b.id;

export type ChooseOptions = {
  free: number; nowMs: number; fit?: ClaimFit; config: Config; warmMinIntervalMinutes: number;
  /**
   * Holds room for the head (the first task `fit` called a misfit; with `headOnly`, the first it called a fit or a misfit) once it
   * was queued at least `holdAfterMs` before `nowMs`, before any later task is tried, so only tasks that fit beside it are taken.
   * Called with what `fit` was given. Returns whether room was held: false when no node could take the head even when empty, and
   * then later tasks take any free room.
   */
  hold?: (t: FitTask) => boolean | Promise<boolean>;
  holdAfterMs?: number;
  /**
   * Picks and fails nothing: stops at the first task `fit` calls a fit or a misfit (the environment's next task, its head) and holds
   * that task's room once it has waited `holdAfterMs`, whether it fits now or not, so the head is held before any environment
   * claims (the pod launcher's head step).
   */
  headOnly?: boolean;
};
export type Chosen = {
  picks: ClaimPick[]; failed: { id: number; summary: string }[];
  /**
   * The first task `fit` called a misfit (with `headOnly`, a fit or a misfit), and whether its room was held; null when no task
   * tried was one.
   */
  head: { id: number; held: boolean } | null;
};

/** The first requirement an environment with these capabilities lacks, in words; null when it meets them all. */
export function missingOf(caps: Capabilities, req: Requires): string | null {
  if (req.os && caps.os !== req.os) return `OS ${req.os}`;
  if (req.arch && caps.arch !== req.arch) return `architecture ${req.arch}`;
  if (req.display && !caps.display) return "a display";
  if (req.gpu && !caps.gpu) return "a GPU";
  const tool = req.toolchains?.find((x) => !caps.toolchains.includes(x));
  if (tool) return `toolchain ${tool}`;
  if (req.minMemGb !== undefined && caps.memGb < req.minMemGb) return `${req.minMemGb} GB of memory`;
  if (req.minDiskGb !== undefined && caps.diskGb < req.minDiskGb) return `${req.minDiskGb} GB of disk`;
  const service = req.services?.find((x) => !caps.services?.includes(x));
  if (service) return `service ${service}`;
  return null;
}

/** Whether an environment with these capabilities can run a task with these requirements. */
export const satisfies = (caps: Capabilities, req: Requires): boolean => missingOf(caps, req) === null;

const SWITCHED = [["pr-build", "pr-builds"], ["nightly", "nightly"]] as const;

/** The settings a choice over `inputs` reads: the build switches of the candidates' repos. */
export const claimConfigKeys = (inputs: Pick<ClaimInputs, "candidates">): string[] =>
  inputs.candidates.flatMap((t) => SWITCHED.filter(([step]) => step === t.step).map(([, feature]) => `build_feature:${feature}:${t.repo}`));

/** The task builds code from a PR: its head, or an integration branch of PRs (a car's tip build or its repin's lockfile rebuild). */
const runsPrCode = (t: Pick<TaskRecord, "step" | "number">): boolean => t.step === "pr-build" || t.step === "merge-batch" || t.step === "merge-repin" || t.number !== null;

/** The refs of the items a task builds: its PR, the members of its batch, or the members that moved the pins of its car repin. */
function refsOf(t: TaskRecord, inputs: Pick<ClaimInputs, "batches" | "repinMovers">): string[] {
  if (t.number !== null) return [`${t.repo}#${t.number}`];
  const b = inputs.batches.get(t.id);
  if (b) return b.members.map((n) => `${b.repo}#${n}`);
  return (inputs.repinMovers.get(t.id) ?? []).map((n) => `${t.repo}#${n}`);
}

type KubeSettings = ReturnType<typeof envSettings>;

/** The environment's kubernetes settings, or null for another kind. Callers that test many tasks read it once and pass it to `claimable`. */
export const kubeOf = (env: EnvRecord): KubeSettings | null => (env.kind === "kubernetes" ? envSettings(env) : null);

/**
 * Why an environment would not take a task by the claim's own per-task rules (its requirements, the warm producer's and private
 * tasks' lanes, the crate mirror, the build switches and the task's scope), or null when it would. The warm build's interval and the
 * environment's room are not part of it: they change from pass to pass. Pure: claimable is its null, and the wait line and the
 * build-queue check name the refusal of a task no environment takes.
 */
export type ClaimRefusal =
  | { code: "requirements"; missing: string }
  | { code: "no-capabilities" | "warm-lane" | "warm-dirs" | "no-mirror" | "signer" | "confidential" | "private" | "no-base" | "untracked" }
  | { code: "feature-off"; feature: string }
  | { code: "out-of-scope"; notStarted: string[] };

export function claimRefusal(env: EnvRecord, t: TaskRecord, inputs: Pick<ClaimInputs, "tracked" | "startedRefs" | "batches" | "repinMovers">, config: Config, kube: KubeSettings | null = kubeOf(env)): ClaimRefusal | null {
  const caps = env.capabilities;
  if (!caps) return { code: "no-capabilities" };
  const missing = missingOf(caps, t.requires);
  if (missing !== null) return { code: "requirements", missing };
  // The warm producer builds trusted default-branch heads with the cache's write credentials: it takes nothing else, and nothing else takes its builds.
  if (!!kube?.warmWriter !== (t.step === WARM_STEP)) return { code: "warm-lane" };
  // A worker's warm build fills its own warm dirs; build pods have none.
  if (kube && t.warmRole === "build" && t.step !== WARM_STEP) return { code: "warm-dirs" };
  if (t.plan.some((s) => s.network === "mirror") && !kube?.crateMirror) return { code: "no-mirror" };
  // A worker that holds the warm-snapshot signing key runs only default-branch code as it is: no PR, no patch, no merge batch.
  if (caps.warmSigner && (runsPrCode(t) || t.hasPatch)) return { code: "signer" };
  // A security finding's private tasks go only to environments an operator marked confidential, which take no PR code.
  if (env.confidential ? runsPrCode(t) : PRIVATE_STEPS.includes(t.step)) return { code: env.confidential ? "confidential" : "private" };
  // The CI gate of a PR build comes from its base commit.
  if (t.step === "pr-build" && t.baseSha === null) return { code: "no-base" };
  // Untrusted-code builds run only while their feature's switch is on for the repo.
  const feature = SWITCHED.find(([step]) => step === t.step)?.[1];
  if (feature && !config.repo(t.repo).buildFeature(feature)) return { code: "feature-off", feature };
  // Operator smoke tests, the security fix's builds and a repo's CI (src/autoci, on by the repo's own setting) run anywhere,
  // and a warm build in any tracked repo: warmPass queued it for a covered repo (warm-queue.ts warmCoverage), whatever its switch.
  // Pipeline builds run only where taskInScope says so.
  if (t.step === WARM_STEP) return inputs.tracked.has(t.repo) ? null : { code: "untracked" };
  if (t.step !== "smoke-test" && t.step !== "fix-check" && t.step !== AUTOCRAFT_CI_STEP) {
    const refs = refsOf(t, inputs);
    if (!taskInScope(inputs.tracked.get(t.repo), refs, inputs.startedRefs)) return { code: "out-of-scope", notStarted: refs.filter((r) => !inputs.startedRefs.has(r)) };
  }
  return null;
}

/** Whether the environment would take the task by the claim's own per-task rules: claimRefusal finds no refusal. False without reported capabilities. */
export const claimable = (env: EnvRecord, t: TaskRecord, inputs: Pick<ClaimInputs, "tracked" | "startedRefs" | "batches" | "repinMovers">, config: Config, kube: KubeSettings | null = kubeOf(env)): boolean =>
  claimRefusal(env, t, inputs, config, kube) === null;

/** A refusal as a reader reads it; `repo` is the task's. */
export function refusalText(r: ClaimRefusal, repo: string): string {
  switch (r.code) {
    case "no-capabilities": return t("the environment has not reported what it can run");
    case "requirements": return t("the task needs {missing}, which the environment lacks", { missing: r.missing });
    case "warm-lane": return t("the warm producer and the other environments take only their own kind of build");
    case "warm-dirs": return t("its warm build needs a worker's warm directories, which build pods lack");
    case "no-mirror": return t("the task needs the crate mirror, which the environment lacks");
    case "signer": return t("the environment holds the warm signing key and runs no pull request code");
    case "confidential": return t("the environment is confidential and runs no pull request code");
    case "private": return t("a security task runs only on a confidential environment");
    case "no-base": return t("the pull request build has no base commit");
    case "untracked": return t("{repo} is not tracked", { repo });
    case "feature-off": return t("the {feature} build switch is off for {repo}", { feature: r.feature, repo });
    case "out-of-scope": return r.notStarted.length
      ? t("automatic work is off for {repo} and nobody started {refs}", { repo, refs: r.notStarted.join(", ") })
      : t("automatic work is off for {repo} and the task is for no item", { repo });
  }
}

/** `plan` with no step's `parallel` key: what an environment that runs its steps one after another runs. */
const inOrder = (plan: TaskStep[]): TaskStep[] => plan.map(({ parallel: _, ...step }) => step);

/**
 * Picks the oldest of the highest priority of `inputs.candidates` that the environment may run, at most
 * min(free, its slots minus the tasks it is running). A disabled, paused or unreported environment gets none.
 * With `fit`, a task without room now does not end the choice: later tasks that fit are picked in its place (backfill), and
 * once the first such task (the head) has waited `holdAfterMs`, `hold` keeps its room from them. With `headOnly`, it only finds
 * the head and holds its room (ChooseOptions.headOnly).
 * A worker's pick of a plan with `parallel` steps carries that plan without them, since workers run steps in order; build pods
 * (kubernetes) run a parallel run's steps at the same time and keep it.
 * The caller claims the picks with a compare-and-set.
 */
export async function chooseTasks(inputs: ClaimInputs, o: ChooseOptions): Promise<Chosen> {
  const out: Chosen = { picks: [], failed: [], head: null };
  if (o.headOnly && !o.fit) return out;
  const env = inputs.env;
  const caps: Capabilities | null = env?.capabilities ?? null;
  if (!env || !env.enabled || !caps || env.pausedReason || !Number.isInteger(o.free) || o.free <= 0) return out;
  if (env.kind === "local-sandbox" && inputs.pendingUpdate !== null) return out;
  const kube = kubeOf(env);
  const room = Math.min(o.free, (o.fit ? env.operatorSlots : env.slots) - inputs.running);
  if (room <= 0) return out;
  for (const t of [...inputs.candidates].sort(byClaimOrder)) {
    if (out.picks.length >= room) break;
    if (!claimable(env, t, inputs, o.config, kube)) continue;
    let plan: TaskStep[] = t.plan;
    // Only build pods run a parallel run's steps at the same time; a worker's claim stores the plan as it runs it, in order.
    const ordered = !kube && plan.some((s) => s.parallel !== undefined);
    if (ordered) plan = inOrder(plan);
    // A warm build waits for its repo's interval and takes the newest default-branch head, with the plan this environment runs.
    let head = t.headSha, base = t.baseSha;
    if (t.step === WARM_STEP) {
      const w = warmClaim(inputs.warm.get(t.repo), kube!, o.nowMs, t.id, o.warmMinIntervalMinutes);
      if (!w) continue;
      [head, base, plan] = [w.head, w.head, w.plan];
    }
    if (o.fit) {
      const ft: FitTask = { id: t.id, priority: t.priority, repo: t.repo, step: t.step, warmKey: t.warmKey, requires: t.requires, plan };
      const f = await o.fit(ft);
      const waited = o.holdAfterMs !== undefined && o.nowMs - Date.parse(t.queuedAt) >= o.holdAfterMs;
      if (o.headOnly) {
        if (f !== "fit" && f !== "misfit") continue;
        out.head = { id: t.id, held: false };
        if (o.hold && waited) out.head.held = await o.hold(ft);
        return out;
      }
      if (f === "misfit") {
        // Backfill: later tasks that fit are still taken. The head's room is held for it once it has waited long enough, if a
        // node could take it.
        if (!out.head) {
          out.head = { id: t.id, held: false };
          if (o.hold && waited) out.head.held = await o.hold(ft);
        }
        continue;
      }
      if (f === "skip") continue;
      if (f !== "fit") {
        out.failed.push({ id: t.id, summary: f.fail.slice(0, 300) });
        continue;
      }
    }
    if (t.step === WARM_STEP) {
      // The next candidate of this repo sees this claim.
      const facts = inputs.warm.get(t.repo)!;
      facts.active++;
      facts.newestClaimedAt = new Date(o.nowMs).toISOString();
    }
    out.picks.push(t.step === WARM_STEP ? { id: t.id, head, base: base ?? undefined, plan } : ordered ? { id: t.id, plan } : { id: t.id });
  }
  return out;
}
