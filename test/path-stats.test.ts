// Per-path cost and queue age (src/db/path-meter.ts): the minute flush is one statement however many units ran, rows handed over
// by a job add to the host's, and a path whose queue age stays over its target warns and then fails health.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { sqliteOnly } from "./test-db.ts";
import type { Db } from "../src/db/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { flushPaths, mergePaths, metered, minuteOf, notePath, noteUnits, PATHS_KIND, receivePaths, resetPathsForTests, startPathFlush, takePaths } from "../src/db/path-meter.ts";
import { addStats, loadPathStats, timeRoundTrip } from "../src/data/jobs/index.ts";
import { both, withDb } from "./data/jobs-fixture.ts";
import type { Req } from "../src/dash/types.ts";

afterEach(() => resetPathsForTests());

const PATHS = ["commands", "rereads", "core-inbox"];
const FEW = 1, MANY = 300;

/** Runs `units` rounds of each path, each with one statement and one unit, then flushes them all inside a meter: the flush's statements. */
async function roundsThenFlush(db: Db, units: number): Promise<number> {
  for (const path of PATHS) {
    for (let i = 0; i < units; i++) {
      await metered(db, path, async () => {
        await timeRoundTrip(db);
        // The oldest is always above the ages, also in a minute that holds only the first round.
        noteUnits(1, { ages: [i * 10], oldest: i * 20 + 1 });
      });
    }
  }
  return (await db.meter(() => flushPaths(db, { all: true }))).stats.statements;
}

both("the minute flush writes every path in one statement, the same for one unit as for many, and the rows count every unit", async (db) => {
  resetPathsForTests();
  const one = await roundsThenFlush(db, FEW);
  const many = await roundsThenFlush(db, MANY);
  assert.equal(many, one, "the flush costs the same however many units ran");
  assert.equal(one, 1);
  const rows = await loadPathStats(db, minuteOf(Date.now() - 5 * 60_000));
  const units = new Map<string, number>();
  for (const r of rows) units.set(r.scope, (units.get(r.scope) ?? 0) + r.units);
  assert.deepEqual([...units].sort(), PATHS.map((p) => [p, FEW + MANY]).sort());
  assert.ok(rows.every((r) => r.statements >= r.units && r.queue_oldest_ms > r.queue_p95_ms), "each round's statement and the oldest age kept");
  return [one === many, [...units.values()]];
});

both("rows a job hands over add to the host's counts, and the larger p95 and oldest age win; a second flush of the minute does the same in the database", async (db) => {
  resetPathsForTests();
  const at = Date.parse("2026-01-01T10:00:30Z"), minute = minuteOf(at);
  // What each process measured in the minute: the job's, the host's and another process's.
  const job = { statements: 4, units: 2, ages: [90_000, 120_000], oldest: 200_000 };
  const host = { statements: 1, units: 1, ages: [5_000], oldest: 6_000 };
  const other = { statements: 1, units: 1, p95: 1_000, oldest: 500_000 };
  // The job's process: what it measured, taken out as the IPC message carries it.
  notePath("core-inbox", { statements: job.statements, roundTrips: 2, ms: 3 }, job, at);
  const fromJob = JSON.parse(JSON.stringify(takePaths())) as unknown[];
  // The host's own round in the same minute, with smaller ages.
  notePath("core-inbox", { statements: host.statements, roundTrips: 1, ms: 1 }, host, at);
  mergePaths([...fromJob, { scope: "x", minute: "not a minute", statements: 1, round_trips: 1, ms: 1, calls: 1 }]);
  await flushPaths(db, { all: true });
  // Another process's row for the same minute: the upsert adds the counters and keeps the larger ages.
  await addStats(db, [{ scope: "core-inbox", minute, statements: other.statements, round_trips: 0, ms: 0, calls: 1, units: other.units, queue_p95_ms: other.p95, queue_oldest_ms: other.oldest }]);
  const rows = await loadPathStats(db, minute);
  assert.deepEqual(rows.map((r) => r.scope), ["core-inbox"], "the row that does not have the shape is skipped");
  const [row] = rows;
  assert.ok(row);
  assert.equal(row.calls, 3, "every process's rounds");
  assert.equal(row.units, job.units + host.units + other.units, "every process's units");
  assert.equal(row.statements, job.statements + host.statements + other.statements, "every process's statements");
  assert.ok(row.queue_p95_ms >= Math.min(...job.ages), "the job's larger p95 wins over the host's and the other process's");
  assert.ok(row.queue_p95_ms > other.p95);
  assert.equal(row.queue_oldest_ms, Math.max(job.oldest, host.oldest, other.oldest), "the oldest age written for the minute");
  return row;
});

