// Leader election on Postgres (src/db/leader.ts): a leader rides out a dropped lease connection and a stalled event loop, a frozen leader is
// replaced once its lease expires and its writes are fenced, also those that take no writer lock, and a transaction left
// idle by a client that stopped talking no longer holds the writer lock. Runs only against a server (AUTOCRAFT_TEST_PG_URL; scripts/pg-test.sh).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { elect, leaderKey, takeLease, type Lease } from "../src/db/leader.ts";
import { isFenced, setFence } from "../src/db/fence.ts";
import type { Db } from "./helpers/raw-db.ts";
import { needsPg, testDatabase } from "./test-db.ts";

const FAST = { retryMs: 100, checkMs: 100, leaseMs: 2_000, lossMs: 1_500, beatMs: 200, log: () => {} };
// With the write gate (src/db/write-mode.ts), as an app database has: a takeover holds it, so serializable fenced writes wait.
const SETTINGS = "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE leader_leases (role TEXT PRIMARY KEY, holder TEXT NOT NULL, epoch BIGINT NOT NULL, expires_ms BIGINT NOT NULL); CREATE TABLE write_gate (id INTEGER PRIMARY KEY)";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const timeout = (ms: number) => new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`not within ${ms} ms`)), ms).unref());
const leaseBackend = async (admin: Db): Promise<number | undefined> =>
  (await admin.prepare("SELECT pid FROM pg_stat_activity WHERE application_name = 'autocraft-leader-runner' AND datname = current_database()").get() as { pid: number } | undefined)?.pid;
/** The lease thread's connection once it has one other than `old`; a lease lost meanwhile fails with its reason. */
async function newLeaseBackend(admin: Db, lease: Lease, old?: number): Promise<number> {
  for (const end = Date.now() + 20_000; ; await sleep(20)) {
    assert.ok(!lease.lost.aborted, `lost before the lease thread had a connection (${String((lease.lost.reason as Error | undefined)?.message)})`);
    const pid = await leaseBackend(admin);
    if (pid !== undefined && pid !== old) return pid;
    assert.ok(Date.now() < end, "the lease thread had no connection within 20 s");
  }
}

/**
 * The lease thread starts once the lease is taken (a worker, its modules, a connection) and the lease counts from the
 * takeover, so the start comes out of the loss time. On a busy machine the start alone can take longer than FAST's 1.5 s:
 * the tests scale their times by how long a start takes here (1 on an idle machine).
 */
async function threadStartMs(): Promise<number> {
  const t = await testDatabase(SETTINGS);
  try {
    const [db, admin] = [await t.open(), await t.open()];
    const a = (await elect(db, "runner", { ...FAST, leaseMs: 600_000, lossMs: 590_000, url: t.target, holder: "probe", replicas: 2 }))!;
    const start = performance.now();
    try {
      await newLeaseBackend(admin, a);
    } finally {
      await a.release();
    }
    return performance.now() - start;
  } finally {
    await t.close();
  }
}
const SCALE = needsPg ? 1 : Math.max(1, Math.ceil((3 * await threadStartMs()) / FAST.lossMs));
const RUNNING = { ...FAST, leaseMs: FAST.leaseMs * SCALE, lossMs: FAST.lossMs * SCALE };

test("a leader whose lease connection drops renews on a new one and keeps leading", { skip: needsPg }, async () => {
  const t = await testDatabase(SETTINGS);
  let a: Lease | undefined;
  try {
    const [db, admin] = [await t.open(), await t.open()];
    a = (await elect(db, "runner", { ...RUNNING, url: t.target, holder: "a", replicas: 2 }))!;
    const before = await newLeaseBackend(admin, a);
    await admin.prepare(`SELECT pg_terminate_backend(${before})`).all();
    await newLeaseBackend(admin, a, before);
    // A renewal on the new connection, then time for a loss to be noticed had there been one.
    await sleep(RUNNING.lossMs);
    assert.ok(!a.lost.aborted, `the drop alone is not a loss (${String((a.lost.reason as Error | undefined)?.message)})`);
    setFence({ role: "runner", epoch: a.epoch });
    await db.prepare("INSERT INTO settings (key, value) VALUES ('x', 'a')").run();
  } finally {
    setFence(null);
    // A leader left running would lose its lease once the database is gone, and kill this process when a later test stalls it.
    await a?.release();
    await t.close();
  }
});

