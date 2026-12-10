// Owner (GitHub org or user) of each repo. Repo names are unique across owners, so items keep the bare name as key; the
// owner is a property of the `repos` row, and every row names one. A repo without a row has no owner: nothing reads it
// from GitHub or writes to it until it has one (UnknownOwnerError).
//
// The home owner is the instance's own org (settings `home_owner`, else the AUTOCRAFT_HOME_OWNER environment variable).
// It is used only where a home org is meant: the sync lists its repos, and a bare ref (`craft-libs#12`) a person or model
// wrote names a repo of it. It is never a repo's owner by default.
import { envVar } from "./env.ts";
import type { ItemKey } from "./item/contract.ts";
import type { PrRef } from "./task/kinds/repin-manifest.ts";
import { outsideJob } from "./runner/job-scope.ts";
import { markUnsent } from "./github/unsent.ts";

export type OwnerRow = { name: string; owner: string | null };
/** What the owner cache loads: the `repos` rows and the stored home owner (settings `home_owner`; null without a row). */
export type OwnerTable = { rows: OwnerRow[]; home: string | null };

export const HOME_OWNER_KEY = "home_owner";
export const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** A read or write of a repo whose owner is not known: nothing was asked of GitHub. */
export class UnknownOwnerError extends Error {
  readonly repo: string;
  constructor(repo: string) {
    super(`owner unknown: ${repo} has no owner in the repos table; track it as owner/name`);
    this.name = "UnknownOwnerError";
    this.repo = repo;
    markUnsent(this);
  }
}

/** A home owner is needed and none is set. `then` says what else would do. */
export class NoHomeOwnerError extends Error {
  constructor(then: string) {
    super(`no home owner is set (repos home-owner <owner>, or AUTOCRAFT_HOME_OWNER); ${then}`);
    this.name = "NoHomeOwnerError";
    markUnsent(this);
  }
}

const REFRESH_MS = 30_000;
/** A repo missing from the cache asks an async reader again in the background, at most this often. */
const MISS_RELOAD_MS = 1000;
let cache = new Map<string, string>();
let storedHome: string | null = null;
let source: (() => OwnerTable) | null = null;
// The async reader of a process on a database it reads asynchronously (Postgres): another process may track a repo.
let asyncSource: (() => Promise<OwnerTable>) | null = null;
let reloading = false;
// The awaited read of ensureOwner() on a miss, shared while it runs.
let missRead: Promise<void> | null = null;
let loadedAt = 0;
let missedAt = 0;
// Counts loads. An async reload stores its rows only when no load started after it, so a reload whose read finished
// late never puts back an older owner list.
let loads = 0;

/** Reads the owners with `read`; the most recently loaded reader also refreshes the cache later. */
export function loadOwners(read: () => OwnerTable): void {
  source = read;
  asyncSource = null;
  loads++;
  setOwners(read());
}

/** loadOwners() with an async `read`, after a write to `repos` (reloadRepoOwners in repos.ts). The cache refreshes later from the reader loaded last. */
export async function reloadOwners(read: () => Promise<OwnerTable>): Promise<void> {
  const mine = ++loads;
  const t = await read();
  if (mine === loads) setOwners(t);
}

function setOwners(t: OwnerTable): void {
  const next = new Map<string, string>();
  for (const r of t.rows) if (r.owner) next.set(r.name, r.owner);
  cache = next;
  storedHome = t.home && OWNER.test(t.home) ? t.home : null;
  loadedAt = Date.now();
}

/** Reads the owners with the async `read` now, and again in the background once the cache is older than REFRESH_MS. */
export async function watchOwners(read: () => Promise<OwnerTable>): Promise<void> {
  asyncSource = read;
  source = null;
  await reloadOwners(read);
}

/** Reloads when the cache is old, or on a `miss`: at once from a sync reader, in the background (at most once per MISS_RELOAD_MS) from an async one. */
function refresh(miss = false): void {
  const now = Date.now();
  if (!(now - loadedAt > REFRESH_MS || (miss && (source || now - missedAt > MISS_RELOAD_MS)))) return;
  if (miss) missedAt = now;
  if (source) {
    try { loadOwners(source); } catch { source = null; }
  } else if (asyncSource && !reloading) {
    // A failed read waits REFRESH_MS before the next try; the cache keeps its rows meanwhile.
    reloading = true;
    loadedAt = now;
    // Every caller of the process shares the reload: as no job's (src/runner/job-scope.ts), so a job's end does not refuse it.
    const read = asyncSource;
    void outsideJob(() => reloadOwners(read)).catch(() => undefined).finally(() => { reloading = false; });
  }
}

