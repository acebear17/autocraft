// Runs the production replay (design 10.2): loads the histories from a copy of the production database, drives them
// through the real core steps on a local SQLite database, and writes what every item did to a JSON file.
//
//   node test/sim/replay-run.ts <out.json> [since] [limit]
//
// The source is AUTOCRAFT_DB_URL, read once and opened read-only without a migration; the variable is then pointed at a
// local scratch file, so nothing the core opens by default can reach the source.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const [out, since = "2026-11-22T00:00:00.000Z", limit] = process.argv.slice(2);
if (!out) throw new Error("usage: replay-run.ts <out.json> [since] [limit]");
const source = process.env.AUTOCRAFT_DB_URL;
if (!source) throw new Error("replay-run: AUTOCRAFT_DB_URL names the copy to read");
delete process.env.AUTOCRAFT_DB_URL;
delete process.env.CRAFT_AUTO_DB_URL;

const { SCRATCH } = await import("../scratch.ts");
process.env.AUTOCRAFT_DB = join(SCRATCH, "default.db");
const { connectDb } = await import("../../src/db/open.ts");
const { loadReplay } = await import("./replay.ts");
const { testDatabase } = await import("../test-db.ts");
const { simWorld } = await import("./world.ts");
const { coreSimDeps } = await import("../core-sim.ts");
const { runScenario, realSteps } = await import("./run.ts");
const { itemStep, taskStep } = await import("../../src/runner/core-steps.ts");
const { saveSettings, SETTINGS } = await import("../../src/data/control/index.ts");
const { request } = await import("../../src/commands/request.ts");
const { report } = await import("./check.ts");
const { queryDb } = await import("../../src/db/query-db.ts");
const { itemId } = await import("../../src/item/contract.ts");

/** `url` with `-c name=value` startup options added after any it has. */
const pgWithOptions = (url: string, settings: Record<string, string>): string => {
  const u = new URL(url);
  u.searchParams.set("options", [u.searchParams.get("options"), ...Object.entries(settings).map(([k, v]) => `-c ${k}=${v}`)].filter(Boolean).join(" "));
  return u.toString();
};

const wall = () => performance.now();
const t0 = wall();
const src = await connectDb(pgWithOptions(source, { default_transaction_read_only: "on" }), { role: "cli", migrate: false });
const replay = await loadReplay(src, { since, ...(limit ? { limit: Number(limit) } : {}) });
await src.close();
console.log(`offline runners: ${replay.offline.join(", ") || "none"}`);
console.log(`loaded ${replay.items.length} items in ${Math.round((wall() - t0) / 1000)} s; start ${replay.start}`);