test("a round keeps a sample of the ages it was given, not the first ones: a few old waits handed in first do not make the p95", async () => {
  await withDb("sqlite", async (db) => {
    resetPathsForTests();
    // More ages than a round keeps, in the order the item core reads them (the longest waits first): 1% of them old, the rest young.
    const old = 1_000_000, young = 1_000, total = 100_000;
    await metered(db, "core-item", async () => {
      noteUnits(total, { ages: Array.from({ length: total }, (_, i) => (i < total / 100 ? old : young)) });
    });
    const [row] = takePaths();
    assert.ok(row);
    assert.equal(row.units, total);
    assert.ok((row.queue_p95_ms ?? 0) < old, "the p95 of all the waits is the young ones'");
  });
});

/** Path minutes of `scope` for the `n` minutes up to the last finished one, each with queue age `ageMs`. */
async function minutes(db: Db, scope: string, n: number, ageMs: number, nowMs: number, roundTrips = 2): Promise<void> {
  await addStats(db, Array.from({ length: n }, (_, i) => ({
    scope, minute: minuteOf(nowMs - (i + 1) * 60_000), statements: 3, round_trips: roundTrips, ms: 1, calls: 30, units: 2, queue_p95_ms: ageMs, queue_oldest_ms: 0,
  })));
}

test("a path whose queue age stays over its target warns once that has lasted the warn time and fails at the fail time, not a minute before; under its target, or without one, it does not; failed webhook deliveries of the last hour warn by status", async () => {
  const { computeChecks, THRESHOLDS } = await import("../src/health-checks.ts");
  const { PATHS } = await import("../src/db/path-meter.ts");
  await withDb("sqlite", async (db) => {
    const nowMs = Date.now();
    const check = async (id: string) => (await computeChecks(db, nowMs)).find((c) => c.id === id);
    const warnMinutes = THRESHOLDS.pathQueueWarnMs / 60_000, failMinutes = THRESHOLDS.pathQueueFailMs / 60_000;
    // Each path has the minutes since its run began, all over its target: the boundaries on paths that do not share rows.
    const over = (path: string): number => PATHS[path]!.targetMs! * 2;
    await minutes(db, "rereads", warnMinutes - 1, over("rereads"), nowMs);
    await minutes(db, "new-items", warnMinutes, over("new-items"), nowMs);
    await minutes(db, "core-item", failMinutes - 1, over("core-item"), nowMs);
    await minutes(db, "task-claim", failMinutes, over("task-claim"), nowMs);
    assert.equal((await check("path-queue:rereads"))?.state, "ok", "a minute short of the warn time");
    const warn = await check("path-queue:new-items");
    assert.equal(warn?.state, "warn", "the warn time");
    assert.match(warn.text, /new-items: the queue age has been over its target/);
    assert.equal((await check("path-queue:core-item"))?.state, "warn", "a minute short of the fail time");
    assert.equal((await check("path-queue:task-claim"))?.state, "fail", "the fail time");
    // The latest minute back under the target ends the run.
    await minutes(db, "commands", failMinutes, over("commands"), nowMs);
    assert.equal((await check("path-queue:commands"))?.state, "fail");
    const q = queryDb(db);
    await q.run(q.k.updateTable("db_stats").set({ queue_p95_ms: 0 }).where("scope", "=", "commands").where("minute", "=", minuteOf(nowMs - 60_000)));
    assert.equal((await check("path-queue:commands"))?.state, "ok");
    // A path reported without a target has no queue-age check, however old its units.
    await minutes(db, "delivery-check", failMinutes, 3_600_000, nowMs);
    assert.equal(await check("path-queue:delivery-check"), undefined);
    // Failed webhook deliveries of the last hour warn, counted by status; older ones do not.
    assert.equal((await check("webhook-failures"))?.state, "ok");
    const failed = (status: string, n: number, agoMs: number) => ({ scope: `webhook-failed:${status}`, minute: minuteOf(nowMs - agoMs), statements: 0, round_trips: 0, ms: 0, calls: 0, units: n });
    const recent502 = [2, 1];
    await addStats(db, [failed("502", recent502[0]!, 5 * 60_000), failed("502", recent502[1]!, 20 * 60_000), failed("403", 1, 5 * 60_000), failed("500", 4, 2 * 3_600_000)]);
    const hooks = await check("webhook-failures");
    assert.equal(hooks?.state, "warn");
    assert.equal(hooks.count, recent502[0]! + recent502[1]! + 1, "the older ones are left out");
    assert.match(hooks.text, new RegExp(`${recent502[0]! + recent502[1]!}× 502, 1× 403`));
    assert.doesNotMatch(hooks.text, /500/);
  });
});

