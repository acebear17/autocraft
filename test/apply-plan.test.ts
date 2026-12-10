// The reducer's facts after its own writes follow in memory (src/item/apply-plan.ts): over the property test's random histories
// (test/sim/generate.ts), run through the real core on the simulator, every step whose plan gave facts is checked against a full
// load after its writes, with the facts statement and without. Runs on the suite's database (Postgres under `pnpm test:pg:suite`).
// APPLY_PLAN_SEEDS (a count, or `a-b`) changes the run.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { after, test } from "node:test";
import { itemId } from "../src/item/contract.ts";
import { shadowPlan } from "../src/item/reduce.ts";
import { testDatabase } from "./test-db.ts";
import { coreSimDeps } from "./core-sim.ts";
import { randomHistory } from "./sim/generate.ts";
import { realSteps, runScenario } from "./sim/run.ts";
import { simWorld } from "./sim/world.ts";

const START = "2026-12-01T08:00:00.000Z";

function seedList(): number[] {
  const spec = process.env.APPLY_PLAN_SEEDS ?? "6";
  const m = /^(\d+)-(\d+)$/.exec(spec);
  const [lo, hi] = m ? [Number(m[1]), Number(m[2])] : [1, Number(spec)];
  return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
}

/** The top-level fields of `a` and `b` that differ, with the first differing nested path of each. */
function diff(a: unknown, b: unknown, path = ""): string[] {
  if (isDeepStrictEqual(a, b)) return [];
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !(a instanceof Map)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap((k) => diff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`)).slice(0, 4);
  }
  return [`${path}: ${JSON.stringify(a)?.slice(0, 300)} vs ${JSON.stringify(b)?.slice(0, 300)}`];
}

after(() => { shadowPlan(null); delete process.env.AUTOCRAFT_FACTS_ONE_QUERY; });

for (const oneQuery of [false, true]) {
  test(`facts a step's writes give in memory are those a full load reads after them, over random histories${oneQuery ? ", with the facts statement" : ""}`, { timeout: 30 * 60_000 }, async () => {
    if (oneQuery) process.env.AUTOCRAFT_FACTS_ONE_QUERY = "1";
    else delete process.env.AUTOCRAFT_FACTS_ONE_QUERY;
    const found: string[] = [];
    let checked = 0, full = 0;
    for (const seed of seedList()) {
      const forkWorkflows = seed % 2 === 0;
      const h = randomHistory(seed, forkWorkflows && seed % 4 === 0 ? { fork: true, conflicting: true, approved: true } : {});
      const t = await testDatabase();
      const origError = console.error;
      console.error = () => undefined;
      try {
        const db = await t.open({ app: true });
        const world = simWorld(db, START);
        await coreSimDeps(world, { realMerge: true, forkWorkflows });
        shadowPlan((item, planned, loaded) => {
          if (!planned) { full++; return; }
          checked++;
          if (!isDeepStrictEqual(planned, loaded)) found.push(`seed ${seed} ${itemId(item)}: ${diff(planned, loaded).join("; ")}`);
        });
        await runScenario(world, h.scenario, realSteps);
      } finally {
        shadowPlan(null);
        console.error = origError;
        await t.close();
      }
    }
    console.log(`steps that wrote: ${checked} applied in memory, ${full} loaded in full`);
    assert.ok(checked > full, "most steps apply their writes in memory");
    assert.deepEqual(found.slice(0, 20), [], `${found.length} of ${checked} steps differ`);
  });
}
