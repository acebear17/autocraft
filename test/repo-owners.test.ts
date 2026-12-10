// Repos of other owners: tracking owner/name, the owner each write and query uses, the home owner's repos unchanged, and a repo
// without an owner neither read nor written.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ghClosePr } from "../src/github/write.ts";
import { mainCiQuery, mainCiVars } from "../src/mainci/index.ts";
import { ownerOf, resetOwners, UnknownOwnerError } from "../src/owners.ts";
import { trackedOwners } from "../src/repos.ts";
import { GithubError, runSync } from "../src/mirror.ts";
import { RepoError, setHomeOwner, trackRepo, trackRepoChecked } from "../src/repos.ts";
import { G } from "./guarded.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { saveSyncState, loadSyncState } from "../src/data/mirror/index.ts";
import { putRepos } from "./helpers/repos.ts";
import { testDatabase } from "./test-db.ts";

test("a fresh database tracks no repos and a later migration keeps tracked repos", async () => {
  const database = await testDatabase("", undefined, { empty: true });
  try {
    // Create the raw file first so SQLite does not copy the test template.
    await database.open();
    const db = await database.open({ app: true });
    assert.deepEqual(await db.all(db.k.selectFrom("tracked_repos").select("name")), []);
    assert.equal((await db.get(db.k.selectFrom("settings").select("value").where("key", "=", "tracked_seeded")))?.value, "1");

    await trackRepo(db, "t", "storytold/designcraft");
    await db.prepare("DELETE FROM settings WHERE key = 'schema_stamp'").run();
    const reopened = await database.open({ app: true });
    assert.deepEqual(await reopened.all(reopened.k.selectFrom("tracked_repos").select("name")), [{ name: "designcraft" }]);
  } finally {
    await database.close();
  }
});

test("a tracked repo of another owner is written to under its own owner; storytold repos are unchanged", async () => {
  resetOwners();
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "owners-")), "o.db"));
  assert.ok(await trackRepo(db, "t", "example-org/autocraft-sandbox"));
  await trackRepo(db, "t", "storytold/designcraft");
  assert.equal(ownerOf("autocraft-sandbox"), "example-org");
  assert.equal(ownerOf("designcraft"), "storytold");
  assert.deepEqual(await trackedOwners(db), ["example-org", "storytold"]);
  await assert.rejects(async () => await trackRepo(db, "t", "other/designcraft"), RepoError);
  await assert.rejects(async () => await trackRepo(db, "t", "bad owner/x"), RepoError);

  const seen: string[][] = [];
  const exec = async (_c: string, args: string[]) => { seen.push(args); return { code: 0, stdout: "", stderr: "" }; };
  const w = { db, login: "t" };
  await ghClosePr(w, G("autocraft-sandbox"), exec, { repo: "autocraft-sandbox", number: 3 }, { by: "fixed" }, "x");
  await ghClosePr(w, G("designcraft"), exec, { repo: "designcraft", number: 4 }, { by: "fixed" }, "x");
  assert.equal(seen[0]![seen[0]!.indexOf("--repo") + 1], "example-org/autocraft-sandbox");
  assert.equal(seen[1]![seen[1]!.indexOf("--repo") + 1], "storytold/designcraft");

  assert.deepEqual(mainCiVars(["autocraft-sandbox", "designcraft"]), { o0: "example-org", o1: "storytold" });
  assert.match(mainCiQuery(["a", "b"]), /^query\(\$o0: String!, \$o1: String!\)/);
});

const item = (repo: string, owner: string, number: number) => ({
  __typename: "Issue", repository: { name: repo, owner: { login: owner } }, number, title: `t${number}`, body: "", url: "u", author: { login: "a" },
  authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-11-02T10:00:00Z", closedAt: null, state: "OPEN",
  labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 0 }, stateReason: null, comments: { nodes: [] },
});

async function syncDb() {
  resetOwners();
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "owners-")), "o.db"));
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "designcraft", added_by: "t", added_at: "x", pipeline: 1 }));
  const marks = { synced_at: "2026-11-02T09:00:00Z", high_water: "2026-11-02T09:00:00Z", reconciled_at: "2026-11-02T09:00:00Z" };
  await putRepos(db, { name: "designcraft", owner: "storytold", ...marks });
  await setHomeOwner(db, "t", "storytold");
  await saveSyncState(db, { org_high_water: "2026-11-02T09:30:00Z", repos_refreshed_at: "2999-01-01T00:00:00Z", search_catchup_at: "2999-01-01T00:00:00Z" });
  return db;
}
const opts = { only: [], all: false, full: false, perRepo: false };