test("a path over its target for longer than the minutes the checks first read shows when the run began; one longer than the longest read says at least", async () => {
  const { computeChecks, THRESHOLDS } = await import("../src/health-checks.ts");
  const { PATHS_WINDOW_MS, PATHS_LONG_WINDOW_MS } = await import("../src/data/views/health.ts");
  const { PATHS } = await import("../src/db/path-meter.ts");
  await withDb("sqlite", async (db) => {
    const nowMs = Date.now();
    const check = async (id: string) => (await computeChecks(db, nowMs)).find((c) => c.id === id);
    const long = Math.ceil(PATHS_WINDOW_MS / 60_000) * 2, longest = Math.ceil(PATHS_LONG_WINDOW_MS / 60_000) + 5;
    await minutes(db, "rereads", long, PATHS.rereads!.targetMs! * 2, nowMs);
    await minutes(db, "new-items", longest, PATHS["new-items"]!.targetMs! * 2, nowMs);
    const a = await check("path-queue:rereads");
    assert.equal(a?.state, "fail");
    assert.ok(a.since && nowMs - Date.parse(a.since) >= long * 60_000, "since is where the run began, not where the first read stopped");
    assert.ok(nowMs - Date.parse(a.since) >= THRESHOLDS.pathQueueFailMs);
    assert.doesNotMatch(a.text, /at least/);
    const b = await check("path-queue:new-items");
    assert.equal(b?.state, "fail");
    assert.ok(b.since && nowMs - Date.parse(b.since) >= PATHS_LONG_WINDOW_MS - 60_000 && nowMs - Date.parse(b.since) < longest * 60_000, "no further back than the longest read");
    assert.match(b.text, /at least/);
  });
});

test("a path whose round trips per unit stay over twice its budget warns once that has lasted the trips time; within it, or for a run too short, it does not", async () => {
  const { computeChecks, THRESHOLDS } = await import("../src/health-checks.ts");
  const { PATHS } = await import("../src/db/path-meter.ts");
  await withDb("sqlite", async (db) => {
    const nowMs = Date.now();
    const check = async (id: string) => (await computeChecks(db, nowMs)).find((c) => c.id === id);
    const long = THRESHOLDS.pathTripsMs / 60_000;
    // The rows have 2 units each: the budget per unit over twice, and within it.
    const perMinute = (path: string, factor: number): number => PATHS[path]!.budget! * 2 * factor * 2;
    await minutes(db, "rereads", long, 0, nowMs, perMinute("rereads", 1.5));
    await minutes(db, "new-items", long - 1, 0, nowMs, perMinute("new-items", 1.5));
    await minutes(db, "commands", long, 0, nowMs, perMinute("commands", 0.5));
    const warn = await check("path-trips:rereads");
    assert.equal(warn?.state, "warn");
    assert.match(warn.text, /rereads: .* round trips per unit/);
    assert.equal(await check("path-trips:new-items"), undefined, "a minute short of the trips time");
    assert.equal(await check("path-trips:commands"), undefined, "within twice the budget");
  });
});