/** Holds this thread's event loop for `ms`, as a long synchronous piece of work does. */
const block = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { /* busy */ } };

test("a leader whose event loop stalls past the loss time keeps its lease; one stalled past the stall limit gives it up", { skip: needsPg }, async () => {
  const t = await testDatabase(SETTINGS);
  try {
    const [db, admin] = [await t.open(), await t.open()];
    const a = (await elect(db, "runner", { ...RUNNING, url: t.target, holder: "a", replicas: 2, stallMs: 6_000 * SCALE, killOnStall: false }))!;
    await newLeaseBackend(admin, a);
    block(3 * RUNNING.lossMs);
    await sleep(500);
    assert.ok(!a.lost.aborted, `renewed meanwhile: a standby could not have led (${String((a.lost.reason as Error | undefined)?.message)})`);
    const lease = await db.prepare("SELECT holder, epoch FROM leader_leases WHERE role = 'runner'").get() as { holder: string; epoch: number };
    assert.equal(lease.holder, "a");
    assert.equal(Number(lease.epoch), a.epoch);
    block(7_000 * SCALE);
    for (const end = Date.now() + 10_000; !a.lost.aborted; await sleep(20)) assert.ok(Date.now() < end, "a leader hung past the stall limit makes way");
    await a.release();
  } finally {
    await t.close();
  }
});

// A leader in a process of its own, so the test can freeze it: its connections stay open (the kernel still answers),
// but it renews nothing. It prints its epoch once it leads and "lost" when it notices the loss. It writes no status
// during the test, so it is not frozen inside a write transaction (whose writer lock would hold the takeover until the
// server ends the transaction).
const FROZEN = `
import { connectDb } from ${JSON.stringify(new URL("../src/db/open.ts", import.meta.url).href)};
import { elect } from ${JSON.stringify(new URL("../src/db/leader.ts", import.meta.url).href)};
const url = process.argv[1];
const db = await connectDb(url, { role: "dashboard", migrate: false });
const l = await elect(db, "runner", { ...${JSON.stringify(RUNNING)}, beatMs: 600000, log: () => {}, url, holder: "frozen", replicas: 2 });
process.stdout.write(l.epoch + "\\n");
l.lost.addEventListener("abort", () => process.stdout.write("lost\\n"));
setInterval(() => {}, 1000);
`;

test("a leader that stops renewing is replaced once its lease expires; its writes are refused and it stops when it runs again", { skip: needsPg }, async () => {
  const t = await testDatabase(SETTINGS);
  const stop = new AbortController();
  const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", FROZEN, t.target], { stdio: ["ignore", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async (): Promise<string> => String((await Promise.race([lines.next(), timeout(60_000)])).value);
  try {
    const epochA = Number(await next());
    assert.ok(epochA > 0, "the first copy leads");
    const db = await t.open();
    let standby = false;
    let b: Lease | null = null;
    // The fence is this process's, so B writes no status while the test swaps it.
    const bWon = elect(db, "runner", { ...RUNNING, beatMs: 600_000, url: t.target, holder: "b", replicas: 2, signal: stop.signal, onStandby: () => (standby = true) }).then((l) => (b = l));
    await sleep(1_000);
    for (const end = Date.now() + 30_000; !standby && !b; await sleep(20)) assert.ok(Date.now() < end, "the second copy read the lease within 30 s");
    assert.ok(standby && !b, "the second copy waits while the first renews");

    // Its first status write is not awaited by its election: frozen inside it, it would hold the writer lock the takeover needs.
    for (const end = Date.now() + 30_000; !String((await db.prepare("SELECT value FROM settings WHERE key = ?").get(leaderKey("runner")) as { value: string } | undefined)?.value).includes('"frozen"'); await sleep(20)) {
      assert.ok(Date.now() < end, "the first copy wrote its status within 30 s");
    }
    child.kill("SIGSTOP");
    await Promise.race([bWon, timeout(30_000 + RUNNING.leaseMs)]);
    const leaseB = b as Lease | null;
    assert.ok(leaseB && leaseB.epoch > epochA, "the standby leads under a later epoch");
    await sleep(300); // B's first status write, which is not awaited
    setFence({ role: "runner", epoch: epochA });
    await assert.rejects(db.prepare("INSERT INTO settings (key, value) VALUES ('x', 'a')").run(), (e) => isFenced(e));
    setFence({ role: "runner", epoch: leaseB.epoch });
    await db.prepare("INSERT INTO settings (key, value) VALUES ('x', 'b')").run();
    setFence(null);

    child.kill("SIGCONT");
    assert.equal(await next(), "lost", "the thawed leader notices it no longer leads");
    await sleep(500);
    assert.ok(!leaseB.lost.aborted, "and the new leader keeps leading");
    await leaseB.release();
  } finally {
    setFence(null);
    stop.abort();
    child.kill("SIGKILL");
    await t.close();
  }
});

