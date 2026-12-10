// Tracked repos: the admin-chosen subset of the org that sync, the pipeline and
// the dashboard work on. `repos` holds every org repo; `tracked_repos` selects.
import { execFile } from "node:child_process";
import { HOME_OWNER_KEY, homeOwner, NoHomeOwnerError, OWNER, reloadOwners, splitSlug, watchOwners, type OwnerTable } from "./owners.ts";
import { appCoverage, githubIdentity, setGithubIdentityChecked } from "./github/identity.ts";
import { listRepoOwner, ownerAllowed } from "./github/allowed-owners.ts";
import { readAppSecrets } from "./github/install-token.ts";
import { AppReadError, readEnv } from "./github/read.ts";
import type { Db } from "./db/index.ts";
import { openDb } from "./db/open.ts";
import { addAudit, addTrackedRepo, deleteSetting, loadRepoSwitches, loadTrackedRepos, RepoSwitchError, removeTrackedRepo, setRepoSwitches, setting, setTestRepo, writeSetting } from "./data/control/index.ts";
import { loadFilingReposNamed } from "./data/discord/index.ts";
import { countItemsByRepo, ensureRepo, loadRepos, purgeRepoMirror, resetRepoSync } from "./data/mirror/index.ts";
export { SHADOWED_TABLES } from "./db/scoped.ts";

export class RepoError extends Error {}

export const trackedNames = async (db: Db): Promise<string[]> => [...(await loadTrackedRepos(db)).keys()];

export const isTracked = async (db: Db, name: string): Promise<boolean> => (await loadTrackedRepos(db, [name])).has(name);

const knownRepo = async (db: Db, name: string) => (await loadRepos(db, { names: [name], all: true })).get(name);

const NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** The owner and name `input` names: `owner/name`, or a bare name of a known repo or else of the home owner's. */
async function ownerAndName(db: Db, input: string): Promise<{ owner: string; name: string; known: Awaited<ReturnType<typeof knownRepo>> }> {
  const { owner: given, name } = splitSlug(input);
  if (!NAME.test(name)) throw new RepoError("Not a repo name.");
  const known = await knownRepo(db, name);
  // A bare name means the repo as already known, whoever owns it.
  const owner = input.includes("/") ? given : known?.owner ?? given;
  if (owner === null) throw new RepoError(new NoHomeOwnerError(`give ${name} as owner/name`).message);
  if (!OWNER.test(owner)) throw new RepoError("Not an owner name.");
  return { owner, name, known };
}

/** Tracks `name` (a known repo, or one of the home owner's) or `owner/name`. Repo names are unique across owners. */
export async function trackRepo(db: Db, by: string, input: string): Promise<boolean> {
  const { owner, name, known } = await ownerAndName(db, input);
  // A filing-only repo of the Discord bot holds its name (and owner) outside `repos`; tracking would give one name two owners.
  const filing = (await loadFilingReposNamed(db, [name])).get(name.toLowerCase());
  if (filing) throw new RepoError(`${filing.owner}/${filing.name} is a filing-only repo of the Discord bot; remove it there first (Discord page, or discord filing remove).`);
  if (known && input.includes("/") && known.owner.toLowerCase() !== owner.toLowerCase()) {
    throw new RepoError(`${name} is already known under ${known.owner}; repo names are unique across owners.`);
  }
  if (!known) await ensureRepo(db, { name, owner });
  await reloadRepoOwners(db);
  // Items updated while the repo was untracked were never read; the next sync reads the repo in full.
  const added = await db.write(async () => {
    const r = await addTrackedRepo(db, { name, by });
    if (r) await resetRepoSync(db, [name]);
    return r;
  });
  if (added) await listRepoOwner(db, by, owner, "track");
  return added;
}

/** Whether `owner/name` exists and the account can read it. */
export type RepoExists = (owner: string, name: string) => Promise<boolean>;

export const ghRepoExists: RepoExists = async (owner, name) => {
  let env: Awaited<ReturnType<typeof readEnv>>;
  try { env = await readEnv(owner); } catch (e) { if (e instanceof AppReadError && e.notInstalled) return false; throw e; }
  return new Promise((resolve) => execFile("gh", ["api", `repos/${owner}/${name}`, "--jq", ".full_name"], { timeout: 30_000, ...(env ? { env } : {}) }, (err) => resolve(!err)));
};

/**
 * trackRepo for an operator's input: a repo of another owner than the home owner is tracked only when GitHub confirms it
 * and the home owner has no repo of that name (names are unique across owners).
 */
