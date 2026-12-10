// Write access confirmed now, for a write AutoCraft makes for a person without their own token (an integration batch's merge, a queued
// card press): the cached permission while it is fresh, else GitHub's answer through the GitHub App (src/remote/permission.ts).
import { appPermission, type AppPermission } from "./permission.ts";
import { githubIdentity } from "../github/identity.ts";
import { loadActFacts, PERM_READ_TTL, permKey, standing, type Standing } from "../data/access/index.ts";
import type { Db } from "../db/index.ts";

export type RefreshDeps = {
  /** Stands in for `appPermission`, which writes the answer to repo_permissions. */
  permission?: (db: Db, login: string, repo: string) => Promise<AppPermission>;
  /** Stands in for READ_RETRY_MS. */
  retryMs?: number;
};

/**
 * Whether what `login` approved or asked for on `repo` counts, with write access confirmed now, for a write the pipeline makes on it without
 * the user lane (an integration batch's merge, a queued card press). A write permission older than PERM_READ_TTL is read through the GitHub App
 * (`read`, which writes repo_permissions). "unknown" when GitHub could not answer: the caller waits. `accepted`: what they did was accepted under the act rule, so
 * the instance's identity is not asked again.
 */
export async function settlesLive(db: Db, login: string, repo: string, read: RefreshDeps["permission"] = (d, l, r) => appPermission(d, l, r), o: { accepted?: boolean } = {}): Promise<Standing> {
  const load = async () => (await loadActFacts(db, [{ login, repo }])).get(permKey(login, repo));
  const identity = o.accepted ? "app" : await githubIdentity(db);
  const f = await load();
  if (standing(f && { ...f, perm: null }, identity) === "no") return "no";
  const age = f?.perm ? Date.now() - Date.parse(f.perm.checkedAt) : NaN;
  if (!(age < PERM_READ_TTL)) {
    let r: AppPermission;
    try { r = await read(db, login, repo); } catch (e) { r = { kind: "error", why: (e as Error).message }; }
    if (r.kind !== "ok") return "unknown";
  }
  return standing(await load(), identity);
}

/** `settlesLive`, with its options in one argument: whether what `login` approved, started or asked for on `repo` counts, with write access confirmed now. */
export const standsLive = (db: Db, login: string, repo: string, o: { permission?: RefreshDeps["permission"]; accepted?: boolean } = {}): Promise<Standing> =>
  settlesLive(db, login, repo, o.permission, { ...(o.accepted !== undefined ? { accepted: o.accepted } : {}) });
