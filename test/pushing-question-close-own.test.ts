// A pushing kind's decision in words becomes a question whose options run the task again, and AutoCraft closes its own batch PR while the global switch is off.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ciFixKind } from "../src/task/kinds/ci-fix.ts";
import type { SessionReport, Task } from "../src/task/contract.ts";
import { guardRepo } from "../src/github/guard.ts";
import { ghClosePr, ghComment } from "../src/github/write.ts";
import type { Exec } from "../src/github/git.ts";
import { world } from "./world-db.ts";

const task: Task = {
  id: 1, item: { repo: "app", number: 7 }, kind: "ci-fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "sha7",
  state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null,
  createdAt: "2026-01-01T00:00:00Z", endedAt: null,
};
const decision = (question: unknown): SessionReport => ({ outcome: "needs-decision", summary: "The fix changes what the check tests.", question } as SessionReport);

test("a ci-fix decision whose options are words is a question whose options run the ci-fix again with them, the first recommended; one with no question text keeps what the model sent", async () => {
  const plain = ciFixKind.end(task, decision("Should the check on main change instead of the test?"));
  assert.equal(plain.end === "outcome" && plain.outcome, "needs-decision");

  const worded = ciFixKind.end(task, decision({ text: "Which side should change?", recommendation: "change the test to match main", options: [{ label: "Change the test", commands: "make the test read the new file" }] }));
  assert.ok(worded.end === "outcome" && worded.outcome === "needs-decision");
  const q = worded.result!.question!;
  assert.deepEqual(q.options, [{ label: "Change the test", commands: [{ word: "answer", instructions: "Change the test" }] }]);
  assert.deepEqual(q.recommendation, q.options[0]!.commands, "a yes runs the first option");

  const sent = { options: [{ label: "Change the test" }] };
  const unread = ciFixKind.end(task, decision(sent));
  assert.ok(unread.end === "outcome" && unread.outcome === "failed");
  assert.deepEqual(unread.result?.unreadQuestion, sent);
});

test("AutoCraft's own batch PR closes while the global switch is off, with its audit entry, and the grant makes no other write", async () => {
  const db = (await (await (await (await world()).repo()).pr(1)).pipeline(false)).db;
  assert.ok("refused" in await guardRepo(db, "app", null, "pipeline"));
  const g = await guardRepo(db, "app", "close-own", "pipeline");
  assert.ok(!("refused" in g));
  const calls: string[][] = [];
  const exec: Exec = async (cmd, args) => { calls.push([cmd, ...args]); return { code: 0, stdout: "", stderr: "" }; };
  const w = { db, login: "batch" };
  const r = await ghClosePr(w, g, exec, { repo: "app", number: 1 }, { by: "fixed" }, "Closing: this batch ended.");
  assert.equal(r.code, 0);
  assert.ok(calls.some((c) => c.includes("close") && c.includes("1")));
  const audit = await db.prepare("SELECT action FROM audit WHERE target LIKE ?").all("%#1");
  assert.ok(audit.some((a) => a.action === "batch-pr-close"));
  await assert.rejects(ghComment(w, g, exec, "comment", { repo: "app", number: 1, pr: true }, { by: "fixed" }, "hello"));
});
