// `repos` rows for tests. Every row names its owner (the column has no default); a row that already exists is updated
// rather than refused.
import { loadOwners } from "../../src/owners.ts";
import { reloadRepoOwners } from "../../src/repos.ts";
import type { Db } from "./raw-db.ts";

/** The owner of the repos tests insert without naming one. */
export const TEST_OWNER = "storytold";

type RepoInsert = {
  name: string; owner?: string; visibility?: string | null; default_branch?: string | null; open_prs?: number | null; open_issues?: number | null;
  synced_at?: string | null; high_water?: string | null; reconciled_at?: string | null;
};

/** Inserts or updates `rows`, under TEST_OWNER unless a row names its owner, and reloads the process's owner cache. */
export async function putRepos(db: Db, rows: RepoInsert | readonly RepoInsert[]): Promise<void> {
  for (const r of Array.isArray(rows) ? rows : [rows as RepoInsert]) {
    const row = { owner: TEST_OWNER, ...r };
    const { name: _name, ...set } = row;
    await db.run(db.k.insertInto("repos").values(row).onConflict((oc) => oc.column("name").doUpdateSet(set)));
  }
  await reloadRepoOwners(db);
}

/** Loads the process's owner cache from `owners` (repo name to owner) alone, for a test that reads GitHub without a database. */
export function ownersOnly(owners: Record<string, string>): void {
  loadOwners(() => ({ rows: Object.entries(owners).map(([name, owner]) => ({ name, owner })), home: null }));
}
