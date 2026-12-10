// Runs a scenario (design 10.2): the acts at their times, and between them the core steps on the simulated clock. After
// every act and every clock tick the item, merge, effects, status and task steps run until a round does nothing; the sweep runs every
// SWEEP_EVERY_MS of simulated time. The task step runs alongside the clock, one at a time like its job lane, so a turn
// that takes simulated time does not stop time.
import { performance } from "node:perf_hooks";
import { saveSettings } from "../../src/data/control/settings.ts";
import { effectsStep, itemStep, mergeStep, statusStep, sweepStep, taskStep, type StepReport } from "../../src/runner/core-steps.ts";
import { SWEEP_EVERY_MS } from "../../src/item/sweep.ts";
import { settle } from "./clock.ts";
import { report, type SimReportFull } from "./check.ts";
import type { CoreSteps, Scenario, SimWorld } from "./contract.ts";
import { sim } from "./world.ts";

/** The real core steps of src/runner/core-steps.ts. */
export const realSteps: CoreSteps = { item: itemStep, task: taskStep, merge: mergeStep, effects: effectsStep, status: statusStep, sweep: sweepStep };

/** Steps that do nothing and count their calls: a scenario runs end to end before the core is built. */
export function stubSteps(): CoreSteps & { calls: Record<keyof CoreSteps, number> } {
  const calls = { item: 0, task: 0, merge: 0, effects: 0, status: 0, sweep: 0 };
  const none = (k: keyof CoreSteps) => async (): Promise<StepReport> => { calls[k]++; return { did: 0, note: "stub" }; };
  return { calls, item: none("item"), task: none("task"), merge: none("merge"), effects: none("effects"), status: none("status"), sweep: none("sweep") };
}

export type RunOptions = {
  /** Simulated time between step rounds while nothing else happens. */
  tickMs?: number;
  /** Step rounds after one act or tick before it counts as not settling. */
  maxRounds?: number;
  /** How long past the scenario's end a task step still in flight may run. */
  drainMs?: number;
};

/** Runs `scenario` in `world`, calling `steps` (default: the real core steps) after every act and clock move. */
export async function runScenario(world: SimWorld, scenario: Scenario, steps: CoreSteps = realSteps, o: RunOptions = {}): Promise<SimReportFull> {
  const s = sim(world);
  const { db, clock, deps } = s;
  const tick = o.tickMs ?? 60_000;
  const maxRounds = o.maxRounds ?? 50;

  for (const repo of scenario.repos) if (!s.state.repos.has(repo)) await s.github.repo(repo);
  for (const login of scenario.maintainers) await s.github.maintainer(login, scenario.repos);
  await saveSettings(db, [{ key: "core_v2", value: "1" }], "sim");

  let maxStepMs = 0;
  // `draining`: past the scenario's end no new task step starts, so the drain waits only for the one in flight. A step
  // takes more than one settle() when it has work to read, so one is in flight after nearly every round. A step of a process a
  // restart stopped (Sim.restart) never ends: it is no longer in flight.
  const task: { flight: Promise<void> | null; process: number; did: number; error: unknown; draining: boolean } = { flight: null, process: 0, did: 0, error: null, draining: false };
  const inFlight = (): boolean => {
    if (task.flight && task.process !== s.state.process) task.flight = null;
    return task.flight !== null;
  };
  const startTask = (): void => {
    if (inFlight() || task.draining) return;
    task.process = s.state.process;
    const flight: Promise<void> = steps.task(db, clock.now(), deps).then(
      (r) => { task.did += r.did; },
      (e: unknown) => { task.error ??= e; },
    ).finally(() => { if (task.flight === flight) task.flight = null; });
    task.flight = flight;
  };
  const rethrow = (): void => {
    if (task.error) throw task.error;
  };

  const cycle = async (): Promise<void> => {
    for (let round = 0; ; round++) {
      if (round >= maxRounds) throw new Error(`sim: the core did not settle in ${maxRounds} rounds at ${clock.now()} (${scenario.name})`);
      const before = s.state.emitted + s.state.writes.length + task.did;
      const t = performance.now();
      const item = await steps.item(db, clock.now(), deps);
      maxStepMs = Math.max(maxStepMs, performance.now() - t);
      const merge = await steps.merge(db, clock.now(), deps);
      const effects = await steps.effects(db, clock.now(), deps);
      const status = await steps.status(db, clock.now(), deps);
      startTask();
      await settle();
      rethrow();
      if (item.did + merge.did + effects.did + status.did === 0 && before === s.state.emitted + s.state.writes.length + task.did) return;
    }
  };

  const t0 = clock.ms();
  let nextSweep = t0 + SWEEP_EVERY_MS;
  const until = async (atMs: number): Promise<void> => {
    while (clock.ms() < t0 + atMs) {
      await clock.advance(Math.min(tick, t0 + atMs - clock.ms()));
      await cycle();
      if (clock.ms() >= nextSweep) {
        nextSweep += SWEEP_EVERY_MS;
        await steps.sweep(db, clock.now());
        await cycle();
      }
    }
  };

  const acts = [...scenario.steps].sort((a, b) => a.atMs - b.atMs);
  await cycle();
  for (const act of acts) {
    await until(act.atMs);
    await act.act(world);
    await cycle();
  }
  const end = (acts.at(-1)?.atMs ?? 0) + scenario.settleMs;
  await until(end);
  task.draining = true;
  for (const stop = end + (o.drainMs ?? 60 * 60_000); inFlight() && clock.ms() - t0 < stop;) await until(clock.ms() - t0 + tick);
  rethrow();
  if (inFlight()) throw new Error(`sim: a task step was still running ${o.drainMs ?? 60 * 60_000} ms after the end of ${scenario.name}`);
  return await report(s.state, { maxStepMs });
}
