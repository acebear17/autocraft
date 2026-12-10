// The source size limit (settings `source_max_mib` and `source_max_mib:<repo>`): the largest tree, uncompressed and counted as
// the workspace seed's archive counts it (src/build/workspace-launch.ts sourceBytes), that a workspace is seeded with and a build
// pod unpacks. The repo's value, when set, replaces the instance's. A source over it is a condition of that commit, not a failure of
// a layer: the workspace seed and the session's workspace throw SourceTooLargeError, the task's run ends `source-size` and the
// item waits on `paused` `source-size:<repo>` until the limit covers the source or the head moves (src/item/next.ts queuedHold).
import type { Db } from "../db/index.ts";
import { loadTrackedRepos, readConfig, REPO_SETTINGS, saveSettings, settingKey, SETTINGS, sourceLimitChanged, SOURCE_MAX_MIB_MAX } from "../data/control/index.ts";

const MIB = 1024 ** 2;
const mib = (bytes: number): string => `${Math.round((bytes / MIB) * 10) / 10}`;
/** A refused size in MiB, rounded up to 0.1: it never reads as the limit (a whole number of MiB) it is over. */
const mibUp = (bytes: number): string => `${Math.ceil((bytes / MIB) * 10) / 10}`;

/** A repo's source size limit in bytes, and the setting it comes from: `source_max_mib:<repo>` when set, else `source_max_mib`. */
export type SourceLimit = { bytes: number; setting: string };

/**
 * The source of `repo` at `sha` is `bytes`, over `limitBytes`, the limit setting `setting` gives. Neither an infra failure nor a
 * reason to make another workspace: the same commit is refused again until the setting is raised.
 */
export class SourceTooLargeError extends Error {
  readonly repo: string;
  readonly sha: string;
  readonly bytes: number;
  readonly limitBytes: number;
  readonly setting: string;
  constructor(repo: string, sha: string, bytes: number, limit: SourceLimit) {
    super(sourceTooLargeText(repo, sha, bytes, limit.bytes, limit.setting));
    this.repo = repo;
    this.sha = sha;
    this.bytes = bytes;
    this.limitBytes = limit.bytes;
    this.setting = limit.setting;
  }
}

/** What a source over its limit says: the size, the limit and the setting that raises it. */
export const sourceTooLargeText = (repo: string, sha: string, bytes: number, limitBytes: number, setting: string): string =>
  `the source of ${repo}@${sha.slice(0, 8)} is ${mibUp(bytes)} MiB, over the ${mib(limitBytes)} MiB source size limit (setting ${setting})`;

/** Whether an error text (a failed workspace's) is a source size refusal (sourceTooLargeText). */
export const isSourceTooLargeText = (text: string): boolean => /, over the [\d.]+ MiB source size limit \(setting source_max_mib/.test(text);

/**
 * Whether a build task's source refusal (SourceRefusal.detail) is a size refusal against the repo's limit (the worker's archive and
 * tarball caps, and an unpack over the limit worded with its size, limit and setting: sourceOverLimitText in src/worker/tarball.ts),
 * which clears once the limit covers the source, not a refusal of the tree for good.
 */
export const isSourceSizeRefusal = (detail: string): boolean => /\btoo large\b|, over the [\d.]+ MiB source size limit \(setting /i.test(detail);

/** The repo's source size limit: its own `source_max_mib:<repo>`, else the instance's `source_max_mib`. */
export async function sourceLimit(db: Db, repo: string): Promise<SourceLimit> {
  const own = settingKey(REPO_SETTINGS.sourceMaxMib.name, repo);
  const c = await readConfig(db, [SETTINGS.sourceMaxMib.name, own]);
  const mine = c.repo(repo).sourceMaxMib;
  return mine !== null ? { bytes: mine * MIB, setting: own } : { bytes: c.sourceMaxMib * MIB, setting: SETTINGS.sourceMaxMib.name };
}

/** The source size limit of each of `repos` and the setting it comes from (sourceLimit), in one read. */
export async function sourceLimits(db: Db, repos: readonly string[]): Promise<Map<string, SourceLimit>> {
  const names = [...new Set(repos)];
  const c = await readConfig(db, [SETTINGS.sourceMaxMib.name, ...names.map((r) => settingKey(REPO_SETTINGS.sourceMaxMib.name, r))]);
  return new Map(names.map((r): [string, SourceLimit] => {
    const mine = c.repo(r).sourceMaxMib;
    return [r, mine !== null ? { bytes: mine * MIB, setting: settingKey(REPO_SETTINGS.sourceMaxMib.name, r) } : { bytes: c.sourceMaxMib * MIB, setting: SETTINGS.sourceMaxMib.name }];
  }));
}

/**
 * Writes the source size limit: the instance's (`repo` null) or the repo's own, in MiB; null removes the value (the instance's
 * then has its default, the repo's falls back to the instance's). Re-checks the items held by a source over the limit: the repo's,
 * or every tracked repo's after an instance write. Returns the repo's limit now (the instance's for an instance write).
 */
export async function setSourceMaxMib(db: Db, repo: string | null, mib: number | null, by: string): Promise<SourceLimit> {
  if (mib !== null && !(Number.isInteger(mib) && mib >= 1 && mib <= SOURCE_MAX_MIB_MAX)) throw new Error(`the source size limit is a whole number of MiB from 1 to ${SOURCE_MAX_MIB_MAX}`);
  const key = repo === null ? SETTINGS.sourceMaxMib.name : REPO_SETTINGS.sourceMaxMib.name;
  const tracked = await loadTrackedRepos(db, repo === null ? undefined : [repo]);
  if (repo !== null && !tracked.has(repo)) throw new Error(`${repo} is not a tracked repo`);
  await saveSettings(db, [{ key, ...(repo !== null && { repo }), value: mib === null ? null : String(mib) }], by, { action: "source-max-mib", target: repo ?? "builds", details: { mib } });
  await sourceLimitChanged(db, [...tracked.keys()]);
  if (repo !== null) return await sourceLimit(db, repo);
  const c = await readConfig(db, [SETTINGS.sourceMaxMib.name]);
  return { bytes: c.sourceMaxMib * MIB, setting: SETTINGS.sourceMaxMib.name };
}