test("the new-item latency check reports the p99 from GitHub's creation to the core's opened event, and warns once it passes the new-items target", async () => {
  const { computeChecks } = await import("../src/health-checks.ts");
  const { PATHS } = await import("../src/db/path-meter.ts");
  await withDb("sqlite", async (db) => {
    const nowMs = Date.now(), q = queryDb(db);
    const target = PATHS["new-items"]!.targetMs!;
    const check = async () => (await computeChecks(db, nowMs)).find((c) => c.id === "new-item-latency");
    assert.equal((await check())?.state, "ok", "no new item");
    const open = async (number: number, lateMs: number): Promise<void> => {
      const openedAt = new Date(nowMs - 60_000), createdAt = new Date(openedAt.getTime() - lateMs).toISOString();
      await q.run(q.k.insertInto("items").values({ repo: "app", number, kind: "issue", state: "OPEN", title: `t${number}`, body: "b", created_at: createdAt, updated_at: createdAt, labels: "[]" }));
      await q.run(q.k.insertInto("item_events").values({ repo: "app", number, at: openedAt.toISOString(), kind: "opened", event_key: `opened:${number}`, state_after: "idle", line: "opened" }));
    };
    for (let n = 1; n <= 5; n++) await open(n, target / 10);
    const quick = await check();
    assert.equal(quick?.state, "ok", "every new item came in well under the target");
    assert.equal(quick.count, 5);
    await open(6, target * 3);
    const slow = await check();
    assert.equal(slow?.state, "warn", "the p99 passes the target once one is late");
    assert.equal(slow.count, 6);
  });
});

const req = (role: "operator" | "maintainer" | "viewer"): Req => ({
  method: "GET", path: "", params: {}, query: new URLSearchParams(), form: new URLSearchParams(),
  user: { login: role, role, canWrite: async () => false, canRead: async () => false }, csrf: "", nonce: "",
} as unknown as Req);

test("the monitor shows staff each path's cost and queue age, a path over its target marked, and the process lines; another reader gets neither", async () => {
  const [{ get }, { pathLines }] = await Promise.all([import("../src/dash/api/v2/monitor.ts"), import("../src/eval/monitor.ts")]);
  await withDb("sqlite", async (db) => {
    const nowMs = Date.now();
    await minutes(db, "commands", 3, 30_000, nowMs);
    await minutes(db, "dashboard", 3, 0, nowMs);
    await addStats(db, [{ scope: "process:runner", minute: minuteOf(nowMs - 60_000), statements: 0, round_trips: 0, ms: 0, calls: 1, loop_use: 250, idle_rtt_ms: 2 }]);
    const staff = await get(db, req("operator"));
    assert.ok(!staff.unread.includes("paths"));
    const commands = staff.paths?.find((p) => p.path === "commands");
    assert.ok(commands?.overTarget, "the latest minute is over the 10 s target");
    assert.ok(!staff.paths?.find((p) => p.path === "dashboard")?.overTarget);
    assert.deepEqual(staff.processes?.map((p) => [p.role, p.loopUse, p.idleRttMs]), [["runner", 0.25, 2]]);
    const text = pathLines(staff.paths!, staff.processes!, "since").join("\n");
    assert.ok(commands.units > 0 && commands.rounds > 0);
    assert.match(text, new RegExp(`commands: ${commands.units} units in ${commands.rounds} rounds.*OVER TARGET`));
    assert.match(text, /process runner .*25% busy, idle round trip 2 ms/);
    const viewer = await get(db, req("viewer"));
    assert.equal(viewer.paths, null);
    assert.equal(viewer.processes, null);
  });
});

