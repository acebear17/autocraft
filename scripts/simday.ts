// The simulated 1,000-item day (design 10.2) on Postgres. Not part of the suite.
//
//   node --no-warnings scripts/simday.ts [--items N] [--seed S] [--repos N] [--maintainers N] [--json FILE]
//
// Uses the server AUTOCRAFT_TEST_PG_URL names, or starts a throwaway one with scripts/pg-test.sh and removes it at the end.
// Prints the pass criteria and the counts per final state and wait kind; --json writes every measurement.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values: a } = parseArgs({
  options: {
    items: { type: "string", default: "1000" }, seed: { type: "string", default: "1" }, repos: { type: "string", default: "20" },
    maintainers: { type: "string", default: "20" }, json: { type: "string" },
  },
});

let container: string | null = null;
if (!process.env.AUTOCRAFT_TEST_PG_URL) {
  const out = execFileSync("scripts/pg-test.sh", ["start"], { encoding: "utf8" }).trim();
  container = out.split(" ")[0]!;
  process.env.AUTOCRAFT_TEST_PG_URL = out.slice(container.length + 1);
}

const pass = (ok: boolean) => (ok ? "pass" : "FAIL");
try {
  // After the URL is set: the test database helper reads it when it loads.
  const { testDatabase } = await import("../test/test-db.ts");
  const { runDay, lastEvents } = await import("../test/sim/day.ts");
  const { itemId } = await import("../src/item/contract.ts");
  const t = await testDatabase("", "postgres");
  try {
    const db = await t.open({ app: true });
    const { report: r, metrics: m, world, classes, unknownCalls } = await runDay(db, {
      items: Number(a.items), seed: Number(a.seed), repos: Number(a.repos), maintainers: Number(a.maintainers),
      log: (l) => console.log(l),
    });
    const counts = new Map<string, number>();
    for (const i of r.items) { const k = i.state === "waiting" ? `waiting (${i.wait?.kind ?? "?"})` : i.state; counts.set(k, (counts.get(k) ?? 0) + 1); }
    const prs = r.items.length;
    const named = r.items.filter((i) => i.state === "merged" || i.state === "closed" || (i.state === "waiting" && i.wait) || i.state === "asking" || i.state === "parked").length;
    const peakMin = m.db.peak;
    console.log(`\nitems ${prs}, merged ${r.merged} (${m.batchMerges} through a batch), events ${r.events}, wall ${Math.round(m.wallMs / 1000)} s`);
    console.log(`final states: ${[...counts.entries()].sort().map(([k, v]) => `${k} ${v}`).join(", ")}`);
    console.log(`${pass(named === prs && !r.stuck.length)} merged or named: ${named} of ${prs}; stuck ${r.stuck.length}; violations ${r.violations.length}; outside I8 ${r.outsideI8.length}`);
    console.log(`${pass(m.directMerge.over10.length === 0)} ready and fresh to merged: ${m.directMerge.n} direct merges, p50 ${m.directMerge.p50Min} min, p95 ${m.directMerge.p95Min} min, max ${m.directMerge.maxMin} min, over 10 min ${m.directMerge.over10.length}`);
    console.log(`${pass(m.emit.maxMs < 5000)} reducer per event batch: ${m.emit.n} batches, p50 ${m.emit.p50} ms, p99 ${m.emit.p99} ms, max ${m.emit.maxMs} ms at ${m.emit.maxAt}; item step max ${m.itemStep.maxMs} ms; request max ${m.request.maxMs} ms`);
    console.log(`     round trips per event batch: p50 ${m.emit.tripsP50}, max ${m.emit.tripsMax}; with 20 ms per round trip: emit p99 ${m.emit.remoteP99} ms, max ${m.emit.remoteMax} ms; item step max ${m.itemStep.remoteMax} ms; merge step max ${m.mergeStep.remoteMax} ms (${m.mergeStep.tripsMax} trips); effects step max ${m.effectsStep.remoteMax} ms (${m.effectsStep.tripsMax} trips); request max ${m.request.remoteMax} ms`);
    console.log(`db: ${m.db.queries} queries, ${Math.round(m.db.ms / 1000)} s in the database; peak minute ${peakMin.minute} ${peakMin.queries} queries ${peakMin.ms} ms; busiest hour ${m.db.peakHour.hour}: ${m.db.peakHour.queriesPerMin} queries/min, ${m.db.peakHour.msPerMin} ms/min`);
    console.log(`write lock: ${m.writeLock.n} transactions, held p50 ${m.writeLock.p50Ms} ms, p99 ${m.writeLock.p99Ms} ms, max ${m.writeLock.maxMs} ms; busiest minute ${m.writeLock.busiestMinute.minute}: ${m.writeLock.busiestMinute.n} transactions, ${m.writeLock.busiestMinute.heldMs} ms held`);
    const busiest = m.hourly.reduce((a, h) => ((h.states.working ?? 0) + Object.entries(h.states).filter(([k]) => k.startsWith("waiting")).reduce((s, [, v]) => s + v, 0) > (a.states.working ?? 0) + Object.entries(a.states).filter(([k]) => k.startsWith("waiting")).reduce((s, [, v]) => s + v, 0) ? h : a), m.hourly[0] ?? { hour: 0, states: {} });
    console.log(`most open items at the end of hour ${busiest.hour}: ${JSON.stringify(busiest.states)}`);
    console.log(`${pass(r.sweepCorrections === 0)} sweep corrections: ${r.sweepCorrections}`);
    // The failure classes staging found (test/sim/check.ts classFindings): each is a criterion of its own.
    for (const c of ["G1", "G4", "G9", "G10", "G11", "G12"] as const) {
      const fs = classes.filter((f) => f.check === c);
      console.log(`${pass(fs.length === 0)} ${c}: ${fs.length} findings${fs.length ? ` on ${new Set(fs.map((f) => itemId(f.item))).size} items; first: ${itemId(fs[0]!.item)} at ${fs[0]!.at.slice(11, 16)}: ${fs[0]!.detail}` : ""}`);
    }
    if (unknownCalls.size) console.log(`merge mechanics calls the simulator does not answer: ${[...unknownCalls].map(([k, n]) => `${k} (${n})`).join("; ")}`);
    console.log(`command to merge: p50 ${m.commandToMerge.p50Min} min, p95 ${m.commandToMerge.p95Min} min, max ${m.commandToMerge.maxMin} min`);
    console.log(`core errors ${m.coreErrors.length}, unsettled rounds ${m.unsettled.length}; turns ${JSON.stringify(m.turns)}; pod starts ${JSON.stringify(m.podStarts)}`);
    console.log("slowest statements:");
    for (const s of m.db.slowest.slice(0, 6)) console.log(`  max ${s.maxMs} ms, ${s.n}×: ${s.sql.slice(0, 160)}`);
    console.log("heaviest statements (total time):");
    for (const s of m.db.heaviest.slice(0, 6)) console.log(`  ${Math.round(s.totalMs)} ms, ${s.n}×: ${s.sql.slice(0, 160)}`);
    const failing = [...new Map([...r.stuck, ...r.violations.map((v) => v.item)].map((k) => [itemId(k), k])).values()];
    const lasts: Record<string, string[]> = {};
    for (const k of failing.slice(0, 15)) {
      lasts[itemId(k)] = await lastEvents(world, k);
      console.log(`\n${itemId(k)}${r.violations.filter((v) => itemId(v.item) === itemId(k)).map((v) => ` ${v.invariant}: ${v.detail}`).join(";")}\n  ${lasts[itemId(k)]!.join("\n  ")}`);
    }
    for (const e of m.coreErrors.slice(0, 10)) console.log(`core error: ${e}`);
    for (const e of m.unsettled.slice(0, 10)) console.log(`unsettled: ${e}`);
    if (a.json) writeFileSync(a.json, JSON.stringify({ counts: Object.fromEntries(counts), report: { ...r, writes: undefined, items: r.items.filter((i) => i.state !== "merged") }, metrics: m, lastEvents: lasts, classes }, null, 1));
  } finally {
    // The world's fake timers can leave a pool query waiting; the database is dropped either way.
    await Promise.race([t.close(), new Promise((r) => setTimeout(r, 15_000))]);
  }
} finally {
  if (container) execFileSync("scripts/pg-test.sh", ["stop", container]);
}
process.exit(0);
