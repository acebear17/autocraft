// Workspaces an operator's or maintainer's own agent opens through the MCP Connector (workspace_open and the workspace_*
// tools): a workspace pod with a checkout of a default-branch commit, the caller's patch applied, a virtual display and
// the session tools (shell, read, write, edit, glob, grep, app_start, screenshot, app_stop, fetch_dependencies). A build
// (workspace_build) is one call that runs command lines one after another in the workspace and returns each line's exit
// code, the end of its log and the files it names; the workspace stays, so the next build after a fix is incremental.
//
// The dashboard queues each tool call as a workspace_calls row marked with the caller's login (agent_login) and waits for
// its result; the runner's AgentWorkspaceServer, which has the cluster's API, claims those rows and runs them on a
// WorkspaceSession, the same code a model session's calls run through. The launcher creates, parks, resumes and ends the
// pod as for any workspace: an idle one parks after IDLE_PARK_MS and the next call resumes it.
//
// A build line's heavy command runs in a build pod within the agent build share (src/build/agent-build-slots.ts): while it waits
// for a slot or for cluster room, the line's progress names the wait (its place in line, the slots in use and who holds them),
// its step_minutes limit counts from the command's start, and the result says how long each line waited and for what.
import { WORKSPACE_SLOTS } from "../db/domains.ts";
import { AGENT_OWNER_PREFIX, agentLoginOf } from "./agent-build-slots.ts";
import type { Db } from "../db/index.ts";
import { audit } from "../dash/audit.ts";
import {
  addWorkspaceCalls, loadAgentCall, loadAgentCalls, loadAgentSlots, loadCallResult, loadCallsOfTool, loadEnvs, loadOwnedWorkspaceIds, loadQueuedAgentCalls, loadRunningAgentCalls, loadToolCalls, loadWorkspaces,
  markCalls, refuseAgentCalls,
} from "../data/build/index.ts";
import type { WorkspaceCallRow } from "../data/build/index.ts";
import { readConfig, SETTINGS } from "../data/control/index.ts";
import { loadAgentLimitOverrides } from "../data/access/index.ts";
import { loadMainCiAt } from "../data/mirror/index.ts";
import { mainCiRepos } from "../mainci/index.ts";
import { patchProblem } from "../worker/patch.ts";
import { workspaceDiff } from "../task/diff.ts";
import { BuildError, envSettings } from "./envs.ts";
import { guardedApi, inClusterApi, type KubeApi } from "./kube-api.ts";
import { MAX_PATCH_BYTES } from "./tasks.ts";
import { forgetBuildPods } from "./workspace-build.ts";
import { IDLE_PARK_MS } from "./workspace-launch.ts";
import { CALL_CHANNEL, parseResult, REPLY_CHANNEL, settleImages } from "./workspace-relay.ts";
import { isToolName, SESSION_IMAGES, TOOL_DEFINITIONS, TOOL_NAMES } from "./workspace-tool-specs.ts";
import { SESSION_LIMITS, WorkspaceSession, type ToolImage, type WorkspaceToolResult } from "./workspace-tools.ts";
import { capJson, createWorkspace, endWorkspace, getWorkspace, LIVE_STATES, type WorkspaceRow } from "./workspaces.ts";
import { section } from "../loop-sections.ts";

export const OWNER_PREFIX = AGENT_OWNER_PREFIX;
export const ownerOf = (login: string): string => `${OWNER_PREFIX}${login}`;
/** The login an agent workspace belongs to, or null for any other workspace. */
export const agentOf = agentLoginOf;

/** The runner's own rows on an agent workspace: applying the caller's patch, and reading the diff. */
export const SETUP_TOOL = "agent-setup";
export const DIFF_TOOL = "agent-diff";
/** A build: its row holds the lines and their progress; each line runs as shell rows marked with the build's id (parent_id). */
export const BUILD_TOOL = "agent-build";
/** A workspace's session limits over its life, as a model session's (src/build/workspace-tools.ts SESSION_LIMITS, SESSION_IMAGES). */
export const LIMITS_NOTE = `${SESSION_LIMITS.calls} tool calls, ${SESSION_LIMITS.shellMs / 3600_000} h of shell time and ${SESSION_IMAGES} images per workspace`;
/** Live agent workspaces an environment takes over all logins: half its workspace slots (at least one), so the pipeline's own sessions keep the rest. */
const agentShare = (workspaceSlots: number): number => Math.max(1, Math.floor(workspaceSlots / 2));
export const HOURS = { min: 1, max: 24, default: 8 } as const;
/** Longest the dashboard waits for one call before answering that it still runs (workspace_result fetches it later). */
export const WAIT_SEC = { max: 900, default: 660 } as const;
const POLL_MS = 1000;
/** How often a build line whose command has not started looks at its wait (each look is a shell_status row, which counts toward the workspace's calls). */
const WAIT_LOOK_SEC = 30;
/** The end of shell_status's answer for a background command whose build pod has not started it (src/build/workspace-tools.ts). */
const NOT_STARTED = "; the command has not started";
const SHA = /^[0-9a-f]{40}$/;
const iso = (): string => new Date().toISOString();

export type Base = { sha: string; branch: string; state: string };

/** The current default-branch head of a tracked repo, as the Main CI page shows it. */
export async function currentBase(db: Db, repo: string): Promise<Base | null> {
  const r = (await mainCiRepos(db)).find((x) => x.repo === repo);
  return r ? { sha: r.headSha, branch: r.branch, state: r.state } : null;
}

/** Whether `sha` is a default-branch commit of `repo` that AutoCraft recorded (main_ci keeps the recent heads). */
async function knownBase(db: Db, repo: string, sha: string): Promise<boolean> {
  return (await loadMainCiAt(db, [{ repo, sha }])).size > 0;
}

/** Kubernetes environments that take workspaces (enabled, not a warm writer, with workspace slots), with their slot counts. */
async function workspaceSlots(db: Db): Promise<Map<string, number>> {
  const rows = (await loadEnvs(db, { kind: "kubernetes", enabled: true })).sort((a, b) => a.id.localeCompare(b.id));
  return new Map(rows.map((r) => ({ id: r.id, s: envSettings(r) })).filter((r) => !r.s.warmWriter && r.s.workspaceSlots > 0).map((r) => [r.id, r.s.workspaceSlots]));
}

export const workspaceEnvs = async (db: Db): Promise<string[]> => [...(await workspaceSlots(db)).keys()];

export type OpenInput = { repo: string; base: string | null; patch?: string; envId?: string; hours: number; by: string };

