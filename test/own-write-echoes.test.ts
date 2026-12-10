// AutoCraft's own assignments and status comments reach the mirror from GitHub's answer to the write, as its label writes do: the
// write's own webhook delivery then queues no re-read of the item, while the same event from someone else, or a comment the mirror
// holds with another body, still does (src/github/claim.ts, src/prstatus/write.ts, src/github/webhooks.ts holdsOwnChange).
import assert from "node:assert/strict";
import { test } from "node:test";
import { testDatabase } from "./test-db.ts";
import { TEST_OWNER } from "./helpers/repos.ts";
import { validating } from "./gql.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import { queryDb } from "../src/db/query-db.ts";
import type { Db } from "../src/db/index.ts";
import { ensureItemRow, writeItemRow } from "../src/data/item/index.ts";
import { guardRepo } from "../src/github/guard.ts";
import { claimItem, pullRequestInfo, releaseItem } from "../src/github/claim.ts";
import { queueDelivery } from "../src/github/webhooks.ts";
import { writeSetting } from "../src/data/control/index.ts";
import { MENTION_KEY } from "../src/github/slugs.ts";
import { writeStatusComment } from "../src/prstatus/write.ts";
import type { Exec } from "../src/github/exec.ts";
import type { Effect, EffectRow } from "../src/effects/contract.ts";

const AT = "2026-12-01T08:00:00.000Z";
const SLUG = "autocraft-test";
const BOT = `${SLUG}[bot]`;
const ME = { id: "U1", login: "pipeline-bot" };

async function world(t: Awaited<ReturnType<typeof testDatabase>>, updatedAt = "2026-12-01T09:00:00Z"): Promise<Db> {
  const db = await t.open({ app: true });
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.tracked_repos").values({ name: "app", added_by: "op", added_at: AT, pipeline: 1 }));
  await q.run(q.k.insertInto("main.repos").values({ name: "app", owner: TEST_OWNER, default_branch: "main" }).onConflict((oc) => oc.column("name").doUpdateSet({ owner: TEST_OWNER, default_branch: "main" })));
  await reloadRepoOwners(db);
  await q.run(q.k.insertInto("main.items").values({ repo: "app", number: 1, kind: "pr", state: "OPEN", updated_at: updatedAt, assignees: "[]", comments_count: 0, detail_level: "full" }));
  return db;
}

const stored = async (db: Db) => {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("main.items").select(["updated_at", "assignees", "comments_count"]).where("repo", "=", "app").where("number", "=", 1)))!;
};
const requests = async (db: Db): Promise<number> => {
  const q = queryDb(db);
  const n = (await q.all(q.k.selectFrom("main.sync_requests").select("number"))).length;
  await q.run(q.k.deleteFrom("main.sync_requests"));
  return n;
};

test("an assignment and an unassignment AutoCraft made queue no re-read when their deliveries arrive; someone else's do", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t);
    const g = await guardRepo(db, "app", "status", "pipeline", undefined, { members: [{ ok: true }] });
    if ("refused" in g) assert.fail(g.refused);
    // GitHub: the PR is at 09:00 with nobody assigned; each assignment moves it on by a minute.
    let assignees: string[] = [], updatedAt = "2026-12-01T09:00:00Z";
    const gh = validating({
      spent: 0, remaining: 5000 as number | null,
      async query(query: string) {
        const after = { updatedAt, assignees: { nodes: assignees.map((login) => ({ login })) } };
        if (query.includes("addAssigneesToAssignable")) {
          assignees = [ME.login]; updatedAt = "2026-12-01T09:01:00Z";
          return { addAssigneesToAssignable: { assignable: { updatedAt, assignees: { nodes: [{ login: ME.login }] } } } };
        }
        if (query.includes("removeAssigneesFromAssignable")) {
          assignees = []; updatedAt = "2026-12-01T09:02:00Z";
          return { removeAssigneesFromAssignable: { assignable: { updatedAt, assignees: { nodes: [] } } } };
        }
        return { repository: { pullRequest: { id: "PR1", state: "OPEN", ...after } } };
      },
    });
    const w = { db, login: "core", mint: async () => "token", appClient: () => gh };
    const delivery = (action: string, sender: string) => ({ action, repository: { full_name: `${TEST_OWNER}/app`, name: "app" }, pull_request: { number: 1, updated_at: updatedAt }, sender: { login: sender } });

    assert.ok(await claimItem(w, g, gh, "app", 1, (await pullRequestInfo(gh, TEST_OWNER, "app", 1))!, ME));
    assert.deepEqual(await stored(db), { updated_at: "2026-12-01T09:01:00Z", assignees: JSON.stringify([ME.login]), comments_count: 0 }, "the mirror took the assignment and its update time");
    assert.equal(await queueDelivery(db, "pull_request", delivery("assigned", BOT), new Date(), SLUG), 0);
    assert.equal(await requests(db), 0);
    assert.equal(await queueDelivery(db, "pull_request", delivery("assigned", "alice"), new Date(), SLUG), 1, "someone else's assignment is read");
    await requests(db);

    assert.ok(await releaseItem(w, g, gh, "app", 1, await pullRequestInfo(gh, TEST_OWNER, "app", 1), ME));
    assert.deepEqual(await stored(db), { updated_at: "2026-12-01T09:02:00Z", assignees: "[]", comments_count: 0 });
    assert.equal(await queueDelivery(db, "pull_request", delivery("unassigned", BOT), new Date(), SLUG), 0);
    assert.equal(await queueDelivery(db, "pull_request", delivery("unassigned", "alice"), new Date(), SLUG), 1);
  } finally {
    await t.close();
  }
});