// Each takeover records how many writes of the epoch it replaces it saw committed (a trigger, in the takeover's own
// statement): a fenced write that committed after the epoch moved would make the count fall short.
const TAKEOVERS = `${SETTINGS}; CREATE TABLE marks (epoch BIGINT NOT NULL); CREATE TABLE takeovers (old_epoch BIGINT NOT NULL, seen BIGINT NOT NULL);
CREATE FUNCTION note_takeover() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
  INSERT INTO takeovers VALUES (OLD.epoch, (SELECT count(*) FROM marks WHERE epoch = OLD.epoch)); RETURN NULL; END$$;
CREATE TRIGGER note_takeover AFTER UPDATE ON leader_leases FOR EACH ROW WHEN (OLD.epoch IS DISTINCT FROM NEW.epoch) EXECUTE FUNCTION note_takeover()`;

test("a fenced write that takes no writer lock commits before a takeover moves the epoch or is refused", { skip: needsPg }, async () => {
  const t = await testDatabase(TAKEOVERS);
  try {
    const [db, other] = [await t.open(), await t.open()];
    let epoch = Number((await takeLease(other, "runner", "a", 60_000))!.epoch);
    const outcomes = { committed: 0, refused: 0 };
    for (let i = 0; i < 50; i++) {
      setFence({ role: "runner", epoch });
      await other.prepare("UPDATE leader_leases SET expires_ms = 0").run();
      const write = sleep(Math.random() * 4).then(() => db.write(async () => {
        await db.prepare("INSERT INTO marks (epoch) VALUES (?)").run(epoch);
        await sleep(Math.random() * 4);
      }, { rows: true })).then(() => "committed" as const, (e: unknown) => {
        if (isFenced(e)) return "refused" as const;
        throw e;
      });
      const [outcome, won] = await Promise.all([write, sleep(Math.random() * 4).then(() => takeLease(other, "runner", `b${i}`, 60_000))]);
      outcomes[outcome]++;
      const seen = await other.prepare("SELECT seen FROM takeovers WHERE old_epoch = ?").get(epoch) as { seen: number };
      const marks = await other.prepare("SELECT count(*) AS n FROM marks WHERE epoch = ?").get(epoch) as { n: number };
      assert.equal(Number(marks.n), Number(seen.seen), `interleaving ${i}: every committed write of the old epoch came before the takeover`);
      assert.equal(Number(marks.n), outcome === "committed" ? 1 : 0);
      epoch = Number(won!.epoch);
    }
    assert.ok(outcomes.committed > 0 && outcomes.refused > 0, `both orders happened: ${JSON.stringify(outcomes)}`);
  } finally {
    setFence(null);
    await t.close();
  }
});

test("a write transaction left idle no longer holds the writer lock once the server ends it", { skip: needsPg }, async () => {
  const t = await testDatabase(SETTINGS);
  try {
    const [a, b] = [await t.open({ idleInTransactionMs: 300 }), await t.open()];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    // Global: under the writer lock exclusive in either write mode.
    const stuck = a.write(async () => {
      await a.prepare("INSERT INTO settings (key, value) VALUES ('a', '1')").run();
      await held;
    }, { global: true }).catch((e: unknown) => e);
    await sleep(100);
    const t0 = Date.now();
    await b.write(() => b.prepare("INSERT INTO settings (key, value) VALUES ('b', '1')").run(), { lockTimeoutMs: 5_000 });
    assert.ok(Date.now() - t0 < 3_000, "the waiting writer got the lock well before its limit");
    release();
    assert.ok(await stuck instanceof Error, "the idle transaction was ended, not committed");
    assert.equal(await b.prepare("SELECT value FROM settings WHERE key = 'a'").get(), undefined);
  } finally {
    await t.close();
  }
});
