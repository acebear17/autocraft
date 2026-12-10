import assert from "node:assert/strict";
import { test } from "node:test";
import type { ItemEntry } from "../web/src/api/v2.ts";
import { chatRows } from "../web/src/modules/maintain/core/chatRows.ts";

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 9, min)).toISOString();
const said = (id: string, min: number, text: string): ItemEntry => ({
  id, at: at(min), group: "people", actor: "mira", line: text, cost: null,
  kind: "said", via: "dashboard", text, reply: "Noted.", answers: null, key: null, waiting: false, to: null,
});
const asked = (n: number, min: number, state: "open" | "answered"): ItemEntry => ({
  id: `q${n}`, at: at(min), group: "autocraft", actor: null, line: `Asked: question ${n}`, cost: null,
  kind: "question", question: { id: n, kind: "decision", text: `question ${n}`, yesRuns: [], yesLine: "", options: [], state, askedAt: at(min), answeredBy: null, answerText: null, withdrawnWhy: null },
});
const github = (id: string, min: number): ItemEntry => ({
  id, at: at(min), group: "github", actor: "octo", line: "commented", cost: null, kind: "github", what: "comment", review: null, url: null,
});
const sent = { id: "sent-1", at: at(30) };
const place = (rows: { id: string }[], id: string) => {
  const i = rows.findIndex((r) => r.id === id);
  assert.ok(i >= 0, `${id} is a row`);
  return i;
};

test("the open question sits where it was asked: a later message and a sent one come below it", () => {
  const rows = chatRows([said("e1", 1, "first"), asked(7, 2, "open"), said("e2", 3, "the answer")], [sent], { id: 7, askedAt: at(2) });
  const q = place(rows, "q7");
  assert.equal(rows[q]!.k, "question");
  assert.ok(place(rows, "e1") < q);
  assert.ok(q < place(rows, "e2"));
  assert.ok(q < place(rows, "sent-1"));
});

test("an answered question leaves the chat", () => {
  const rows = chatRows([said("e1", 1, "first"), asked(3, 2, "answered"), asked(7, 4, "open"), said("e2", 5, "later")], [], { id: 7, askedAt: at(4) });
  assert.equal(rows.some((r) => r.id === "q3"), false);
  assert.equal(rows.filter((r) => r.k === "question").length, 1);
});

test("an open question whose entry is not loaded goes above the log when it was asked before the oldest loaded row, else below the log and above sent messages", () => {
  const log = [said("e1", 10, "first"), said("e2", 11, "second")];
  const older = chatRows(log, [sent], { id: 7, askedAt: at(2) });
  assert.ok(place(older, "q7") < place(older, "e1"));
  assert.equal(older[0]!.at, at(10));
  const caughtUp = chatRows(log, [sent], { id: 8, askedAt: at(20) });
  const q = place(caughtUp, "q8");
  assert.ok(place(caughtUp, "e2") < q);
  assert.ok(q < place(caughtUp, "sent-1"));
});

test("a question just asked stays at the bottom of a long chat until the log catches up", () => {
  const rows = chatRows([said("e10", 10, "one"), said("e11", 11, "two")], [], { id: 8, askedAt: at(40) });
  assert.deepEqual(rows.map((r) => r.id), ["e10", "e11", "q8"]);
});

test("GitHub activity on both sides of the open question does not fold across it", () => {
  const rows = chatRows([github("c1", 1), asked(7, 2, "open"), github("c2", 3)], [], { id: 7, askedAt: at(2) });
  const stretches = rows.filter((r) => r.k === "github");
  assert.equal(stretches.length, 2);
  assert.ok(place(rows, "c1") < place(rows, "q7"));
  assert.ok(place(rows, "q7") < place(rows, "c2"));
});
