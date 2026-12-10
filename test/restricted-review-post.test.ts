// A review that ran on its author's own restricted Task Runner (src/remote/restricted.ts) is posted as that author with their GitHub
// App user authorization, never with AutoCraft's own identity; without an authorization, or once the runner is no longer connected
// (removed, or its Discord account linked to another login), nothing is posted.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Effect, EffectRow } from "../src/effects/contract.ts";
import { coreWriters } from "../src/effects/writers.ts";
import { ensureItemRow, loadItemRow, writeItemRow } from "../src/data/item/index.ts";
import type { Exec } from "../src/github/exec.ts";
import { reloadRepoOwners } from "../src/repos.ts";
import { testDatabase } from "./test-db.ts";

const AT = "2026-12-09T10:00:00.000Z";
const item = { repo: "demo", number: 7 };
const LEE = { login: "lee", at: AT, via: "discord" as const };

test("a restricted review posts with its author's authorization while their runner is connected, never as the app, and nothing otherwise", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES ('demo', 'op', ?, 1)").run(AT);
  await db.prepare("INSERT INTO repos (name, owner, default_branch, visibility) VALUES ('demo', 'acme', 'main', 'public')").run();
  await reloadRepoOwners(db);
  await db.prepare("INSERT INTO items (repo, number, kind, state, head_oid, author, title) VALUES ('demo', 7, 'pr', 'OPEN', 'aaa', 'lee', 'Fix it')").run();
  await db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  await ensureItemRow(db, item, "pr", AT);
  const row0 = (await loadItemRow(db, item))!;
  await writeItemRow(db, { ...row0, state: "working", goal: "review", started: LEE }, row0.version);

  // AutoCraft's own transport: any use of it for the review is a failure of the test.
  const appCalls: string[][] = [];
  const appExec: Exec = async (_cmd, args) => { appCalls.push(args); return { code: 0, stdout: "", stderr: "" }; };
  const userCalls: { login: string; args: string[] }[] = [];
  const userExec = (login: string): Exec => async (_cmd, args) => { userCalls.push({ login, args }); return { code: 0, stdout: "https://github.com/acme/demo/pull/7#issuecomment-1\n", stderr: "" }; };

  const e: Effect = { item, as: "lee", key: "own-review:demo#7:41", kind: "comment", body: "The change is sound.", note: { kind: "review", model: null }, own: { replyRef: null } };
  const effectRow = (id: number): EffectRow => ({ id, effect: e, state: "pending", tries: 0, nextAt: AT, createdAt: AT, doneAt: null, error: null, result: null });

  const authorized = coreWriters({ exec: appExec, userLane: async (_db, login) => ({ exec: userExec(login) }) });
  // An authorization alone posts nothing: lee has no restricted Task Runner connected.
  const noRunner = await authorized.comment!(db, e as Extract<Effect, { kind: "comment" }>, effectRow(0));
  assert.equal((noRunner as { posted?: boolean }).posted, false);
  assert.equal(userCalls.length, 0);
  await db.prepare("INSERT INTO discord_links (user_hash, login, linked_at, source) VALUES ('h-lee', 'lee', ?, 'verify')").run(AT);
  await db.prepare("INSERT INTO mcp_tokens (login, token_hash, label, kind, can_run, created_at, expires_at, restricted, discord_user) VALUES ('lee', 'th', 'laptop', 'runner', 1, ?, ?, 1, 'h-lee')").run(AT, new Date(Date.now() + 86_400_000).toISOString());

  const out = await authorized.comment!(db, e as Extract<Effect, { kind: "comment" }>, effectRow(1));
  assert.deepEqual(userCalls.map((c) => [c.login, c.args.slice(0, 3)]), [["lee", ["pr", "comment", "7"]]], "posted once with lee's own transport");
  assert.deepEqual(appCalls, [], "AutoCraft's own transport is never used");
  assert.equal((out as { as?: string }).as, "lee");
  const audits = await db.prepare("SELECT login, action, details FROM audit WHERE action = 'core-own-review'").all() as { login: string; action: string; details: string }[];
  assert.equal(audits.length, 1);
  assert.match(audits[0]!.details, /user:lee/, "the audit records the author's identity");
  assert.doesNotMatch(audits[0]!.details, /"as":"app"/);

  // Once the runner's Discord account is linked to another login, nothing is posted.
  userCalls.length = 0;
  await db.prepare("UPDATE discord_links SET login = 'someone' WHERE user_hash = 'h-lee'").run();
  const relinked = await authorized.comment!(db, e as Extract<Effect, { kind: "comment" }>, effectRow(3));
  assert.equal((relinked as { posted?: boolean }).posted, false);
  assert.equal(userCalls.length, 0);
  await db.prepare("UPDATE discord_links SET login = 'lee' WHERE user_hash = 'h-lee'").run();

  // Without an authorization nothing is posted, on either transport.
  userCalls.length = 0;
  const unauthorized = coreWriters({ exec: appExec, userLane: async () => null });
  const none = await unauthorized.comment!(db, e as Extract<Effect, { kind: "comment" }>, effectRow(2));
  assert.equal((none as { posted?: boolean }).posted, false);
  assert.deepEqual(userCalls, []);
  assert.deepEqual(appCalls, []);
  await t.close();
});
