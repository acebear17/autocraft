// The login-to-account binding backfill, issue references in posted reviews, and the follow-up fields a report keeps.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { backfillAuthorIds } from "../src/author-ids.ts";
import { stripLinks } from "../src/task/review/post-format.ts";
import { findingsOf } from "../src/task/kinds/review.ts";
import { followUpsOf } from "../src/task/kinds/report.ts";
import { tierKey, tiersOf } from "../src/whitelist.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

test("backfill binds logins with merge history, and a different account under the login is not whitelisted", async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "followups-")), "m.db"));
  await putRepos(db, { name: "r" });
  const ins = async (number: number, author: string) => await db.run(db.k.insertInto("items").values({ repo: "r", number, kind: "pr", state: "MERGED", title: "t", author, created_at: "2026-01-01T00:00:00Z", merged_at: "2026-01-02T00:00:00Z" }));
  for (let i = 1; i <= 6; i++) await ins(i, "old-dev");
  const asked: string[] = [];
  // A login whose PRs have no stored id and whose account is gone: bound to the sentinel, so a new holder of the login is another person.
  for (let i = 7; i <= 8; i++) await ins(i, "gone-dev");
  const client = { spent: 0, remaining: null, async query(q: string, v: Record<string, unknown>) {
    asked.push(q);
    const by = (i: number) => ({ pullRequest: { author: v[`k${i}`] === 1 ? { __typename: "User", databaseId: 42 } : null } });
    return { p0: by(0), p1: by(1) };
  } };
  assert.equal(await backfillAuthorIds(db, client), 2);
  assert.equal(asked.length, 1);
  assert.equal(await backfillAuthorIds(db, client), 0);
  assert.equal(asked.length, 1, "nothing missing: no GitHub call");
  const tier = async (id: number) => (await tiersOf(db, [{ login: "old-dev", id }])).get(tierKey({ login: "old-dev", id }));
  assert.equal(await tier(42), "whitelisted");
  assert.equal(await tier(7), "not");
  assert.equal((await tiersOf(db, [{ login: "gone-dev", id: 5 }])).get(tierKey({ login: "gone-dev", id: 5 })), "not");
});

test("review text keeps code and hex colours, and reads real references as plain numbers", () => {
  assert.equal(stripLinks("fixes #12 and acme/x#34, GH-5"), "fixes issue 12 and issue 34, issue 5");
  assert.equal(stripLinks("colour `#123456` and #12345678 and #1a2b3c"), "colour `#123456` and #12345678 and #1a2b3c");
});

test("a finding keeps a severity it names, any case, and a follow-up keeps its file, a line only with a file, and its severity", () => {
  const read = findingsOf([
    { title: "Loops on a closed PR", detail: "d", class: null, severity: "HIGH", file: "src/a.ts", line: 3 },
    { title: "Retries twice", detail: "d", class: null, severity: " medium " },
    { title: "Log wording", detail: "d", class: null, severity: "low" },
    { title: "Typo", detail: "d", class: null, severity: "trivial" },
  ]);
  assert.deepEqual(read.map((f) => f.severity), ["high", "medium", "low", undefined], "a word that names no severity is dropped");
  const fus = followUpsOf({
    outcome: "pushed", summary: "s",
    followUps: [
      { title: "Stalls on retry", body: "b", file: "/work/src/src/q.ts", line: 40, severity: "Medium" } as never,
      { title: "No file", body: "b", line: 7 } as never,
      { title: "Bad severity", body: "b", file: "src/r.ts", line: -1, severity: "urgent" } as never,
    ],
  })!;
  assert.deepEqual(fus[0], { title: "Stalls on retry", body: "b", file: "src/q.ts", line: 40, severity: "medium" });
  assert.equal(fus[1]!.line, undefined, "a line without a file is dropped");
  assert.deepEqual([fus[2]!.file, fus[2]!.line, fus[2]!.severity], ["src/r.ts", undefined, undefined]);
});