test("a status comment AutoCraft posted and then edited queues no re-read when its deliveries arrive; another body or sender does", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t);
    const item = { repo: "app", number: 1 };
    const row = await ensureItemRow(db, item, "pr", AT);
    assert.ok(await writeItemRow(db, { ...row, state: "working", goal: "review", started: { login: "maint", at: AT, via: "github" } }, row.version));
    // GitHub: the PR is at 09:00; the comment is posted at 09:05, which moves the PR's update time to it.
    const comment = (body: string) => ({ id: 77, node_id: "IC_77", body, created_at: "2026-12-01T09:05:00Z", html_url: "https://github.com/storytold/app/pull/1#issuecomment-77", author_association: "NONE", user: { login: BOT, type: "Bot" } });
    const exec: Exec = async (_cmd, args, opts) => {
      if (args.includes(".updated_at")) return { code: 0, stdout: "2026-12-01T09:00:00Z\n", stderr: "" };
      return { code: 0, stdout: JSON.stringify(comment(opts?.input ?? "")), stderr: "" };
    };
    const effect = (line: string): Extract<Effect, { kind: "status-comment" }> => ({ item, as: null, key: `status:${line}`, kind: "status-comment", line, body: line, person: true, final: false, issue: false });
    const o = { exec, mint: async () => "token" };
    const delivery = (action: string, body: string, sender = BOT) => ({
      action, repository: { full_name: `${TEST_OWNER}/app`, name: "app" }, issue: { number: 1, pull_request: {}, updated_at: "2026-12-01T09:05:00Z" },
      comment: { id: 77, node_id: "IC_77", body, user: { login: sender, type: sender === BOT ? "Bot" : "User" } }, sender: { login: sender },
    });

    assert.deepEqual(await writeStatusComment(db, effect("Working."), { id: 1 } as EffectRow, o), { commentId: "77" });
    assert.deepEqual(await stored(db), { updated_at: "2026-12-01T09:05:00Z", assignees: "[]", comments_count: 1 }, "the mirror took the comment's count and time");
    const posted = (await queryDb(db).get(queryDb(db).k.selectFrom("main.comments").select("body").where("id", "=", "IC_77")))?.body ?? "";
    assert.ok(posted.endsWith("Working."), "the mirror holds the comment as posted");
    assert.equal(await queueDelivery(db, "issue_comment", delivery("created", posted), new Date(), SLUG), 0);
    assert.equal(await requests(db), 0);
    assert.equal(await queueDelivery(db, "issue_comment", delivery("created", `${posted} and more`), new Date(), SLUG), 1, "a body the mirror does not hold is read");
    await requests(db);

    assert.deepEqual(await writeStatusComment(db, effect("Merged."), { id: 2 } as EffectRow, o), { commentId: "77" });
    const edited = (await queryDb(db).get(queryDb(db).k.selectFrom("main.comments").select("body").where("id", "=", "IC_77")))?.body ?? "";
    assert.ok(edited.endsWith("Merged."), "the mirror holds the edited comment");
    assert.equal((await stored(db)).comments_count, 1, "an edit adds no comment");
    assert.equal(await queueDelivery(db, "issue_comment", delivery("edited", edited), new Date(), SLUG), 0);
    assert.equal(await queueDelivery(db, "issue_comment", delivery("edited", edited, "alice"), new Date(), SLUG), 1, "someone else's edit is read");
  } finally {
    await t.close();
  }
});

/** A status-comment write for item #1 of `world`, posted at 09:05 on a PR GitHub held at `before`. */
async function postStatus(db: Db, before: string, line: string): Promise<void> {
  const item = { repo: "app", number: 1 };
  const row = await ensureItemRow(db, item, "pr", AT);
  assert.ok(await writeItemRow(db, { ...row, state: "working", goal: "review", started: { login: "maint", at: AT, via: "github" } }, row.version));
  const exec: Exec = async (_cmd, args, opts) => {
    if (args.includes(".updated_at")) return { code: 0, stdout: `${before}\n`, stderr: "" };
    return { code: 0, stdout: JSON.stringify({ id: 77, node_id: "IC_77", body: opts?.input ?? "", created_at: "2026-12-01T09:05:00Z", html_url: "u", author_association: "NONE", user: { login: BOT, type: "Bot" } }), stderr: "" };
  };
  const effect: Extract<Effect, { kind: "status-comment" }> = { item, as: null, key: "status:1", kind: "status-comment", line, body: line, person: true, final: false, issue: false };
  await writeStatusComment(db, effect, { id: 1 } as EffectRow, { exec, mint: async () => "token" });
}

test("a status comment posted in the same second as the item's last update still counts in the mirror", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t, "2026-12-01T09:05:00Z");
    await postStatus(db, "2026-12-01T09:05:00Z", "Working.");
    assert.deepEqual(await stored(db), { updated_at: "2026-12-01T09:05:00Z", assignees: "[]", comments_count: 1 });
  } finally {
    await t.close();
  }
});

test("the stored status comment is marked as addressing the pipeline by the configured mention name", async () => {
  const t = await testDatabase("", "sqlite");
  try {
    const db = await world(t);
    await writeSetting(db, MENTION_KEY, "helper");
    await postStatus(db, "2026-12-01T09:00:00Z", "Reply @helper to go on.");
    const q = queryDb(db);
    assert.equal((await q.get(q.k.selectFrom("main.comments").select("mentions_pipeline").where("id", "=", "IC_77")))?.mentions_pipeline, 1);
  } finally {
    await t.close();
  }
});
