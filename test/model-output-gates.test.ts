// Model verdicts are read only from a reply that is one JSON value.
import { test } from "node:test";
import assert from "node:assert/strict";
import { wholeReplyJson } from "../src/core/reply-json.ts";

test("a reply is read as one JSON value only", () => {
  assert.equal(wholeReplyJson('{"a":1,"b":{"a":2}}') !== null, true);
  assert.equal(wholeReplyJson(`Quoted: [{"ref":"r#1","kind":"ci-enough","reason":"x"}]\n[{"ref":"r#1","kind":"tests","reason":"y"}]`), null);
});
