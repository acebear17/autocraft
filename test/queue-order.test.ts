// The model-call claim order (src/agents/call.ts sortQueue): an urgent item's call is not passed by a default item's call
// from a quieter repo, while repo fairness still orders calls of the same weight tier.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sortQueue, type Waiter } from "../src/agents/call.ts";
import { claimLevel } from "../src/remote/level.ts";
import { DEFAULT_BAND } from "../src/rank/level.ts";
import { WEIGHT_NORMAL, WEIGHT_WORDS } from "../src/commands/parsed.ts";

test("urgent work goes before a quieter repo's default work; fairness orders the rest", () => {
  const now = Date.now();
  const w = (id: number, repo: string, level: number): Waiter => ({ id, cls: 0, level, step: "review", repo, since: now - id });
  const urgentBusy = w(1, "busy/app", claimLevel(WEIGHT_WORDS.urgent, DEFAULT_BAND));
  const defaultIdle = w(2, "idle/app", claimLevel(WEIGHT_NORMAL, DEFAULT_BAND));
  const defaultBusy = w(3, "busy/app", claimLevel(WEIGHT_NORMAL, DEFAULT_BAND));
  const unstartedIdle = w(4, "idle/app", DEFAULT_BAND);
  const running = { repoN: new Map([["busy/app", 5]]), stepN: new Map<string, number>() };
  const order = sortQueue([defaultBusy, unstartedIdle, defaultIdle, urgentBusy], running, now).map((r) => r.id);
  assert.equal(order[0], urgentBusy.id, "the urgent call from the busy repo goes first");
  assert.ok(order.indexOf(defaultIdle.id) < order.indexOf(defaultBusy.id), "among default calls the quieter repo goes first");
});