test("a search node of another owner's same-named repo is skipped", async () => {
  const db = await syncDb();
  const nodes = [item("designcraft", "example-org", 1), item("designcraft", "storytold", 2)];
  const client = { spent: 0, remaining: 4000 as number | null, async query() { return { search: { issueCount: 2, pageInfo: { hasNextPage: false, endCursor: null }, nodes } }; } };
  await runSync(db, client, opts, new Date("2026-11-02T10:05:00Z"));
  assert.deepEqual((await db.all(db.k.selectFrom("items").select("number").where("repo", "=", "designcraft"))).map((r) => r.number), [2]);
});

test("a failing fetch of another owner's repo leaves the storytold sync working", async () => {
  const db = await syncDb();
  const exists = async (o: string, n: string) => o === "example-org" && n === "sandbox";
  await trackRepoChecked(db, "t", "example-org/sandbox", exists);
  await assert.rejects(trackRepoChecked(db, "t", "example-org/designcraft", async () => true), /unique across owners|already known/);
  await assert.rejects(trackRepoChecked(db, "t", "example-org/nope", exists), /not found/);
  assert.equal(ownerOf("sandbox"), "example-org");
  await db.run(db.k.updateTable("repos").set({ synced_at: "2026-11-02T09:00:00Z" }).where("name", "=", "sandbox"));
  const client = {
    spent: 0, remaining: 4000 as number | null,
    async query(q: string, v: Record<string, unknown>) {
      if (v.owner === "example-org") throw new Error("HTTP 502");
      assert.ok(q.includes("search("));
      return { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [item("designcraft", "storytold", 5)] } };
    },
  };
  const r = await runSync(db, client, opts, new Date("2026-11-02T10:05:00Z"));
  assert.equal(r.mode, "search");
  assert.equal((await db.get(db.k.selectFrom("items").select((eb) => eb.fn.countAll<number>().as("n")).where("repo", "=", "designcraft")))!.n, 1);
  assert.ok((await loadSyncState(db)).polled_at, "outside tracked-only mode the org search finishes the poll though one read failed");
});

