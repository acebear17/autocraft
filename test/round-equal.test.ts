// The reducer's rounds (src/item/batch.ts) against each item's own locked step: over the property test's random histories
// (test/sim/generate.ts), run through the real core on the simulator once with rounds and once without, the item rows, tasks,
// questions, history lines and effects must end the same. On SQLite only: on Postgres the simulator does not repeat its own runs
// (a task step in flight waits on socket answers and wake-up notifications, which settle() does not wait for), so two runs of one
// history differ there whatever the reducer does. test/round-guard.test.ts covers the round's guarded write on Postgres.
// ROUND_EQUAL_SEEDS (a count, or `a-b`) changes the run.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { after, test } from "node:test";
import type { Db } from "./helpers/raw-db.ts";
import { useRounds } from "../src/item/batch.ts";
import { testDatabase } from "./test-db.ts";
import { coreSimDeps } from "./core-sim.ts";
import { randomHistory } from "./sim/generate.ts";
import { realSteps, runScenario } from "./sim/run.ts";
import { simWorld } from "./sim/world.ts";

const START = "2026-12-01T08:00:00.000Z";

function seedList(): number[] {
  const spec = process.env.ROUND_EQUAL_SEEDS ?? "20";
  const m = /^(\d+)-(\d+)$/.exec(spec);
  const [lo, hi] = m ? [Number(m[1]), Number(m[2])] : [1, Number(spec)];
  return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
}

/** Columns set from the wall clock as well as the simulator's (src/effects/outbox.ts runOutbox `clock`): left out. */
const WALL: Record<string, readonly string[]> = { effects: ["next_at", "leased_until"] };

/** The tables the reducer writes, each row without its id, in a stable order. */
const TABLES: Record<string, string> = {
  item_state: "SELECT * FROM item_state ORDER BY repo, number",
  tasks: "SELECT * FROM tasks ORDER BY repo, number, created_at, kind, scope, id",
  questions: "SELECT * FROM questions ORDER BY repo, number, asked_at, id",
  item_events: "SELECT * FROM item_events ORDER BY repo, number, id",
  effects: "SELECT * FROM effects ORDER BY repo, number, effect_key, id",
};

async function dump(db: Db): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const [name, text] of Object.entries(TABLES)) {
    const rows = (await db.prepare(text).all()) as Record<string, unknown>[];
    out[name] = rows.map(({ id: _id, ...rest }) => Object.fromEntries(Object.entries(rest).filter(([k]) => !WALL[name]?.includes(k)).map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v])));
  }
  return out;
}

async function run(seed: number, rounds: boolean): Promise<Record<string, unknown[]>> {
  const forkWorkflows = seed % 2 === 0;
  const h = randomHistory(seed, forkWorkflows && seed % 4 === 0 ? { fork: true, conflicting: true, approved: true } : {});
  const t = await testDatabase("", "sqlite");
  const origError = console.error;
  console.error = () => undefined;
  useRounds(rounds);
  try {
    const db = await t.open({ app: true });
    const world = simWorld(db, START);
    await coreSimDeps(world, { realMerge: true, forkWorkflows });
    await runScenario(world, h.scenario, realSteps);
    return await dump(db as unknown as Db);
  } finally {
    useRounds(true);
    console.error = origError;
    await t.close();
  }
}

after(() => { useRounds(true); });

test("rounds end every random history as each item's own step does", { timeout: 30 * 60_000 }, async () => {
  const found: string[] = [];
  for (const seed of seedList()) {
    const own = await run(seed, false);
    const rounds = await run(seed, process.env.ROUND_EQUAL_CONTROL !== "1");
    for (const name of Object.keys(TABLES)) {
      const a = own[name]!, b = rounds[name]!;
      if (isDeepStrictEqual(a, b)) continue;
      const i = a.findIndex((r, j) => !isDeepStrictEqual(r, b[j]));
      const x = (a[i] ?? {}) as Record<string, unknown>, y = (b[i] ?? {}) as Record<string, unknown>;
      const keys = [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => !isDeepStrictEqual(x[k], y[k]));
      found.push(`seed ${seed} ${name} (${a.length} rows own, ${b.length} in rounds), first at ${i}: ${keys.map((k) => `${k}: ${JSON.stringify(x[k])?.slice(0, 200)} vs ${JSON.stringify(y[k])?.slice(0, 200)}`).join("; ")}`);
    }
  }
  assert.deepEqual(found.slice(0, 10), [], `${found.length} tables differ`);
});