/** The tool's arguments, or a BuildError(400). `repo` is checked by the caller. */
export function parseOpen(repo: string, raw: Record<string, unknown>, by: string): OpenInput {
  for (const k of Object.keys(raw)) if (!["repo", "base", "patch", "env", "hours", "format"].includes(k)) throw new BuildError(400, `unknown argument "${k}"`);
  if (raw.base !== undefined && raw.base !== null && (typeof raw.base !== "string" || !SHA.test(raw.base))) throw new BuildError(400, "base must be a full lowercase commit id (leave it out for the current default-branch head)");
  let patch: string | undefined;
  if (raw.patch !== undefined && raw.patch !== null && raw.patch !== "") {
    if (typeof raw.patch !== "string" || raw.patch.includes("\0")) throw new BuildError(400, "patch must be the text of a unified diff");
    patch = raw.patch.endsWith("\n") ? raw.patch : `${raw.patch}\n`;
    // Measured with the final newline: the setup passes the patch on the shell tool's stdin, which has the same cap.
    if (Buffer.byteLength(patch) > MAX_PATCH_BYTES) throw new BuildError(400, "patch is larger than 1 MiB; open a workspace on a default-branch commit closer to your tree");
    const problem = patchProblem(raw.patch);
    if (problem) throw new BuildError(400, `${problem} (binary files, symlinks and paths outside the tree cannot be sent; write them in the workspace instead)`);
  }
  if (raw.env !== undefined && raw.env !== null && (typeof raw.env !== "string" || !/^[a-z][a-z0-9-]{2,31}$/.test(raw.env))) throw new BuildError(400, "env must be a build environment id");
  const hours = raw.hours ?? HOURS.default;
  if (!Number.isInteger(hours) || (hours as number) < HOURS.min || (hours as number) > HOURS.max) throw new BuildError(400, `hours must be a whole number from ${HOURS.min} to ${HOURS.max}`);
  return { repo, base: (raw.base as string | undefined) ?? null, ...(patch !== undefined && { patch }), ...(typeof raw.env === "string" && { envId: raw.env }), hours: hours as number, by };
}

/** The most live agent workspaces `login` may hold: an operator's limit for the login (`override`), else agent_workspaces_per_login. */
export async function workspaceCap(db: Db, login: string): Promise<{ perLogin: number; override: boolean }> {
  const [c, own] = await Promise.all([readConfig(db, [SETTINGS.agentWorkspacesPerLogin.name]), loadAgentLimitOverrides(db, "workspaces", login)]);
  const mine = own.get(login.toLowerCase());
  return mine === undefined ? { perLogin: c.agentWorkspacesPerLogin, override: false } : { perLogin: mine, override: true };
}

/** Requests the workspace (the launcher starts it when its environment has a free slot) and queues the patch's setup; returns its id. */
export async function openWorkspace(db: Db, i: OpenInput): Promise<number> {
  const head = await currentBase(db, i.repo);
  if (!head) throw new BuildError(409, `AutoCraft has recorded no default-branch commit of ${i.repo} yet`);
  const base = i.base ?? head.sha;
  if (base !== head.sha && !await knownBase(db, i.repo, base)) throw new BuildError(400, `base must be a default-branch commit AutoCraft has seen; the current one is ${head.sha} (${head.branch})`);
  const slots = await workspaceSlots(db);
  const envs = [...slots.keys()];
  if (!envs.length) throw new BuildError(409, "no kubernetes build environment takes workspaces here (one needs workspace slots and must be enabled)");
  if (i.envId && !envs.includes(i.envId)) throw new BuildError(400, `${i.envId} takes no workspaces; these do: ${envs.join(", ")}`);
  if (!i.envId && envs.length > 1) throw new BuildError(400, `give env: ${envs.join(", ")} take workspaces`);
  const envId = i.envId ?? envs[0]!;
  const share = agentShare(slots.get(envId)!);
  // The per-login cap (an operator's limit for the login, else the setting) is read outside the write, as the agent build share's caps are.
  const { perLogin, override } = await workspaceCap(db, i.by);
  // Both counts and the insert are one write under the workspace slots' domain, so the caps hold under parallel calls.
  return await db.write(async () => {
    const mine = await loadOwnedWorkspaceIds(db, { ownerPrefix: OWNER_PREFIX, owner: ownerOf(i.by), live: true });
    if (mine.length >= perLogin) {
      const which = override ? `the most ${i.by} may hold (an operator's limit for ${i.by})` : "the most one user may hold (agent_workspaces_per_login)";
      throw new BuildError(429, `${i.by} already has ${mine.length} live workspaces (${mine.toReversed().join(", ")}); ${perLogin} live workspaces, ${which}; close one with workspace_close`);
    }
    const all = await loadOwnedWorkspaceIds(db, { ownerPrefix: OWNER_PREFIX, envId, live: true });
    if (all.length >= share) throw new BuildError(429, `agents' workspaces on ${envId} are at their limit (${all.length} live, at most ${share} of its ${slots.get(envId)} workspace slots over all users); wait for one to close`);
    const id = await createWorkspace(db, { repo: i.repo, baseSha: base, envId, limits: { deadlineSec: i.hours * 3600 }, owner: ownerOf(i.by) });
    if (i.patch) await queueCall(db, id, SETUP_TOOL, { patch: i.patch }, i.by);
    await audit(db, i.by, "mcp-workspace-open", i.repo, { workspace: id, base, patchBytes: i.patch ? Buffer.byteLength(i.patch) : 0, hours: i.hours, via: "mcp" });
    return id;
  }, { locks: [WORKSPACE_SLOTS] });
}

/** An agent workspace by id; 404 for any other workspace, so these tools reach nothing else. */
export async function agentWorkspace(db: Db, id: unknown): Promise<WorkspaceRow & { login: string }> {
  const n = typeof id === "number" ? id : typeof id === "string" && /^\d{1,12}$/.test(id) ? Number(id) : NaN;
  const w = Number.isInteger(n) ? await getWorkspace(db, n) : undefined;
  const login = w ? agentOf(w) : null;
  if (!w || !login) throw new BuildError(404, `no workspace ${String(id).slice(0, 40)} opened through the MCP Connector`);
  return { ...w, login };
}

/** Queues one call on the workspace for the runner's server; returns the row id. */
export async function queueCall(db: Db, workspaceId: number, tool: string, args: unknown, login: string): Promise<number> {
  const [id] = await addWorkspaceCalls(db, [{
    workspace_id: workspaceId, n: null, run_id: null, tool, args: JSON.stringify(args ?? {}), state: "queued", result: null, created_at: iso(), started_at: null, deadline_at: null, finished_at: null, agent_login: login,
  }]);
  await db.notify(CALL_CHANNEL, String(workspaceId));
  return id!;
}