const t = await testDatabase("", "sqlite");
try {
  const db = await t.open({ app: true });
  const world = simWorld(db, replay.start);
  await coreSimDeps(world);
  // Code that reads the wall clock (permission caches, runner heartbeats) reads the simulated one.
  const Real = Date;
  const clockMs = () => world.clock.ms();
  class SimDate extends Real {
    constructor(...a: unknown[]) { if (a.length) super(...(a as [string])); else super(clockMs()); }
    static override now(): number { return clockMs(); }
  }
  globalThis.Date = SimDate as DateConstructor;
  // Every request and what request() answered, for the report.
  const requests: { at: string; item: string; login: string; text: string; result: string; line: string }[] = [];
  const core = world.state.core;
  // Commands are read by the parser alone: the model readers (Jev, then Haiku on a Task Runner) are not simulated, and text
  // the parser cannot read is ambiguous, so nothing runs for it.
  world.state.core = { emit: core.emit, checks: core.checks, request: async (d, req) => {
    const res = await request(d, req, { readers: false, now: () => req.at ?? world.clock.now() });
    requests.push({ at: req.at ?? "", item: req.on ? itemId(req.on) : "", login: req.actor.login ?? "", text: req.text, result: res.kind, line: "line" in res ? String(res.line) : "" });
    return res;
  } };
  // The automatic work the rule did was on: the global switch and each replayed repo's.
  replay.scenario.steps.push({ atMs: 0, act: async (w) => {
    await saveSettings(w.db, [{ key: SETTINGS.pipelineEnabled.name, value: "1" }], "sim");
    const lq = queryDb(w.db);
    for (const l of replay.limits) {
      const row = { step: l.step, per_day: l.perDay, updated_by: "replay", updated_at: w.clock.now(), limit_set: l.set ? 1 : 0 };
      const { step: _s, ...set } = row;
      await lq.run(lq.k.insertInto("main.stage_limits").values(row).onConflict((oc) => oc.column("step").doUpdateSet(set)));
    }
    for (const repo of replay.scenario.repos) await world.github.switchRepo(repo, true, "sim");
  } });
  // A progress line every 12 simulated hours.
  const span = Math.max(...replay.scenario.steps.map((x) => x.atMs)) + replay.scenario.settleMs;
  for (let at = 12 * 3_600_000; at < span; at += 12 * 3_600_000) replay.scenario.steps.push({ atMs: at, act: async (w) => { console.log(`at ${w.clock.now()} after ${Math.round((wall() - t0) / 1000)} s: ${w.github.writes().filter((x) => x.kind === "merge").length} merges`); } });
  // A run that fails at its end (a task step that never returns) still reports where every item is.
  let failure: string | null = null;
  // The task step runs to its end before time moves on (its turns take no simulated time here), so a slow step cannot let
  // the clock race ahead of the work. A step that claimed nothing runs again only when what it reads changed (the tasks, a
  // runner, a runner's settings) or 15 simulated minutes passed (a backoff ending), since a pass over hundreds of queued
  // tasks is slow.
  let inflight: Promise<unknown> = Promise.resolve();
  let idleSig: string | null = null, idleAt = 0;
  const signature = async (d: typeof db): Promise<string> => {
    const sq = queryDb(d);
    const t = await sq.get(sq.k.selectFrom("main.tasks").select((eb) => [eb.fn.max("id").as("max"), eb.fn.countAll<number>().as("n")]).where("state", "in", ["queued", "running"]));
    const all = await sq.get(sq.k.selectFrom("main.tasks").select((eb) => [eb.fn.max("id").as("max")]));
    const h = await sq.all(sq.k.selectFrom("main.remote_helpers").select(["login", "readiness"]).orderBy("login"));
    const u = await sq.get(sq.k.selectFrom("main.user_settings").select((eb) => [eb.fn.max("updated_at").as("at")]));
    const r = await sq.get(sq.k.selectFrom("main.task_runs").select((eb) => [eb.fn.countAll<number>().as("n")]).where("ended_at", "is", null));
    return JSON.stringify([t, all, h, u, r]);
  };
  const steps = {
    ...realSteps,
    item: async (d: typeof db, now: string, deps?: Parameters<typeof itemStep>[2]) => { await inflight; return await itemStep(d, now, deps); },
    task: (d: typeof db, now: string, deps?: Parameters<typeof taskStep>[2]) => {
      const p = (async () => {
        const sig = await signature(d);
        if (sig === idleSig && Date.parse(now) - idleAt < 15 * 60_000) return { did: 0, note: "nothing changed" };
        const out = await taskStep(d, now, deps, { log: (l) => console.log(`${now.slice(5, 16)} task: ${l.slice(0, 300)}`) });
        if (out.did === 0) { idleSig = await signature(d); idleAt = Date.parse(now); } else idleSig = null;
        return out;
      })();
      inflight = p.catch(() => {});
      return p;
    },
  };
  const r = await runScenario(world, replay.scenario, steps, { tickMs: 5 * 60_000, maxRounds: 200 }).catch(async (e: unknown) => {
    failure = e instanceof Error ? e.message : String(e);
    console.log(`run failed: ${failure}`);
    const qq = queryDb(db);
    const running = await qq.all(qq.k.selectFrom("main.tasks").select(["id", "repo", "number", "kind", "state", "created_at"]).where("state", "=", "running"));
    console.log(`running tasks: ${JSON.stringify(running)}`);
    console.log(`open runs: ${JSON.stringify(await qq.all(qq.k.selectFrom("main.task_runs").select(["id", "task_id", "runner_login", "claimed_at"]).where("ended_at", "is", null)))}`);
    return await report(world.state, { maxStepMs: 0 });
  });
  console.log(`ran in ${Math.round((wall() - t0) / 1000)} s: ${r.merged} merges, ${r.stuck.length} stuck, ${r.violations.length} violations, ${r.outsideI8.length} outside I8, ${r.sweepCorrections} sweep corrections`);

  const q = queryDb(db);
  const questions = await q.all(q.k.selectFrom("main.questions").select(["repo", "number", "kind", "text", "asked_at", "state", "answered_by", "answer_text", "withdrawn_why"]).orderBy("id"));
  const tasks = await q.all(q.k.selectFrom("main.tasks").select(["repo", "number", "kind", "state"]).orderBy("id"));
  const lines = await q.all(q.k.selectFrom("main.item_events").select(["repo", "number", "at", "kind", "state_after", "line"]).orderBy("id"));
  const byItem = <T extends { repo: string; number: number }>(xs: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of xs) { const id = itemId(x); m.set(id, [...(m.get(id) ?? []), x]); }
    return m;
  };
  const qs = byItem(questions), ts = byItem(tasks), ls = byItem(lines);
  const ends = new Map<string, (typeof r.items)[number]>(r.items.map((i) => [itemId(i.item), i]));
  const sid = (k: { repo: string; number: number } | null) => (k ? itemId(k) : "");
  const items = replay.items.map((it) => {
    const key = it.key();
    const id = sid(key);
    const end = ends.get(id);
    return {
      old: itemId(it.old), sim: id, kind: it.kind, fork: it.fork, startedBy: it.startedBy, startedVia: it.startedVia, startedAt: it.startedAt,
      ended: it.ended, mergedByAutoCraft: it.mergedByAutoCraft, commands: it.commands, scripted: it.scripted, missing: it.missing,
      oldQuestions: it.questions,
      v2: end ? { state: end.state, wait: end.wait, line: end.line } : null,
      v2Questions: (qs.get(id) ?? []).map((x) => ({ kind: x.kind, text: x.text, at: x.asked_at, state: x.state, answeredBy: x.answered_by, answer: x.answer_text, withdrawn: x.withdrawn_why })),
      v2Tasks: (ts.get(id) ?? []).map((x) => `${x.kind}:${x.state}`),
      requests: requests.filter((x) => x.item === id).map((x) => `${x.at.slice(5, 16)} ${x.login}: ${x.text} -> ${x.result} ${x.line}`),
      v2Lines: (ls.get(id) ?? []).map((x) => `${x.at.slice(5, 16)} ${x.kind} -> ${x.state_after}: ${x.line}`),
    };
  });
  const extra = r.items.filter((i) => !replay.items.some((it) => sid(it.key()) === itemId(i.item))).map((i) => ({ sim: itemId(i.item), state: i.state, wait: i.wait, line: i.line, lines: (ls.get(itemId(i.item)) ?? []).map((x) => `${x.at.slice(5, 16)} ${x.kind} -> ${x.state_after}: ${x.line}`) }));
  const simToOld = new Map(items.map((i) => [i.sim, i.old]));
  const named = (k: { repo: string; number: number } | null) => (k ? simToOld.get(itemId(k)) ?? itemId(k) : null);
  writeFileSync(out, JSON.stringify({
    since, start: replay.start, failure, offline: replay.offline, seconds: Math.round((wall() - t0) / 1000),
    summary: { merged: r.merged, stuck: r.stuck.map(named), violations: r.violations.map((v) => ({ ...v, item: named(v.item) })), outsideI8: r.outsideI8.map((w) => ({ ...w, item: named(w.item) })), sweepCorrections: r.sweepCorrections, maxStepMs: Math.round(r.maxStepMs), events: r.events, unapplied: r.unapplied.map(named) },
    writes: r.writes.map((w) => ({ at: w.at, item: named(w.item), kind: w.kind, as: w.as, detail: w.detail })),
    items, extra,
  }, null, 1));
  console.log(`wrote ${out}`);
} finally {
  await t.close();
}
