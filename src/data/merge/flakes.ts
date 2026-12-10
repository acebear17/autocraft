// A repo's known flakes (`ci_flakes`): failing tests and locations of its CI that failed and then passed on a rerun of the same
// commit. The rules are src/merge/flakes.ts.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";

/** One known flake: `flakes` counts the commits it failed and then passed at. */
export type KnownFlake = { repo: string; entry: string; check: string | null; flakes: number; lastHead: string; firstSeenAt: string; lastSeenAt: string };

/** A failing entry that passed on a rerun: the test id or `file:line`, and the check that reported it. */
export type FlakeSeen = { entry: string; check: string | null };

/**
 * Records `seen` as flakes of `repo` at commit `head`: a new entry starts at 1, a known one counts once more unless it last flaked at
 * this commit. Rows last seen before `forgetBefore` go first, so an entry that comes back after it starts over.
 */
export async function recordFlakes(db: Db, repo: string, head: string, seen: readonly FlakeSeen[], at: string, forgetBefore: string): Promise<void> {
  const entries = [...new Map(seen.map((s) => [s.entry, s])).values()];
  if (!entries.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    await q.run(q.k.deleteFrom("ci_flakes").where("repo", "=", repo).where("last_seen_at", "<", forgetBefore));
    for (const part of kx.batches(entries)) {
      await q.run(q.k.insertInto("ci_flakes").values(part.map((s) => ({ repo, entry: s.entry, check_name: s.check, flakes: 1, last_head: head, first_seen_at: at, last_seen_at: at })))
        .onConflict((oc) => oc.columns(["repo", "entry"]).doUpdateSet((eb) => ({
          flakes: eb.case().when("ci_flakes.last_head", "=", eb.ref("excluded.last_head")).then(eb.ref("ci_flakes.flakes")).else(eb(eb.ref("ci_flakes.flakes"), "+", 1)).end(),
          check_name: eb.ref("excluded.check_name"), last_head: eb.ref("excluded.last_head"), last_seen_at: eb.ref("excluded.last_seen_at"),
        }))));
    }
  });
}

/** The repo's known flakes last seen at or after `since`, most flaky first. */
export async function loadFlakes(db: Db, repo: string, since: string): Promise<KnownFlake[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("ci_flakes").select(["repo", "entry", "check_name", "flakes", "last_head", "first_seen_at", "last_seen_at"])
    .where("repo", "=", repo).where("last_seen_at", ">=", since).orderBy("flakes", "desc").orderBy("entry"), { label: "merge.flakes" });
  return rows.map((r) => ({ repo: r.repo, entry: r.entry, check: r.check_name, flakes: Number(r.flakes), lastHead: r.last_head, firstSeenAt: r.first_seen_at, lastSeenAt: r.last_seen_at }));
}

/** Removes one known flake of the repo; whether there was one. */
export async function forgetFlake(db: Db, repo: string, entry: string): Promise<boolean> {
  const q = queryDb(db);
  const rows = await db.write(() => q.all(q.k.deleteFrom("ci_flakes").where("repo", "=", repo).where("entry", "=", entry).returning("entry")));
  return rows.length > 0;
}
