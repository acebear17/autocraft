// The workspace of an Opus call: a read-only checkout of the default branch of
// every public tracked repository (except those the `workspace_exclude` setting
// lists), mounted at /repos/<name>. One checkout exists per repository and
// head. The head is looked up when a call needs it (at most every few minutes
// per repository); a checkout of a new head is built then, and a call waits
// for it only briefly: it mounts the previous checkout when the new one is
// not ready.
import { outsideJob } from "../runner/job-scope.ts";
import { rename, rm, stat } from "node:fs/promises";
import { loadTrackedRepos, readConfig, saveSettings } from "../data/control/index.ts";
import { loadRepos } from "../data/mirror/index.ts";
import { SHARED_NAME } from "./command.ts";
import { checkoutHeld, exists, touchCheckout } from "./checkout.ts";
import { checkoutForCommit } from "./index.ts";
import { envVar } from "../env.ts";
import { limiter } from "../async-seq.ts";
import type { Db } from "../db/index.ts";
import { openDb } from "../db/open.ts";

export const EXCLUDE_KEY = "workspace_exclude";
export const EXCLUDE_MAX = 100;

const clean = (names: unknown[]): string[] => [...new Set(names.map((n) => String(n).trim()))].sort();

/** Repositories left out of the workspace (sorted); none until the setting is saved. */
export async function workspaceExcluded(db: Db): Promise<string[]> {
  const v = (await readConfig(db, [EXCLUDE_KEY])).workspaceExclude;
  return v.every((x) => SHARED_NAME.test(x)) ? clean(v) : [];
}

export async function setWorkspaceExcluded(db: Db, names: unknown, by: string): Promise<string[]> {
  if (!Array.isArray(names) || names.length > EXCLUDE_MAX || !names.every((x) => typeof x === "string" && SHARED_NAME.test(x.trim()))) {
    throw new Error(`the excluded repositories must be a list of at most ${EXCLUDE_MAX} repository names (letters, digits, . _ -)`);
  }
  const list = clean(names);
  const was = await workspaceExcluded(db);
  if (JSON.stringify(list) !== JSON.stringify(was)) await saveSettings(db, [{ key: EXCLUDE_KEY, value: JSON.stringify(list) }], by, { action: "workspace-exclude", target: "sandbox", details: { repos: list, was } });
  return list;
}

export type WorkspaceDeps = {
  /** Head commit of a repository's default branch, or null. */
  headOf(repo: string, branch: string): Promise<string | null>;
  /** A read-only checkout of the commit, or null (logged by the implementation). */
  checkout(repo: string, branch: string, sha: string): Promise<string | null>;
  now(): number;
  /** How long a call waits for a repository's new checkout before it uses the previous one. */
  boundMs: number;
  /** How long a looked-up head counts as current. */
  headTtlMs: number;
  /** How long a superseded checkout stays on disk, for calls that already mounted it. */
  keepMs: number;
};

export function defaultWorkspaceDeps(): WorkspaceDeps {
  return {
    async headOf(repo, branch) {
      const { mainHeadOf } = await import("../github/fork.ts");
      return mainHeadOf(repo, branch);
    },
    checkout: (repo, branch, sha) => checkoutForCommit(repo, branch, sha, console.log),
    now: Date.now, boundMs: 20_000, headTtlMs: 5 * 60_000, keepMs: 3 * 3600_000,
  };
}

type State = { sha?: string; dir?: string; checkedAt?: number; job?: Promise<void> };

const mtimeOf = (dir: string): Promise<number> => stat(dir).then((s) => s.mtimeMs, () => 0);

/** What is known per repository: the newest ready checkout and its head. */
export class WorkspaceCache {
  private repos = new Map<string, State>();
  private superseded: { dir: string; at: number; mtime: number }[] = [];
  private sweeping = false;
  /** Head lookups, fetches and builds of two repositories at a time, so a first call does not start one per repository. */
  private readonly lane = limiter(2);

