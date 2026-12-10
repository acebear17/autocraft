// Writes that create content on GitHub are paced per (identity, repo owner): over the minute budget a write waits for the window, a wait past the bound refuses the write without a row, and operator presses are exempt. Writes that edit or change existing things are never held back.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { addLabels, assignTo, closeItem, createLabel, ghComment, PACE_PER_MINUTE, redeliverWebhook, WritePacedError, type Writer } from "../src/github/write.ts";
import type { Grant } from "../src/github/guard.ts";
import type { Querier } from "../src/mirror.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });

async function setup(as: string, repoIdentity = "app", failing = false) {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "write-pacing-")), "t.db"));
  await putRepos(db, { name: "app1" });
  if (repoIdentity === "app") await db.run(db.k.insertInto("main.settings").values({ key: "github_identity", value: "app" }));
  let t = Date.parse("2026-01-01T00:00:00Z");
  const sleeps: number[] = [];
  const w: Writer = { db, login: "t", mint: async () => "tok", appClient: () => q, now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; } };
  const q = { query: async () => { if (failing) throw new Error("You have exceeded a secondary rate limit"); return { addComment: { commentEdge: { node: { url: "u" } } } }; } } as unknown as Querier;
  const g = { scope: "item", repo: "app1", number: 1, as } as unknown as Grant;
  // A write that creates content (a label), and writes that only change existing things.
  const post = () => createLabel(w, g as never, q, "app1", "r1", { name: "n", color: "fff", description: "" });
  const assign = () => assignTo(w, g, q, { repo: "app1", number: 1, id: "x" }, { id: "u", login: "bot" });
  const closeIt = () => closeItem(w, g as never, q, { repo: "app1", number: 1, id: "x", pr: false });
  const comment = (action: string) => ghComment(w, g as never, async () => ({ code: 0, stdout: "https://x/y#c", stderr: "" }), action, { repo: "app1", number: 1, pr: false }, { by: "fixed" }, "text");
  const rows = async () => (await db.get(db.k.selectFrom("audit").select((eb) => eb.fn.countAll<number>().as("n")).where("action", "in", ["label-create", "act-close"])))!.n;
  return { w, post, assign, closeIt, comment, rows, sleeps, advance: (ms: number) => { t += ms; } };
}

test("a write over the minute budget waits for the window and is recorded once", async () => {
  const s = await setup("app");
  for (let i = 0; i < PACE_PER_MINUTE; i++) await s.post();
  s.advance(50_000);
  await s.post();
  assert.deepEqual(s.sleeps, [10_000]);
  assert.equal(await s.rows(), PACE_PER_MINUTE + 1);
});

test("a write that would wait past the bound is refused and records nothing", async () => {
  const s = await setup("app");
  for (let i = 0; i < PACE_PER_MINUTE; i++) await s.post(); // the window frees in 60 s, past the 15 s bound
  await assert.rejects(s.post(), WritePacedError);
  assert.equal(await s.rows(), PACE_PER_MINUTE);
  assert.equal(s.sleeps.length, 0);
});

test("operator identities are not paced", async () => {
  const s = await setup("user:alice");
  for (let i = 0; i < PACE_PER_MINUTE + 5; i++) await s.closeIt();
  assert.equal(s.sleeps.length, 0);
  assert.equal(await s.rows(), PACE_PER_MINUTE + 5);
});

test("after a secondary-limit failure the key waits until 60 s after it", async () => {
  const s = await setup("app", "app", true);
  await assert.rejects(s.post(), /secondary rate limit/);
  s.advance(50_000);
  await assert.rejects(s.post(), /secondary rate limit/); // waited 10 s, then wrote (and failed again)
  assert.deepEqual(s.sleeps, [10_000]);
  assert.equal(await s.rows(), 2);
});

test("bulk status comments stop at half the hourly budget while other writes continue", async () => {
  const s = await setup("app", "box");
  for (let i = 0; i < 250; i++) {
    s.advance(14_000);
    await s.post();
  }
  await assert.rejects(s.comment("pr-status-comment"), WritePacedError);
  await s.post();
});

test("edits, assignments, label changes and closes never wait, even with the budget full of comments", async () => {
  const s = await setup("app");
  for (let i = 0; i < PACE_PER_MINUTE; i++) await s.post();
  await assert.rejects(s.post(), WritePacedError);
  for (let i = 0; i < 5; i++) {
    await s.assign();
    await s.closeIt();
  }
  const labels = (n: number) => addLabels(s.w, { query: async () => ({ m0: { id: "x" } }) } as unknown as Querier, "app1", [{ number: n, id: "x", labelIds: ["l"], names: ["a"], g: { scope: "item", repo: "app1", number: n, as: "app" } as never }], (f) => f(), {});
  await labels(1);
  assert.equal(s.sleeps.length, 0);
});

test("a comment waits when the budget is full, and a comment edit does not", async () => {
  const s = await setup("app", "box");
  for (let i = 0; i < PACE_PER_MINUTE; i++) await s.comment("core-comment");
  await assert.rejects(s.comment("core-comment"), WritePacedError);
  await s.comment("core-comment-edit");
  assert.equal(s.sleeps.length, 0);
});

test("writes that create no content are neither paced nor counted against the budget", async () => {
  const server = createServer((_req, res) => { res.statusCode = 202; res.end("{}"); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const app = { clientId: "c", privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), owner: { login: "o" } } as never;
    const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const s = await setup("app");
    for (let i = 0; i < PACE_PER_MINUTE * 2; i++) await redeliverWebhook(s.w, { app, id: String(i), guid: `g${i}`, event: "issues", apiBase });
    assert.equal(s.sleeps.length, 0);
    await s.post(); // the key's budget is untouched by the redeliveries
    assert.equal(s.sleeps.length, 0);
    for (let i = 0; i < PACE_PER_MINUTE - 1; i++) await s.post();
    await assert.rejects(s.post(), WritePacedError); // content-creating writes fill it
  } finally { server.close(); }
});
