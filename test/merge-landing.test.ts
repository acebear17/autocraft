// When merge train cars land (src/merge/landing.ts): from the check times of landed cars, after the checks still to come, never before
// the car below, and not at all for a red car or one built on it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { historyOf, planLandings, type LandedCar, type PlanCar } from "../src/merge/landing.ts";
import type { CarCheck } from "../src/merge/train/types.ts";

const NOW = new Date("2026-12-04T14:00:00.000Z");
const at = (min: number) => new Date(NOW.getTime() + min * 60_000).toISOString();
const CI_MS = 30 * 60_000;

const check = (name: string, start: number | null, end: number | null, role: CarCheck["role"] = "required"): CarCheck => ({
  name, role, status: end === null ? (start === null ? "queued" : "in_progress") : "completed", conclusion: end === null ? null : "success",
  startedAt: start === null ? null : at(start), completedAt: end === null ? null : at(end), url: null,
});
/** A landed car whose CI started `ago` minutes back: a 10-minute build, then a 15-minute test after it. */
const landed = (ago: number): LandedCar => ({
  createdAt: at(-ago - 2), prAt: at(-ago), checks: [check("build", -ago, -ago + 10), check("test", -ago + 10, -ago + 25)],
});
const HISTORY = [landed(200), landed(300), landed(400)];
const running = (id: number, checks: CarCheck[], ciMin = -5): PlanCar => ({ id, phase: "running", openedAt: at(ciMin - 2), ciStartedAt: at(ciMin), checks });
const ms = (iso: string) => Date.parse(iso);

test("a check the landed cars had that has not reported yet lands the car after the running one", () => {
  const plan = planLandings({ now: NOW, ciMs: CI_MS, landed: HISTORY, cars: [running(1, [check("build", -5, null)])], wait: null });
  const l = plan.cars.get(1)!;
  assert.ok(l);
  assert.equal(l.last, "test");
  assert.equal(l.via?.name, "build");
  assert.ok(ms(l.via!.at) > NOW.getTime(), "the running build ends ahead");
  assert.ok(ms(l.at) > ms(l.via!.at), "the car lands after the build and the test after it");
  assert.ok(ms(l.late) >= ms(l.at));
});

test("once every reported check has ended, a check the landed cars had still counts: the car does not land on the next pass", () => {
  const car = running(1, [check("build", -12, -1)], -12);
  const l = planLandings({ now: NOW, ciMs: CI_MS, landed: HISTORY, cars: [car], wait: null }).cars.get(1)!;
  assert.equal(l.last, "test");
  assert.ok(ms(l.at) > NOW.getTime() + 5 * 60_000, "the test still runs for its usual length after the build");
  assert.ok(ms(l.late) >= ms(l.at));
  // With nothing expected, the next pass decides.
  const done = planLandings({ now: NOW, ciMs: CI_MS, landed: HISTORY, cars: [running(2, [check("build", -30, -20), check("test", -20, -5)], -30)], wait: null }).cars.get(2)!;
  assert.equal(done.last, null);
  assert.ok(ms(done.at) < ms(l.at));
});

test("a landed car the history skips adds no check times", () => {
  const skipped: LandedCar = { createdAt: at(-130), prAt: at(-100), checks: [check("build", -120, -110), check("lint", -120, -111)] };
  const alone = historyOf([skipped], CI_MS);
  assert.equal(alone.cars, 0);
  assert.equal(alone.checks.size, 0);
  for (const st of historyOf([skipped, ...HISTORY], CI_MS).checks.values()) assert.ok(st.share <= 1);
  assert.ok(!historyOf([skipped, ...HISTORY], CI_MS).checks.has("lint"));
});

test("no car lands before the car below it", () => {
  const plan = planLandings({
    now: NOW, ciMs: CI_MS, landed: HISTORY,
    cars: [running(1, [check("build", 0, null)], 0), { id: 2, phase: "green", openedAt: at(-40), ciStartedAt: at(-38), checks: [check("build", -38, -28), check("test", -28, -13)] }],
    wait: null,
  });
  const below = plan.cars.get(1)!, above = plan.cars.get(2)!;
  assert.ok(ms(above.at) >= ms(below.at));
  assert.ok(ms(above.late) >= ms(below.late));
});

test("a red car and the car built on it do not land; the next car leaves without a landing time", () => {
  const plan = planLandings({
    now: NOW, ciMs: CI_MS, landed: HISTORY,
    cars: [{ id: 1, phase: "failed", openedAt: at(-30), ciStartedAt: at(-28), checks: [] }, running(2, [check("build", -5, null)])],
    wait: { close: false, wait: { kind: "quiet", until: at(3) } },
  });
  assert.equal(plan.cars.get(1), null);
  assert.equal(plan.cars.get(2), null);
  assert.equal(plan.next?.leaves, at(3));
  assert.equal(plan.next?.at, null);
});

test("with every CI run in use, the next car leaves when the first car lands and lands after the last one", () => {
  const plan = planLandings({
    now: NOW, ciMs: CI_MS, landed: HISTORY,
    cars: [running(1, [check("build", -5, null)]), running(2, [check("build", -1, null)], -1)],
    wait: { close: false, wait: { kind: "slots" } },
  });
  const first = plan.cars.get(1)!, last = plan.cars.get(2)!;
  assert.equal(plan.next?.leaves, first.at);
  assert.ok(ms(plan.next!.at!) > ms(last.at));
});

test("without landed cars, a longer CI time lands a car later", () => {
  const car = running(1, [check("build", -5, null)]);
  const short = planLandings({ now: NOW, ciMs: 20 * 60_000, landed: [], cars: [car], wait: null }).cars.get(1)!;
  const long = planLandings({ now: NOW, ciMs: 60 * 60_000, landed: [], cars: [car], wait: null }).cars.get(1)!;
  assert.ok(ms(long.at) > ms(short.at));
  assert.equal(long.cars, 0);
});
