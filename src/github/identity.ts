// Who a GitHub write is made as. A grant carries `as`, decided where the guard makes it:
//  - a merge or a close that carries out a person's answer is made as that person, `user:<login>` (their own name, with
//    their own token from the vault); `actsAsPerson` is the one place that rule lives;
//  - everything else gives `app`: comments (the one before a close included), labels, assignments, new issues, review
//    requests, transfers, fix-up pushes, CI approvals, edits, and every rule, review and automatic write.
// The instance-wide setting `github_identity` decides whether that is used at all: under `box` (the default) the box
// account makes every write, and `as` only appears in the audit row as a record of what it would be.
import { apart } from "../apart.ts";
import { outsideJob } from "../runner/job-scope.ts";
import * as access from "../data/access/index.ts";
import * as control from "../data/control/index.ts";
import type { Grant, Guarded, GuardedFiling } from "./guard.ts";
import { knownOwner, ownerOf } from "../owners.ts";
import { knownSlugs, rememberSlug } from "./slugs.ts";
import { AppError, call, GITHUB_API } from "./app.ts";
import { AppNotInstalledError, installationToken, readAppSecrets, RepoNotInInstallationError } from "./install-token.ts";
import type { Db } from "../db/index.ts";

export type Identity = "app" | `user:${string}`;
export type GithubIdentity = "box" | "app";
export const GITHUB_IDENTITIES: readonly GithubIdentity[] = ["box", "app"];

/** The setting that holds the GitHub identity. */
export const GITHUB_IDENTITY_KEY = "github_identity";
const KEY = GITHUB_IDENTITY_KEY;

/** The one instance-wide switch: whose account GitHub writes and dashboard sign-in use. Read at every use, never cached. */
export async function githubIdentity(db: Db): Promise<GithubIdentity> {
  return identityOf(await control.setting(db, KEY));
}

/** The GitHub identity of the stored GITHUB_IDENTITY_KEY value. */
export const identityOf = (value: string | null | undefined): GithubIdentity => (value === "app" ? "app" : "box");

/**
 * Why `actor` may not act on `repo` in the maintainer workflow (start, answer, approve a merge, stop), or null: an AutoCraft login with
 * the operator or maintainer role, live write access, and the app identity, so merges and closes run as the person.
 */
export const actRefusal = async (db: Db, actor: { login: string | null; canWrite(repo: string): Promise<boolean> }, repo: string): Promise<access.ActRefusal | null> =>
  await access.canAct(db, actor, repo, { identity: await githubIdentity(db) });

/** Returns false when nothing changed. A change ends every dashboard session, so everyone signs in again under the new mode. */
export async function setGithubIdentity(db: Db, by: string, value: unknown): Promise<boolean> {
  if (value !== "box" && value !== "app") throw new Error("the GitHub identity must be box or app");
  const was = await githubIdentity(db);
  if (was === value) return false;
  await db.write(async () => {
    if (value === "box") await control.deleteSetting(db, KEY);
    else await control.writeSetting(db, KEY, value);
    await control.addAudit(db, [{ login: by, action: "github-identity", target: value, details: { identity: value, was } }]);
    // Sessions' own tokens belong to whichever identity created them; the grant revocation below covers app sessions.
    await access.endAllSessions(db);
    // The stored user tokens belong to the mode being left: queue their revocation at GitHub (the vault's sweep).
    await access.dropAllUserTokens(db);
  });
  access.noteIdentity(value === "app");
  return true;
}

/**
 * What a write is, for the one question of whose name it goes under. Merges and closes are the ones a person's answer carries out;
 * `own-review` is a review that ran on its author's own restricted Task Runner (src/remote/restricted.ts), posted as that author.
 */
export type WriteKind = "merge" | "close" | "own-review" | "other";

/**
 * Only a merge or a close that carries out a person's answer, and a review run on its author's own Task Runner, is made as that
 * person; every other write is the app's.
 */
export const actsAsPerson = (kind: WriteKind): boolean => kind === "merge" || kind === "close" || kind === "own-review";

/** The identity a write of `kind` under grant `g` is made as. */
export const identityFor = (g: Guarded | Grant | GuardedFiling, kind: WriteKind = "other"): Identity => (actsAsPerson(kind) ? g.as : "app");

/** What an audit row records: `legacy` while writes use the box account, else the identity the write is made as. */
export async function auditIdentity(db: Db, g: Guarded | Grant | GuardedFiling, kind: WriteKind = "other"): Promise<"legacy" | Identity> {
  return await githubIdentity(db) === "box" ? "legacy" : identityFor(g, kind);
}

