// When a PR head's dependency manifests are read and how long a PR waits for them: one rule for the mirror's reader
// (src/deps/links.ts) and the facts (src/item/facts.ts). A failed read is tried again on the infra retry series. Pure.
import type { PrDeps } from "../data/deps/index.ts";
import { INFRA_BACKOFF_MS, INFRA_FAILURES_MAX } from "../task/contract.ts";
import { ensureOwner } from "../owners.ts";
import { DEP_FILES } from "./reader.ts";

/** The `owner/name` of each repo whose owner is known (read again on a miss, as ensureOwner does), by name. */
export async function slugsOf(names: Iterable<string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const name of new Set(names)) {
    const o = await ensureOwner(name);
    if (o) out.set(name, `${o}/${name}`);
  }
  return out;
}

/**
 * Whether a PR's head manifests are read: its repo's owner is known, and its default branch depends on a tracked repo or the PR
 * (on its way to a merge) changes a dependency manifest, which may add the repo's first such dependency (touchesManifests).
 */
export const readsDeps = (repo: string, dependsOnTracked: boolean, slugs: ReadonlyMap<string, string>, changesManifests = false): boolean =>
  (dependsOnTracked || changesManifests) && slugs.has(repo);

/** The file names of the dependency manifests (a Cargo.toml or Cargo.lock anywhere in the tree). */
export const MANIFEST_NAMES: readonly string[] = [...new Set(DEP_FILES.map((p) => p.split("/").pop()!))];
/** Whether a PR's changed files include a dependency manifest. */
export const touchesManifests = (paths: readonly string[]): boolean => paths.some((p) => MANIFEST_NAMES.includes(p.split("/").pop()!));

/**
 * Whether a PR head only inherits its pins: its changed files at that head (`paths`) are all known (as many as GitHub's
 * `changedFiles` count) and touch no dependency manifest, so every pin its manifests hold comes from its base, and updating the
 * base brings the default branch's pins; the off-default rules and the manifest links' wait and repin skip it. False while the list is unread or partial.
 */
export const pinsInherited = (paths: readonly string[], changedFiles: number | null | undefined): boolean =>
  changedFiles !== null && changedFiles !== undefined && paths.length === changedFiles && !touchesManifests(paths);

/**
 * The wait before the next read after `count` failed reads in a row: the infra retry series (INFRA_BACKOFF_MS), then its last
 * period for as long as the reads keep failing.
 */
export const depsBackoffMs = (count: number): number => INFRA_BACKOFF_MS[Math.min(Math.max(count, 1), INFRA_BACKOFF_MS.length) - 1]!;

/** Failed reads of one head after which the PR goes on without them (the infra retry series ran out): CI built the pins it holds. */
export const DEPS_GIVE_UP_FAILS = INFRA_FAILURES_MAX;

/**
 * A head's manifest read: `read` (stored at this head), `due` (not read; a read may go now), `backoff` (its last read failed,
 * the next is not due yet) or `gave-up` (its reads failed through the retry series: the PR goes on without them, and the
 * reads go on at the series' last period).
 */
export function depsReadState(stored: PrDeps | undefined, head: string, nowMs: number): "read" | "due" | "backoff" | "gave-up" {
  if (stored?.head === head) return "read";
  const f = stored?.fail;
  if (!f || f.head !== head) return "due";
  if (f.count >= DEPS_GIVE_UP_FAILS) return "gave-up";
  return nowMs - Date.parse(f.at) >= depsBackoffMs(f.count) ? "due" : "backoff";
}

/** Whether a read of the head may go now (not read, and no failure's backoff runs). */
export const depsReadDue = (stored: PrDeps | undefined, head: string, nowMs: number): boolean => {
  if (stored?.head === head) return false;
  const f = stored?.fail;
  return !f || f.head !== head || nowMs - Date.parse(f.at) >= depsBackoffMs(f.count);
};
