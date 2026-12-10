// The response shapes the web client reads (web/src/api/types.ts): each main GET endpoint answers 200 with the fields the
// client names. Keys typed through `keys<T>()` fail to compile when the client's type drops them.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { AccessOverview, MainCi, PipelineState, Progress, PromptsReport, User } from "../web/src/api/types.ts";
import { apiRoutes } from "../src/dash/api/index.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { startServer } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { T0, tmpdir, world } from "./world-db.ts";

const keys = <T>() => (...k: (keyof T & string)[]): string[] => k;

const w = await (await (await (await world()).repo()).pr(1)).pr(2, { ci: "failure" });
await w.issue(3);
// PR 1 is under review in the item core.
await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, goal, started_by, started_at, started_via, updated_at) VALUES ('app', 1, 'pr', 'working', 'review', 'op', ?, 'test', ?)").run(T0, T0);
await w.db.prepare("INSERT INTO security_scans (id, repo, state, started_by, started_at) VALUES (900, 'app', 'done', 'op', '2026-01-01T00:00:00Z')").run();
await w.db.prepare(`INSERT INTO security_findings (repo, number, scan_id, area, title, severity, urgent, state, refs, reach, impact, fingerprint, fix_attempts, last_failure, created_at, updated_at)
  VALUES ('app', 1, 900, 'a', 't', 'high', 0, 'new', '[]', 'r', 'i', 'fp1', 1, 'the test passes without the fix', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
await w.db.prepare("INSERT INTO security_fix_log (repo, number, attempt, round, state, failure, title, created_at, ended_at) VALUES ('app', 1, 1, 1, 'failed', 'the test passes without the fix', 't', '2026-01-01T00:00:00Z', '2026-01-01T00:10:00Z')").run();
let base = "";
let stop: () => Promise<void>;
const jar = new Map<string, string>();
let csrf = "";

async function get(path: string): Promise<{ status: number; json: unknown }> {
  const r = await fetch(new URL(path, base), { headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), accept: "application/json" }, redirect: "manual" });
  for (const c of r.headers.getSetCookie()) { const [kv] = c.split(";"); jar.set(kv!.slice(0, kv!.indexOf("=")), kv!.slice(kv!.indexOf("=") + 1)); }
  csrf = r.headers.get("x-csrf-token") ?? csrf;
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : undefined };
}

/** [path, fields of the object, or of the first row of the array]. */
const OBJECTS: [string, string[]][] = [
  ["/api/me", keys<User>()("login", "role", "writeRepos")],
  ["/api/progress", keys<Progress>()("funnel", "repos", "mainCi")],
  ["/api/pipeline", ["stages", "steps", "runner", "sync", "counts"]],
  ["/api/pipeline/state", keys<PipelineState>()("enabled", "changedBy", "limits")],
  ["/api/pipeline/jobs", ["jobs", "total"]],
  ["/api/prompts", keys<PromptsReport>()("commit", "prompts")],
  ["/api/main-ci", keys<MainCi>()("summary", "repos")],
  ["/api/tasks", ["tasks", "next"]],
  ["/api/access", keys<AccessOverview>()("entries", "sessions")],
  ["/api/audit", ["entries", "total", "actions"]],
  ["/api/contributors", ["rule", "total", "byTier", "contributors"]],
  ["/api/repos/all", ["name", "tracked", "openPrs", "openIssues", "on", "canSwitch", "mainFixing"]],
  ["/api/search?q=PR", ["repo", "number", "kind", "title", "state"]],
];

describe("dashboard API shapes", () => {
  before(async () => {
    const dir = tmpdir("api-shapes");
    const perms = join(dir, "perms.json");
    writeFileSync(perms, JSON.stringify({ op: { app: "admin" } }));
    const config = loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: join(dir, "x.db"), AUTOCRAFT_DEV_PERMS: perms });
    const s = await startServer({ config, db: w.db, provider: new FakeProvider(perms), routes: apiRoutes({}) });
    base = s.url;
    stop = s.close;
    const hop = async (p: string) => {
      const r = await fetch(new URL(p, base), { headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") }, redirect: "manual" });
      for (const c of r.headers.getSetCookie()) { const [kv] = c.split(";"); jar.set(kv!.slice(0, kv!.indexOf("=")), kv!.slice(kv!.indexOf("=") + 1)); }
      return r.headers.get("location")!;
    };
    const auth = await hop("/auth/signin?return_to=/");
    const cb = await hop(`${auth}&login=op`);
    await hop(cb);
  });
  after(async () => { await stop(); w.close(); });

  for (const [path, fields] of OBJECTS) {
    test(path, async () => {
      const { status, json } = await get(path);
      assert.equal(status, 200);
      const obj = (Array.isArray(json) ? json[0] : json) as Record<string, unknown>;
      assert.ok(obj, `${path} returned no row`);
      for (const f of fields) assert.ok(f in obj, `${path} lacks ${f}`);
    });
  }

  test("an approval answers with the one repo it changed", async () => {
    await get("/api/me");
    const r = await fetch(new URL("/api/repos/mainfix-approve", base), {
      method: "POST", headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), "x-csrf-token": csrf, "content-type": "application/json" }, body: JSON.stringify({ name: "app" }),
    });
    const json = (await r.json()) as { name?: string; mainFixing?: { approved: boolean }; error?: string };
    assert.equal(r.status, 200, String(json.error));
    assert.equal(json.name, "app");
    assert.equal(json.mainFixing?.approved, true);
  });
});
