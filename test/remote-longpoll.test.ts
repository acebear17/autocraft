// Long-polling claims (protocol 4): a claim with nothing to take waits for a call queued by another process, answers empty at
// its deadline (still counting its helper idle), never holds for protocol 3, stops at a cool-off or the user's max calls at
// once, stops when its client leaves or its credential is removed, and is answered cleanly when the dashboard shuts down.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";

// Every user-local window, the hold included, at a fifth: a 25 s hold is 5 s, the full retry every second. Read on import.
process.env.AUTOCRAFT_REMOTE_TIME_SCALE = "0.2";
const { SCRATCH } = await import("./scratch.ts");
const { connectDb } = await import("./helpers/raw-db.ts");
const { addLogin } = await import("../src/access.ts");
const { apiRoutes } = await import("../src/dash/api/index.ts");
const { createToken } = await import("../src/dash/mcp/tokens.ts");
const { loadConfig } = await import("../src/dash/server/config.ts");
const { startServer } = await import("../src/dash/server/index.ts");
const { FakeProvider } = await import("../src/dash/server/provider.ts");
const { RateLimiter } = await import("../src/dash/server/util.ts");
const { connect } = await import("../src/db.ts");
const { CLAIM_RETRY_S, enqueueCall } = await import("../src/remote/calls.ts");
const { ClaimWaits, Ticket } = await import("../src/remote/claim-wait.ts");
const { setRunnerMaxCalls } = await import("../src/remote/max-calls.ts");
const { ROUTES } = await import("../src/remote/protocol.ts");

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "remote-longpoll-"));
after(() => rmSync(dir, { recursive: true, force: true }));

