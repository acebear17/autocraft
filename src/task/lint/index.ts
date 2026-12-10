// The lint task (design 3.2 step 4): one build task runs rustfmt on the `.rs` files a change touches and clippy on the
// changed tree. A formatter diff, a clippy diagnostic on a line the change added, and a step the change made fail are
// findings that go back to the model; a task that could not run its steps, or a dependency fetch the change did not break,
// is an infra failure.
import { readFileSync } from "node:fs";
import type { TaskStep } from "../../../web/src/api/types.ts";
import { absolute } from "../../build/artifacts.ts";
import { sourceRefusalOf, type SourceRefusal } from "../../build/tasks.ts";
import { parsePackagesMissing, type PackagesMissing } from "../../build/pods.ts";
import { SOURCE_SUMMARY_MAX } from "../../worker/tarball.ts";
import { loadArtifactFiles, loadLogTails, loadTasks, type TaskRecord } from "../../data/build/index.ts";
import { FORMAT_ARTIFACT, FORMAT_SCRIPT, gitFormatDiff } from "./format.ts";
import { rustPlan } from "../../worker/rust.ts";
import { CLIPPY_COMMAND } from "../../worker/rust-targets.ts";
import type { Db } from "../../db/index.ts";

export const CLIPPY_ARTIFACT = "clippy.txt";
export const CLIPPY_ERR_ARTIFACT = "clippy-err.txt";
/** The most files one formatter step names. */
export const LINT_FILES_MAX = 40;
/** Characters of one diagnostic's rendered text kept for the model. */
const RENDERED_CAP = 2000;

// The step ends in `true`: clippy exits non-zero on findings, and the artifacts must come back either way. The JSON message
// format changes only the output, not what cargo builds, so the warm producer's units still match.
const CLIPPY_SCRIPT = `${CLIPPY_COMMAND.replace(" -- ", " --message-format=json -- ")} > /out/${CLIPPY_ARTIFACT} 2> /out/${CLIPPY_ERR_ARTIFACT}; true`;

/** The paths of the patch's `.rs` files, new side (deleted files excluded). */
export function changedRsFiles(patch: string): string[] {
  return [...new Set(patchLines(patch).keys())].filter((p) => p.endsWith(".rs"));
}

/** Fetch, rustfmt on the named files (diff artifact) and clippy (JSON artifact). null when the change touches no `.rs` file. */
export function lintPlan(changedRs: string[]): TaskStep[] | null {
  const files = [...new Set(changedRs.filter((f) => f.endsWith(".rs")))];
  if (!files.length) return null;
  const [fetch] = rustPlan({ test: false });
  return [fetch!, ...lintSteps(files)];
}

/** The formatter and clippy steps alone, for a task that fetched and built already (fix issue's round task). */
export function lintSteps(files: string[]): TaskStep[] {
  const named = [...new Set(files.filter((f) => f.endsWith(".rs")))].slice(0, LINT_FILES_MAX);
  return [
    { name: "format", cmd: ["sh", "-c", FORMAT_SCRIPT, "format", ...named], network: "none", timeoutSec: 600, bare: true, artifacts: [FORMAT_ARTIFACT, FORMAT_ERR_ARTIFACT] },
    { name: "clippy", cmd: ["sh", "-c", CLIPPY_SCRIPT], network: "none", timeoutSec: 3600, artifacts: [CLIPPY_ARTIFACT, CLIPPY_ERR_ARTIFACT] },
  ];
}

export type Finding = { level: "warning" | "error"; code: string | null; message: string; file: string; line: number; rendered: string };
/** A lint step stopped for time: its name and the cap the task's plan gave it, in seconds. */
export type LintTimeout = { step: string; timeoutSec: number };
/**
 * `infra-failed`: the task could not run its steps (gone, cancelled, lost, stopped outside a step, a step killed for time or
 * memory, neither clippy's output nor its stderr returned, or no clippy output although cargo finished); `infra` "workspace"
 * when no step ran at all (its pod was lost or never ran), "network" when the dependency fetch failed for a reason the change did not cause (registry, crate mirror or a git dependency unreachable).
 * `source`: no step ran because the build layer refused the task's source commit for good (sourceRefusalOf). `packages`: no
 * step ran because the toolchain image lacks packages the repo's CI gate installs (parsePackagesMissing). `timedOut`: a step
 * ran to its time cap and was stopped (lintTimeoutOf), apart from a memory kill, a lost pod and the dependency fetch (a
 * network failure): another try on the same tree may stop the same way. `staleLock`: cargo refused the dependency fetch under
 * `--locked` because the lock file is missing or does not match its manifests, and the change touches neither, so the lock is
 * stale at the pod's base: another try on the same base is refused the same way, so the gate asks a person instead of retrying.
 */