test("the monitor shows staff each sync lane's queue age, the re-read lane marked when over its target", async () => {
  const [{ get }, { pathLines }] = await Promise.all([import("../src/dash/api/v2/monitor.ts"), import("../src/eval/monitor.ts")]);
  await withDb("sqlite", async (db) => {
    const nowMs = Date.now();
    await minutes(db, "lane:reread", 3, 90_000, nowMs);
    await minutes(db, "lane:bulk", 3, 240_000, nowMs);
    await minutes(db, "lane:chores", 3, 70_000, nowMs);
    const staff = await get(db, req("operator"));
    const lane = (name: string) => staff.lanes?.find((l) => l.lane === name);
    assert.deepEqual(staff.lanes?.map((l) => l.lane), ["bulk", "chores", "reread"]);
    assert.ok(lane("reread")?.overTarget && lane("reread")!.latestAgeMs! > lane("reread")!.targetMs!, "the re-read lane is over its 60 s target");
    assert.ok(!lane("bulk")?.overTarget && lane("bulk")?.targetMs === null && lane("bulk")!.latestAgeMs! > lane("reread")!.latestAgeMs!, "a bulk lane without a target shows its age unmarked");
    const text = pathLines(staff.paths!, staff.processes!, "since").join("\n");
    assert.match(text, /sync lanes, queue age now: bulk [^,]+, chores [^,]+, reread [^,]+\(target [^)]+\) OVER TARGET/);
    assert.equal((await get(db, req("viewer"))).lanes, null, "another reader gets none");
  });
});

test("the monitor lists the merge pass of a repo the reader may not read to an operator only", async () => {
  const { get } = await import("../src/dash/api/v2/monitor.ts");
  await withDb("sqlite", async (db) => {
    const nowMs = Date.now();
    await minutes(db, "merge:acme/hidden", 3, 0, nowMs);
    await minutes(db, "dashboard", 3, 0, nowMs);
    const names = async (role: "operator" | "maintainer") => ((await get(db, req(role))).paths ?? []).map((p) => p.path);
    assert.ok((await names("operator")).includes("merge:acme/hidden"), "an operator reads every repo");
    const maintainer = await names("maintainer");
    assert.ok(!maintainer.includes("merge:acme/hidden"), "a maintainer who cannot read the repo does not see its name");
    assert.ok(maintainer.includes("dashboard"), "the other paths stay");
  });
});

