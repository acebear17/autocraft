// A PR diff GitHub does not serve after reading the pull request is read from git; one GitHub could not read the pull request for is not.
import { test } from "node:test";
import assert from "node:assert/strict";
import "./scratch.ts";
import { cachedOrGit, orGit, type gitPrDiff } from "../src/task/review/own-diffs.ts";
import type { DiffResult } from "../src/task/review/diff.ts";

const diff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";

/** A git reader that records the commits it was asked for. */
function gitStub(r: DiffResult): { fromGit: typeof gitPrDiff; asked: { head: string; base: string }[] } {
  const asked: { head: string; base: string }[] = [];
  return { asked, fromGit: async (_repo, _number, at) => { asked.push(at); return r; } };
}

test("a failed compare at a known head and base is read from git, and a diff neither gives names both reasons", async () => {
  const at = { head: "c".repeat(40), base: "d".repeat(40) };
  const compare404 = async (): Promise<DiffResult> => ({ ok: false, tooLarge: false, error: "gh: Not Found (HTTP 404)", at });

  const git = gitStub({ ok: true, text: diff });
  assert.deepEqual(await cachedOrGit("demo", 1, at.head, compare404, git.fromGit), { ok: true, text: diff });
  assert.deepEqual(git.asked, [at]);
  // The live head (no head given) takes the same way.
  assert.deepEqual(await orGit(compare404, gitStub({ ok: true, text: diff }).fromGit)("demo", 2), { ok: true, text: diff });

  const gone = await cachedOrGit("demo", 3, at.head, compare404, gitStub({ ok: false, tooLarge: false, error: "commit gone" }).fromGit);
  assert.ok(!gone.ok && !gone.tooLarge && gone.error.includes("HTTP 404") && gone.error.includes("commit gone"), JSON.stringify(gone));
});

test("a pull request GitHub could not read is a read failure as it is, without asking git", async () => {
  const unread: DiffResult = { ok: false, tooLarge: false, error: "the pull request: gh: Not Found (HTTP 404)" };
  const git = gitStub({ ok: true, text: diff });
  assert.deepEqual(await cachedOrGit("demo", 4, "e".repeat(40), async () => unread, git.fromGit), unread);
  assert.deepEqual(await orGit(async () => unread, git.fromGit)("demo", 5), unread);
  assert.deepEqual(git.asked, []);
});

test("a head GitHub found moved on stays a move through the cached read a review makes, without asking git", async () => {
  const moved: DiffResult = { ok: false, tooLarge: false, error: "head moved to ccccccc since eeeeeee", moved: "c".repeat(40) };
  const git = gitStub({ ok: true, text: diff });
  assert.deepEqual(await cachedOrGit("demo", 6, "e".repeat(40), async () => moved, git.fromGit), moved);
  assert.deepEqual(git.asked, []);
});

test("a head GitHub found moved on stays marked through orGit, without asking git", async () => {
  const moved: DiffResult = { ok: false, tooLarge: false, error: "head moved to ccccccc since eeeeeee", moved: "c".repeat(40) };
  const git = gitStub({ ok: true, text: diff });
  assert.deepEqual(await orGit(async () => moved, git.fromGit)("demo", 7, "e".repeat(40)), moved);
  assert.deepEqual(git.asked, []);
});
