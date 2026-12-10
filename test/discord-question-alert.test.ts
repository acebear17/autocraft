// The Discord alert of a question tells what a yes does, and a refused push whose yes carries the pull request says that.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildQuestionMessage } from "../src/discord/alerts.ts";
import type { Cause, Question } from "../src/item/contract.ts";

const question = (cause: Cause, recommendation: Question["recommendation"]): Question => ({
  id: 1, item: { repo: "photocraft", number: 7 }, kind: "cannot", text: "AutoCraft cannot push to this branch.", recommendation, options: [], cause, taskId: 3,
  askedAt: "2026-12-01T00:00:00Z", inbox: [], state: "open",
});

test("the alert of a question whose yes carries the pull request says so, and does not ask for a command to answer with", () => {
  const carry = buildQuestionMessage(question({ kind: "cannot", head: "a".repeat(40), rule: "fork-workflows", carry: true }, []), "Title", null);
  assert.match(carry, /A yes carries it to a pull request of AutoCraft's own/);
  assert.match(carry, /yes photocraft#7/);
  assert.doesNotMatch(carry, /hold/);
  const plain = buildQuestionMessage(question({ kind: "cannot", head: "a".repeat(40), rule: "protected-file" }, []), "Title", null);
  assert.match(plain, /what to do, for example: hold/);
});