export async function trackRepoChecked(db: Db, by: string, input: string, exists: RepoExists = ghRepoExists, mint?: (owner: string, repo: string) => Promise<string>): Promise<boolean> {
  const { owner: repoOwner, name, known } = await ownerAndName(db, input);
  const home = homeOwner();
  if (!known && repoOwner.toLowerCase() !== home?.toLowerCase()) {
    if (home && await exists(home, name)) throw new RepoError(`${home}/${name} exists; repo names are unique across owners.`);
    if (!(await exists(repoOwner, name))) throw new RepoError(`${repoOwner}/${name} was not found or is not readable.`);
  }
  if (!await ownerAllowed(db, repoOwner)) throw new RepoError(`${repoOwner} is not an allowed owner of the GitHub App.`);
  // Under the GitHub App identity a repo the installation does not cover could not be written to.
  if (await githubIdentity(db) === "app") {
    const c = await appCoverage(repoOwner, name, mint);
    if (c.kind === "uncovered") throw new RepoError(`The GitHub App does not cover ${name}: ${c.why}`);
    if (c.kind === "unconfirmed") throw new RepoError(`GitHub could not confirm the GitHub App's installation for ${name}. Try again.`);
  }
  return await trackRepo(db, by, input);
}

export async function untrackRepo(db: Db, by: string, input: string): Promise<boolean> {
  const { name } = splitSlug(input);
  return await removeTrackedRepo(db, name, by);
}

// Deletes the mirrored items and comments of one untracked repo.
export async function purgeRepo(db: Db, input: string): Promise<{ items: number; comments: number }> {
  const { name } = splitSlug(input);
  if (await isTracked(db, name)) throw new RepoError(`${name} is tracked; untrack it first.`);
  return await purgeRepoMirror(db, name);
}

export type RepoRow = {
  name: string; owner: string | null; tracked: number; on: number; open_prs: number | null; open_issues: number | null; rows: number; synced_at: string | null;
};