/** Whether `call` is an agent's call on the workspace. */
export async function isAgentCall(db: Db, workspaceId: number, call: number): Promise<boolean> {
  return (await loadToolCalls(db, workspaceId, { id: call })).some((c) => c.agent_login !== null);
}

/**
 * Waits up to `waitMs` for the call's result; null while it still runs (a call still queued then stays queued, so it runs
 * later and workspace_result reads it). `tick` is called about every 15 s, so the HTTP reply stays open behind proxies.
 */
export async function awaitCall(db: Db, workspaceId: number, id: number, o: { waitMs: number; signal?: AbortSignal; tick?: () => void }): Promise<WorkspaceToolResult | null> {
  const until = Date.now() + o.waitMs;
  let woken: (() => void) | null = null;
  const sub = db.listen(REPLY_CHANNEL, (p) => { if (p === null || p === String(id)) woken?.(); });
  let lastTick = Date.now();
  try {
    for (;;) {
      const r = await db.fresh(() => loadCallResult(db, id, workspaceId));
      if (!r) return { text: `call ${id} is gone`, isError: true };
      if ((r.state === "done" || r.state === "failed") && r.result) {
        const out = parseResult(r.result);
        if (out.images) await settleImages(db, workspaceId, null, id, r.result);
        return out;
      }
      if (Date.now() >= until || o.signal?.aborted) return null;
      if (o.tick && Date.now() - lastTick >= 15_000) { lastTick = Date.now(); o.tick(); }
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, Math.min(POLL_MS, Math.max(0, until - Date.now())));
        function done(): void { clearTimeout(t); woken = null; resolve(); }
        woken = done;
      });
    }
  } finally {
    sub?.off();
  }
}

export type CallSummary = { id: number; tool: string; state: string; createdAt: string; finishedAt: string | null; summary: string; build?: BuildProgress };
export type WorkspaceView = {
  id: number; repo: string; base: string; environment: string; state: string; owner: string;
  createdAt: string; lastCallAt: string | null; endsBy: string; error: string | null;
  /** The caller's patch: none, queued, applied, or failed with git's message. */
  patch: "none" | "queued" | "applied" | `failed: ${string}`;
  /**
   * How the last resume brought the tree back, and when; both null before any. `kept`: on its volume. `checkpoint <time>`:
   * rebuilt from the base and that checkpoint, so later changes are lost. `empty`: rebuilt from the base alone, so every
   * earlier change is lost, an applied patch's too (`patch` still says what the setup did).
   */
  restored: string | null; restoredAt: string | null;
  /** A ready workspace without a call for this long parks; the next call resumes it. */
  parksAfterIdleMin: number;
  recentCalls: CallSummary[];
};

const firstLine = (result: string | null): string => {
  if (!result) return "";
  try { return String((JSON.parse(result) as { text?: unknown }).text ?? "").split("\n", 1)[0]!.slice(0, 160); } catch { return ""; }
};

/** What a workspace's last setup row says about its patch. */
export function patchState(setup: { state: string; result: string | null } | undefined): WorkspaceView["patch"] {
  if (!setup) return "none";
  if (setup.state === "queued" || setup.state === "running") return "queued";
  const r = setup.result ? parseResult(setup.result) : null;
  // The shell tool's first line is its status: `exited 0 after 0.2 s` when git applied the patch.
  return r && !r.isError && r.text.startsWith("exited 0 ") ? "applied" : `failed: ${(r?.text ?? "no result").replace(/\s+/g, " ").slice(0, 300)}`;
}

export async function viewOf(db: Db, w: WorkspaceRow & { login: string }): Promise<WorkspaceView> {
  const calls = await loadAgentCalls(db, w.id, 10);
  const setup = (await loadToolCalls(db, w.id, { tool: SETUP_TOOL })).at(-1);
  const patch = patchState(setup);
  let deadlineSec = 4 * 3600;
  try { deadlineSec = (JSON.parse(w.limits) as { deadlineSec?: number }).deadlineSec ?? deadlineSec; } catch { /* the default */ }
  return {
    id: w.id, repo: w.repo, base: w.base_sha, environment: w.env_id, state: w.state, owner: w.login,
    createdAt: w.created_at, lastCallAt: w.last_call_at, endsBy: new Date(Date.parse(w.created_at) + deadlineSec * 1000).toISOString(), error: w.error,
    patch, restored: w.restored, restoredAt: w.restored_at, parksAfterIdleMin: IDLE_PARK_MS / 60_000,
    recentCalls: calls.map((c) => {
      const build = c.tool === BUILD_TOOL ? progressOf(c.progress) : null;
      const tool = c.tool === BUILD_TOOL ? "build" : c.tool === DIFF_TOOL ? "diff" : c.tool === SETUP_TOOL ? "patch" : c.tool;
      const summary = build && (c.state === "running" || c.state === "queued") ? buildSummary(build) : firstLine(c.result);
      return { id: c.id, tool, state: c.state, createdAt: c.created_at, finishedAt: c.finished_at, summary, ...(build && { build }) };
    }),
  };
}

// ---- builds ------------------------------------------------------------------------

/** Command lines one build runs. */
export const MAX_LINES = 20;
const MAX_LINE = 4000;
export const STEP_MIN = { min: 1, max: 120, default: 60 } as const;
export const MAX_FILE_GLOBS = 20;
/** Images one build returns (read as workspace_read returns them); other files and further images are listed. */
export const MAX_BUILD_IMAGES = 8;
export const LOG_LINES = { min: 0, max: 400, default: 40 } as const;
/** Where a build writes each line's whole log: `<dir>/<build call>/line-<n>.log`. */
export const BUILD_LOG_DIR = "/work/.ws/builds";
const GLOB_RE = /^[A-Za-z0-9._*?/-]{1,200}$/;
const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;

export type BuildInput = { steps: string[]; stepMinutes: number; files: string[]; logLines: number };

