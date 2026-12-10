// A PR's landing (src/data/landing, PrFacts.landing): the records an older release kept in task results are copied once each,
// rows written during a rollout are caught later, and the fact drops a refusal that no longer holds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { copyLandingRecords } from "../src/db/landing-records.ts";
import { loadLanding } from "../src/data/landing/index.ts";
import { insertTask, moveTask } from "../src/data/task/index.ts";
import { landingOf } from "../src/item/facts.ts";
import type { TaskResult } from "../src/task/contract.ts";
import { connectDb } from "./helpers/raw-db.ts";

const item = { repo: "app", number: 4 };
const at = (min: number) => `2026-11-30T10:${String(min).padStart(2, "0")}:00.000Z`;

test("records an older release kept in task results are copied once, newest at the head, including rows ended after a copy", async () => {
  const db = await connectDb(":memory:");
  try {
    const ended = async (min: number, result: Record<string, unknown>) => {
      const t = await insertTask(db, { item, kind: "conflict", scope: null, pushes: true, instruction: null, trigger: { batchResolve: true }, requestedBy: null, headAtStart: "h1" }, at(min));
      await moveTask(db, t.id, ["queued"], { state: "done", at: at(min), outcome: "nothing-to-do", result: result as TaskResult });
      return t;
    };
    await ended(1, { summary: "kept", pushDenied: "the fork does not allow edits by maintainers", resolution: { commit: "c1", base: "b1" } });
    await ended(2, { summary: "resolved", resolution: { commit: "c2", base: "b2", remote: "acme/app", branch: "autocraft/resolved-4" } });
    // Still running at the first copy: an older pod ends it afterwards.
    const late = await insertTask(db, { item, kind: "update", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, at(3));

    assert.equal(await copyLandingRecords(db), 2);
    const first = (await loadLanding(db, [{ ...item, head: "h1" }])).get("app#4");
    assert.equal(first?.refusal?.why, "push-denied", "one task's result gives a refusal and a resolution");
    assert.deepEqual(first?.resolution && { commit: first.resolution.commit, branch: first.resolution.branch }, { commit: "c2", branch: "autocraft/resolved-4" }, "the newest resolution at the head");

    assert.equal(await copyLandingRecords(db), 0, "a second copy reads nothing again");
    const count = async () => (await db.prepare("SELECT count(*) AS n FROM resolutions").get<{ n: number }>())!.n;
    assert.equal(Number(await count()), 2);

    await moveTask(db, late.id, ["queued"], { state: "done", at: at(5), outcome: "nothing-to-do", result: { summary: "denied", forkWorkflows: [".github/workflows/ci.yml"] } as TaskResult });
    assert.equal(await copyLandingRecords(db), 1, "a task that ended after the copy is caught");
    assert.equal((await loadLanding(db, [{ ...item, head: "h1" }])).get("app#4")?.refusal?.why, "fork-workflows", "a later task's refusal replaces an earlier one");
    assert.equal(Number(await count()), 2);
  } finally {
    await db.close();
  }
});

test("a refused push keeps the landing on AutoCraft's side only while the fork allows no edits and no reset came after it", () => {
  const refused = { refusal: { why: "push-denied" as const, detail: "edits off", at: at(5) }, resolution: null };
  const on = { fork: true, editsOff: true, app: true, triesSince: null };
  assert.deepEqual(landingOf(refused, on), { to: "own-side", why: "edits-off", resolution: null });
  assert.equal(landingOf(refused, { ...on, editsOff: false }).to, "branch", "the fork allows edits again");
  assert.equal(landingOf(refused, { ...on, triesSince: at(6) }).to, "branch", "the tries were reset after the refusal");
  assert.equal(landingOf(refused, { ...on, triesSince: at(4) }).to, "own-side");
  const workflows = { refusal: { why: "fork-workflows" as const, detail: "ci.yml", at: at(5) }, resolution: null };
  assert.equal(landingOf(workflows, { ...on, editsOff: false }).why, "fork-workflows");
  assert.equal(landingOf(workflows, { ...on, app: false }).to, "branch", "the box account may push workflow changes");
  const resolved = { refusal: null, resolution: { commit: "c1", base: "b1", at: at(5) } };
  assert.equal(landingOf(resolved, { ...on, editsOff: false }).to, "own-side", "a resolution keeps the landing");
});