test("sync --repo reads the metadata and items of the named repos only", async () => {
  const db = await syncDb();
  await trackRepoChecked(db, "t", "example-org/sandbox", async (o: string, n: string) => o === "example-org" && n === "sandbox");
  const refreshed = "2026-11-01T00:00:00Z";
  await saveSyncState(db, { repos_refreshed_at: refreshed });
  const conn = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
  const asked: { q: string; v: Record<string, unknown> }[] = [];
  const client = {
    spent: 0, remaining: 4000 as number | null,
    async query(q: string, v: Record<string, unknown>) {
      asked.push({ q, v });
      if (q.includes("repositoryOwner")) {
        const repo = (name: string) => ({ name, visibility: "PUBLIC", defaultBranchRef: { name: "main" }, pullRequests: { totalCount: 0 }, issues: { totalCount: 0 } });
        return { repositoryOwner: { repositories: conn([repo("designcraft"), repo("lab")]) } };
      }
      if (q.includes("isArchived")) {
        const owner = v.name === "sandbox" ? "example-org" : "storytold";
        if (v.owner !== owner || !["sandbox", "lab"].includes(String(v.name))) return { repository: null };
        return { repository: { name: v.name, owner: { login: owner }, visibility: "PUBLIC", isArchived: false, defaultBranchRef: { name: "main" }, pullRequests: { totalCount: 0 }, issues: { totalCount: 1 } } };
      }
      if (v.name !== undefined && v.states !== undefined) {
        const open = (v.states as string[]).includes("OPEN");
        return { repository: { issues: conn(open ? [item(String(v.name), String(v.owner), 7)] : []), pullRequests: conn([]) } };
      }
      return {};
    },
  };
  await runSync(db, client, { ...opts, only: ["sandbox"], full: true }, new Date("2026-11-02T10:05:00Z"));
  assert.ok(!asked.some((a) => a.q.includes("repositoryOwner")), "the home owner's repos are not listed");
  assert.deepEqual([...new Set(asked.map((a) => a.v.name).filter((n) => n !== undefined))], ["sandbox"], "no other repo is asked about");
  const stored = await db.get(db.k.selectFrom("items").select("number").where("repo", "=", "sandbox"));
  assert.equal(stored?.number, 7);
  assert.equal((await loadSyncState(db)).repos_refreshed_at, refreshed, "the full metadata refresh time stays");
  assert.equal((await loadSyncState(db)).author_ids_backfilled_at, null, "the global author-id backfill is left to unscoped runs");

  asked.length = 0;
  await runSync(db, client, { ...opts, only: ["lab"] }, new Date("2026-11-02T10:06:00Z"));
  assert.ok(asked.length && asked.every((a) => a.v.owner === "storytold" && a.v.name === "lab"), "an untracked repo is read under the home owner");
  assert.equal(ownerOf("lab"), "storytold");
  await assert.rejects(runSync(db, client, { ...opts, only: ["nope"] }, new Date("2026-11-02T10:07:00Z")), /unknown or archived repos: nope/);

  // A tracked repo without an owner is rejected, not read under the home owner.
  await db.run(db.k.insertInto("tracked_repos").values({ name: "ownerless", added_by: "t", added_at: "x", pipeline: 1 }));
  asked.length = 0;
  await assert.rejects(runSync(db, client, { ...opts, only: ["ownerless"] }, new Date("2026-11-02T10:08:00Z")), /unknown or archived repos: ownerless/);
  assert.deepEqual(asked, [], "nothing is asked about it");

  // Another error reading a tracked repo ends the run and is recorded.
  const denied = { ...client, async query() { throw new GithubError("graphql error: 403 forbidden", 403, "FORBIDDEN"); } };
  await assert.rejects(runSync(db, denied, { ...opts, only: ["sandbox"] }, new Date("2026-11-02T10:09:00Z")), /403 forbidden/);
  assert.equal((await db.get(db.k.selectFrom("sync_repo_errors").select("kind").where("repo", "=", "sandbox")))?.kind, "forbidden");
});

test("a tracked repo without an owner is neither read nor written under a guessed owner", async () => {
  const db = await syncDb();
  await db.run(db.k.insertInto("tracked_repos").values({ name: "ownerless", added_by: "t", added_at: "x", pipeline: 1 }));
  const asked: unknown[] = [];
  const client = {
    spent: 0, remaining: 4000 as number | null,
    async query(_q: string, v: Record<string, unknown>) {
      asked.push(v);
      return { search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } };
    },
  };
  await runSync(db, client, opts, new Date("2026-11-02T10:05:00Z"));
  assert.ok(!JSON.stringify(asked).includes("ownerless"), "nothing is asked about the repo");
  const failure = await db.get(db.k.selectFrom("sync_repo_errors").select("message").where("repo", "=", "ownerless"));
  assert.match(failure?.message ?? "", /owner unknown/);

  const ran: string[][] = [];
  const exec = async (_c: string, args: string[]) => { ran.push(args); return { code: 0, stdout: "", stderr: "" }; };
  await assert.rejects(ghClosePr({ db, login: "t" }, G("ownerless"), exec, { repo: "ownerless", number: 1 }, { by: "fixed" }, "x"), UnknownOwnerError);
  assert.deepEqual(ran, []);
});

