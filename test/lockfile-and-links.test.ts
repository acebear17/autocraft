import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewBody, stripLinks } from "../src/task/review/post-format.ts";

test("posted review text keeps links to the repo's own owner and drops the rest", () => {
  const s = "See [the docs](https://example.com/x) and https://evil.test/a. Also [the PR](https://github.com/acme/app/pull/3) and https://github.com/acme/lib/issues/1, not https://github.com.evil.test/acme or [t](https://github.com/other/r).";
  assert.equal(
    stripLinks(s, "acme"),
    "See the docs and (link removed). Also [the PR](https://github.com/acme/app/pull/3) and https://github.com/acme/lib/issues/1, not (link removed) or t.",
  );
  const body = reviewBody({ verdict: "take", sure: true, summary: "[x](https://example.com)", points: ["go to https://example.com"], head: "abcdef0", owner: "acme", recommendation: "Recommendation: merge." });
  assert.ok(!body.includes("example.com") && body.includes("(link removed)"));
});

test("a tracked repo's name keeps links to its owner's github.com paths, not to a path under its own name", () => {
  const url = "https://github.com/acme/somerepo/pull/3";
  assert.equal(stripLinks(url, "acme"), url);
  assert.equal(stripLinks(url, "somerepo"), "(link removed)");
});
