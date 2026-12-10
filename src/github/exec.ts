// The one process runner behind every gh and git call (injectable as `Exec`); it reads as the current GitHub identity.
import { spawn } from "node:child_process";
import { readEnvFor } from "./read.ts";
import { markUnsent } from "./unsent.ts";
import { effect } from "../db/effects.ts";

/**
 * `sent: false`: the command failed before any request went out (the app lane could not get its token), so nothing reached GitHub.
 * `signal`: the signal that ended the process (the 300 s limit sends SIGTERM); `ms`: how long it ran.
 */
export type ExecResult = { code: number; stdout: string; stderr: string; sent?: false; signal?: string; ms?: number };

/** Why a command failed, for an error message: its last stderr line, and the exit code, signal and run time when stderr says nothing or a signal ended it. */
export function failReason(r: ExecResult): string {
  const last = r.stderr.trim().split("\n").filter((l) => l.trim()).pop() ?? "";
  const secs = r.ms === undefined ? "" : `, ${Math.round(r.ms / 1000)} s`;
  if (r.signal) return `${last ? `${last}; ` : ""}killed by ${r.signal}${secs}`;
  return last || `exit ${r.code} with no output${secs}`;
}
/** `replaceEnv`: `env` is the child's whole environment, not an addition to this process's (the app lane, which must not inherit the box account's tokens). */
/** `inherit`: run with this process's own environment and the box account's login, never the app's read token (the security-advisory writes, the pipeline account lookup). */
/** `timeoutMs`: when the process is ended with SIGTERM (default EXEC_TIMEOUT_MS). */
export type ExecOpts = { cwd?: string; env?: Record<string, string>; input?: string; replaceEnv?: boolean; inherit?: boolean; timeoutMs?: number };
/** How long a command may run before it is ended. Network git commands get NETWORK_GIT_TIMEOUT_MS (git.ts). */
export const EXEC_TIMEOUT_MS = 300_000;
/** Runs a command; resolves with its exit code, rejects only when it can't be started. */
export type Exec = (cmd: string, args: string[], opts?: ExecOpts) => Promise<ExecResult>;

export const exec: Exec = async (cmd, args, opts = {}) => {
  effect("process", `${cmd} ${args[0] ?? ""}`);
  // A command that brings its own whole environment (a write lane) or asks to inherit keeps it. Any other gh command and
  // the network reads of git (fetch, ls-remote, clone, pull) read as the current identity: the app's installation token
  // under `app`, the inherited login under `box`. Local git commands and pushes get no token.
  const read = opts.replaceEnv || opts.inherit ? undefined : await readEnvFor(cmd, args).catch((e) => { throw markUnsent(e); });
  const env = opts.replaceEnv ? opts.env : { ...(read ?? process.env), ...opts.env };
  return spawned(cmd, args, opts, env);
};

const spawned = (cmd: string, args: string[], opts: ExecOpts, env: NodeJS.ProcessEnv | undefined): Promise<ExecResult> => new Promise((resolve, reject) => {
  const started = Date.now();
  const p = spawn(cmd, args, { cwd: opts.cwd, env, stdio: ["pipe", "pipe", "pipe"], timeout: opts.timeoutMs ?? EXEC_TIMEOUT_MS });
  let stdout = "", stderr = "";
  p.stdout.on("data", (d) => (stdout += d));
  p.stderr.on("data", (d) => (stderr += d));
  p.on("error", (e) => reject(p.pid === undefined ? markUnsent(e) : e));
  p.on("close", (code, signal) => resolve({ code: code ?? 1, stdout, stderr, ms: Date.now() - started, ...(signal ? { signal } : {}) }));
  p.stdin.on("error", () => {});
  p.stdin.end(opts.input ?? "");
});