  private async refresh(repo: string, branch: string, s: State, d: WorkspaceDeps, log: (l: string) => void): Promise<void> {
    try {
      const head = await d.headOf(repo, branch);
      if (!head) return;
      if (head === s.sha && s.dir && await exists(s.dir)) { await touchCheckout(s.dir); s.checkedAt = d.now(); return; }
      const dir = await d.checkout(repo, branch, head);
      if (!dir) return;
      if (s.dir && s.dir !== dir) this.superseded.push({ dir: s.dir, at: d.now(), mtime: await mtimeOf(s.dir) });
      Object.assign(s, { sha: head, dir, checkedAt: d.now() });
    } catch (e) {
      log(`  workspace ${repo}: ${String((e as Error).message).slice(0, 150)}`);
    } finally {
      s.job = undefined;
    }
    // Not waited for: removing a checkout from a network volume takes long.
    void this.sweep(d).catch((e: Error) => log(`  workspace sweep: ${String(e.message).slice(0, 150)}`));
  }

  private async sweep(d: WorkspaceDeps): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      // A copy: a refresh may add to the list while this one waits for the volume.
      for (const x of [...this.superseded]) {
        if (d.now() - x.at < d.keepMs) continue;
        // Another stage that asked for the same commit after the swap touched it (checkoutForCommit), and a running call holds it: both keep it for another period.
        const m = await mtimeOf(x.dir);
        if (checkoutHeld(x.dir) || m > x.mtime) { x.at = d.now(); x.mtime = m; continue; }
        // Renamed first, so no one takes a half-removed directory for a finished checkout; pruning removes a leftover `.tmp-` one.
        const gone = `${x.dir}.tmp-swept-${process.pid}`;
        if (await rename(x.dir, gone).then(() => true, () => false)) await rm(gone, { recursive: true, force: true });
        this.superseded.splice(this.superseded.indexOf(x), 1);
      }
    } finally {
      this.sweeping = false;
    }
  }

  /** The checkout to mount for `repo`: current when it is ready within the bound, else the previous one, else null. */
  async dirOf(repo: string, branch: string, d: WorkspaceDeps, log: (l: string) => void): Promise<string | null> {
    const s = this.repos.get(repo) ?? {};
    this.repos.set(repo, s);
    const had = s.dir;
    if (had && s.checkedAt !== undefined && d.now() - s.checkedAt < d.headTtlMs && await exists(had)) { await touchCheckout(had); return had; }
    // Shared by every caller of the process: as no job's (src/runner/job-scope.ts), so a job's end neither refuses nor stops it.
    const job = (s.job ??= outsideJob(() => this.lane(() => this.refresh(repo, branch, s, d, log))));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([job, new Promise<void>((r) => { timer = setTimeout(r, d.boundMs); })]);
    clearTimeout(timer);
    const dir = s.dir;
    return dir && await exists(dir) ? dir : null;
  }
}

const cache = new WorkspaceCache();

/** Checkouts of every public tracked repository's default branch (sorted by name) that could be had; the others are left out. */
export async function workspaceCheckouts(db: Db, log: (line: string) => void = console.log, deps: WorkspaceDeps = defaultWorkspaceDeps(), c: WorkspaceCache = cache): Promise<{ name: string; dir: string }[]> {
  const skip = new Set(await workspaceExcluded(db));
  // Opus replies reach everyone who may view the dashboard, so only public repositories are mounted.
  const tracked = [...(await loadTrackedRepos(db)).keys()];
  const repos = await loadRepos(db, { names: tracked, all: true });
  const names = tracked.filter((n) => repos.get(n)?.visibility === "public" && !skip.has(n) && SHARED_NAME.test(n));
  const dirs = await Promise.all(names.map(async (n) => c.dirOf(n, repos.get(n)?.default_branch ?? "main", deps, log).catch(() => null)));
  const out: { name: string; dir: string }[] = [];
  names.forEach((name, i) => { if (dirs[i]) out.push({ name, dir: dirs[i]! }); else log(`  workspace ${name}: no checkout yet; left out`); });
  return out;
}

/** The workspace for a call, or none when AUTOCRAFT_WORKSPACE=off. */
export async function defaultWorkspace(db: Db): Promise<{ name: string; dir: string }[]> {
  if (envVar("WORKSPACE") === "off") return [];
  try { return await workspaceCheckouts(db); } catch { return []; }
}

export const commands = {
  "workspace-exclude": {
    summary: "workspace-exclude [NAME...|none]: show or set the tracked repositories left out of the read-only workspace of Opus calls (default none)",
    async run(args: string[]): Promise<void> {
      const db = await openDb();
      if (args.length) await setWorkspaceExcluded(db, args[0] === "none" && args.length === 1 ? [] : args, "cli");
      console.log(`left out of the workspace: ${(await workspaceExcluded(db)).join(" ") || "none"}`);
    },
  },
};