/** Whether the app can act on `owner/repo`: covered, not covered (with the reason), or not confirmable now (GitHub 5xx, rate limit, network). */
export type Coverage = { kind: "covered" } | { kind: "uncovered"; why: string } | { kind: "unconfirmed"; why: string };

export async function appCoverage(owner: string, repo: string, mint: (owner: string, repo: string) => Promise<string> = installationToken): Promise<Coverage> {
  try {
    await mint(owner, repo);
    return { kind: "covered" };
  } catch (e) {
    if (e instanceof AppNotInstalledError) return { kind: "uncovered", why: `The GitHub App is not installed on ${owner}.` };
    if (e instanceof RepoNotInInstallationError) return { kind: "uncovered", why: `${owner}/${repo} is not in the GitHub App's installation.` };
    if (e instanceof AppError && e.message === "no GitHub App is registered") return { kind: "uncovered", why: "No GitHub App is registered." };
    const transient = !(e instanceof AppError) || e.status === 0 || e.status >= 500 || e.rateLimited;
    const why = `GitHub could not confirm the installation: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 160)}`;
    return transient ? { kind: "unconfirmed", why } : { kind: "uncovered", why };
  }
}

/** Tracked repos by coverage; `unconfirmed` are those GitHub could not answer for. */
export async function trackedCoverage(db: Db, mint?: (owner: string, repo: string) => Promise<string>): Promise<{ uncovered: string[]; unconfirmed: string[] }> {
  const names = [...(await control.loadTrackedRepos(db)).keys()];
  const uncovered: string[] = [], unconfirmed: string[] = [];
  for (const n of names) {
    // A repo without a known owner cannot be covered by any installation.
    const owner = knownOwner(n);
    if (owner === null) { uncovered.push(n); continue; }
    const c = await appCoverage(owner, n, mint);
    if (c.kind === "uncovered") uncovered.push(n);
    else if (c.kind === "unconfirmed") unconfirmed.push(n);
  }
  return { uncovered, unconfirmed };
}

let coverageMemo: { at: number; running: boolean; uncovered: string[]; unconfirmed: string[] } | null = null;
/** What the health check shows: the last coverage reading of the tracked repos, refreshed in the background at most every 2 minutes (the minter caches installations). With `refresh` false it still answers from the memo at once, and starts a background refresh only when the memo is missing or older than 10 minutes. */
export function coverageSnapshot(db: Db, refresh = true): { uncovered: string[]; unconfirmed: string[] } {
  const maxAge = refresh ? 120_000 : 600_000;  // the probe answers from the memo at once, and only starts a refresh when it is missing or old
  if (!coverageMemo || (!coverageMemo.running && Date.now() - coverageMemo.at > maxAge)) {
    const prev = coverageMemo;
    coverageMemo = { at: Date.now(), running: true, uncovered: prev?.uncovered ?? [], unconfirmed: prev?.unconfirmed ?? [] };
    // Shared by every job of the process: as no job's, so the end of the job that started it neither refuses nor stops it.
    void outsideJob(() => apart(() => trackedCoverage(db))).then((r) => { coverageMemo = { at: Date.now(), running: false, ...r }; }, () => { coverageMemo = { at: Date.now(), running: false, uncovered: [], unconfirmed: prev?.unconfirmed ?? [] }; });
  }
  return { uncovered: coverageMemo.uncovered, unconfirmed: coverageMemo.unconfirmed };
}

/**
 * Thrown when the instance cannot switch to the app. `repos` are the tracked repos the app does not cover (empty when no app is
 * registered); `transient` means GitHub could not confirm coverage (try again), and then `repos` lists the unconfirmed ones.
 */
export class IdentityRefused extends Error {
  repos: string[];
  transient: boolean;
  constructor(message: string, repos: string[], transient = false) { super(message); this.repos = repos; this.transient = transient; }
}

/** Sets the identity. Switching to `app` needs a registered app and an installation covering every tracked repo. Returns false when nothing changed. */
export async function setGithubIdentityChecked(
  db: Db, by: string, value: unknown, deps: { registered: () => boolean; mint?: (owner: string, repo: string) => Promise<string> },
): Promise<boolean> {
  if (value === "app" && await githubIdentity(db) !== "app") {
    if (!deps.registered()) throw new IdentityRefused("No GitHub App is registered.", []);
    const { uncovered, unconfirmed } = await trackedCoverage(db, deps.mint);
    if (uncovered.length) throw new IdentityRefused(`The GitHub App does not cover ${uncovered.length === 1 ? "this repo" : "these repos"}: ${uncovered.join(", ")}.`, uncovered);
    if (unconfirmed.length) throw new IdentityRefused(`GitHub could not confirm the installation for ${unconfirmed.join(", ")}. Try again.`, unconfirmed, true);
    // The app may have been removed while GitHub was asked: check again, with no await before the write.
    if (!deps.registered()) throw new IdentityRefused("No GitHub App is registered.", []);
  }
  return await setGithubIdentity(db, by, value);
}