export type LintRead = { kind: "pending" } | { kind: "infra-failed"; reason: string; infra?: "workspace" | "network"; source?: SourceRefusal; packages?: PackagesMissing; timedOut?: LintTimeout; staleLock?: true } | { kind: "result"; formatDiff: string | null; findings: Finding[] };

/**
 * The step a lint task was stopped on for time, with the cap its plan gave that step; null when none was. Not counted: a step
 * that ran out of memory (a memory kill reads as one, also on a step marked timed out too), the dependency fetch (a network
 * failure, not the lint's cap), and a step that ended before reaching its cap, which a lost pod or a lower step limit of the
 * environment stops the same way (the cap the pod applied is then not the plan's). The same 2 s slack as the pods' own read.
 */
export function lintTimeoutOf(t: Pick<TaskRecord, "results" | "plan">): LintTimeout | null {
  if (t.results.some((r) => r.oomKilled)) return null;
  const hit = t.results.find((r) => r.timedOut && r.step !== FETCH_STEP);
  if (!hit) return null;
  const timeoutSec = t.plan.find((s) => s.name === hit.step)?.timeoutSec;
  if (timeoutSec === undefined || hit.durationMs < timeoutSec * 1000 - 2000) return null;
  return { step: hit.step, timeoutSec };
}

/** A cap in seconds as people read it: minutes when whole, with the seconds beside. */
export const capText = (sec: number): string => (sec >= 60 && sec % 60 === 0 ? `${sec / 60}-minute cap (${sec} s)` : `${sec}-second cap`);

/** Lines each file's patch adds or changes, by new-side line number. */
export function patchLines(patch: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let set: Set<number> | null = null, at = 0;
  for (const l of patch.split("\n")) {
    const f = /^\+\+\+ (?:b\/)?(\S+)/.exec(l);
    if (f) { set = f[1] === "/dev/null" ? null : (out.get(f[1]!) ?? out.set(f[1]!, new Set()).get(f[1]!)!); continue; }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { at = Number(h[1]); continue; }
    if (!set || l.startsWith("--- ") || l.startsWith("diff ") || l.startsWith("\\")) continue;
    if (l.startsWith("+")) set.add(at++);
    else if (l.startsWith(" ")) at++;
  }
  return out;
}

type Span = { file_name: string; line_start: number; line_end: number; is_primary: boolean };
type Message = { level?: string; message?: string; code?: { code?: string } | null; spans?: Span[]; rendered?: string };

const trimRendered = (s: string): string => s.trim().slice(0, RENDERED_CAP);

/**
 * The diagnostics of clippy's JSON lines that belong to the patch: a primary span touching an added line, or a compile
 * error (no code, or an E-code) anywhere, since the patch broke the build. A failed build with no diagnostic at all is one finding
 * made of cargo's own output.
 */
export function findingsOf(jsonLines: string, stderr: string, patch: string): Finding[] {
  const lines = patchLines(patch);
  const touched = (file: string, a: number, b: number): boolean => {
    for (const [p, set] of lines) if (p === file || file.endsWith(`/${p}`) || p.endsWith(`/${file}`)) for (let n = a; n <= b; n++) if (set.has(n)) return true;
    return false;
  };
  const out: Finding[] = [];
  let finished: boolean | null = null, diagnostics = 0;
  for (const raw of jsonLines.split("\n")) {
    if (!raw.startsWith("{")) continue;
    let o: { reason?: string; success?: boolean; message?: Message };
    try { o = JSON.parse(raw); } catch { continue; }
    if (o.reason === "build-finished") finished = o.success === true;
    if (o.reason !== "compiler-message" || !o.message) continue;
    const m = o.message;
    if (m.level !== "warning" && m.level !== "error") continue;
    const span = m.spans?.find((s) => s.is_primary);
    if (!span) continue;
    diagnostics++;
    const code = m.code?.code ?? null;
    // Under -D warnings a rustc lint (unused_imports, dead_code) is an error too, but it counts only on touched lines; a compile error has no code or an E0000 code.
    const compileError = m.level === "error" && (code === null || /^E\d{4}$/.test(code));
    if (!compileError && !touched(span.file_name, span.line_start, span.line_end)) continue;
    out.push({ level: m.level, code, message: m.message ?? "", file: span.file_name, line: span.line_start, rendered: trimRendered(m.rendered ?? m.message ?? "") });
  }
  if (!out.length && !diagnostics && finished !== true) {
    const text = trimRendered(stderr) || "cargo clippy failed without output";
    out.push({ level: "error", code: null, message: "cargo clippy failed", file: "", line: 0, rendered: text });
  }
  return out;
}

