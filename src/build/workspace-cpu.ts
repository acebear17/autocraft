// A workspace pod's CPU request follows what it does. The pod starts at the environment's workspaceCpuRequest (the idle
// size) under a high workspaceCpuLimit. Heavy commands run in build pods of their own (workspace-build.ts); for those that
// stay in the workspace pod (`cargo run`, and every one while workspace_build_pods is off), the request is raised
// in place through the pod's `resize` subresource to the repository's build size (heavyCpuM); RESIZE_HOLD_MS after the
// workspace's last such command ends, it goes back to the idle size, so a sequence of commands keeps one raise. Quota and
// the scheduler count the current request, so idle workspaces barely count and building ones count what they use.
//
// A resize never holds a command up: one that fails, or that the kubelet defers or finds infeasible (PodResizePending),
// is logged once and the command runs at the request the pod has. The launcher's pass lowers a raised pod that nothing
// runs in (workspace-launch.ts cpuPass), which covers a process that ended while it held a raise.
import type { Db } from "../db/index.ts";
import { loadEnvs } from "../data/build/index.ts";
import { envSettings } from "./envs.ts";
import type { KPod, KubeApi } from "./kube-api.ts";
import { planCpu, quantity, type KubeSettings, type StepCpu } from "./pods.ts";
import { repoSizing } from "./sizing.ts";
import { WS_CONTAINER } from "./workspace-pods.ts";
import { workspacePod } from "./workspaces.ts";

/** How long a workspace keeps its raised request after its last heavy command ends. */
export const RESIZE_HOLD_MS = 2 * 60_000;
/** How long a heavy command waits for its raise before it runs anyway; the raise goes on behind it. */
const RAISE_WAIT_MS = 5_000;