/** workspace_build's arguments past `workspace` and `wait_sec`, or a BuildError(400). */
export function parseBuild(raw: Record<string, unknown>): BuildInput {
  for (const k of Object.keys(raw)) if (!["steps", "step_minutes", "files", "log_lines"].includes(k)) throw new BuildError(400, `unknown argument "${k}"`);
  const steps = raw.steps;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_LINES) throw new BuildError(400, `steps must list 1 to ${MAX_LINES} command lines`);
  for (const l of steps) {
    if (typeof l !== "string" || !l.trim() || l.length > MAX_LINE || /[\0\n\r]/.test(l)) throw new BuildError(400, `each step must be one non-empty command line of at most ${MAX_LINE} characters`);
  }
  const stepMinutes = raw.step_minutes ?? STEP_MIN.default;
  if (!Number.isInteger(stepMinutes) || (stepMinutes as number) < STEP_MIN.min || (stepMinutes as number) > STEP_MIN.max) throw new BuildError(400, `step_minutes must be a whole number from ${STEP_MIN.min} to ${STEP_MIN.max}`);
  const logLines = raw.log_lines ?? LOG_LINES.default;
  if (!Number.isInteger(logLines) || (logLines as number) < LOG_LINES.min || (logLines as number) > LOG_LINES.max) throw new BuildError(400, `log_lines must be a whole number from ${LOG_LINES.min} to ${LOG_LINES.max}`);
  const files = raw.files ?? [];
  if (!Array.isArray(files) || files.length > MAX_FILE_GLOBS) throw new BuildError(400, `files must list up to ${MAX_FILE_GLOBS} globs`);
  for (const g of files) {
    if (typeof g !== "string" || !GLOB_RE.test(g) || g.split("/").includes("..") || (g.startsWith("/") && !g.startsWith("/work/"))) {
      throw new BuildError(400, "each file must be a glob relative to the checkout or below /work, such as \"shots/*.png\" or \"/work/target/report.json\"");
    }
  }
  return { steps: steps as string[], stepMinutes: stepMinutes as number, files: files as string[], logLines: logLines as number };
}

/** `ok`: exit code 0. `killed`: ended by workspace_shell_kill. `not run`: the workspace ended before the line. */
export type BuildLineState = "waiting" | "running" | "ok" | "failed" | "timed out" | "killed" | "not run";
/**
 * One line of a build; `call` is the shell call that runs it (workspace_shell_kill stops it), `log` its whole log in the workspace.
 * `wait`: what its command waits for while it has not started (a slot of the agent build share, cluster room); `waited`: how long
 * it waited, in seconds, and for what (the first wait), once it started; `seconds` counts from its start.
 */
export type BuildLine = {
  line: number; command: string; state: BuildLineState; exitCode: number | null; seconds: number | null; call: number | null; log: string;
  wait?: string | null; waited?: { seconds: number; for: string } | null;
  /** Why the line failed without a log to read (a refused or failed start, a failed status), kept so a resumed build still shows it. */
  error?: string;
  /** The line passed its time limit and the runner is killing it, so a resumed build reports `timed out`, not `killed`. */
  limitHit?: true;
  /**
   * When the line's start call returned (ISO), or, for a command the pod still had after a restart, when an earlier runner's
   * call settled its start row (the row's start when none did). The reported wait, and the run time where the pod's status gives
   * none, count from here, also when a restarted runner follows the line; the time limit does not: it counts from the command's
   * own start. Progress saved before this field has none.
   */
  calledAt?: string;
};
/** What a build has done so far, kept on its row by the runner as it goes: the live status needs no log. */
export type BuildProgress = { startedAt: string; phase: "lines" | "files" | "ended"; lines: BuildLine[] };

export function progressOf(text: string | null): BuildProgress | null {
  if (!text) return null;
  try {
    const p = JSON.parse(text) as BuildProgress;
    return Array.isArray(p?.lines) ? p : null;
  } catch {
    return null;
  }
}

/**
 * How long a command has run, or ran, in seconds, from the head of its status (shell_status, shell_kill): `running for 3.0 s`,
 * `exited 1 after 12 s`, `timed out after 60 s` or `killed after 4.0 s`; undefined for any other head.
 */
const ranSeconds = (head: string): number | undefined => {
  const m = /^(?:running for|exited \d+ after|timed out after|killed after) (\d+(?:\.\d+)?) s/.exec(head);
  return m ? Number(m[1]) : undefined;
};
const roundSeconds = (sec: number | undefined): number | undefined => (sec === undefined ? undefined : Math.round(sec));

/** How long a line waited before its command started, e.g. `4 min` or `20 s`. */
const waitedText = (sec: number): string => (sec >= 120 ? `${Math.round(sec / 60)} min` : `${sec} s`);
/**
 * The reason of a wait, without its details: `waiting for an agent build slot: 3rd in line; ...` gives `an agent build slot`,
 * `waiting for cluster room on k3s-2 (...)` gives `cluster room on k3s-2`; a pod already placed that is starting, `the build pod to start`.
 */