/** Where the formatter's per-file failures (rustfmt could not parse a file) are listed, one `@@ <path>` line before each file's output. */
export const FORMAT_ERR_ARTIFACT = "fmt-err.txt";

/** One finding per file rustfmt failed on: the patch broke the file's syntax. */
export function formatErrorFindings(text: string): Finding[] {
  const out: Finding[] = [];
  let cur: { file: string; body: string[] } | null = null;
  const flush = () => { if (cur) out.push({ level: "error", code: null, message: "rustfmt failed", file: cur.file, line: 0, rendered: trimRendered(cur.body.join("\n")) || "rustfmt failed" }); };
  for (const l of text.split("\n")) {
    if (l.startsWith("@@ ")) { flush(); cur = { file: l.slice(3).trim(), body: [] }; } else cur?.body.push(l);
  }
  flush();
  return out;
}

export const artifactText = async (db: Db, taskId: number, name: string): Promise<string | null> => {
  const file = (await loadArtifactFiles(db, [{ taskId, name }])).get(`${taskId}/${name}`);
  const path = file ? absolute(file) : null;
  return path ? readFileSync(path, "utf8") : null;
};

/** Characters of a failed step's log kept for the model. */
export const STEP_TAIL_BYTES = 4000;
export const FETCH_STEP = rustPlan({ test: false })[0]!.name;
/** Cargo's refusal under `--locked`, or pnpm's under `--frozen-lockfile`, to rewrite a lock file that no longer matches the manifests. */
export const LOCKED_REFUSAL = /--locked was passed|needs to be updated but --locked|cannot update the lock file|ERR_PNPM_OUTDATED_LOCKFILE/i;

/**
 * Cargo's output once it got as far as compiling: its `Finished` line for a build that ran to its end, or `could not compile`
 * for one that failed. Cargo stops before either on a manifest or lock file error.
 */
const CARGO_BUILT = /^\s*Finished\b|^error: could not compile\b/m;
/** ANSI colour codes, which cargo writes before its status words when CARGO_TERM_COLOR is `always`. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/** Whether the patch adds, changes or deletes a `Cargo.toml` or `Cargo.lock`. */
export function touchesCargoFiles(patch: string): boolean {
  return /^(?:\+\+\+ b|--- a)\/(?:\S*\/)?Cargo\.(?:toml|lock)$/m.test(patch);
}

/**
 * The lint task's state, and once it ended the formatter diff (git format) and the findings on the change's own lines. A step
 * that exited non-zero is the change's failure (one finding with the step's log tail, which goes back to the model), except
 * the dependency fetch: it fails on the change only when cargo refused a stale lock file and the patch changed a manifest or
 * the lock file. A stale lock file the patch did not touch is already stale at the pod's base: infra marked `staleLock`, not
 * network, as no retry fetches it differently. Any other fetch failure (no lock-file refusal in its log) is infra on the
 * network layer, which the session cannot fix.
 */