/** A child process with an IPC channel that runs `body` with the path meter loaded (`m`); resolves when it has closed. */
async function child(body: string): Promise<{ proc: ChildProcess; closed: Promise<unknown> }> {
  const url = pathToFileURL(new URL("../src/db/path-meter.ts", import.meta.url).pathname).href;
  const proc = spawn(process.execPath, [...process.execArgv, "--input-type=module", "-e", `const m = await import(${JSON.stringify(url)}); ${body}`], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  return { proc, closed: once(proc, "close") };
}

test("a job process hands its rows to the process that started it over its IPC channel, and they add to that process's own", async () => {
  resetPathsForTests();
  const job = { units: 3, oldest: 200_000, statements: 5 };
  const { proc, closed } = await child(`
    m.notePath("core-inbox", { statements: ${job.statements}, roundTrips: 2, ms: 3 }, { units: ${job.units}, ages: [100], oldest: ${job.oldest} });
    await m.handOffPaths(null);
  `);
  receivePaths(proc);
  notePath("core-inbox", { statements: 1, roundTrips: 1, ms: 1 }, { units: 1, ages: [5], oldest: 6 });
  await closed;
  const [row, ...more] = takePaths();
  assert.ok(row && !more.length);
  assert.equal(row.units, job.units + 1, "the job's units and the host's");
  assert.equal(row.statements, job.statements + 1);
  assert.equal(row.queue_oldest_ms, job.oldest, "the larger oldest age");
});

test("rows that arrive after the child exited but before its channel closed are still taken, and none after it closed", () => {
  resetPathsForTests();
  const proc = new EventEmitter() as ChildProcess;
  receivePaths(proc);
  const send = (scope: string): boolean => proc.emit("message", { k: PATHS_KIND, rows: [{ scope, minute: "2026-01-01T10:00", statements: 1, round_trips: 1, ms: 1, calls: 1, units: 1 }] });
  send("commands");
  proc.emit("exit", 0, null);
  send("rereads");
  proc.emit("close", 0, null);
  send("core-inbox");
  assert.deepEqual(takePaths().map((r) => r.scope).sort(), ["commands", "rereads"]);
});

test("the minute timer writes the finished minutes and the process reading, and its stop writes what is left", async () => {
  await withDb("sqlite", async (db) => {
    resetPathsForTests();
    const nowMs = Date.now();
    notePath("commands", { statements: 1, roundTrips: 1, ms: 1 }, { units: 1 }, nowMs - 5 * 60_000);
    const paths = startPathFlush(db, "test", { everyMs: 10 });
    const read = async () => await loadPathStats(db, minuteOf(nowMs - 10 * 60_000));
    for (let i = 0; i < 500 && !(await read()).some((r) => r.scope === "commands"); i++) await new Promise((r) => setTimeout(r, 20));
    const written = await read();
    assert.ok(written.some((r) => r.scope === "commands"), "a finished minute is written by the timer");
    // The current minute is held back by the timer and written by the stop.
    notePath("rereads", { statements: 1, roundTrips: 1, ms: 1 }, { units: 1 });
    await paths.stop();
    const last = await read();
    assert.ok(last.some((r) => r.scope === "rereads"), "the stop writes the minute in progress");
    assert.ok(last.some((r) => r.scope === "process:test" && r.calls > 0), "the process reading is recorded");
    assert.deepEqual(takePaths(), [], "nothing is left in the accumulator");
  });
});

test("the idle round trip is timed in a process whose job runs inside one meter, where no statement is in flight", async () => {
  await withDb("sqlite", async (db) => {
    resetPathsForTests();
    // A job's whole step runs in one meter: it must not keep the process from being idle between its statements.
    await db.meter(async () => {
      const paths = startPathFlush(db, "metered", { everyMs: 10 });
      await new Promise((r) => setTimeout(r, 300));
      await paths.stop();
    });
    const row = (await loadPathStats(db, minuteOf(Date.now() - 5 * 60_000))).find((r) => r.scope === "process:metered");
    assert.ok(row && row.idle_rtt_ms > 0, "the reading was taken");
  });
});

// A job process on SQLite: no IPC channel and nothing else left on its event loop once its work ended, so only the minute tick's
// own wait keeps it alive while stop() waits for that tick; without that Node exits 13 with stop() pending.
const JOB = `
import { connectDb } from ${JSON.stringify(new URL("../src/db/open.ts", import.meta.url).href)};
import { startPathFlush } from ${JSON.stringify(new URL("../src/db/path-meter.ts", import.meta.url).href)};
const db = await connectDb(process.argv[1]);
const paths = startPathFlush(db, "job", { everyMs: 20 });
// A write open across a tick: the tick finds the database busy and waits for an idle moment.
await db.write(async () => { await new Promise((r) => setTimeout(r, 300)); });
await paths.stop();
console.log("stopped");
`;

test("a job process whose write was open across a minute tick exits normally after stop()", { timeout: 30_000, skip: sqliteOnly("the child process opens the SQLite file itself") }, async () => {
  const file = join(mkdtempSync(join(SCRATCH, "paths-")), "t.db");
  const proc = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", JOB, file], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  proc.stdout.on("data", (d: Buffer) => { out += String(d); });
  proc.stderr.on("data", (d: Buffer) => { err += String(d); });
  try {
    const [code] = await once(proc, "close") as [number | null];
    assert.equal(code, 0, `the child exited ${code}: ${err}`);
    assert.ok(out.includes("stopped"), out);
  } finally {
    proc.kill();
  }
});