export const waitReason = (wait: string): string => (wait.startsWith("waiting for ") ? wait.slice("waiting for ".length).split(/[:(]/, 1)[0]!.trim() : "the build pod to start");

const lineText = (l: BuildLine): string => {
  const waiting = l.state === "running" && l.wait;
  const waited = l.waited && l.state !== "running" ? `, waited ${waitedText(l.waited.seconds)} for ${l.waited.for}` : "";
  return `  ${l.line}. ${waiting ? `waiting (${l.wait})` : l.state}${l.exitCode !== null && l.state !== "ok" ? ` (exit ${l.exitCode})` : ""}${l.seconds !== null ? `, ${l.seconds} s` : ""}${waited}${l.call !== null && l.state === "running" ? `, shell call ${l.call}` : ""}: ${l.command}`;
};

/** One line on where a build is. */
export function buildSummary(p: BuildProgress, nowMs: number = Date.now()): string {
  const passed = p.lines.filter((l) => l.state === "ok").length;
  if (p.phase === "ended") return `${passed} of ${p.lines.length} lines passed`;
  const elapsed = Math.max(0, Math.round((nowMs - Date.parse(p.startedAt)) / 1000));
  if (p.phase === "files") return `collecting files, ${elapsed} s so far`;
  const running = p.lines.find((l) => l.state === "running");
  if (running?.wait) return `line ${running.line} of ${p.lines.length} waiting: ${running.wait}; ${elapsed} s so far`;
  return `${running ? `running line ${running.line} of ${p.lines.length}` : "starting"}, ${elapsed} s so far`;
}

/** A build's state with each line, as workspace_build and workspace_result answer while it runs. */
export function progressText(workspaceId: number, call: number, p: BuildProgress): string {
  return [`Build call ${call} in workspace ${workspaceId}: ${buildSummary(p)}.`, ...p.lines.map(lineText)].join("\n");
}

/** Queues a build on the workspace; returns its call id. The queued row and its audit row are one write. */
export async function queueBuild(db: Db, w: { id: number; repo: string }, input: BuildInput, login: string): Promise<number> {
  return await db.write(async () => {
    const id = await queueCall(db, w.id, BUILD_TOOL, { steps: input.steps, step_minutes: input.stepMinutes, files: input.files, log_lines: input.logLines }, login);
    await audit(db, login, "mcp-workspace-build", w.repo, { workspace: w.id, call: id, steps: input.steps.length, via: "mcp" });
    return id;
  });
}

/** A call's progress while it is a running build; null for any other call or once it ended. */
export async function runningBuild(db: Db, workspaceId: number, call: number): Promise<BuildProgress | null> {
  const c = await loadAgentCall(db, workspaceId, call);
  return c?.tool === BUILD_TOOL && (c.state === "queued" || c.state === "running") ? progressOf(c.progress) : null;
}

/** What a running call other than a build waits for (a shell command's build pod: a slot of the agent build share, cluster room), or null. */
export async function runningWait(db: Db, workspaceId: number, call: number): Promise<string | null> {
  const c = await loadAgentCall(db, workspaceId, call);
  return c && c.tool !== BUILD_TOOL && (c.state === "queued" || c.state === "running") && c.progress && !c.progress.startsWith("{") ? c.progress : null;
}

/** Agent workspaces in `repos`, newest first: the live ones, or all; one login's with `login`. */
export async function listWorkspaces(db: Db, f: { repos: string[]; all: boolean; login?: string; limit: number }): Promise<WorkspaceView[]> {
  const ids = await loadOwnedWorkspaceIds(db, { ownerPrefix: OWNER_PREFIX, repos: f.repos, live: !f.all, ...(f.login && { owner: ownerOf(f.login) }), limit: Math.min(Math.max(1, f.limit), 50) });
  const out: WorkspaceView[] = [];
  for (const id of ids) out.push(await viewOf(db, await agentWorkspace(db, id)));
  return out;
}

/** Closes every live workspace of `login` (an operator took the workspaces permission back): their pods end, their queued calls are refused and their running builds stop. */
export async function closeLoginWorkspaces(db: Db, login: string): Promise<number[]> {
  const ids = await loadOwnedWorkspaceIds(db, { ownerPrefix: OWNER_PREFIX, owner: ownerOf(login), live: true });
  for (const id of ids) await closeWorkspace(db, id);
  return ids;
}

export async function closeWorkspace(db: Db, id: number): Promise<boolean> {
  const ended = await endWorkspace(db, id);
  // Calls nobody will run now: answered, so a waiting request returns.
  const refused = await refuseAgentCalls(db, id, JSON.stringify({ text: "refused: the workspace was closed", isError: true }));
  for (const call of refused) await db.notify(REPLY_CHANNEL, String(call));
  return ended;
}

/** The MCP tools that run one workspace tool: `workspace_<tool>`, the tool's own arguments plus `workspace` and `wait_sec`. */
export const WORKSPACE_TOOL_DEFINITIONS = (TOOL_DEFINITIONS as { name: string; description: string; inputSchema: { required: string[]; properties: Record<string, unknown> }; annotations: { readOnlyHint: boolean } }[]).map((t) => ({
  name: `workspace_${t.name}`,
  description: `${t.description} Runs in the workspace workspace_open gave.`,
  inputSchema: {
    type: "object", additionalProperties: false, required: ["workspace", ...t.inputSchema.required],
    properties: {
      workspace: { type: "integer", description: "The workspace id workspace_open gave." },
      ...t.inputSchema.properties,
      wait_sec: { type: "integer", minimum: 0, maximum: WAIT_SEC.max, description: `Seconds to wait for the result (default ${WAIT_SEC.default}); past it the answer names the call, and workspace_result reads it.` },
    },
  },
  annotations: t.annotations,
}));

/** The workspace tool a `workspace_<tool>` MCP tool runs, or null. */
export function toolOf(mcpName: string): string | null {
  if (!mcpName.startsWith("workspace_")) return null;
  const t = mcpName.slice("workspace_".length);
  return isToolName(t) ? t : null;
}
export { TOOL_NAMES };

// ---- the runner's side ------------------------------------------------------------

type Session = Pick<WorkspaceSession, "call" | "whenReady"> & Partial<Pick<WorkspaceSession, "resumeBuilds">>;
type Row = { id: number; workspace_id: number; tool: string; args: string; n?: number | null; agent_login?: string | null; progress?: string | null; parent_id?: number | null };
/** A single-quoted shell word. */
const shellWord = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;
/** The shell arguments that start build line `l` in the background, its output in its log. */
const lineStart = (l: BuildLine): { command: string; background: true } => {
  const dir = l.log.slice(0, l.log.lastIndexOf("/"));
  return { command: `mkdir -p ${shellWord(dir)} && bash -c ${shellWord(l.command)} > ${shellWord(l.log)} 2>&1`, background: true };
};
/** Whether a build's row is the start of one of its lines: the only background shell call a build makes. */
const isLineStart = (r: Pick<Row, "tool" | "args">): boolean => r.tool === "shell" && (parseArgs(r.args) as { background?: unknown } | null)?.background === true;
/** The end of a build line's log: what a shell call printed after its status line. */
const outputOf = (r: WorkspaceToolResult): string => r.text.slice(r.text.indexOf("\n") + 1).replace(/^\(no output\)$/, "");

const parseArgs = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };
const refusal = (why: string): WorkspaceToolResult => ({ text: `refused: ${why}`, isError: true });

/**
 * Runs the queued calls of agent workspaces, in the runner, which can exec in the pods. A workspace's patch setup runs
 * before its other calls; the others run side by side on the workspace's session, which holds the per-session limits
 * and queues beyond its own exec limit, and settles each row.
 */
export class AgentWorkspaceServer {
  readonly db: Db;
  readonly api: KubeApi | null;
  readonly log: (line: string) => void;
  readonly #sessions = new Map<number, Session>();
  readonly #running = new Set<number>();
  readonly sessionOf: (id: number) => Session;

  constructor(db: Db, api: KubeApi | null, log: (line: string) => void, sessionOf?: (id: number) => Session) {
    this.db = db;
    this.api = api;
    this.log = log;
    this.sessionOf = sessionOf ?? ((id) => {
      let s = this.#sessions.get(id);
      if (!s) this.#sessions.set(id, s = api ? new WorkspaceSession(db, api, id) : { call: async () => refusal("the runner is not in the cluster, so it cannot reach the workspace"), whenReady: async () => {} });
      return s;
    });
  }