/** Who a commit is made as, and the login its comments carry. */
export type CommitIdentity = { name: string; email: string; login: string };

const botIds = new Map<string, Promise<number>>();

/** The numeric id of the bot user `<slug>[bot]`, read with `token` (the anonymous rate limit is too small to share); cached per process (a failure is not cached). */
export function botUserId(slug: string, token: () => Promise<string>, base: string = GITHUB_API): Promise<number> {
  const k = `${base}|${slug}`;
  let p = botIds.get(k);
  if (!p) {
    p = (async () => {
      const j = (await call(base, `/users/${encodeURIComponent(`${slug}[bot]`)}`, await token())) as { id?: unknown };
      if (typeof j.id !== "number") throw new AppError(`GitHub gave no user id for ${slug}[bot]`);
      return j.id;
    })();
    p.catch(() => botIds.delete(k));
    botIds.set(k, p);
  }
  return p;
}

/**
 * The author and committer of commits AutoCraft creates in `repo`. On a repo on the app's identity that is the app's bot
 * user (`<slug>[bot]`), which is also the login its comments carry; otherwise the box account `box` reads.
 */
export async function commitIdentity(
  db: Db, repo: string, box: () => Promise<{ login: string; email: string }>,
  deps: { slug?: () => string | null; botId?: (slug: string) => Promise<number> } = {},
): Promise<CommitIdentity> {
  if (await githubIdentity(db) === "app") {
    const slug = (deps.slug ?? (() => readAppSecrets()?.slug ?? null))();
    if (slug) {
      const id = await (deps.botId ?? ((s: string) => botUserId(s, () => installationToken(ownerOf(repo), repo))))(slug);
      const login = `${slug}[bot]`;
      return { name: login, login, email: `${id}+${login}@users.noreply.github.com` };
    }
  }
  const w = await box();
  return { name: w.login, login: w.login, email: w.email };
}

/** Slug of the registered GitHub App, read from the secrets file at most once a minute; null when none is registered or the file is unreadable. */
let slugMemo: { at: number; slug: string | null } | null = null;
export function appSlug(): string | null {
  if (slugMemo && Date.now() - slugMemo.at < 60_000) return slugMemo.slug;
  let slug: string | null = null;
  try { slug = readAppSecrets()?.slug ?? null; } catch { slug = null; }
  slugMemo = { at: Date.now(), slug };
  return slug;
}

/**
 * Logins whose items and comments are ours: the box account (when recorded) and the bot of every app slug ever seen (a bare slug in the
 * mirror, `<slug>[bot]` in REST), on every repo whatever the identity setting, so items from before a switch stay ours.
 * Lower case: compare GitHub's spelling with isOwnLogin. `slug` is an extra slug injectable for tests; the registered app's is recorded
 * and included by default.
 */
export async function ownLogins(db: Db, _repo: string, slug: string | null = null): Promise<Set<string>> {
  const out = await access.loadOwnLogins(db);
  if (slug) out.add(slug.toLowerCase()).add(`${slug.toLowerCase()}[bot]`);
  return out;
}

/** Whether `login`, as GitHub or the mirror spells it, is one of `own` (ownLogins: lower case, every form of the app's logins). */
export const isOwnLogin = (own: ReadonlySet<string>, login: string | null | undefined): boolean => !!login && own.has(login.toLowerCase());

/** A login as ownLogins compares it: lowercased, without an `app/` prefix or a `[bot]` suffix. */
export const plainLogin = (login: string): string => login.toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "");

/** Whether a login is ours on the repo (ownLogins), in any form GitHub or the mirror writes it. */
export async function ownLoginTest(db: Db, repo: string): Promise<(login: string | null) => boolean> {
  const own = new Set([...await ownLogins(db, repo)].map(plainLogin));
  return (login) => login !== null && own.has(plainLogin(login));
}

/** Every login that is ours on any repo (for views that span repos). */
export async function allOwnLogins(db: Db, slug: string | null = null): Promise<Set<string>> {
  return await ownLogins(db, "", slug);
}

export { knownSlugs, rememberSlug };
