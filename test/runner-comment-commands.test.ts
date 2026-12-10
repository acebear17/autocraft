// The runner carries out a command in a GitHub comment on its own loop: a long webhook re-read drain in the periodic process's
// re-read lane (src/sync/lanes.ts) does not hold it back.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Runner } from "../src/runner/runner.ts";
import { runLanes } from "../src/sync/lanes.ts";
import { queueDelivery } from "../src/github/webhooks.ts";
import { queueSyncRequests } from "../src/data/mirror/index.ts";
import { saveSettings, SETTINGS } from "../src/data/control/index.ts";
import { ensureItemRow } from "../src/data/item/index.ts";
import { ONE_QUERY } from "../src/mirror.ts";
import { validating } from "./gql.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos, TEST_OWNER } from "./helpers/repos.ts";

const SLUG = "autocraft-bot";

test("a command in a PR comment is carried out while a full webhook re-read drain is still reading", async () => {
  const dir = mkdtempSync(join(SCRATCH, "runner-commands-"));
  const dbFile = join(dir, "m.db");
  const db = await connectDb(dbFile);
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "a", added_by: "t", added_at: "x", pipeline: 1 }));
  await putRepos(db, { name: "a" });
  await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
  await db.run(db.k.insertInto("access").values({ login: "maint", role: "maintainer", github_id: 5 }));
  // A full drain's worth of other items waits for a re-read, queued before the comment.
  const t0 = Date.now();
  const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
  await queueSyncRequests(db, Array.from({ length: 100 }, (_, i) => ({ repo: "a", number: 100 + i, event: "issues", requestedAt: at(t0 - 60_000) })));
  // The pull request is in the mirror, read before the comment.
  await db.run(db.k.insertInto("items").values({ repo: "a", number: 3, kind: "pr", state: "OPEN", head_oid: "h1" }));
  const body = `@${SLUG} stop`;
  const comment = {
    action: "created", repository: { full_name: `${TEST_OWNER}/a`, name: "a" }, issue: { number: 3, pull_request: {} },
    comment: { id: 77, body, created_at: new Date(t0 - 5_000).toISOString(), user: { login: "maint", id: 5, type: "User" } },
  };
  await queueDelivery(db, "issue_comment", comment, new Date(t0 - 3_000), SLUG);
  const commandRow = async () => (await db.get(db.k.selectFrom("github_commands").select(["state", "requested_at"]).where("comment_id", "=", 77)))!;
  assert.equal((await commandRow()).state, "queued");

  const pr = {
    __typename: "PullRequest", repository: { name: "a", owner: { login: TEST_OWNER } }, number: 3, title: "t", body: "", url: "u", author: { login: "x" },
    authorAssociation: "NONE", createdAt: "2026-01-01T00:00:00Z", updatedAt: new Date(t0 - 5_000).toISOString(), closedAt: null, state: "OPEN",
    labels: { nodes: [] }, assignees: { nodes: [] }, commentCount: { totalCount: 1 }, comments: { nodes: [] }, headRefOid: "h1", isDraft: false,
    maintainerCanModify: false, mergeable: "MERGEABLE", reviewDecision: null, commits: { nodes: [] },
  };
  // Every read of another item waits at the gate, so the drain stays in its first batch until the gate opens.
  let open: () => void = () => {};
  const gate = new Promise<void>((r) => { open = r; });
  let opened = false, parked = 0;
  const client = () => validating({
    spent: 0, remaining: 5000 as number | null, async sleepUntilReset() {},
    async query(q: string, v: Record<string, unknown>) {
      if (q !== ONE_QUERY) return {};
      if (v.number === 3) return { repository: { issueOrPullRequest: pr } };
      parked++;
      await gate;
      parked--;
      return { repository: { issueOrPullRequest: null } };
    },
  });
  const runner = new Runner({
    db, dbTarget: dbFile, logs: join(dir, "logs"), killAfterMs: 2000, log: () => {}, detect: async () => ({ proposals: [], logs: [] }),
    github: {
      client,
      commands: {
        slug: SLUG,
        comment: async () => ({ kind: "ok", authorId: 5, body }),
        permission: async () => ({ kind: "ok", permission: "write" }),
        pr: async () => ({ head: "h1", opened: "2026-01-01T00:00:00Z", changed: false }),
        exec: async () => ({ code: 0, stdout: "", stderr: "" }),
        mint: async () => "token",
      },
    },
  });
  // The re-read lane drains the queue beside the runner, as the periodic process does.
  const lanes = new AbortController();
  const draining = runLanes(db, { signal: lanes.signal, lanes: ["reread"], clients: { reread: client() }, log: () => {} });
  try {
    let settled: { state: string; parked: number; opened: boolean } | null = null;
    for (const end = Date.now() + 60_000; Date.now() < end && !settled;) {
      await runner.tick();
      const row = await commandRow();
      if (row.state !== "queued") settled = { state: row.state, parked, opened };
      else await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(settled, "the command was carried out");
    assert.ok(!settled.opened && settled.parked > 0, "the drain was still reading when the command was settled");
    const read = await db.get(db.k.selectFrom("item_reads").select("synced_at").where("repo", "=", "a").where("number", "=", 3));
    assert.ok(read && Date.parse(read.synced_at) > Date.parse((await commandRow()).requested_at), "the command's own item was read after the comment arrived");
  } finally {
    opened = true;
    open();
    // The drain finishes once its reads are answered.
    for (const end = Date.now() + 60_000; Date.now() < end;) {
      if (!(await db.get(db.k.selectFrom("sync_requests").select("number").where("number", ">=", 100).limit(1)))) break;
      await runner.tick();
      await new Promise((r) => setTimeout(r, 100));
    }
    lanes.abort();
    await draining;
    await runner.stop();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a command on an issue the mirror holds waits for its core row while a read of the item is queued", async () => {
  const dir = mkdtempSync(join(SCRATCH, "runner-commands-"));
  const dbFile = join(dir, "m.db");
  const db = await connectDb(dbFile);
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "a", added_by: "t", added_at: "x", pipeline: 1 }));
  await putRepos(db, { name: "a" });
  await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
  await db.run(db.k.insertInto("access").values({ login: "maint", role: "maintainer", github_id: 5 }));
  // The drain of the periodic process stored the issue's row; the item core has not applied its events yet, and the drain keeps
  // the request until it has.
  const t0 = Date.now();
  await db.run(db.k.insertInto("items").values({ repo: "a", number: 4, kind: "issue", state: "OPEN" }));
  await queueSyncRequests(db, [{ repo: "a", number: 4, event: "issues", requestedAt: new Date(t0 - 60_000).toISOString().replace(/\.\d+Z$/, "Z") }]);
  const body = `@${SLUG} stop`;
  const comment = {
    action: "created", repository: { full_name: `${TEST_OWNER}/a`, name: "a" }, issue: { number: 4 },
    comment: { id: 78, body, created_at: new Date(t0 - 5_000).toISOString(), user: { login: "maint", id: 5, type: "User" } },
  };
  await queueDelivery(db, "issue_comment", comment, new Date(t0 - 3_000), SLUG);
  const state = async () => (await db.get(db.k.selectFrom("github_commands").select("state").where("comment_id", "=", 78)))!.state;
  const runner = new Runner({
    db, dbTarget: dbFile, logs: join(dir, "logs"), killAfterMs: 2000, log: () => {}, detect: async () => ({ proposals: [], logs: [] }),
    github: {
      client: () => validating({ spent: 0, remaining: 5000 as number | null, async sleepUntilReset() {}, async query() { return {}; } }),
      commands: {
        slug: SLUG,
        comment: async () => ({ kind: "ok", authorId: 5, body }),
        permission: async () => ({ kind: "ok", permission: "write" }),
        pr: async () => ({ head: "h1", opened: "2026-01-01T00:00:00Z", changed: false }),
        exec: async () => ({ code: 0, stdout: "", stderr: "" }),
        mint: async () => "token",
      },
    },
  });
  try {
    for (let i = 0; i < 3; i++) await runner.tick();
    assert.equal(await state(), "queued", "the command waits while the item's core row is missing and a read is queued");
    await ensureItemRow(db, { repo: "a", number: 4 }, "issue", new Date(t0).toISOString());
    for (const end = Date.now() + 30_000; Date.now() < end && (await state()) === "queued";) {
      await runner.tick();
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.notEqual(await state(), "queued", "the command went on once the core row existed");
  } finally {
    await runner.stop();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