  /**
   * At start: rows an earlier runner left running. A build carries on from its saved progress (#build): its lines' start rows
   * are left to it, and its other rows (a status wait, a kill, a log tail, the file list, a read) are failed, since the build
   * makes them again. Any other shell command the session started is handed back to it (it re-attaches); any other row is failed,
   * since its outcome is unknown. A command that waited for an agent build slot asks again, keeping its place (resumeBuilds).
   */
  async recover(): Promise<void> {
    const left = await loadRunningAgentCalls(this.db);
    const builds = new Set(left.filter((r) => r.tool === BUILD_TOOL).map((r) => r.id));
    // The builds' stale rows are settled first, so a session the resumed builds load does not count them as running.
    for (const r of left) {
      if (r.parent_id === null || !builds.has(r.parent_id) || isLineStart(r)) continue;
      if (await this.#settle(r.id, "failed", { text: "failed: the runner restarted while this call ran; the build goes on with new calls", isError: true })) await this.db.notify(REPLY_CHANNEL, String(r.id));
    }
    for (const r of left) {
      if (r.parent_id !== null && builds.has(r.parent_id)) continue;
      if (r.tool === BUILD_TOOL || (r.n !== null && isToolName(r.tool))) this.#run(r, true);
      else if (await this.#settle(r.id, "failed", { text: "failed: the runner restarted while this call ran, so its outcome is unknown; check the workspace and call it again", isError: true })) await this.db.notify(REPLY_CHANNEL, String(r.id));
    }
    await Promise.all([...new Set((await loadAgentSlots(this.db)).map((r) => r.workspace_id))].map(async (id) => await this.sessionOf(id).resumeBuilds?.()
      .catch((e: unknown) => this.log(`agent workspaces: workspace ${id}: its waiting build commands were not resumed: ${(e as Error)?.message ?? e}`))));
  }

  /** Drops the sessions of workspaces that are no longer live; a call still running on one keeps its own reference. */
  async #prune(): Promise<void> {
    const held = [...this.#sessions.keys()];
    if (!held.length) return;
    const found = await loadWorkspaces(this.db, { ids: held });
    for (const id of held) {
      const w = found.get(id);
      if (!w || !(LIVE_STATES as string[]).includes(w.state)) {
        this.#sessions.delete(id);
        forgetBuildPods(id);
      }
    }
  }

  /** Claims and starts the queued calls; returns how many started. */
  async serve(): Promise<number> {
    const { db } = this;
    await this.#prune();
    const rows = await loadQueuedAgentCalls(db, OWNER_PREFIX);
    if (!rows.length) return 0;
    // Each workspace's newest setup: its other calls wait while it runs, and are refused when the patch did not apply, so
    // nothing builds or tests a tree that is not the caller's.
    const setups = new Map<number, WorkspaceView["patch"]>();
    for (const r of await loadCallsOfTool(db, [...new Set(rows.map((r) => r.workspace_id))], SETUP_TOOL)) setups.set(r.workspace_id, patchState(r));
    let started = 0;
    for (const r of rows) {
      if (this.#running.has(r.id)) continue;
      const patch = setups.get(r.workspace_id) ?? "none";
      if (r.tool !== SETUP_TOOL && patch === "queued") continue;
      if (r.tool !== SETUP_TOOL && r.tool !== DIFF_TOOL && patch.startsWith("failed")) {
        if (await this.#settle(r.id, "failed", refusal(`the workspace's patch did not apply (${patch.slice("failed: ".length, 200)}); close it and open a new one with a patch against its base`))) await db.notify(REPLY_CHANNEL, String(r.id));
        continue;
      }
      const claimed = await markCalls(db, [{ id: r.id, where: ["queued"], set: { state: "running", started_at: iso(), args: JSON.stringify(capJson(parseArgs(r.args) ?? {})) } }]);
      if (!claimed.has(r.id)) continue;
      this.#run(r);
      started++;
    }
    return started;
  }

  /** `resumed`: an earlier runner claimed the row and left it running (recover). */
  #run(r: Row, resumed = false): void {
    this.#running.add(r.id);
    const args = parseArgs(r.args);
    void (async () => {
      try {
        if (r.tool === SETUP_TOOL) {
          const patch = (args as { patch?: unknown } | null)?.patch;
          if (typeof patch !== "string") await this.#settle(r.id, "failed", refusal("the setup has no patch"));
          // The shell result says whether git applied it. A WorkspaceSession has settled the row already; the conditional settle keeps its result.
          else await this.#settle(r.id, "done", await this.sessionOf(r.workspace_id).call("shell", { command: "git apply --whitespace=nowarn -", stdin: patch, timeout_sec: 300 }, r.id));
        } else if (r.tool === BUILD_TOOL) {
          let input: BuildInput | null = null;
          try { input = parseBuild((args ?? {}) as Record<string, unknown>); } catch (e) { await this.#settle(r.id, "failed", refusal((e as Error).message)); }
          if (input) {
            const out = await this.#build(r, input, resumed);
            await this.#settle(r.id, out.isError ? "failed" : "done", out);
          }
        } else if (r.tool === DIFF_TOOL) {
          // A parked workspace is resumed first, as a tool call resumes it.
          await this.sessionOf(r.workspace_id).whenReady();
          const d = this.api ? await workspaceDiff(this.db, this.api, r.workspace_id) : { ok: false as const, reason: "the runner is not in the cluster, so it cannot reach the workspace" };
          await this.#settle(r.id, d.ok ? "done" : "failed", d.ok ? { text: d.diff } : { text: `failed: ${d.reason}`, isError: true });
        } else {
          await this.#settle(r.id, "done", await this.sessionOf(r.workspace_id).call(r.tool, args, r.id));
        }
      } catch (e) {
        await this.#settle(r.id, "failed", { text: `failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`, isError: true });
      }
      await this.db.notify(REPLY_CHANNEL, String(r.id));
    })().catch(() => { /* the database is closed: the process is ending */ }).finally(() => this.#running.delete(r.id));
  }

  /** Runs one session tool for build `r` on a row of its own, marked with the build's id; the session settles the row. */
  async #sub(r: Row, tool: string, args: Record<string, unknown>): Promise<{ id: number; out: WorkspaceToolResult }> {
    const at = iso();
    const [id] = await addWorkspaceCalls(this.db, [{
      workspace_id: r.workspace_id, n: null, run_id: null, tool, args: JSON.stringify(args), state: "running", result: null, created_at: at, started_at: at, deadline_at: null, finished_at: null,
      agent_login: r.agent_login ?? null, parent_id: r.id,
    }]);
    return { id: id!, out: await this.sessionOf(r.workspace_id).call(tool, args, id!) };
  }

  /**
   * Runs a build's lines one after another, each in the background with its output in a log file, polling its state, so a
   * line may run longer than one shell call and a lost exec stream does not stop it. Every line runs, also after one fails;
   * a line past its time limit is killed. Then it lists the files the globs match and reads the images among them.
   *
   * A build a restarted runner hands back (recover) carries on from the progress on its row: finished lines keep their
   * state, the running line is followed through its shell call (#line), and the lines after it, the log ends and the files
   * come as for any build.
   */
  async #build(r: Row, input: BuildInput, resumed = false): Promise<WorkspaceToolResult> {
    const saved = progressOf(r.progress ?? null);
    // The claim cut the row's args to 2,000 characters per string, so only the progress holds the whole command lines: without it a resume would run cut commands.
    if (resumed && !saved) return { text: "failed: the runner restarted before the build saved its progress, and the command lines stored with the call may be cut short, so it was not run; run the build again", isError: true };
    const p: BuildProgress = saved ?? {
      startedAt: iso(), phase: "lines",
      lines: input.steps.map((command, i) => ({ line: i + 1, command, state: "waiting", exitCode: null, seconds: null, call: null, log: `${BUILD_LOG_DIR}/${r.id}/line-${i + 1}.log` })),
    };
    const save = async (): Promise<void> => { await markCalls(this.db, [{ id: r.id, set: { progress: JSON.stringify(p) } }]); };
    await save();
    const tails = new Map<number, string>();
    const readTail = async (l: BuildLine): Promise<void> => {
      if (input.logLines <= 0 || l.call === null) return;
      const tail = await this.#sub(r, "shell", { command: `tail -n ${input.logLines} ${shellWord(l.log)}`, timeout_sec: 60 });
      if (!tail.out.isError) tails.set(l.line, outputOf(tail.out));
    };
    let gone: string | null = null;
    /** The lines this runner ran or followed to their end. */
    const ran = new Set<number>();
    for (const l of p.lines) {
      // A line that ended before a restart keeps its state; a running one is followed, also once the workspace ended (its call says how it ended).
      if (l.state !== "waiting" && l.state !== "running") continue;
      const resume = l.state === "running";
      // A line marked running whose start row was never made (the runner stopped between) is not started yet: it gets the liveness check too.
      const prior = resume && l.call === null ? await this.#startRow(r, l) : undefined;
      if (!resume || (l.call === null && !prior)) {
        const w = (await loadWorkspaces(this.db, { ids: [r.workspace_id] })).get(r.workspace_id);
        if (!w || !(LIVE_STATES as string[]).includes(w.state)) gone ??= `the workspace is ${w?.state ?? "gone"}`;
        if (gone) {
          l.state = "not run";
          continue;
        }
      }
      l.state = "running";
      await save();
      const end = await this.#line(r, l, input.stepMinutes * 60_000, save, resume, prior);
      l.state = end.state;
      l.exitCode = end.exitCode;
      l.wait = null;
      l.seconds = end.seconds ?? Math.max(0, Math.round((Date.now() - end.from) / 1000) - (l.waited?.seconds ?? 0));
      if (end.error) {
        l.error = end.error.slice(0, 2000);
        tails.set(l.line, end.error);
      } else await readTail(l);
      ran.add(l.line);
      await save();
    }
    // The log ends of lines that ended before a restart, which the earlier runner held only in its memory.
    for (const l of p.lines) {
      if (ran.has(l.line) || l.state === "not run") continue;
      if (l.error) tails.set(l.line, l.error);
      else await readTail(l);
    }
    const images: ToolImage[] = [];
    const files: string[] = [];
    if (input.files.length && !gone) {
      p.phase = "files";
      await save();
      // The globs are checked (letters, digits and . _ * ? / -; no braces, so nothing expands to a path of another tree), so they expand here as written.
      const list = await this.#sub(r, "shell", {
        command: `shopt -s globstar nullglob dotglob; for f in ${input.files.join(" ")}; do [ -f "$f" ] && stat -c '%s %n' -- "$f"; done | head -n 100`, timeout_sec: 60,
      });
      if (list.out.isError) files.push(`  (the files could not be listed: ${list.out.text.split("\n", 1)[0]})`);
      for (const row of list.out.isError ? [] : outputOf(list.out).split("\n").filter(Boolean)) {
        const [bytes, ...name] = row.split(" ");
        const path = name.join(" ");
        if (path.startsWith("/") ? !path.startsWith("/work/") : path.split("/").includes("..")) continue;
        if (IMAGE_FILE.test(path) && images.length < MAX_BUILD_IMAGES) {
          const read = await this.#sub(r, "read", { path });
          if (read.out.images?.length) {
            images.push(...read.out.images);
            files.push(`  ${path} (${bytes} bytes): image ${images.length} below`);
            continue;
          }
          files.push(`  ${path} (${bytes} bytes): ${read.out.text.split("\n", 1)[0]}`);
          continue;
        }
        files.push(`  ${path} (${bytes} bytes)`);
      }
      if (!files.length) files.push("  (no file matches)");
    }
    p.phase = "ended";
    await save();
    const logs = [...tails].sort(([a], [b]) => a - b).map(([n, t]) => `--- line ${n}, end of its log (all of it: ${p.lines[n - 1]!.log}) ---\n${t.trim() || "(no output)"}`);
    const text = [progressText(r.workspace_id, r.id, p), ...(gone ? [`The lines after the last that ran did not run: ${gone}.`] : []), ...(files.length ? ["Files:", ...files] : []), "", ...logs].join("\n");
    return { text: text.length > 100_000 ? `${text.slice(0, 100_000)}\n[cut: ${text.length - 100_000} more characters]` : text, ...(gone && p.lines[0]!.state === "not run" && { isError: true }), ...(images.length && { images }) };
  }

  /** The start row of build `r` for line `l` that an earlier runner made (found by its start command), or undefined. */
  async #startRow(r: Row, l: BuildLine): Promise<WorkspaceCallRow | undefined> {
    const command = lineStart(l).command;
    return (await loadToolCalls(this.db, r.workspace_id, { parentId: r.id, tool: "shell" })).findLast((x) => isLineStart(x) && (parseArgs(x.args) as { command?: unknown } | null)?.command === command);
  }

