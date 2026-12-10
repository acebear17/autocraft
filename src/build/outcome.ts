// What a finished build task says, from its state and exit codes.
import type { TaskResult } from "../../web/src/api/types.ts";
import type { TaskRecord } from "../data/build/index.ts";
import { scrub } from "../runner/scrub.ts";

/** The step whose failure says nothing about the change: it only downloads dependencies. */
const FETCH = "fetch deps";
const ERROR_LIMIT = 200;

/** A task as `outcomeOf` reads it: any task record, or the task of a verification view. */
export type FinishedTask = Pick<TaskRecord, "state" | "plan" | "results" | "summary">;

export type Outcome =
  | { kind: "pass" }
  | { kind: "fail"; step: string; exitCode: number | null; timedOut: boolean }
  | { kind: "error"; reason: string };

export const oneLine = (s: string): string => scrub(s).replace(/\s+/g, " ").trim().slice(0, ERROR_LIMIT);
const ok = (r: TaskResult): boolean => r.exitCode === 0 && !r.timedOut;

/** What a finished task says, from its state and exit codes. Callers pass only terminal tasks. */
export function outcomeOf(t: FinishedTask): Outcome {
  if (t.state === "cancelled") return { kind: "error", reason: "the build task was cancelled" };
  if (t.state === "done") {
    return t.results.length === t.plan.length && t.results.every(ok) ? { kind: "pass" } : { kind: "error", reason: "the build task finished without a result for every step" };
  }
  // Lost, or failed. No step result means the task never got to run one: a lost worker, a malformed task, a patch that does not apply.
  const bad = t.results.find((r) => !ok(r));
  if (!bad) return { kind: "error", reason: oneLine(t.summary ?? "the build task failed before running a step") };
  const fetchStep = t.plan.find((s) => s.network === "fetch")?.name ?? FETCH;
  if (bad.step === fetchStep) return { kind: "error", reason: `${bad.step} ${bad.timedOut ? "timed out" : `failed (exit ${bad.exitCode ?? "none"})`}` };
  if (bad.exitCode === null && !bad.timedOut) return { kind: "error", reason: `${bad.step}: the build environment could not run it` };
  return { kind: "fail", step: bad.step, exitCode: bad.exitCode, timedOut: bad.timedOut };
}