// Free-form `bash -c` strings: these match the usual build, test and lint entry points. A light command that matches only
// costs a raise, which the hold absorbs; a heavy one that does not runs at the idle request, bursting up to the limit.
const HEAVY: readonly RegExp[] = [
  /\bcargo(?:\s+(?:\+\S+|-\S+))*\s+(?:build|b|test|t|check|c|clippy|nextest|bench|run|r|doc|install)\b/,
  /\b(?:npm|pnpm|yarn|bun)(?:\s+-\S+)*\s+(?:run\s+)?(?:build|test|check|lint|typecheck|tsc|ci)\b/,
  /(?:^|[\s/;&|(])(?:tsc|vitest|jest|pytest|wasm-pack\s+build)\b/,
  /\bnode\b[^;&|\n]*\s--test\b/,
  /\bgo\s+(?:build|test|vet)\b/,
  /(?:^|[\s;&|(])(?:make|just)(?:\s+-\S+)*(?:\s+(?:ci|check|test|build|lint|clippy|all)\b|\s*(?:$|[;&|)\n]))/,
  /(?:^|[\s/;&|(])(?:ci|checks?|tests?|build|gate|lint)(?:[-_.][\w.-]*)?\.(?:sh|ts|mjs|js|py)\b/,
];

/** Whether a shell command builds, tests or lints, so its workspace gets the build size while it runs. */
export const isHeavyCommand = (command: string): boolean => HEAVY.some((re) => re.test(command));

/**
 * A heavy command's CPU request in millicores: the repository's largest measured step (planCpu over its measured steps, at
 * least the environment's step cpuRequest), at most the workspace limit.
 */
export const heavyCpuM = (s: KubeSettings, cpu: StepCpu | null | undefined): number =>
  Math.min(Math.ceil(quantity(s.workspaceCpuLimit) * 1000), planCpu(s, cpu, Object.keys(cpu ?? {}).map((name) => ({ name }))));

/** The kubelet's reason and message for a resize it has not applied (condition PodResizePending: Deferred or Infeasible), or null. */
export function resizePending(pod: KPod): string | null {
  const c = pod.status?.conditions?.find((x) => x.type === "PodResizePending" && x.status === "True");
  return c ? `${c.reason ?? "pending"}${c.message ? ` (${c.message.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 200)})` : ""}` : null;
}

/** Where a workspace's resizes go and the two sizes, CPU quantities. */
export type CpuPlan = { ns: string; pod: string; idle: string; heavy: string };

/** How a session reaches its workspace: its plan (null when a heavy command needs no more than the idle size), and the resize call. */
export type CpuIo = { plan(): Promise<CpuPlan | null>; resize(ns: string, pod: string, cpu: string): Promise<KPod> };

export type CpuDeps = {
  log(line: string): void;
  /** Runs `f` after `ms`; returns its cancel. */
  schedule(f: () => void, ms: number): () => void;
};

type Slot = { running: number; cancel: (() => void) | null; io: CpuIo; plan: CpuPlan | null; chain: Promise<void>; noted: Set<string> };

/**
 * The heavy commands running in each workspace in this process, and the timer that lowers a workspace after them. Resizes of
 * one workspace go out one at a time, so a raise never overtakes the lower it follows.
 */
export class WorkspaceCpu {
  readonly #d: CpuDeps;
  readonly #ws = new Map<number, Slot>();

  constructor(d: CpuDeps) {
    this.#d = d;
  }

  /** Whether a heavy command of workspace `id` runs in this process. */
  busy(id: number): boolean {
    return (this.#ws.get(id)?.running ?? 0) > 0;
  }

  /** Before a heavy command: raises the workspace to its build size. Waits at most RAISE_WAIT_MS and never throws. */
  async start(id: number, io: CpuIo): Promise<void> {
    let w = this.#ws.get(id);
    if (!w) this.#ws.set(id, w = { running: 0, cancel: null, io, plan: null, chain: Promise.resolve(), noted: new Set() });
    w.io = io;
    w.running++;
    w.cancel?.();
    w.cancel = null;
    const slot = w;
    const raise = (w.chain = w.chain.then(async () => {
      try {
        const plan = slot.plan = await io.plan();
        if (!plan || slot.running === 0) return;
        const pending = resizePending(await io.resize(plan.ns, plan.pod, plan.heavy));
        if (pending) this.#note(id, slot, `CPU request raise to ${plan.heavy} is ${pending}; the command runs at the current request`);
      } catch (e) {
        this.#note(id, slot, `CPU request raise failed (${errText(e)}); the command runs at the current request`);
      }
    }));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([raise, new Promise<void>((r) => { timer = setTimeout(r, RAISE_WAIT_MS); timer.unref?.(); })]);
    clearTimeout(timer);
  }

  /** After a heavy command: once none of the workspace's runs, it is lowered RESIZE_HOLD_MS later. */
  end(id: number): void {
    const w = this.#ws.get(id);
    if (!w || w.running === 0) return;
    if (--w.running > 0) return;
    w.cancel = this.#d.schedule(() => this.#lower(id, w), RESIZE_HOLD_MS);
  }

  #lower(id: number, w: Slot): void {
    w.cancel = null;
    const done = (w.chain = w.chain.then(async () => {
      const plan = w.plan;
      if (w.running > 0 || !plan) return;
      try {
        await w.io.resize(plan.ns, plan.pod, plan.idle);
      } catch (e) {
        // A pod that is gone (parked, ended) needs no lowering; its next pod starts at the idle size.
        if (!/HTTP 404/.test(errText(e))) this.#note(id, w, `CPU request lower to ${plan.idle} failed (${errText(e)}); the launcher's pass retries it`);
      }
    }));
    void done.then(() => {
      if (w.running === 0 && w.cancel === null && w.chain === done && this.#ws.get(id) === w) this.#ws.delete(id);
    });
  }

  #note(id: number, w: Slot, what: string): void {
    if (w.noted.has(what)) return;
    w.noted.add(what);
    this.#d.log(`workspace ${id}: ${what}`);
  }
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 300);

/** The plan of workspace `id` from its pod, environment and repository's measured build size. */
export async function workspaceCpuPlan(db: Db, api: KubeApi, id: number): Promise<CpuPlan | null> {
  const { ns, pod, row } = await workspacePod(db, api, id);
  const s = envSettings((await loadEnvs(db, { ids: [row.env_id] }))[0] ?? { settings: null });
  const heavy = heavyCpuM(s, (await repoSizing(db, row.repo)).cpu);
  return heavy > Math.ceil(quantity(s.workspaceCpuRequest) * 1000) ? { ns, pod, idle: s.workspaceCpuRequest, heavy: `${heavy}m` } : null;
}

/** A session's way to its workspace's CPU request through `api`. */
export const workspaceCpuIo = (db: Db, api: KubeApi, id: number): CpuIo => ({
  plan: () => workspaceCpuPlan(db, api, id),
  resize: (ns, pod, cpu) => api.resizePodCpu(ns, pod, WS_CONTAINER, cpu),
});

/** The process's WorkspaceCpu: every WorkspaceSession of a workspace in this process shares its count of heavy commands. */
export const workspaceCpu = new WorkspaceCpu({
  log: (line) => console.error(line),
  schedule: (f, ms) => {
    const t = setTimeout(f, ms);
    t.unref?.();
    return () => clearTimeout(t);
  },
});