  /**
   * Runs one build line to its end or its time limit; `from` is when its start call returned (ms), or, for a command the pod
   * still had after a restart, when its start row was settled (the row's start when it was not), and is saved on the line as
   * `calledAt`. With `resume` (an earlier runner started the line before it restarted), a line with a recorded call is followed
   * through that call, from its saved `calledAt` (from when its row was settled for progress saved before that field); one
   * without hands its start row (`prior`) back to the session, which answers or re-attaches it, or starts the command on that
   * row when the pod never received it, and goes from that start.
   * While its command has not started (it waits for a slot of the agent build share or for cluster room), the line's progress
   * names the wait, looked at every WAIT_LOOK_SEC, and the time limit counts from the command's start: a wait in line never
   * times a line out. An ended line's seconds are the run time the pod reports for its command, where its status gives one.
   */
  async #line(r: Row, l: BuildLine, limitMs: number, save: () => Promise<void>, resume: boolean, prior?: WorkspaceCallRow): Promise<{ state: BuildLineState; exitCode: number | null; error?: string; from: number; seconds?: number }> {
    let from = Date.now();
    // The session settles a start row when its start call returns; a row not settled has only its start.
    const calledOf = (row: { started_at: string | null; finished_at: string | null } | undefined): number => {
      const at = Date.parse(row?.finished_at ?? row?.started_at ?? "");
      return Number.isFinite(at) ? at : Date.now();
    };
    let call = l.call;
    if (resume && call !== null) {
      // The start row's own start is before the start call's wait (resuming a parked workspace, the seed's fetch), so older progress goes from when the row was settled.
      const saved = l.calledAt ? Date.parse(l.calledAt) : NaN;
      from = Number.isFinite(saved) ? saved : calledOf((await loadToolCalls(this.db, r.workspace_id, { id: call }))[0]);
    } else {
      const args = lineStart(l);
      const start = prior ? { id: prior.id, out: await this.sessionOf(r.workspace_id).call("shell", args, prior.id) } : await this.#sub(r, "shell", args);
      if (start.out.isError) return { state: "failed", exitCode: null, error: start.out.text, from };
      // The line goes from after the session's start call (it may resume a parked workspace and wait for the seed's fetch), and,
      // for a row the session ran again because the pod never saw the command, from now; only a command the pod still had keeps its row's earlier time.
      from = Date.now();
      if (prior && prior.n !== null) {
        const after = (await loadToolCalls(this.db, r.workspace_id, { id: prior.id }))[0];
        if (after?.n != null && Number(after.n) === Number(prior.n)) from = calledOf(prior);
      }
      l.call = call = start.id;
      l.calledAt = new Date(from).toISOString();
      await save();
    }
    let until = Infinity;
    // A resumed line that was waiting keeps the wait an earlier runner saved.
    let waitFor: string | null = l.wait ? waitReason(l.wait) : null;
    for (;;) {
      const wait = until === Infinity ? WAIT_LOOK_SEC : Math.max(0, Math.min(300, Math.ceil((until - Date.now()) / 1000)));
      const st = await this.#sub(r, "shell_status", { id: call, wait_sec: wait });
      if (st.out.isError) return { state: "failed", exitCode: null, error: st.out.text, from };
      const head = st.out.text.split("\n", 1)[0]!;
      if (head.endsWith(NOT_STARTED)) {
        const why = head.slice(0, -NOT_STARTED.length);
        waitFor ??= waitReason(why);
        if (l.wait !== why) {
          l.wait = why;
          await save();
        }
        continue;
      }
      if (until === Infinity) {
        // The look that first finds the command started may have blocked for up to WAIT_LOOK_SEC while it ran: the limit counts
        // from the command's own start, which the status gives as the time it ran.
        const ran = ranSeconds(head);
        const startedAt = Date.now() - (ran !== undefined ? Math.round(ran * 1000) : 0);
        until = startedAt + limitMs;
        if (waitFor !== null) {
          l.waited = { seconds: Math.max(0, Math.round((startedAt - from) / 1000)), for: waitFor };
          l.wait = null;
          await save();
        }
      }
      // The header's own run time, not the time since `from`: a command that ended while the runner was down did not run through the outage.
      const exited = /^exited (\d+) after (\d+(?:\.\d+)?) s/.exec(head);
      if (exited) return { state: exited[1] === "0" ? "ok" : "failed", exitCode: Number(exited[1]), from, seconds: Math.round(Number(exited[2])) };
      if (head.startsWith("timed out")) return { state: "timed out", exitCode: null, from, seconds: roundSeconds(ranSeconds(head)) };
      if (head.startsWith("killed")) return { state: l.limitHit ? "timed out" : "killed", exitCode: null, from, seconds: roundSeconds(ranSeconds(head)) };
      if (Date.now() >= until) {
        // Saved before the kill, so a restart between the kill and the line's end still reports `timed out`.
        l.limitHit = true;
        await save();
        const kill = await this.#sub(r, "shell_kill", { id: call });
        return { state: "timed out", exitCode: null, from, seconds: kill.out.isError ? undefined : roundSeconds(ranSeconds(kill.out.text.split("\n", 1)[0]!)) };
      }
    }
  }

  async #settle(id: number, state: "done" | "failed", res: WorkspaceToolResult): Promise<boolean> {
    return (await markCalls(this.db, [{ id, where: ["queued", "running"], set: { state, result: JSON.stringify(res), finished_at: iso() } }])).has(id);
  }

  /** Calls running on the sessions now. */
  get running(): number {
    return this.#running.size;
  }
}

/** Serves agent workspace calls until `signal` aborts. Started by the runner next to the pod launcher; `guard` is the leader fence. */
export function startAgentWorkspaces(db: Db, signal: AbortSignal, log: (line: string) => void, guard?: () => Promise<void>): void {
  const cluster = inClusterApi();
  const api = cluster && guard ? guardedApi(cluster, guard) : cluster;
  const server = new AgentWorkspaceServer(db, api, log);
  let wake: (() => void) | null = null;
  const sub = db.listen(CALL_CHANNEL, () => wake?.());
  signal.addEventListener("abort", () => { sub?.off(); wake?.(); }, { once: true });
  void (async () => {
    try {
      await server.recover();
    } catch (e) {
      log(`agent workspaces: recover: ${(e as Error).stack ?? e}`);
    }
    while (!signal.aborted) {
      try {
        await section("agent-workspaces", () => server.serve());
      } catch (e) {
        log(`agent workspaces: ${(e as Error).stack ?? e}`);
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, POLL_MS);
        function done(): void { clearTimeout(t); wake = null; resolve(); }
        wake = done;
      });
    }
  })();
}