/** The owner the `repos` row of `repo` names, or null when there is none. */
export function knownOwner(repo: string): string | null {
  refresh();
  const o = cache.get(repo);
  if (o !== undefined) return o;
  refresh(true);
  return cache.get(repo) ?? null;
}

/**
 * knownOwner() for an async caller: on a miss, a process on an async reader (Postgres) reads the owners again and waits for it,
 * so a repo another process tracked a moment ago is found. Concurrent misses share one read.
 */
export async function ensureOwner(repo: string): Promise<string | null> {
  const o = knownOwner(repo);
  if (o !== null || !asyncSource) return o;
  const read = asyncSource;
  missRead ??= outsideJob(() => reloadOwners(read)).finally(() => { missRead = null; });
  // A failed read answers from the cache as it is; the background refresh tries again.
  await missRead.catch(() => undefined);
  return cache.get(repo) ?? null;
}

/** The owner of `repo`. Throws UnknownOwnerError when it has none: a caller never reads or writes under a guessed owner. */
export function ownerOf(repo: string): string {
  const o = knownOwner(repo);
  if (o === null) throw new UnknownOwnerError(repo);
  return o;
}

/** Whether `repo` is known and `owner` (any case) owns it. */
export const ownedBy = (repo: string, owner: string): boolean => knownOwner(repo)?.toLowerCase() === owner.toLowerCase();

/** The tracked repository a command's pull request names (case-insensitive name; the owner, when written, must match). */
export function trackedDep(tracked: readonly string[], ref: PrRef): ItemKey | null {
  const name = tracked.find((n) => n.toLowerCase() === ref.name.toLowerCase());
  if (!name || (ref.owner !== null && !ownedBy(name, ref.owner))) return null;
  return { repo: name, number: ref.number };
}

/** The instance's home owner, or null when none is set. */
export function homeOwner(): string | null {
  refresh();
  if (storedHome) return storedHome;
  const env = envVar("HOME_OWNER")?.trim();
  return env && OWNER.test(env) ? env : null;
}

/** The owners ownerOf answers with and the home owner, as one string: changes when the cache does. */
export function ownersStamp(): string {
  refresh();
  return JSON.stringify([homeOwner(), ...[...cache].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))]);
}

/** `owner/name` of a known repo name; throws UnknownOwnerError for a repo without an owner. */
export const slugOf = (repo: string): string => `${ownerOf(repo)}/${repo}`;

/** Every known repo's owner, by repo name: what a process with no database gets with its task (slugIn). */
export function knownOwners(): Record<string, string> {
  refresh();
  return Object.fromEntries(cache);
}

/**
 * slugOf() for a process with no database (a build pod, a worker): from the owners the server sent with its task. Throws
 * UnknownOwnerError for a repo it names no valid owner of, so nothing is read under a guessed owner.
 */
export function slugIn(owners: Record<string, string> | undefined): (repo: string) => string {
  return (repo) => {
    const o = owners && Object.hasOwn(owners, repo) ? owners[repo]! : null;
    if (o === null || !OWNER.test(o)) throw new UnknownOwnerError(repo);
    return `${o}/${repo}`;
  };
}

/** Splits `owner/name`, or a bare name of the home owner's (owner null when no home owner is set). */
export function splitSlug(s: string): { owner: string | null; name: string } {
  const i = s.indexOf("/");
  return i < 0 ? { owner: homeOwner(), name: s } : { owner: s.slice(0, i), name: s.slice(i + 1) };
}

/** Test hook: forgets the cached owners, the home owner and the database. */
export function resetOwners(): void {
  cache = new Map();
  storedHome = null;
  source = null;
  asyncSource = null;
  reloading = false;
  missRead = null;
  loadedAt = 0;
  missedAt = 0;
}