test("tracked-only sync reads only the tracked repos under their owners, in the first poll and the next", async () => {
  resetOwners();
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "owners-")), "o.db"));
  await db.run(db.k.deleteFrom("tracked_repos"));
  await setHomeOwner(db, "t", "fixture-home");
  const exists = async (o: string, n: string) => o === "other-team" && n === "companion";
  await trackRepoChecked(db, "t", "fixture-home/target", exists);
  await trackRepoChecked(db, "t", "other-team/companion", exists);
  const owners: Record<string, string> = { target: "fixture-home", companion: "other-team" };
  const conn = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
  const asked: { q: string; v: Record<string, unknown> }[] = [];
  const client = {
    spent: 0, remaining: 4000 as number | null,
    async query(q: string, v: Record<string, unknown>) {
      asked.push({ q, v });
      const name = String(v.name);
      if (q.includes("isArchived")) {
        if (owners[name] !== v.owner) return { repository: null };
        return { repository: { name, owner: { login: v.owner }, visibility: "PUBLIC", isArchived: false, defaultBranchRef: { name: "main" }, pullRequests: { totalCount: 0 }, issues: { totalCount: 1 } } };
      }
      if (v.states !== undefined && owners[name] === v.owner) {
        const open = (v.states as string[]).includes("OPEN");
        return { repository: { issues: conn(open ? [item(name, String(v.owner), 7)] : []), pullRequests: conn([]) } };
      }
      return {};
    },
  };
  const onlyTracked = (run: string) => {
    assert.ok(asked.length, `${run}: GitHub is read`);
    assert.ok(!asked.some((a) => a.q.includes("repositoryOwner") || a.q.includes("search(")), `${run}: no organization is listed or searched`);
    assert.ok(asked.every((a) => owners[String(a.v.name)] === a.v.owner), `${run}: every read names a tracked repo under its recorded owner`);
  };
  const stored = async () => (await db.all(db.k.selectFrom("items").select("repo").where("number", "=", 7))).map((r) => r.repo).sort();
  const trackedOnly = { ...opts, trackedOnly: true };
  // A reused database: a merged PR of an untracked repo whose author id is unbound, which the global author-id backfill would read.
  await putRepos(db, { name: "bystander", owner: "fixture-home" });
  await db.run(db.k.insertInto("items").values({ repo: "bystander", number: 3, kind: "pr", state: "MERGED", title: "t", author: "old-dev", created_at: "2026-01-01T00:00:00Z", merged_at: "2026-01-02T00:00:00Z" }));

  // The first poll is per-repo.
  const first = await runSync(db, client, trackedOnly, new Date("2026-11-02T09:00:00Z"));
  assert.equal(first.mode, "per-repo");
  onlyTracked("first poll");
  assert.deepEqual(await stored(), ["companion", "target"]);
  assert.equal((await loadSyncState(db)).author_ids_backfilled_at, null, "the global author-id backfill is left to unscoped runs");
  const before = await loadSyncState(db);

  // The incremental poll, with the hourly catch-up and the metadata refresh due.
  await db.run(db.k.deleteFrom("items"));
  await saveSyncState(db, { repos_refreshed_at: "2026-11-01T00:00:00Z", search_catchup_at: null });
  asked.length = 0;
  const next = await runSync(db, client, trackedOnly, new Date("2026-11-02T10:05:00Z"));
  assert.equal(next.mode, "tracked");
  onlyTracked("incremental poll");
  assert.ok(asked.some((a) => a.q.includes("isArchived")), "the metadata refresh ran");
  assert.deepEqual(await stored(), ["companion", "target"]);
  const after = await loadSyncState(db);
  assert.ok(after.org_high_water! > before.org_high_water!, "the org high water moves on");
  assert.ok(after.search_catchup_at, "the catch-up ran");
  assert.ok(after.repos_refreshed_at! > "2026-11-01T00:00:00Z", "the metadata refresh is recorded");

  // A poll in which a read fails does not move the org high water: the repo may have items older than a later high water.
  const held = (await loadSyncState(db)).org_high_water;
  const failing = { ...client, async query(q: string, v: Record<string, unknown>) { if (v.name === "companion" && v.states !== undefined) throw new Error("boom"); return client.query(q, v); } };
  const polled = (await loadSyncState(db)).polled_at;
  await runSync(db, failing, trackedOnly, new Date("2026-11-02T10:35:00Z"));
  assert.equal((await loadSyncState(db)).org_high_water, held, "the org high water stays while a read fails");
  assert.equal((await loadSyncState(db)).polled_at, polled, "a poll with a failed read is not recorded as finished");

  // With nothing tracked, nothing is read.
  await db.run(db.k.deleteFrom("tracked_repos"));
  await saveSyncState(db, { repos_refreshed_at: "2026-11-01T00:00:00Z", search_catchup_at: null });
  asked.length = 0;
  await runSync(db, client, trackedOnly, new Date("2026-11-02T11:05:00Z"));
  assert.deepEqual(asked, []);
});
