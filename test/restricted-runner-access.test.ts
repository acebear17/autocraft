// A restricted Task Runner's credential (connected from Discord, src/remote/restricted.ts) reaches the Task Runner's claim and status
// routes only: the dashboard API and MCP refuse it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { linkProven } from "../src/data/access/index.ts";
import { apiRoutes } from "../src/dash/api/index.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { randomToken, sha256hex } from "../src/dash/server/crypto.ts";
import { startServer } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { approveRestrictedLogin, startLogin } from "../src/remote/device-login.ts";
import { PROTOCOL_VERSION, ROUTES } from "../src/remote/protocol.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "restricted-access-"));
const file = join(dir, "http.db"), perms = join(dir, "perms.json");
writeFileSync(perms, "{}");
const db = await connectDb(file);
let base = "";
let close: () => Promise<void>;
const credential = `acrun_${randomToken(32)}`;

before(async () => {
  const config = loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: file, AUTOCRAFT_DEV_PERMS: perms });
  const s = await startServer({ config, db, provider: new FakeProvider(perms), routes: apiRoutes() });
  base = s.url;
  close = s.close;
  // An outsider with a verified link (no access row) connects their runner from Discord.
  await linkProven(db, "user-hash-1", "olli", new Date().toISOString());
  const { userCode } = await startLogin(db, { credentialHash: sha256hex(credential), label: "laptop", machine: { hostname: "h", platform: "linux", arch: "x64" }, helperVersion: "1.16.5" }, "10.0.0.1", base);
  const approved = await approveRestrictedLogin(db, "olli", "user-hash-1", { guild: "g1", roles: ["r1"], userSealed: "" }, userCode.replace("-", ""));
  assert.ok(approved && approved !== "taken");
});
after(async () => {
  await close();
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(new URL(path, base), {
    method, headers: { authorization: `Bearer ${credential}`, accept: "application/json", ...(body !== undefined && { "content-type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: r.status, text: await r.text() };
};

test("a restricted runner's credential is refused on the dashboard API and on MCP, and claims on the runner route", async () => {
  for (const path of ["/api/me", "/api/runners", "/api/admin/access"]) {
    const r = await call("GET", path);
    assert.ok(r.status === 401 || r.status === 403, `${path}: ${r.status} ${r.text.slice(0, 200)}`);
  }
  for (const method of ["ping", "tools/list"]) {
    const mcp = await call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method });
    assert.equal(mcp.status, 403, mcp.text);
    assert.doesNotMatch(mcp.text, /"tools"/);
  }
  const claim = await call("POST", ROUTES.claim, { requestId: `req-${randomToken(8)}`, protocol: PROTOCOL_VERSION, helperVersion: "1.16.5", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } });
  assert.equal(claim.status, 200, claim.text);
  assert.equal((JSON.parse(claim.text) as { lease: unknown }).lease, null, "nothing of its owner's is queued");
});

test("a restricted runner's credential stops working once its Discord link is gone", async () => {
  await db.run(db.k.deleteFrom("main.discord_links").where("user_hash", "=", "user-hash-1"));
  const claim = await call("POST", ROUTES.claim, { requestId: `req-${randomToken(8)}`, protocol: PROTOCOL_VERSION, helperVersion: "1.16.5", harness: "claude", harnessVersion: "2.1", tiers: { top: "opus" } });
  assert.equal(claim.status, 401, claim.text);
});
