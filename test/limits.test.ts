// The token bucket spends several tokens at once: a whole batch is charged or none of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TokenBucket } from "../src/dash/server/limits.ts";

test("a batch spends its size from the bucket, waits while it does not fit, and leaves other keys alone", () => {
  const now = 1_000_000;
  const b = new TokenBucket(200, 2);
  assert.equal(b.take("a", 200, now), 0, "a full batch fits a full bucket");
  assert.ok(b.take("a", 1, now) >= 1, "then even one item waits");
  const wait = b.take("a", 120, now);
  assert.ok(wait > b.take("a", 1, now), "a larger batch waits longer");
  assert.equal(b.take("a", 120, now + (wait - 1) * 1000) > 0, true, "a refused batch spent nothing, and still waits until its time");
  assert.equal(b.take("a", 120, now + wait * 1000), 0, "after the wait it fits");
  assert.equal(b.take("b", 200, now), 0, "another key has its own budget");
});

test("an amount above the burst waits for a full bucket instead of never fitting", () => {
  const now = 1_000_000;
  const b = new TokenBucket(10, 1);
  assert.equal(b.take("a", 25, now), 0);
  const wait = b.take("a", 25, now);
  assert.ok(wait > 0);
  assert.equal(b.take("a", 25, now + wait * 1000), 0);
});
