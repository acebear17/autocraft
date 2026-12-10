// A task run's journal (task_run_stages, src/data/task/stages.ts): a stage records what it begins with before it starts, and its
// result when it ends, so the run's next job (after a park or a restart) goes on from the stage instead of replaying the step.
// The gate stage (src/task/session.ts turns): the report the session gave and the change it judges are recorded before the gate
// starts; a resumed run whose last call is that report's goes straight back to the gate (or past it, when its result is
// recorded) without asking the session again. Inside a stage, the gate's build tasks are marked read by the stage
// (src/task/build-check.ts), so only that stage, resumed, gets an ended task back.
import { AsyncLocalStorage } from "node:async_hooks";
import type { StageRow } from "../data/task/index.ts";
import { SAVED_STATE_VERSION } from "../runner/saved-state.ts";
import { GATE_STAGE_PREFIX, type GateInput, type GateResult, type SessionReport } from "./contract.ts";

/** The gate stage of the report call `callId` returned. */
export const gateStage = (callId: string): string => `${GATE_STAGE_PREFIX}${callId}`;

/** What a gate stage began with: the call that returned the report, the turn it was, the try's counts then, the report and the change. */
export type GateStageData = {
  call: string;
  turn: number;
  counts: { refusals: number; reportAsks: number; emptyAsks: number; unusableAsks: number; lintAsks: number };
  report: SessionReport;
  model?: string;
  input: Omit<GateInput, "task">;
};

/** A gate stage as the journal has it: its result once the gate returned, else null, and the saved-state version it was written in. */
export type GateStageRow = { stage: string; data: GateStageData; result: GateResult | null; version: number };

/**
 * A gate stage row as this build reads it (loadStage returns only rows of OLDEST_READ_VERSION or newer, and throws for a newer
 * one): a row of the version before SAVED_STATE_VERSION upgraded to the current shape, or null when it cannot be. Kept for one
 * release: update or drop it when SAVED_STATE_VERSION is raised. At version 1 the shapes of both versions are the same.
 */
export function gateStageOf(row: StageRow<unknown, unknown>): GateStageRow | null {
  if (row.version > SAVED_STATE_VERSION) return null;
  return { stage: row.stage, data: row.data as GateStageData, result: row.result as GateResult | null, version: row.version };
}

/** A stage's name across runs, as build tasks record the stage that read them: `<run id>/<stage>`. */
export const stageRef = (runId: number, stage: string): string => `${runId}/${stage}`;

const current = new AsyncLocalStorage<string>();

/** Runs `fn` inside stage `ref` (stageRef). */
export const inStage = <T>(ref: string, fn: () => Promise<T>): Promise<T> => current.run(ref, fn);

/** The stage the code calling it runs in, or null. */
export const currentStage = (): string | null => current.getStore() ?? null;
