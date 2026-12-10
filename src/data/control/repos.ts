// Tracked repos (M05 control-a).
import { switchesChanged } from "./core-events.ts";
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { addAudit } from "./audit.ts";
import { holdTracked, processTracked, readingMark } from "./held.ts";
import type { TrackedRepo } from "./types.ts";

/** A refused flip of a repo's switch; `status` is the HTTP status the dashboard answers with. */
export class RepoSwitchError extends Error {
  status = 400;
}

const NAME = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * All rows, or the named ones. Names, owners and switches are fields (the owner join is `mirror.loadRepos` in a `together`). Served
 * from the process's held reading while it is current (held.ts): every write of the table notifies the `settings` topic.
 */
export async function loadTrackedRepos(db: Db, names?: string[]): Promise<Map<string, TrackedRepo>> {
  const held = processTracked(db);
  if (held) {
    const want = names && new Set(names);
    return trackedReposOf(want ? held.filter((r) => want.has(r.name)) : held);
  }
  const q = queryDb(db);
  const mark = readingMark(db);
  const rows = await q.all(trackedReposQuery(db));
  holdTracked(db, mark, rows);
  const want = names && new Set(names);
  return trackedReposOf(want ? rows.filter((r) => want.has(r.name)) : rows);
}

/** The tracked repos' rows, by name: loadTrackedRepos's statement, for a reader that runs it inside a larger one. */
export const trackedReposQuery = (db: Db) =>
  queryDb(db).k.selectFrom("main.tracked_repos").select(["name", "pipeline", "switched_by", "switched_at", "added_by", "added_at"]).orderBy("name");

/** The tracked repos of trackedReposQuery's rows. */
export function trackedReposOf(rows: readonly { name: string; pipeline: number | string; switched_by: string | null; switched_at: string | null; added_by: string | null; added_at: string | null }[]): Map<string, TrackedRepo> {
  return new Map(rows.map((r) => [r.name, { name: r.name, on: Number(r.pipeline) === 1, switchedBy: r.switched_by, switchedAt: r.switched_at, addedBy: r.added_by, addedAt: r.added_at }]));
}

/** Names the dashboard hides from non-operators. */
export async function loadEverTracked(db: Db): Promise<Set<string>> {
  const q = queryDb(db);
  return new Set((await q.all(q.k.selectFrom("main.ever_tracked_repos").select("name"))).map((r) => r.name));
}

/** Insert on conflict do nothing plus the `repo-track` audit row when inserted. */
export async function addTrackedRepo(db: Db, o: { name: string; by: string; at?: string }): Promise<boolean> {
  const q = queryDb(db);
  return await db.write(async () => {
    const at = o.at ?? new Date().toISOString();
    const r = await q.run(q.k.insertInto("main.tracked_repos").values({ name: o.name, added_by: o.by, added_at: at, workflow: "new" }).onConflict((oc) => oc.doNothing()));
    if (r.changes > 0) await addAudit(db, [{ login: o.by, action: "repo-track", target: o.name, at }]);
    return r.changes > 0;
  });
}

/** Delete plus the `repo-untrack` audit row. */
export async function removeTrackedRepo(db: Db, name: string, by: string): Promise<boolean> {
  const q = queryDb(db);
  return await db.write(async () => {
    const r = await q.run(q.k.deleteFrom("main.tracked_repos").where("name", "=", name));
    if (r.changes > 0) await addAudit(db, [{ login: by, action: "repo-untrack", target: name }]);
    return r.changes > 0;
  });
}

/**
 * Flips repo switches: compare-and-set (`WHERE pipeline <> :on`) that records who flipped each and when, one `repo-pipeline` audit row per
 * changed repo; throws `RepoSwitchError("<repo> is not tracked")` for an untracked name.
 */
export async function setRepoSwitches(db: Db, rows: { repo: string; on: boolean }[], by: string): Promise<{ changed: string[] }> {
  const want = new Map(rows.map((r) => [r.repo, r.on]));
  if (!want.size) return { changed: [] };
  const q = queryDb(db);
  const r = await db.write(async () => {
    const names = [...want.keys()];
    const known = new Set((await q.all(q.k.selectFrom("main.tracked_repos").select("name").where(kx.inList(db, "name", names)))).map((r) => r.name));
    for (const n of names) if (!NAME.test(n) || !known.has(n)) throw new RepoSwitchError(`${n} is not tracked`);
    const changed = new Set<string>();
    const at = new Date().toISOString();
    for (const on of [true, false]) {
      const group = names.filter((n) => want.get(n) === on);
      if (!group.length) continue;
      const v = on ? 1 : 0;
      for (const r of await q.all(q.k.updateTable("main.tracked_repos").set({ pipeline: v, switched_by: by, switched_at: at }).where(kx.inList(db, "name", group)).where("pipeline", "<>", v).returning("name"))) changed.add(r.name);
    }
    const out = names.filter((n) => changed.has(n));
    if (out.length) await addAudit(db, out.map((n) => ({ login: by, action: "repo-pipeline", target: n, at, details: { on: want.get(n) } })));
    return { changed: out };
  });
  await switchesChanged(db, r.changed);
  return r;
}

/** Validates a repo name; the name itself, or null. */
export function parseRepoName(s: string): string | null {
  return NAME.test(s) ? s : null;
}

/** Splits `owner/repo`; null when either part is empty or the repo part is not a repo name. */
export function splitSlug(slug: string): { owner: string; repo: string } | null {
  const i = slug.indexOf("/");
  if (i <= 0) return null;
  const repo = parseRepoName(slug.slice(i + 1));
  return repo ? { owner: slug.slice(0, i), repo } : null;
}
