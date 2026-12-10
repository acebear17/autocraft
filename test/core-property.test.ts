// The property test of next() and the reducer (design 10.2): a fixed list of random histories (test/sim/generate.ts) runs
// through the real core on the simulator, each checked by test/sim/property.ts: every committed state satisfies I1–I7, every
// waiting state has a move of the generator that ends it, and no history ends in a state with no exit. The histories run
// in child processes, a few seeds each, so a failing seed reproduces on its own: `node test/sim/property.ts <seed>`.
// PROPERTY_SEEDS (a count, or `a-b`) and PROPERTY_JOBS change the run; PROPERTY_OUT keeps every history's result as JSON lines.
// The suite runs the first 12 seeds, a few CPU-seconds each; PROPERTY_SEEDS=60 is a longer local run, and the switch gate
// (design 10.2) runs PROPERTY_SEEDS=2000. The histories run on as many processes at once as the suite's CPUs
// (AUTOCRAFT_TEST_CPUS, set by scripts/test.ts from the CPUs its container is guaranteed), or the CPUs less two.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { Finding, HistoryResult } from "./sim/property.ts";

const SCRIPT = fileURLToPath(new URL("./sim/property.ts", import.meta.url));
const CHUNK = 5;
const CPUS = Math.max(1, Math.min(availableParallelism() - 2, Number(process.env.AUTOCRAFT_TEST_CPUS) || Infinity));

function seedList(): number[] {
  const spec = process.env.PROPERTY_SEEDS ?? "12";
  const m = /^(\d+)-(\d+)$/.exec(spec);
  const [lo, hi] = m ? [Number(m[1]), Number(m[2])] : [1, Number(spec)];
  return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
}

function runChunk(seeds: number[], train = false): Promise<HistoryResult[]> {
  return new Promise((resolve) => {
    const env = train ? { ...process.env, PROPERTY_TRAIN: "1" } : process.env;
    const child = spawn(process.execPath, ["--no-warnings", SCRIPT, ...seeds.map(String)], { stdio: ["ignore", "pipe", "pipe"], env });
    let out = "", err = "";
    child.stdout.on("data", (d: Buffer) => { out += d; });
    child.stderr.on("data", (d: Buffer) => { err = (err + d).slice(-4000); });
    child.on("close", (code) => {
      const got = out.split("\n").filter((l) => l.startsWith("PROPERTY ")).map((l) => JSON.parse(l.slice(9)) as HistoryResult);
      // A child that died part-way reports its missing seeds as failed runs.
      for (const seed of seeds) {
        if (got.some((r) => r.seed === seed)) continue;
        got.push({ seed, ms: 0, moves: 0, ended: [], seen: [], probed: [], notes: [], findings: [{ seed, check: "run", detail: `the history process exited ${code}: ${err.trim().slice(-800)}`, at: "", lastMoves: [], lastLines: [] }] });
      }
      resolve(got);
    });
  });
}

const tally = (xs: string[]) => Object.entries(xs.reduce<Record<string, number>>((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {})).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ");

function describe(f: Finding): string {
  return [
    `seed ${f.seed} ${f.check}${f.item ? ` ${f.item}` : ""} at ${f.at}: ${f.detail}`,
    `  last moves (last first): ${f.lastMoves.join(" | ")}`,
    ...(f.lastLines.length ? [`  last lines: ${f.lastLines.join(" | ")}`] : []),
  ].join("\n");
}

test("random histories through next() and the reducer keep I1–I7 and never end without an exit", { timeout: 3 * 3600_000 }, async () => {
  const seeds = seedList();
  const jobs = Number(process.env.PROPERTY_JOBS ?? CPUS);
  const chunks: number[][] = [];
  const chunk = Math.max(1, Math.min(CHUNK, Math.ceil(seeds.length / jobs)));
  for (let i = 0; i < seeds.length; i += chunk) chunks.push(seeds.slice(i, i + chunk));
  const results: HistoryResult[] = [];
  await Promise.all(Array.from({ length: Math.min(jobs, chunks.length) }, async () => {
    for (let c = chunks.shift(); c; c = chunks.shift()) results.push(...(await runChunk(c)));
  }));
  results.sort((a, b) => a.seed - b.seed);
  if (process.env.PROPERTY_OUT) writeFileSync(process.env.PROPERTY_OUT, results.map((r) => JSON.stringify(r)).join("\n") + "\n");

  const findings = results.flatMap((r) => r.findings);
  console.log(`histories ${results.length}, moves ${results.reduce((n, r) => n + r.moves, 0)}`);
  console.log(`ended: ${tally(results.flatMap((r) => r.ended))}`);
  console.log(`seen: ${tally(results.flatMap((r) => r.seen))}`);
  console.log(`probed: ${tally(results.flatMap((r) => r.probed.map((p) => p.replace(/ \S+:\S+| task:\d+| login:\S+| head:\S+/g, ""))))}`);
  const notes = results.flatMap((r) => r.notes.map((n) => `seed ${r.seed}: ${n}`));
  if (notes.length) console.log(`note kinds: ${tally(results.flatMap((r) => r.notes.map((n) => n.replace(/ on .*: /, ": "))))}`);
  if (notes.length) console.log(`notes (outside I1–I7, first 40):\n${notes.slice(0, 40).join("\n")}`);
  if (findings.length) {
    console.log(`failing seeds by check: ${Object.entries(Object.groupBy(findings, (f) => f.check)).map(([k, fs]) => `${k}: ${[...new Set(fs!.map((f) => f.seed))].join(" ")}`).join("; ")}`);
    console.log(findings.map(describe).join("\n"));
  }
  assert.equal(results.length, seeds.length);
  assert.deepEqual(findings.map((f) => `seed ${f.seed} ${f.check}`), [], `${findings.length} findings in ${new Set(findings.map((f) => f.seed)).size} histories`);
});

/**
 * Histories through the merge train that once broke it: a car whose failed jobs were rerun landed on the stale red reading (seeds 1,
 * 20, 36, 51), a CI fix on top of an ejected head landed (6), and a car on a red default branch whose failures were never stored
 * waited for them for good (8, 34, 49).
 */
const TRAIN_SEEDS = [1, 6, 8, 20, 34, 36, 49, 51];

test("the merge train keeps its invariants on the histories that once broke them", { timeout: 3600_000 }, async () => {
  const jobs = Math.max(1, Math.min(TRAIN_SEEDS.length, Number(process.env.PROPERTY_JOBS ?? CPUS)));
  const results = (await Promise.all(Array.from({ length: jobs }, (_, i) => runChunk(TRAIN_SEEDS.filter((_, j) => j % jobs === i), true)))).flat();
  const findings = results.flatMap((r) => r.findings);
  if (findings.length) console.log(findings.map(describe).join("\n"));
  assert.deepEqual(findings.map((f) => `seed ${f.seed} ${f.check}`), []);
});