export async function readLint(db: Db, taskId: number, o: { /** A diff whose added lines count; default: the task's own patch. */ against?: string } = {}): Promise<LintRead> {
  const t = (await loadTasks(db, [taskId])).get(taskId);
  if (!t) return { kind: "infra-failed", reason: "the lint task is gone" };
  if (t.state === "queued" || t.state === "claimed" || t.state === "running") return { kind: "pending" };
  if (t.results.length === 0) {
    const source = sourceRefusalOf(t);
    const packages = parsePackagesMissing(t.summary);
    // A refused source keeps its whole summary, which ends with the setting that raises the limit; so do missing packages.
    return { kind: "infra-failed", reason: `the lint task ${t.state} before any step ran${t.summary ? `: ${t.summary.slice(0, source || packages ? SOURCE_SUMMARY_MAX : 200)}` : ""}`, infra: "workspace", ...(source && { source }), ...(packages && { packages }) };
  }
  const oom = t.results.find((r) => r.oomKilled);
  if (oom) return { kind: "infra-failed", reason: `the lint task's ${oom.step} step ran out of memory` };
  // A step stopped for time other than the fetch is infra, as it was before: the cap is known only when it ran to it (lintTimeoutOf).
  const stopped = t.results.find((r) => r.timedOut && r.step !== FETCH_STEP);
  if (stopped) {
    const timedOut = lintTimeoutOf(t);
    return { kind: "infra-failed", reason: `the lint task's ${stopped.step} step timed out${timedOut ? ` at its ${capText(timedOut.timeoutSec)}` : ""}`, ...(timedOut && { timedOut }) };
  }
  const failedStep = t.results.find((r) => r.exitCode !== 0);
  if (failedStep) {
    const tail = ((await loadLogTails(db, [{ id: taskId, step: failedStep.step }], { maxBytes: STEP_TAIL_BYTES })).get(taskId)?.text ?? "").slice(-STEP_TAIL_BYTES).trim();
    if (failedStep.step === FETCH_STEP) {
      const patch = (await loadTasks(db, [taskId], { patch: true })).get(taskId)?.patch ?? "";
      const locked = LOCKED_REFUSAL.test(tail);
      if (!(locked && touchesCargoFiles(patch))) {
        const last = tail.split("\n").filter((l) => l.trim()).slice(-3).join(" / ").slice(0, 300);
        const exit = failedStep.exitCode ?? "unknown";
        if (locked) return { kind: "infra-failed", reason: `the dependency fetch refused a lock file that is missing or does not match its manifests (exit ${exit})${last ? `: ${last}` : ""}`, staleLock: true };
        return { kind: "infra-failed", reason: `the dependency fetch failed (exit ${exit})${last ? `: ${last}` : ""}`, infra: "network" };
      }
    }
    const message = `the ${failedStep.step} step failed (exit ${failedStep.exitCode ?? "unknown"})`;
    return { kind: "result", formatDiff: null, findings: [{ level: "error", code: null, message, file: "", line: 0, rendered: trimRendered(`${message} on the changed tree:\n${tail || "(no output)"}`) }] };
  }
  if (t.state !== "done") return { kind: "infra-failed", reason: `the lint task ${t.state} outside its steps${t.summary ? `: ${t.summary.slice(0, 200)}` : ""}` };
  const patch = (await loadTasks(db, [taskId], { patch: true })).get(taskId)?.patch ?? "";
  const fmt = await artifactText(db, taskId, FORMAT_ARTIFACT);
  const clippy = await artifactText(db, taskId, CLIPPY_ARTIFACT);
  const clippyErr = await artifactText(db, taskId, CLIPPY_ERR_ARTIFACT);
  // An empty clippy.txt is not stored: cargo stopped before it built anything and said why on stderr, which findingsOf turns
  // into a finding. A missing clippy.txt after cargo got as far as compiling (it finished, or its build failed) was dropped
  // (over the size cap, or the task's artifact budget was used up), so its diagnostics are lost and the stderr has none to report.
  if (clippy === null && clippyErr === null) return { kind: "infra-failed", reason: "the lint task returned no clippy output" };
  if (clippy === null && CARGO_BUILT.test((clippyErr ?? "").replace(ANSI, ""))) return { kind: "infra-failed", reason: "the lint task's clippy output was not returned although cargo got as far as building" };
  const findings = [...formatErrorFindings(await artifactText(db, taskId, FORMAT_ERR_ARTIFACT) ?? ""), ...findingsOf(clippy ?? "", clippyErr ?? "", o.against ?? patch)];
  return { kind: "result", formatDiff: fmt && fmt.trim() ? gitFormatDiff(fmt) : null, findings };
}
