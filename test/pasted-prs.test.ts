// The Landing queue page's paste box (web/src/lib/pastedPrs.ts): every PR a pasted text names, each once, in any layout, and what it
// could not read or may not merge set apart. Repos are bare names with their owners apart, as /api/me and /api/repos/owners give them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readPrs } from "../web/src/lib/pastedPrs.ts";

const owners: Record<string, string> = { photocraft: "storytold", "craft-libs": "storytold" };
const ownerOf = (repo: string): string | null => owners[repo] ?? null;
const mine = ["photocraft", "craft-libs"];

test("links and repo#N refs in any layout are read once each; other repos and words are set apart", () => {
  const text = `https://github.com/storytold/photocraft/pull/20076
    craft-libs#5302, https://github.com/storytold/craft-libs/pull/5302/files
    wordcraft#9 and some words`;
  const { prs, skipped } = readPrs(text, mine, ownerOf);
  assert.deepEqual(prs, [{ repo: "photocraft", number: 20076 }, { repo: "craft-libs", number: 5302 }]);
  assert.equal(skipped.length, 4, "wordcraft#9 (not run by the sender), and, some, words");
  assert.ok(skipped[0]!.startsWith("wordcraft#9"));
});

test("a link and an owner/repo#N ref of a repo the sender runs are read, and give the bare repo", () => {
  const r = readPrs("https://github.com/storytold/photocraft/pull/20076 storytold/photocraft#5", mine, ownerOf);
  assert.deepEqual(r.prs, [{ repo: "photocraft", number: 20076 }, { repo: "photocraft", number: 5 }]);
  assert.equal(r.skipped.length, 0);
});

test("a bare number needs the repo unless the sender runs one", () => {
  assert.deepEqual(readPrs("#12 13", ["photocraft"], ownerOf).prs, [{ repo: "photocraft", number: 12 }, { repo: "photocraft", number: 13 }]);
  const two = readPrs("#12", mine, ownerOf);
  assert.equal(two.prs.length, 0);
  assert.equal(two.skipped.length, 1);
});

test("a link names its owner: another owner's repo with the same name is not the sender's", () => {
  const other = readPrs("https://github.com/other/craft-libs/pull/5 other/craft-libs#5", mine, ownerOf);
  assert.equal(other.prs.length, 0);
  assert.equal(other.skipped.length, 2);
});

test("the owner is matched ignoring case", () => {
  assert.deepEqual(readPrs("https://github.com/Storytold/craft-libs/pull/5 STORYTOLD/craft-libs#6", mine, ownerOf).prs,
    [{ repo: "craft-libs", number: 5 }, { repo: "craft-libs", number: 6 }]);
});

test("a repo whose owner is not known matches no owner-qualified ref, but still its short name", () => {
  const r = readPrs("storytold/wordcraft#3 https://github.com/storytold/wordcraft/pull/4 wordcraft#5", ["wordcraft", ...mine], ownerOf);
  assert.deepEqual(r.prs, [{ repo: "wordcraft", number: 5 }]);
  assert.equal(r.skipped.length, 2);
});

test("a short name that two of the given repos share is not guessed; owner/repo#N still picks one", () => {
  const same = ["storytold/craft-libs", "other/craft-libs"];
  const r = readPrs("craft-libs#5 other/craft-libs#5", same);
  assert.deepEqual(r.prs, [{ repo: "other/craft-libs", number: 5 }]);
  assert.equal(r.skipped.length, 1);
  assert.ok(r.skipped[0]!.startsWith("craft-libs#5"));
});

test("PR number 0 is set apart, so the server does not refuse the whole request", () => {
  const r = readPrs("#0 https://github.com/storytold/photocraft/pull/0 #7", ["photocraft"], ownerOf);
  assert.deepEqual(r.prs, [{ repo: "photocraft", number: 7 }]);
  assert.equal(r.skipped.length, 2);
});
