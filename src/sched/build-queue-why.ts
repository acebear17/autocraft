// Why queued build tasks wait, for the build-queue health check: a task whose job already ended (an orphan nothing will read), a
// task no environment taking builds would claim (claimRefusal, the claim's own rules), or a task the claim would take, which waits
// for build pod or worker room, or, while an environment that takes it has room, for a claim that has not come. One read, made only while tasks wait.
import type { Db } from "../db/index.ts";
import { loadClaimInputs, loadEnvs, PRIVATE_STEPS, WARM_STEP, type EnvRecord, type TaskRecord } from "../data/build/index.ts";
import { loadJobs } from "../data/jobs/index.ts";
import { readConfig, type Config } from "../data/control/index.ts";
import { claimable as takes, claimConfigKeys, claimRefusal, kubeOf, refusalText } from "../build/choose.ts";
import { t } from "../i18n/index.ts";
import { claimableBuilds, noBuildEnv, refusedBuilds, takesBuilds, takesWarm } from "./wait-read.ts";

/**
 * The queued build tasks older than the cut-off, as the claim reads its candidates, sorted by why they wait. `refused`: per reason,
 * how many; `unread`: tasks past the candidates the claim reads, not sorted. `claimable`: tasks some environment would take;
 * `claimFree` of them have an environment that takes them with a build slot free, and `freeSlots` are the free build slots of those
 * environments (the ones that take at least one of the `claimFree` tasks).
 */
export type QueueWhy = { orphans: number; refused: Map<string, number>; claimable: number; claimFree: number; freeSlots: number; unread: number };

const ENDED = new Set(["done", "failed", "cancelled"]);

/** Sorts `tasks` (queued, the claim's candidates) by why they wait; `roomy`: the claimable ones an environment with a free slot takes. Pure. */
export function sortQueued(tasks: readonly TaskRecord[], jobState: ReadonlyMap<number, string>, claimable: ReadonlySet<number>, refused: ReadonlyMap<number, string>, roomy: ReadonlySet<number> = new Set()): Pick<QueueWhy, "orphans" | "refused" | "claimable" | "claimFree"> {
  const out = { orphans: 0, refused: new Map<string, number>(), claimable: 0, claimFree: 0 };
  for (const t of tasks) {
    const job = t.jobId === null ? undefined : jobState.get(t.jobId);
    if (job !== undefined && ENDED.has(job)) out.orphans++;
    else if (claimable.has(t.id)) {
      out.claimable++;
      if (roomy.has(t.id)) out.claimFree++;
    } else {
      const why = refused.get(t.id) ?? noBuildEnv();
      out.refused.set(why, (out.refused.get(why) ?? 0) + 1);
    }
  }
  return out;
}

type Inputs = Parameters<typeof takes>[2];

/** The reason of every queued warm build while no warm producer is enabled, online, unpaused and reporting. */
const noWarmEnv = (): string => t("no warm producer is enabled, online, unpaused and reporting");

/**
 * The warm builds (`tasks`) that some warm producer would take by the claim's per-task rules, and why none takes each of the
 * others: the distinct refusals of the producers, or that there is none. A warm build is the warm producers' alone (the other
 * environments refuse it for its lane), so it is sorted against them. Pure.
 */
function warmSorted(producers: readonly EnvRecord[], inputs: Inputs, config: Config, tasks: readonly TaskRecord[]): { claimable: Set<number>; refused: Map<number, string> } {
  const claimable = new Set<number>(), refused = new Map<number, string>();
  for (const task of tasks) {
    const why = new Set<string>();
    for (const e of producers) {
      const r = claimRefusal(e, task, inputs, config, kubeOf(e));
      if (r === null) { claimable.add(task.id); break; }
      why.add(refusalText(r, task.repo));
    }
    if (!claimable.has(task.id)) refused.set(task.id, producers.length ? [...why].join("; ") : noWarmEnv());
  }
  return { claimable, refused };
}

/**
 * The ids of `tasks` that one of `envs` with a free slot would take by the claim's per-task rules, and the free slots of those
 * environments that take at least one of them (not of an environment none of the tasks fits). Pure.
 */
function roomyTasks(envs: readonly EnvRecord[], inputs: Inputs, config: Config, tasks: readonly TaskRecord[]): { ids: Set<number>; freeSlots: number } {
  const open = envs.filter((e) => e.running < e.slots).map((e) => ({ e, kube: kubeOf(e) }));
  const ids = new Set<number>();
  let freeSlots = 0;
  for (const { e, kube } of open) {
    const fits = tasks.filter((t) => takes(e, t, inputs, config, kube));
    if (!fits.length) continue;
    freeSlots += e.slots - e.running;
    for (const t of fits) ids.add(t.id);
  }
  return { ids, freeSlots };
}

/**
 * Why the `n` queued build tasks queued before `olderThan` wait (without the private ones when `excludePrivate`). Warm builds are
 * sorted against the warm producers, every other task against the environments that take builds.
 */
export async function queueWhy(db: Db, o: { nowMs: number; olderThan: string; excludePrivate: boolean; n: number }): Promise<QueueWhy> {
  const envs = await loadEnvs(db, { nowMs: o.nowMs });
  const builders = envs.filter(takesBuilds), producers = envs.filter(takesWarm);
  // The candidates do not depend on the environment: with none reporting, any id reads them, and every live task still waits for one.
  const inputs = await loadClaimInputs(db, (builders[0] ?? producers[0] ?? envs[0])?.id ?? "", o.nowMs);
  const old = inputs.candidates.filter((t) => t.queuedAt < o.olderThan && !(o.excludePrivate && PRIVATE_STEPS.includes(t.step)));
  const jobIds = [...new Set(old.flatMap((t) => (t.jobId === null ? [] : [t.jobId])))];
  const [config, jobs] = await db.together(() => Promise.all([readConfig(db, claimConfigKeys(inputs)), loadJobs(db, jobIds)]));
  const states = new Map([...jobs].map(([id, j]) => [id, j.state as string]));
  const unread = Math.max(0, o.n - old.length);
  const warm = old.filter((t) => t.step === WARM_STEP), rest = old.filter((t) => t.step !== WARM_STEP);
  const claimable = new Set(claimableBuilds(envs, { ...inputs, candidates: rest }, config).map((t) => t.id));
  const refused = refusedBuilds(envs, inputs, config, rest.filter((t) => !claimable.has(t.id)));
  const sorted = warmSorted(producers, inputs, config, warm);
  for (const id of sorted.claimable) claimable.add(id);
  for (const [id, why] of sorted.refused) refused.set(id, why);
  // Only the tasks that wait for a claim: those of an ended job are counted apart.
  const waiting = (xs: readonly TaskRecord[]) => xs.filter((t) => claimable.has(t.id) && !ENDED.has(t.jobId === null ? "" : states.get(t.jobId) ?? ""));
  const roomy = roomyTasks(builders, inputs, config, waiting(rest)), roomyWarm = roomyTasks(producers, inputs, config, waiting(warm));
  return { ...sortQueued(old, states, claimable, refused, new Set([...roomy.ids, ...roomyWarm.ids])), freeSlots: roomy.freeSlots + roomyWarm.freeSlots, unread };
}
