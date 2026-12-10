// Each user's own repo picks for their user-local helpers (runners user settings, `repos`). Empty means every repo. The
// per-repo Pipeline switch stays the operators' control: a picked repo whose pipeline is off has no calls.
import { runnerChanged } from "./core-events.ts";
import { trackedNames } from "../repos.ts";
import type { Db } from "../db/index.ts";
import { loadUserSettings, saveUserSettings } from "../data/runners/index.ts";

export const REPOS_KEY = "repos";
/** The most repos one user may pick. */
export const MAX_PICKS = 500;

/** The user's picked repos, sorted; empty when they never picked any (every repo). */
export async function userRepos(db: Db, login: string): Promise<string[]> {
  return (await loadUserSettings(db, [login])).get(login.toLowerCase())!.repos;
}

/** The picks of a stored `repos` value (undefined: no row). */
export function reposOf(value: string | undefined): string[] {
  if (value === undefined) return [];
  try {
    const v = JSON.parse(value) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").sort() : [];
  } catch {
    return [];
  }
}

/** Repo picks from a request body, checked against the tracked repos; throws with the reason for a bad list. */
export async function parseRepos(db: Db, raw: unknown): Promise<string[]> {
  if (!Array.isArray(raw) || raw.length > MAX_PICKS || !raw.every((x) => typeof x === "string")) throw new Error(`repos must be a list of at most ${MAX_PICKS} repo names`);
  const tracked = new Set(await trackedNames(db));
  const unknown = raw.filter((x) => !tracked.has(x));
  if (unknown.length) throw new Error(`not tracked: ${unknown.slice(0, 5).join(", ")}`);
  return [...new Set(raw as string[])].sort();
}

/** Stores the user's picks; a change is audited. */
export async function setUserRepos(db: Db, login: string, repos: string[]): Promise<string[]> {
  const saved = await saveUserSettings(db, login, { repos }, login);
  await runnerChanged(db, login);
  return saved.repos;
}

/**
 * The repos a Task Runner may take calls from: its user's picks, null when they picked none (every repo). A call that names no
 * repo is not limited by this (the claim checks only the repos a call names).
 */
export function claimReposOf(picks: readonly string[]): Set<string> | null {
  return picks.length ? new Set(picks) : null;
}
