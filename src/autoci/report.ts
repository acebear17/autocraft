// What the "AutoCraft CI" check run says: a live tail of the build log while it runs, and at the end the conclusion, a summary
// naming the failed step, the failed step's log tail and annotations for the file:line errors that are cheap to recognise.
import type { CheckAnnotation } from "../github/write.ts";
import type { TaskRecord } from "../data/build/index.ts";
import { parallelRuns, runningSteps } from "../build/plan-runs.ts";
import { nodeName } from "../core/failure-locations.ts";
import type { TaskResult, TaskStep } from "../../web/src/api/types.ts";
import { OWN_CI_RERUNS } from "../item/contract.ts";
import { LOCKED_REFUSAL } from "../task/lint/index.ts";
import { LOCK_SOURCE_EXIT, SOURCE_REFUSED } from "../worker/node.ts";
import { parsePackagesMissing } from "../build/pods.ts";

export const CI_CHECK_NAME = "AutoCraft CI";
/** What a failing AutoCraft CI check stands for among a head's failing workflow run ids (src/item/facts.ts ciSummary): the run a `rerun-failed` effect reruns there (src/autoci rerunCi). */
export const CI_RERUN_ID = "autocraft-ci";

/** GitHub keeps at most 65,535 characters of a check run's summary and of its text; a margin for the fences. */
export const OUTPUT_MAX = 65_000;
const MAX_ANNOTATIONS = 50;
// Colour codes, raw or in the caret notation some tools print them in.
const ANSI = /(?:\u001b|\^\[)\[[0-9;?]*[A-Za-z]/g;

const fenced = (text: string): string => {
  const body = text.replace(ANSI, "");
  const cut = body.length > OUTPUT_MAX - 20 ? body.slice(-(OUTPUT_MAX - 20)) : body;
  return "```\n" + cut.replace(/```/g, "'''") + "\n```";
};

/** The log text of a check's output: under GitHub's 65,535 characters (counted in UTF-16 code units, as `length` does) with room for multi-byte text. */
export const LOG_TEXT_MAX = 60_000;
/** One step's log as the build stored it (build_task_logs keeps each chunk under its step). */
export type StepLog = { step: string; text: string };

/** A step's output under a heading, its end kept when `room` is short, with the count of the lines left out; null when almost nothing fits. */
function stepBlock(step: string, raw: string, room: number): string | null {
  const body = raw.replace(ANSI, "").replace(/```/g, "'''").replace(/\s+$/, "");
  if (!body) return null;
  const head = `### ${step}\n\n`;
  const fence = "```\n";
  const fixed = head.length + fence.length + "\n```".length;
  if (fixed + body.length <= room) return `${head}${fence}${body}\n\`\`\``;
  const note = (n: number): string => `_${n} earlier lines left out_\n\n`;
  const lines = body.split("\n");
  let size = fixed + note(lines.length).length, kept = 0;
  while (kept < lines.length) {
    const l = lines[lines.length - 1 - kept]!;
    if (size + l.length + 1 > room) break;
    size += l.length + 1;
    kept++;
  }
  if (kept === 0) {
    // One line longer than the room: its end.
    const avail = room - size - 1;
    if (avail < 200) return null;
    return `${head.replace(/\n\n$/, "\n\n")}${note(lines.length)}${fence}${lines[lines.length - 1]!.slice(-avail)}\n\`\`\``;
  }
  if (room - size < 0) return null;
  return `${head}${note(lines.length - kept)}${fence}${lines.slice(lines.length - kept).join("\n")}\n\`\`\``;
}

/**
 * The check's text: the steps' logs up to LOG_TEXT_MAX characters. The failed steps (`failed`, in the order shown) come first
 * with as much room as they need, shared evenly when that is short; the other steps follow, most recent first, in what is left.
 * On success (null) the steps run in order. A step that does not fit keeps its end.
 */
export function logText(steps: StepLog[], failed: readonly string[] | null): string {
  const withLog = steps.filter((s) => s.text.trim());
  const first = (failed ?? []).flatMap((name) => withLog.filter((s) => s.step === name));
  const rest = [...withLog].reverse().filter((s) => !first.includes(s));
  // The shortest failed log takes its room first, so what it leaves of its share goes to the longer ones.
  const bySize = [...first].sort((a, b) => a.text.length - b.text.length);
  const sep = "\n\n";
  let room = LOG_TEXT_MAX;
  const made = new Map<StepLog, string>();
  [...bySize, ...rest].forEach((s, i) => {
    const share = i < bySize.length ? Math.floor(room / (bySize.length - i)) : room;
    const b = stepBlock(s.step, s.text, share - (made.size ? sep.length : 0));
    if (!b) return;
    made.set(s, b);
    room -= b.length + (made.size > 1 ? sep.length : 0);
  });
  const shown = failed === null ? withLog : [...first, ...rest];
  return shown.filter((s) => made.has(s)).map((s) => made.get(s)!).join(sep);
}

const secs = (ms: number): string => (ms >= 60_000 ? `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s` : `${Math.round(ms / 1000)} s`);
/** A step with no exit of its own that neither timed out nor ran out of memory: its pod was stopped under it. */
const stoppedStep = (r: TaskResult): boolean => r.exitCode === null && !r.timedOut && !r.oomKilled;
const outcome = (r: TaskResult): string => (r.oomKilled ? "out of memory" : r.timedOut ? "timed out" : stoppedStep(r) ? "stopped" : r.exitCode === 0 ? "passed" : `failed (exit code ${r.exitCode})`);
const failedRank = (r: TaskResult): number => (r.timedOut || r.oomKilled ? 1 : stoppedStep(r) ? 2 : 0);

/**
 * The results that did not pass, the one the verdict follows first: a step that failed on its own before one that timed out or
 * ran out of memory, before one that was stopped; else in plan order. Only a parallel run has more than one.
 */
export const failedSteps = (results: readonly TaskResult[]): TaskResult[] =>
  results.filter((r) => r.exitCode !== 0 || r.timedOut || r.oomKilled).sort((a, b) => failedRank(a) - failedRank(b));

/** The plan indexes of the parallel run (src/build/plan-runs.ts parallelRuns) that the step named `name` is in; null when none. */
function runOf(plan: readonly Pick<TaskStep, "name" | "parallel">[], name: string): number[] | null {
  const i = plan.findIndex((s) => s.name === name);
  return parallelRuns(plan).find((r) => r.includes(i)) ?? null;
}

/**
 * The steps of a run's results as Markdown list lines, each with its outcome and time. The steps of a parallel run, which ran at
 * the same time, are one `at the same time` item with each step under it.
 */
export function stepLines(plan: readonly Pick<TaskStep, "name" | "parallel">[], results: readonly TaskResult[]): string[] {
  const out: string[] = [];
  const shown = new Set<TaskResult>();
  for (const r of results) {
    if (shown.has(r)) continue;
    const run = runOf(plan, r.step);
    const together = run ? results.filter((x) => run.includes(plan.findIndex((s) => s.name === x.step))) : [r];
    if (together.length < 2) {
      shown.add(r);
      out.push(`- ${r.step}: ${outcome(r)}, ${secs(r.durationMs)}`);
      continue;
    }
    out.push("- at the same time:");
    for (const x of together) {
      shown.add(x);
      out.push(`  - ${x.step}: ${outcome(x)}, ${secs(x.durationMs)}`);
    }
  }
  return out;
}

/**
 * The check's output while the run goes on: which steps run (src/build/plan-runs.ts runningSteps, from `logStep`, the step of
 * the log's newest chunk), with the log's tail.
 */
export function liveOutput(t: Pick<TaskRecord, "state" | "results" | "plan"> | null, tail: string, logStep: string | null = null): { title: string; summary: string; text?: string } {
  if (!t || t.state === "queued" || t.state === "claimed") return { title: "Waiting for a build pod", summary: "The run is queued for a build pod." };
  const done = t.results.map((r) => r.step);
  const running = runningSteps(t.plan, t.results, logStep);
  // The steps before the first running one have ended, whether or not their results are in yet.
  const from = running[0] ?? -1;
  const title = running.length ? `Running ${running.map((i) => t.plan[i]!.name).join(", ")}` : "Running";
  const steps = t.plan.map((s, i) => `${done.includes(s.name) || i < from ? "done" : running.includes(i) ? "running" : "waiting"}: ${s.name}`).join("\n");
  return { title, summary: `Steps:\n\n${steps.split("\n").map((l) => `- ${l}`).join("\n")}`, ...(tail.trim() ? { text: fenced(tail) } : {}) };
}

export type FinalOutput = { conclusion: "success" | "failure" | "cancelled" | "timed_out"; title: string; summary: string; text?: string; annotations?: CheckAnnotation[] };

/**
 * The check's output at the end of a task: `failedTail` is the log tail of the first failed step (failedSteps; empty when none
 * failed), `reruns` the run's reruns at its head so far, `logs` each step's log (the check's text; without them the failed tail alone). A step that ran and failed is a `failure`, and so is a fetch that the tree broke (its source check
 * refused a package source, or cargo or pnpm refused a stale lock file) and a later step that timed out or ran out of memory on a
 * run after OWN_CI_RERUNS reruns, so a CI fix reads its log. A build that could not run (a lost pod, no environment, no room
 * before its deadline), a networked fetch that failed otherwise, and an earlier timeout or out-of-memory are `timed_out`, which the
 * pipeline reads as no verdict on the code: it runs the check again (src/item/next.ts check 17), never fixing the code for it.
 */
export function finalOutput(t: Pick<TaskRecord, "state" | "results" | "summary" | "plan">, failedTail: string, reruns = 0, logs: StepLog[] = []): FinalOutput {
  const lines = stepLines(t.plan, t.results);
  const steps = lines.length ? `\n\n${lines.join("\n")}` : "";
  const stepsText = logText(logs, null);
  if (t.state === "done") return { conclusion: "success", title: "All steps passed", summary: `All steps passed.${steps}`, ...(stepsText ? { text: stepsText } : {}) };
  const failed = failedSteps(t.results);
  const bad = failed[0];
  if (!bad) return { conclusion: "timed_out", title: "The build could not run", summary: `The build could not run${t.summary ? `: ${notRunText(t.summary)}` : "."}${steps}` };
  // A parallel run's pod that was evicted with no step to blame: the task's own limits did it, so it is a failure of no one step.
  const blameless = stoppedStep(bad) && !!runOf(t.plan, bad.step);
  const named = failed.filter((r) => !stoppedStep(r));
  if (!named.length) named.push(bad);
  const how = (r: TaskResult): string => (r.oomKilled ? "ran out of memory" : r.timedOut ? "timed out" : "failed");
  // The first failed step's tail is `failedTail`; the other failed steps' are in their logs.
  const annotations = annotationsOf([failedTail, ...logs.filter((l) => l.step !== bad.step && named.some((r) => r.step === l.step)).map((l) => l.text)].join("\n\n"));
  const tail = failedTail.replace(ANSI, "");
  const network = t.plan.find((p) => p.name === bad.step)?.network === "fetch"
    && !(bad.exitCode === LOCK_SOURCE_EXIT && tail.includes(`${SOURCE_REFUSED}\t`)) && !LOCKED_REFUSAL.test(tail);
  const unrun = network || ((bad.oomKilled || bad.timedOut) && reruns < OWN_CI_RERUNS);
  return {
    conclusion: unrun ? "timed_out" : "failure",
    title: blameless ? "The build pod was stopped" : named.map((r) => `${r.step} ${how(r)}`).join(", "),
    summary: `${blameless ? `The build failed: ${t.summary?.slice(0, 500) ?? "its pod was stopped"}` : named.map((r) => `The ${r.step} step ${how(r)}.`).join(" ")}${steps}`,
    ...(logs.some((l) => l.text.trim()) ? { text: logText(logs, failed.map((r) => r.step)) } : failedTail.trim() ? { text: fenced(failedTail) } : {}), ...(annotations.length ? { annotations } : {}),
  };
}

/**
 * Why a build ran no step, as the public check says it: the task's summary, except that packages its toolchain image lacks are
 * named without the image reference, which is AutoCraft's own registry (the item's wait names it to staff).
 */
function notRunText(summary: string): string {
  const p = parsePackagesMissing(summary);
  return p ? `the ${p.toolchain} build image lacks packages the repo's CI gate installs (${p.packages.join(", ")}${p.more ? ` (and ${p.more} more)` : ""}); build pods cannot install packages` : summary.slice(0, 500);
}

/** A path as the checked-out tree names it: the pod's checkout directory and file URLs removed; null for a path outside it. */
function repoPath(p: string): string | null {
  const s = p.replace(/^file:\/\//, "").replace(/^\/src\//, "").replace(/^\.\//, "");
  return s && !s.startsWith("/") && !s.includes("..") && !s.includes("node_modules/") ? s : null;
}

/**
 * Annotations for the errors of a failed step's log that name a file and line: TypeScript's `file(line,col): error TSnnnn: …`,
 * the node test runner's `test at file:line:col` followed by its `✖ name` line, and rustc's `error…` followed by ` --> file:line:col`.
 */
export function annotationsOf(log: string): CheckAnnotation[] {
  const lines = log.replace(ANSI, "").split("\n");
  const out: CheckAnnotation[] = [];
  const seen = new Set<string>();
  const add = (path: string | null, line: number, message: string, title?: string): void => {
    if (!path || !Number.isInteger(line) || line < 1 || out.length >= MAX_ANNOTATIONS) return;
    const key = `${path}:${line}:${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path, line, level: "failure", message: message.slice(0, 1000), ...(title ? { title: title.slice(0, 200) } : {}) });
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const tsc = /^\s*([^\s(][^(]*?)\((\d+),\d+\): error (TS\d+): (.*)$/.exec(l);
    if (tsc) { add(repoPath(tsc[1]!), Number(tsc[2]), tsc[4]!, tsc[3]); continue; }
    const at = /^\s*test at (\S+?):(\d+):\d+\s*$/.exec(l);
    if (at) {
      const j = [i + 1, i + 2].find((k) => /^\s*✖ /.test(lines[k] ?? ""));
      const name = j === undefined ? undefined : nodeName(lines[j]!);
      if (name) {
        // The failure's message: the lines under the test's name, up to the first blank one.
        const end = lines.findIndex((x, k) => k > j! && !x.trim());
        const why = lines.slice(j! + 1, Math.min(end === -1 ? lines.length : end, j! + 7)).map((x) => x.trim()).join("\n");
        add(repoPath(at[1]!), Number(at[2]), why || name, name);
      }
      continue;
    }
    const rust = /^\s*-->\s+(\S+?):(\d+):\d+\s*$/.exec(l);
    const prev = lines.slice(Math.max(0, i - 3), i).reverse().find((x) => /^error(\[E\d+\])?:/.test(x));
    if (rust && prev) add(repoPath(rust[1]!), Number(rust[2]), prev.replace(/^error(\[E\d+\])?:\s*/, ""), prev.match(/^error(\[E\d+\])?/)?.[0]);
  }
  return out;
}