// Every known repo, tracked first.
export async function listAll(db: Db): Promise<RepoRow[]> {
  const [repos, tracked, counts] = await db.together(() => Promise.all([loadRepos(db, { all: true }), loadTrackedRepos(db), countItemsByRepo(db)]));
  const rows = new Map<string, RepoRow>();
  for (const r of repos.values()) {
    const t = tracked.get(r.name);
    rows.set(r.name, { name: r.name, owner: r.owner, tracked: t ? 1 : 0, on: t?.on ? 1 : 0, open_prs: r.open_prs, open_issues: r.open_issues, rows: counts.get(r.name) ?? 0, synced_at: r.synced_at });
  }
  // A tracked repo without a `repos` row has no owner: the sync records it as failing until it has one.
  for (const t of tracked.values()) if (!rows.has(t.name)) rows.set(t.name, { name: t.name, owner: null, tracked: 1, on: t.on ? 1 : 0, open_prs: null, open_issues: null, rows: counts.get(t.name) ?? 0, synced_at: null });
  return [...rows.values()].sort((a, b) => b.tracked - a.tracked || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The dashboard's, runner's and CLI jobs' view of the database: tracked repos only (src/db/scoped.ts). */
export async function scopeToTracked(db: Db): Promise<void> {
  await db.scope();
}

async function list(): Promise<void> {
  const db = await openDb();
  console.log(`${"repo".padEnd(28)} ${"tracked".padEnd(7)} ${"switch".padEnd(8)} ${"open PRs".padStart(8)} ${"open iss".padStart(8)} ${"mirrored".padStart(8)}  synced_at`);
  for (const r of await listAll(db)) {
    console.log(`${r.name.padEnd(28)} ${(r.tracked ? "yes" : "-").padEnd(7)} ${(r.tracked ? (r.on ? "on" : "off") : "-").padEnd(8)} ${String(r.open_prs ?? "-").padStart(8)} ${String(r.open_issues ?? "-").padStart(8)} ${String(r.rows).padStart(8)}  ${r.synced_at ?? "-"}`);
  }
}

function need(args: string[], usage: string): string {
  if (!args[0]) {
    console.error(`usage: autocraft-server repos ${usage}`);
    process.exit(1);
  }
  return args[0];
}

const sub: Record<string, (args: string[]) => Promise<void | Promise<void>>> = {
  list,
  track: async (a) => {
    const name = need(a, "track <name | owner/name>");
    return trackRepoChecked(await openDb(), "cli", name).then((added) => {
      console.log(added ? `tracking ${name}; it syncs at the next sync` : `${name} was already tracked`);
    }, (e) => {
      if (!(e instanceof RepoError)) throw e;
      console.error(e.message);
      process.exit(1);
    });
  },
  untrack: async (a) => {
    const name = need(a, "untrack <name>");
    console.log(await untrackRepo(await openDb(), "cli", name) ? `untracked ${name}; its rows stay in the mirror (repos purge ${name} deletes them)` : `${name} was not tracked`);
  },
  // The repo's switch for automatic work: on, AutoCraft also works the items nobody started; off, only what people start runs there.
  switch: async (a) => {
    const usage = "switch <name> [on|off]";
    const name = need(a, usage);
    if (a[1] === undefined) {
      const s = (await loadRepoSwitches(await openDb(), [name])).get(name);
      if (!s) { console.error(`${name} is not tracked`); process.exit(1); }
      console.log(`${name}: ${s.on ? "on" : "off"}${s.by ? ` (${s.by}, ${s.at})` : ""}`);
      return;
    }
    if (a[1] !== "on" && a[1] !== "off") { need([], usage); return; }
    try {
      const on = a[1] === "on";
      console.log((await setRepoSwitches(await openDb(), [{ repo: name, on }], "cli")).changed.length ? `${name}: ${a[1]}` : `${name}: already ${a[1]}`);
    } catch (e) {
      if (!(e instanceof RepoSwitchError)) throw e;
      console.error(e.message);
      process.exit(1);
    }
  },
  "test-repo": async (a) => {
    const usage = "test-repo <name> on|off";
    const name = need(a, usage);
    if (a[1] !== "on" && a[1] !== "off") { need([], usage); return; }
    try {
      await setTestRepo(await openDb(), name, a[1] === "on", "cli");
      console.log(`${name}: ${a[1] === "on" ? "a test repo" : "not a test repo"}`);
    } catch (e) {
      console.error((e as Error).message);
      process.exit(1);
    }
  },
  // The instance's own org: the sync lists its repos, and a bare repo name or ref names one of its repos.
  "home-owner": async (a) => {
    const db = await openDb();
    if (a[0] === undefined) { console.log(homeOwner() ?? "(none)"); return; }
    try {
      await setHomeOwner(db, "cli", a[0] === "none" ? null : a[0]);
      console.log(a[0] === "none" ? "home owner unset" : `home owner ${a[0]}`);
    } catch (e) {
      if (!(e instanceof RepoError)) throw e;
      console.error(e.message);
      process.exit(1);
    }
  },
  purge: async (a) => {
    const name = need(a, "purge <name>");
    try {
      const r = await purgeRepo(await openDb(), name);
      console.log(`deleted ${r.items} items and ${r.comments} comments of ${name}`);
    } catch (e) {
      if (!(e instanceof RepoError)) throw e;
      console.error(e.message);
      process.exit(1);
    }
  },
};

export const commands = {
  identity: {
    summary: "identity [box|app]: show or set whose GitHub account writes and dashboard sign-in use",
    run: async (args: string[]) => {
      const db = await openDb();
      if (args[0] === undefined) { console.log(await githubIdentity(db)); return; }
      try {
        let registered = false;
        registered = readAppSecrets() !== null;
        const changed = await setGithubIdentityChecked(db, "cli", args[0], { registered: () => registered });
        console.log(changed ? `identity ${args[0]} (dashboard sessions end; everyone signs in again)` : `identity was already ${args[0]}`);
      } catch (e) {
        console.error((e as Error).message);
        process.exit(1);
      }
    },
  },
  repos: {
    summary: "tracked repos: list | track <name> | untrack <name> | switch <name> [on|off] | test-repo <name> on|off | home-owner [<owner>|none] | purge <name>; as the shell user, with no per-user role check (box operators only)",
    run: async (args: string[]) => {
      const f = args[0] ? sub[args[0]] : undefined;
      if (!f) {
        console.error(`usage: autocraft-server repos ${Object.keys(sub).join("|")}`);
        process.exit(1);
      }
      return await f(args.slice(1));
    },
  },
};

const ownerRowsOf = (db: Db) => async (): Promise<OwnerTable> => {
  const [repos, home] = await db.together(() => Promise.all([loadRepos(db, { all: true }), setting(db, HOME_OWNER_KEY)]));
  return { rows: [...repos.values()].map((r) => ({ name: r.name, owner: r.owner })), home: home ?? null };
};

/** reloadOwners() from the `repos` table, after a write to it. */
export async function reloadRepoOwners(db: Db): Promise<void> {
  await reloadOwners(ownerRowsOf(db));
}

/** The process's owners from the `repos` table, read now and kept fresh (src/db/open.ts). */
export async function watchRepoOwners(db: Db): Promise<void> {
  await watchOwners(ownerRowsOf(db));
}

/** Every owner with a tracked repo, plus the home owner when one is set. */
export async function trackedOwners(db: Db): Promise<string[]> {
  const [repos, tracked] = await db.together(() => Promise.all([loadRepos(db, { all: true }), loadTrackedRepos(db)]));
  const home = homeOwner();
  return [...new Set([...(home ? [home] : []), ...[...tracked.keys()].flatMap((n) => { const o = repos.get(n)?.owner; return o ? [o] : []; })])].sort();
}

/** Sets the instance's home owner (null: unset), audited as `home-owner`. */
export async function setHomeOwner(db: Db, by: string, owner: string | null): Promise<void> {
  if (owner !== null && !OWNER.test(owner)) throw new RepoError("Not an owner name.");
  await db.write(async () => {
    if (owner === null) await deleteSetting(db, HOME_OWNER_KEY);
    else await writeSetting(db, HOME_OWNER_KEY, owner);
    await addAudit(db, [{ login: by, action: "home-owner", target: owner }]);
  });
  await reloadRepoOwners(db);
}
