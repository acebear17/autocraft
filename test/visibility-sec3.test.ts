// Text the planner stores once for every reader (queue rows, plan reasons, waits, decision facts) and the Needs feed are cut per
// reader: viewers get no staff text, a quiet pull request no staff discussion, and nobody a name of a repo hidden from them.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { addLogin } from "../src/access.ts";
import { finishRun, insertRun } from "../src/agents/runs.ts";
import { scopeToTracked } from "../src/repos.ts";
import { apiRoutes } from "../src/dash/api/index.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { startServer } from "../src/dash/server/index.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "visibility-sec3-"));
const dbFile = join(dir, "dash.db");
const permsFile = join(dir, "perms.json");
writeFileSync(permsFile, JSON.stringify({}));
const db = await connectDb(dbFile);
let base = "";
let close: () => Promise<void>;

before(async () => {
  const now = new Date().toISOString();
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "open-app", pipeline: 1 }, { name: "vault", pipeline: 1 }, { name: "oldrepo", pipeline: 1 }]));
  await db.run(db.k.deleteFrom("tracked_repos").where("name", "=", "oldrepo"));
  await putRepos(db, [{ name: "open-app", visibility: "public" }, { name: "vault", visibility: "private" }, { name: "oldrepo", visibility: "private" }]);
  const item = (repo: string, number: number, kind: string, state: string, title: string, body: string, head_oid: string | null, author: string, created_at: string, updated_at: string) =>
    db.run(db.k.insertInto("items").values({ repo, number, kind, state, title, body, head_oid, author, created_at, updated_at }));
  for (const [repo, n, kind] of [["open-app", 1, "pr"], ["open-app", 2, "pr"], ["open-app", 10, "issue"], ["vault", 7, "pr"], ["vault", 9, "pr"], ["oldrepo", 5, "pr"]] as const)
    await item(repo, n, kind, "OPEN", `title ${repo}#${n}`, "body", kind === "pr" ? `h${n}` : null, "alice", now, now);
  // open-app#2 is the quiet pull request of a security finding.
  await db.prepare("INSERT INTO security_scans (id, repo, state, started_by, started_at) VALUES (1, 'open-app', 'done', 'boss', ?)").run(now);
  await db.prepare(`INSERT INTO security_findings (repo, number, scan_id, area, title, severity, urgent, state, refs, reach, impact, fingerprint, created_at, updated_at, fix_pr)
    VALUES ('open-app', 50, 1, 'a', 't', 'high', 0, 'landing', '[]', 'r', 'i', 'fp', ?, ?, 2)`).run(now, now);
  // Item core rows: open-app#1 waits on the hidden repo's vault#7; open-app#2 (the quiet pull request) and vault#7 are idle.
  const state = (repo: string, number: number, extra: Record<string, unknown> = {}) =>
    db.run(db.k.insertInto("item_state").values({ repo, number, kind: "pr", state: "idle", updated_at: now, ...extra } as never));
  await state("open-app", 1, { state: "waiting", goal: "merge", started_by: "boss", started_at: now, started_via: "dashboard", wait_kind: "item", wait_ref: "vault#7", wait_since: now });
  await state("open-app", 2);
  await state("vault", 7);
  // A job across all repos and a sync whose texts name the hidden repo.
  await db.prepare("INSERT INTO jobs (step, params, requested_by, requested_at, state, started_at, ended_at, summary, error) VALUES ('dupes-compare', '{}', 'pipeline', ?, 'failed', ?, ?, 'compared vault#7', 'vault#7 failed')").run(now, now, now);
  await db.prepare("INSERT INTO sync_runs (started_at, ended_at, mode, items, error) VALUES (?, ?, 'search', 0, 'vault: not found')").run(now, now);
  // A model call recorded without item rows, about the hidden repo.
  await finishRun(db, await insertRun(db, { jobId: null, step: "dupes.compare-prs.opus", stage: 1, promptId: "p", promptVersion: "1", provider: "claude", model: "m", items: [], prompt: "prompt about vault#7" }), { state: "done", output: "vault" });
  await addLogin(db, "cli", "boss", "operator", null);
  await addLogin(db, "cli", "maint", "maintainer", null);
  await addLogin(db, "cli", "reader", "viewer", null);
  await scopeToTracked(db);
  const config = loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: dbFile, AUTOCRAFT_DEV_PERMS: permsFile });
  const s = await startServer({ config, db, provider: new FakeProvider(permsFile), routes: apiRoutes() });
  base = s.url;
  close = s.close;
});
after(async () => {
  await close();
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function signIn(login: string) {
  const jar = new Map<string, string>();
  const send = async (path: string) => {
    const r = await fetch(new URL(path, base), { headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), accept: "application/json" }, redirect: "manual" });
    for (const c of r.headers.getSetCookie()) {
      const [kv] = c.split(";");
      jar.set(kv!.slice(0, kv!.indexOf("=")), kv!.slice(kv!.indexOf("=") + 1));
    }
    return r;
  };
  const start = await send("/auth/signin?return_to=/");
  const auth = await send(`${start.headers.get("location")}&login=${login}`);
  assert.equal((await send(auth.headers.get("location")!)).status, 303);
  return async (path: string): Promise<string> => {
    const r = await send(path);
    assert.equal(r.status, 200, `${login} ${path}`);
    return r.text();
  };
}

test("viewers get a quiet pull request as its label only, and nobody reads an untracked repo's items", async () => {
  const boss = await signIn("boss"), reader = await signIn("reader"), maint = await signIn("maint");
  type Rows = { rows: { item: { repo: string; number: number }; title: string; line: string; label: string }[] };
  const staff = JSON.parse(await boss("/api/v2/items")) as Rows;
  assert.ok(staff.rows.find((r) => r.item.number === 2)!.title.length > 0);
  for (const get of [reader, maint]) assert.doesNotMatch(await get("/api/v2/items"), /oldrepo/);
  const quiet = (JSON.parse(await reader("/api/v2/items")) as Rows).rows.find((r) => r.item.repo === "open-app" && r.item.number === 2)!;
  assert.equal(quiet.title, "");
  assert.equal(quiet.line, quiet.label);
  const page = JSON.parse(await reader("/api/v2/items/open-app/2")) as { title: string; line: string; label: string; parts: unknown[] };
  assert.deepEqual([page.title, page.line, page.parts], ["", page.label, []]);
  assert.deepEqual((JSON.parse(await reader("/api/v2/items/open-app/2/events")) as { entries: unknown[] }).entries, []);
  assert.doesNotMatch(await maint("/api/v2/queue"), /oldrepo/);
});

test("a maintainer who cannot see a repo finds its name in no item, queue, job or model call", async () => {
  const boss = await signIn("boss"), maint = await signIn("maint");
  assert.match(await boss("/api/pipeline/jobs/1"), /vault#7 failed/);
  assert.match(await boss("/api/v2/items/open-app/1"), /vault#7/);
  for (const path of ["/api/v2/items", "/api/v2/home", "/api/v2/queue", "/api/v2/agents", "/api/maintain/repos",
    "/api/v2/items/open-app/1", "/api/pipeline", "/api/pipeline/jobs", "/api/pipeline/jobs/1"])
    assert.doesNotMatch(await maint(path), /vault/, path);
});