describe("long-polling claims", async () => {
  const file = join(dir, "t.db"), perms = join(dir, "perms.json");
  writeFileSync(perms, "{}");
  const db = await connectDb(file), remoteDb = await connectDb(file, { busyTimeoutMs: 100 }), other = await connectDb(file);
  const tokens: Record<string, { token: string; id: number }> = {};
  for (const login of ["bob", "carol", "dave", "erin", "frank"]) {
    await addLogin(db, "cli", login, "maintainer", null);
    const t = await createToken(db, login, "runner", { kind: "runner" });
    tokens[login] = { token: t.token, id: t.row.id };
    await db.prepare("INSERT INTO repo_permissions (login, repo, permission, checked_at) VALUES (?, 'photocraft', 'write', ?) ON CONFLICT (login, repo) DO UPDATE SET permission = excluded.permission, checked_at = excluded.checked_at").run(login, new Date().toISOString());
  }
  const config = loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: file, AUTOCRAFT_DEV_PERMS: perms });
  const limiter = new RateLimiter(60, 3600_000);
  const s = await startServer({ config, db, remoteDb, provider: new FakeProvider(perms), routes: apiRoutes() });
  let closed = false;
  after(async () => { if (!closed) await s.close(); for (const c of [other, remoteDb, db]) await c.close(); });

  let n = 0;
  const claim = async (login: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const body = { requestId: `longpoll-${String(++n).padStart(4, "0")}`, protocol: 4, wait: 25, helperVersion: "1.2.0", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" }, ...extra };
    const t = Date.now();
    const r = await fetch(`${s.url}${ROUTES.claim}`, { method: "POST", headers: { authorization: `Bearer ${tokens[login]!.token}`, "content-type": "application/json" }, body: JSON.stringify(body), ...(signal && { signal }) });
    assert.equal(r.status, 200);
    return { reply: await r.json() as { lease: { id: number; secret: string } | null; retryAfter?: number; reason?: string }, ms: Date.now() - t, held: Number(r.headers.get("x-held-ms")) };
  };
  /** Queues a call through another connection, as a job process does. */
  const enqueue = async (): Promise<number> => await enqueueCall(other, {
    promptId: "review.opus", promptVersion: "t", tier: "top", effort: "high", askedModel: "opus", items: [{ repo: "photocraft", number: 1 }], level: 2, maxAttempts: 2,
    bundle: { promptId: "review.opus", promptVersion: "t", tier: "top", effort: "high", timeoutSeconds: 600, maxTurns: null, stdin: "x", system: null, mounts: [], mcpServers: [], keepSession: false, hints: {} },
  });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const idleAt = async (login: string) => (await db.prepare("SELECT idle_claim_at FROM remote_helpers WHERE token_id = ?").get(tokens[login]!.id) as { idle_claim_at: number | null } | undefined)?.idle_claim_at;
  /**
   * Starts a claim and returns once the server holds it: its first try found nothing and recorded its helper idle. A loaded
   * run gets there late. Returns early when the claim is answered first, which its caller then sees.
   */
  const heldClaim = async (login: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) => {
    await db.prepare("UPDATE remote_helpers SET idle_claim_at = NULL WHERE token_id = ?").run(tokens[login]!.id);
    const reply = claim(login, extra, signal);
    let answered = false;
    void reply.then(() => (answered = true), () => (answered = true));
    for (const end = Date.now() + 20_000; !answered && !(await idleAt(login)); await sleep(20)) assert.ok(Date.now() < end, `${login}'s claim was not held within 20 s`);
    return { reply };
  };
  const state = async (id: number) => (await db.prepare("SELECT state FROM remote_calls WHERE id = ?").get(id) as { state: string }).state;

  test("a held claim takes a call queued by another process within a second; a repeat of its request id gets the same lease", async () => {
    const { reply: first } = await heldClaim("bob", { requestId: "longpoll-same-0001" });
    const again = claim("bob", { requestId: "longpoll-same-0001" });
    await sleep(100);
    const at = Date.now();
    const id = await enqueue();
    const [a, b] = await Promise.all([first, again]);
    assert.equal(a.reply.lease?.id, id);
    assert.equal(b.reply.lease?.secret, a.reply.lease?.secret);
    assert.ok(Date.now() - at < 4000, `answered ${Date.now() - at} ms after the call was queued, well before the 5 s hold ended`);
    assert.ok(a.held > 0, "the reply says how long it waited");
  });

  test("a held claim with nothing to take answers empty at its deadline and records its helper as idle", async () => {
    const r = claim("bob", { wait: 2 });
    await sleep(100);
    await db.prepare("UPDATE remote_helpers SET idle_claim_at = NULL WHERE token_id = ?").run(tokens.bob!.id);
    const { reply, held, ms } = await r;
    assert.equal(reply.lease, null);
    assert.equal(reply.retryAfter, 0.2);
    // The hold ends 400 ms after the claim arrived; its first try and idle record, before the hold starts, come out of that.
    assert.ok(ms >= 400 && ms < 5000 && held > 0 && held < 4000, `answered after ${ms} ms, held ${held} ms of a 400 ms hold (a hold without the requested wait would run 5 s)`);
    assert.ok((await db.prepare("SELECT idle_claim_at FROM remote_helpers WHERE token_id = ?").get(tokens.bob!.id) as { idle_claim_at: number | null }).idle_claim_at !== null);
  });

  test("a protocol 3 claim is answered at once, whatever it sends as wait", async () => {
    const { reply, ms, held } = await claim("bob", { protocol: 3 });
    assert.equal(reply.lease, null);
    assert.equal(reply.retryAfter, CLAIM_RETRY_S);
    assert.equal(held, 0);
    assert.ok(ms < 4000, `answered in ${ms} ms, not after the 5 s hold`);
  });

  test("a held claim whose client left takes nothing; the next claim with the same request id gets the call", async () => {
    const ac = new AbortController();
    const gone = (await heldClaim("bob", { requestId: "longpoll-gone-0001" }, ac.signal)).reply.catch(() => null);
    ac.abort();
    await gone;
    await sleep(100);
    const id = await enqueue();
    await sleep(400);
    assert.equal(await state(id), "queued");
    const { reply } = await claim("bob", { requestId: "longpoll-gone-0001" });
    assert.equal(reply.lease?.id, id);
  });

  test("a runner's max calls at once and a cool-off end a held claim with their reason", async () => {
    await setRunnerMaxCalls(db, "carol", tokens.carol!.id, 1);
    const { reply: full } = await heldClaim("carol");
    // The runner leases a call meanwhile (another of its slots): queued and leased in one transaction, so the held claim never sees it queued.
    await other.write(async () => {
    const id = await enqueue();
    await other.prepare("UPDATE remote_calls SET state = 'leased', user_login = 'carol', token_id = ?, leased_at = ?, heartbeat_at = ? WHERE id = ?").run(tokens.carol!.id, Date.now(), Date.now(), id);
    });
    const a = await full;
    assert.equal(a.reply.lease, null);
    assert.match(a.reply.reason ?? "", /its Max calls at once/);
    assert.ok(a.ms < 4000, `answered after ${a.ms} ms of a 5 s hold`);

    const { reply: cooled } = await heldClaim("dave");
    await other.prepare("INSERT INTO remote_runner_cooloffs (token_id, login, until, reason) VALUES (?, 'dave', ?, 'testing cool-off')").run(tokens.dave!.id, Date.now() + 60_000);
    const b = await cooled;
    assert.equal(b.reply.reason, "testing cool-off");
    assert.ok(b.ms < 4000, `answered after ${b.ms} ms of a 5 s hold`);
  });

  test("a held claim whose credential is removed meanwhile leases nothing", async () => {
    const { reply: r } = await heldClaim("frank");
    await other.prepare("DELETE FROM mcp_tokens WHERE id = ?").run(tokens.frank!.id);
    const id = await enqueue();
    const { reply } = await r;
    assert.equal(reply.lease, null);
    assert.match(reply.reason ?? "", /credential was removed/);
    assert.equal(await state(id), "queued");
    await other.prepare("DELETE FROM remote_calls WHERE id = ?").run(id);
  });

  test("a claim of a login whose permission nothing can read is passed over as a no: no lease and no reason", async () => {
    await addLogin(db, "cli", "gina", "maintainer", null);
    const t = await createToken(db, "gina", "runner", { kind: "runner" });
    tokens.gina = { token: t.token, id: t.row.id };
    const id = await enqueue();
    const { reply } = await claim("gina", { protocol: 3 });
    assert.equal(reply.lease, null);
    assert.equal(reply.reason, undefined);
    assert.equal(await state(id), "queued");
    await other.prepare("DELETE FROM remote_calls WHERE id = ?").run(id);
  });

  test("a try in flight when shutdown answers its claim leases nothing", async () => {
    const waits = new ClaimWaits(remoteDb, { tickMs: 10, retryMs: 60_000 });
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), inTry = new Promise<void>((r) => { started = r; });
    let leased: boolean | null = null;
    const empty = async () => ({ lease: null, retryAfter: CLAIM_RETRY_S }) as never;
    const reply = waits.hold(new Ticket(new AbortController().signal), Date.now() + 60_000, {
      attempt: async (_now, { live }) => { started(); await gate; leased = live(); return null; },
      idle: async () => {}, empty, blocked: () => false,
    });
    await inTry;
    waits.close();
    assert.equal((await reply).lease, null);
    release();
    await sleep(20);
    assert.equal(leased, false);
    assert.equal(new Ticket(AbortSignal.abort()).gone, true, "a claim whose client left before it was held is gone");
  });

  test("shutting down answers held claims with a short retry, not a reset", async () => {
    const { reply: r } = await heldClaim("erin");
    const t = Date.now();
    closed = true;
    await s.close();
    const { reply } = await r;
    assert.equal(reply.lease, null);
    assert.ok(reply.retryAfter! >= 0.2 && reply.retryAfter! <= 1, `retryAfter ${reply.retryAfter}`);
    assert.ok(Date.now() - t < 4000, "answered before the 5 s hold ended");
  });
});
