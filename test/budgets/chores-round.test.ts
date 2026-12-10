// The round-trip budget of a sync chores round (src/mirror.ts syncChores, run as the chores lane runs it): every chore reads what
// is due across all repos and heads at once and writes what it found at once. The default-branch poll reads the tips of every
// repo thirty to a GraphQL query and the older heads still running, stores them, and sends the item core's events, a fixed
// number of statements however many repos and heads it reads; the activity reads a pass's share of items and stores them in
// one write. So a round costs a fixed amount, however many repos it covers. Each chore's share is printed (`chore:<name>`).
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { CHORE_PREFIX, resetPathsForTests, takePaths } from "../../src/db/path-meter.ts";
import { loadMainCiAt, saveSyncState } from "../../src/data/mirror/index.ts";
import { pollMainCi, pollMainCiIfDue } from "../../src/mainci/index.ts";
import { syncChores, type Querier } from "../../src/mirror.ts";
import type { Db } from "../../src/db/index.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { putRepos } from "../helpers/repos.ts";
import { tmpdir } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

/** Repo names differ in every database: the default-branch events sent are remembered per repo in the process (src/mainci/emit.ts). */
let seq = 0;
const sha = (c: string, i: number) => `${c}${i.toString(16).padStart(39, "0")}`;
const run = (name: string, ok: boolean) => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion: ok ? "SUCCESS" : "FAILURE", detailsUrl: null, checkSuite: null });

test("a chores round costs a fixed amount, however many repos it covers", async () => {
  // k repos, each with an open PR whose activity was never read, a default-branch tip read by a first poll, and an older head
  // still running; the measured round reads a new tip of every repo (every third red, its failures already read) and the older
  // heads as green, and sends the item core an event for each.
  await expectBudget("chores round", async (k) => {
    const file = join(tmpdir("budget-chores"), "t.db");
    const db = await connectDb(file);
    const p = `c${++seq}-`;
    const repos = Array.from({ length: k }, (_, i) => `${p}${i}`);
    const now = new Date(Date.now());
    const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
    await db.run(db.k.deleteFrom("tracked_repos"));
    await db.run(db.k.insertInto("tracked_repos").values(repos.map((name) => ({ name, added_by: "t", added_at: "x", pipeline: 1 }))));
    await putRepos(db, repos.map((name) => ({ name, visibility: "public", synced_at: ago(600) })));
    await db.run(db.k.insertInto("settings").values({ key: "core_v2", value: "1" }).onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" })));
    await saveSyncState(db, { releases_polled_at: now.toISOString() });
    // One open PR per repo whose activity was never read.
    await db.run(db.k.insertInto("items").values(repos.map((repo, i) => ({ repo, number: 1, kind: "pr", state: "OPEN", title: "t", head_oid: sha("e", i), head_ref: "f", head_repo: `storytold/${repo}`, body: "", updated_at: ago(5) }))));
    // Every third repo's next tip ends red; its failures are already read, so no log is fetched.
    const red = (i: number) => i % 3 === 0;
    await db.run(db.k.insertInto("main_ci_failures").values(repos.flatMap((repo, i) => (red(i) ? [{ repo, head_sha: sha("b", i), state: "read", keys: "{}", reason: null, read_at: ago(1) }] : []))));

    // The first poll reads tips a…; the measured round reads tips b…, and the older heads r… still running read again as green.
    let tip = (i: number) => ({ oid: sha("a", i), committedDate: ago(30), messageHeadline: "Change a", statusCheckRollup: { contexts: { nodes: [run("gate / test", true)] } } });
    const index = new Map(repos.map((r, i) => [r, i]));
    const client: Querier = {
      spent: 0, remaining: null,
      query: async (q, v) => {
        const vars = v as Record<string, string>;
        if (q.includes("defaultBranchRef")) {
          return Object.fromEntries(Object.keys(vars).map((key) => {
            const repo = new RegExp(`r${key.slice(1)}: repository\\(owner: \\$${key}, name: "([^"]+)"`).exec(q)![1]!;
            return [`r${key.slice(1)}`, { defaultBranchRef: { name: "main", target: tip(index.get(repo)!) } }];
          })) as never;
        }
        if (q.includes("object(oid:")) {
          return Object.fromEntries(Object.keys(vars).filter((x) => /^s\d+$/.test(x)).map((x) => [`a${x.slice(1)}`, { object: { oid: vars[x], committedDate: ago(40), messageHeadline: "Change r", statusCheckRollup: { contexts: { nodes: [run("gate / test", true)] } } } }])) as never;
        }
        if (q.includes("issueOrPullRequest")) {
          return { repository: { issueOrPullRequest: { __typename: "PullRequest", headRefOid: sha("e", index.get(vars.name!)!), files: { nodes: [{ path: "src/lib.rs", additions: 1, deletions: 0, changeType: "MODIFIED" }] }, commits: { nodes: [] }, prTimeline: { nodes: [] } } } } as never;
        }
        return {} as never;
      },
    };
    return {
      db, file,
      warm: async (on: Db) => {
        const lines: string[] = [];
        await pollMainCi(on, client, undefined, (l) => lines.push(l));
        assert.deepEqual(lines.filter((l) => l.includes("core event")), [], "the poll's events are written");
        // An older head of every repo whose checks still ran when the branch moved on (first seen after the tip, so it is no tip).
        await db.run(db.k.insertInto("main.main_ci").values(repos.map((repo, i) => ({
          repo, head_sha: sha("c", i), branch: "main", state: "running", settled_state: null, failing: "[]", checks: "[]", committed_at: ago(40), headline: "Change r", first_seen_at: ago(1), state_changed_at: ago(1), updated_at: ago(60),
        }))));
        await saveSyncState(on, { main_ci_polled_at: null });
        tip = (i) => ({ oid: sha("b", i), committedDate: ago(2), messageHeadline: "Change b", statusCheckRollup: { contexts: { nodes: [run("gate / test", !red(i))] } } });
        resetPathsForTests();
      },
      run: async (on: Db) => {
        const mainCi = { run: async () => void await pollMainCiIfDue(on, client), idle: async () => {} };
        for (const ch of syncChores(on, client, client, mainCi)) await ch.run();
        // The item core applies the poll's events after the round (src/item/events.ts), on its own path: they end before the next run.
        await on.settled();
        const rows = takePaths().filter((r) => r.scope.startsWith(CHORE_PREFIX));
        console.log(`chores at ${k} repos: ${rows.map((r) => `${r.scope.slice(CHORE_PREFIX.length)} ${r.statements}/${r.round_trips}`).join(", ")} (statements/round trips)`);
        const at = await loadMainCiAt(on, repos.flatMap((repo, i) => [{ repo, sha: sha("b", i) }, { repo, sha: sha("c", i) }]));
        assert.equal(at.get(`${repos[0]}@${sha("b", 0)}`)?.state, "red", "the new tip is stored");
        assert.equal(at.get(`${repos[k - 1]}@${sha("c", k - 1)}`)?.state, "green", "the older head read again is stored");
      },
      close: () => db.close(),
    };
  }, { perUnit: 0 });
});
