import { test } from "node:test";
import assert from "node:assert/strict";
import { withoutBotBlocks } from "../src/itemtools/server/bot-text.ts";

const start = "<!-- This is an auto-generated comment: release notes by example.invalid -->";
const end = "<!-- end of auto-generated comment: release notes by example.invalid -->";

test("generated blocks are removed and the blank lines they leave collapse", () => {
  assert.equal(withoutBotBlocks(`Fixes the crash.\n\n${start}\n<!-- x-generated:v1 -->\nsummary\n${end}\n\nMore text.`), "Fixes the crash.\n\nMore text.");
  assert.equal(withoutBotBlocks(`a\n${start}\none\n${end}\nb\n${start.toUpperCase()}\ntwo\n${end.toUpperCase()}\nc`), "a\nb\nc");
  assert.equal(withoutBotBlocks(`Intro\n\n${start}\nsummary that never ends\nmore`), "Intro\n\nsummary that never ends\nmore");
  assert.equal(withoutBotBlocks("Plain <!-- note --> body"), "Plain <!-- note --> body");
  assert.equal(withoutBotBlocks(null), "");
});
