// The JSON API through HTTP with the fake OAuth provider: sign-in, the item and search reads, and CSRF.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Progress, SearchHit, User } from "../web/src/api/types.ts";
import { addLogin } from "../src/access.ts";
import { excluded } from "../src/db/kx.ts";
import { scopeToTracked } from "../src/repos.ts";
import { apiRoutes } from "../src/dash/api/index.ts";
import { loadConfig } from "../src/dash/server/config.ts";
import { startServer } from "../src/dash/server/index.ts";
import { TokenBucket } from "../src/dash/server/limits.ts";
import { FakeProvider } from "../src/dash/server/provider.ts";
import { toBlob } from "../src/embed/store.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "api-test-"));
const dbFile = join(dir, "dash.db");
const permsFile = join(dir, "perms.json");
writeFileSync(permsFile, JSON.stringify({ boss: { photocraft: "admin" }, maint: { photocraft: "write" } }));

const db = await connectDb(dbFile);
let base = "";
let close: () => Promise<void>;

before(async () => {
  const now = new Date().toISOString();
  const ins = (repo: string, number: number, kind: string, state: string, title: string, body: string, author: string, created_at: string, updated_at: string, closing_issues: string | null) =>
    db.run(db.k.insertInto("items").values({ repo, number, kind, state, title, body, author, created_at, updated_at, closing_issues }));
  await ins("photocraft", 1, "pr", "OPEN", "Add wave filter", "<script>x</script> body", "alice", now, now, "[5]");
  await ins("photocraft", 2, "pr", "OPEN", "Add ripple filter", "b", "bob", now, now, null);
  await ins("filmcraft", 3, "pr", "OPEN", "Fix audio drift", "c", "carol", now, now, null);
  await ins("photocraft", 4, "issue", "OPEN", "Crash on save", "d", "dave", now, now, null);
  await ins("photocraft", 5, "issue", "OPEN", "Wave filter missing", "e", "erin", now, now, null);
  await ins("untracked-repo", 6, "pr", "OPEN", "Add wave filter elsewhere", "f", "frank", now, now, null);
  await db.run(db.k.updateTable("items").set({ additions: 40, deletions: 3, changed_files: 7 }).where("repo", "=", "photocraft").where("number", "=", 1));
  await db.run(db.k.insertInto("comments").values({ repo: "photocraft", number: 1, id: "c1", kind: "comment", author: "alice", created_at: now, body: "looks good" }));
  await db.run(db.k.insertInto("item_state").values({ repo: "photocraft", number: 1, kind: "pr", state: "idle", updated_at: now } as never));
  await putRepos(db, [{ name: "photocraft", visibility: "public" }, { name: "filmcraft", visibility: "public" }, { name: "private-search", visibility: "private" }]);
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "photocraft" }, { name: "filmcraft" }, { name: "private-search" }]));
  await addLogin(db, "cli", "boss", "operator", null);
  await addLogin(db, "cli", "viewer1", "viewer", null);
  await addLogin(db, "cli", "maint", "maintainer", null);
  await addLogin(db, "cli", "chatty", "maintainer", null);
  await addLogin(db, "cli", "pal", "maintainer", null);
  await addLogin(db, "cli", "batcher", "maintainer", null);
  await scopeToTracked(db);
  const config = loadConfig({ AUTOCRAFT_DEV_AUTH: "1", AUTOCRAFT_LISTEN: "127.0.0.1:0", AUTOCRAFT_DB: dbFile, AUTOCRAFT_DEV_PERMS: permsFile });
  const routes = apiRoutes({ embedder: { id: "test", dim: 2, embed: async (texts) => texts.map(() => new Float32Array([1, 0])) } });
  // A command-item budget that does not refill while the tests run, so a refusal does not depend on how long they take.
  const s = await startServer({ config, db, provider: new FakeProvider(permsFile), routes, commandItems: new TokenBucket(200, 1e-6) });
  base = s.url;
  close = s.close;
});
after(async () => {
  await close();
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

class Client {
  jar = new Map<string, string>();
  csrf = "";
  async req(method: string, path: string, opts: { body?: unknown; csrf?: string | null; headers?: Record<string, string> } = {}): Promise<Response> {
    const headers: Record<string, string> = { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "), accept: "application/json", ...opts.headers };
    const csrf = opts.csrf === undefined ? this.csrf : opts.csrf;
    if (method === "POST" && csrf !== null) headers["x-csrf-token"] = csrf;
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const r = await fetch(new URL(path, base), { method, headers, body, redirect: "manual" });
    for (const c of r.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const k = kv!.slice(0, kv!.indexOf("=")), v = kv!.slice(kv!.indexOf("=") + 1);
      if (/Max-Age=0/.test(c)) this.jar.delete(k);
      else this.jar.set(k, v);
    }
    return r;
  }
  async json<T>(method: string, path: string, body?: unknown, status = 200): Promise<T> {
    const r = await this.req(method, path, { body });
    const text = await r.text();
    assert.equal(r.status, status, `${method} ${path}: ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }
  get = <T>(path: string) => this.json<T>("GET", path);
  post = <T>(path: string, body?: unknown, status = 200) => this.json<T>("POST", path, body, status);
}

async function signedIn(login: string): Promise<Client> {
  const c = new Client();
  const start = await c.req("GET", "/auth/signin?return_to=/");
  const auth = await c.req("GET", `${start.headers.get("location")}&login=${login}`);
  const done = await c.req("GET", auth.headers.get("location")!);
  assert.equal(done.status, 303, `sign-in of ${login}`);
  const me = await c.req("GET", "/api/me");
  c.csrf = me.headers.get("x-csrf-token") ?? "";
  assert.ok(c.csrf);
  return c;
}

describe("api", () => {
  test("without a session every endpoint answers 401 JSON", async () => {
    const c = new Client();
    const r = await c.req("GET", "/api/me");
    assert.equal(r.status, 401);
    assert.deepEqual(await r.json(), { error: "sign-in required" });
    for (const path of ["/api/v2/items/photocraft/1", "/api/search?q=wave"]) assert.equal((await c.req("GET", path)).status, 401, path);
    assert.equal((await c.req("POST", "/api/v2/request", { body: { text: "review" }, csrf: "x" })).status, 401);
  });

  test("/api/live streams events", async () => {
    const boss = await signedIn("boss");
    const ctl = new AbortController();
    const stream = await fetch(new URL("/api/live", base), { headers: { cookie: [...boss.jar].map(([k, v]) => `${k}=${v}`).join("; "), accept: "text/event-stream" }, signal: ctl.signal });
    assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
    ctl.abort();
  });

  test("me and reads: role, write repos, item, search and progress", async () => {
    const boss = await signedIn("boss");
    const me = await boss.get<User>("/api/me");
    assert.equal(me.role, "operator");
    assert.deepEqual(me.writeRepos, ["photocraft"]);
    assert.equal((await (await signedIn("maint")).get<User>("/api/me")).role, "maintainer");
    const page = await boss.get<{ title: string; author: string | null; state: string; history: unknown[] }>("/api/v2/items/photocraft/1");
    assert.deepEqual([page.title, page.author], ["Add wave filter", "alice"]);
    assert.equal((await boss.req("GET", "/api/v2/items/photocraft/4")).status, 404, "an item the core has no row of");
    assert.equal((await boss.req("GET", "/api/v2/items/untracked-repo/6")).status, 404);
    const byRef = await boss.get<SearchHit[]>("/api/search?q=photocraft%231");
    assert.deepEqual(byRef.map((h) => h.number), [1]);
    const byWords = await boss.get<SearchHit[]>("/api/search?q=wave%20filter");
    assert.deepEqual(byWords.map((h) => `${h.repo}#${h.number}`).sort(), ["photocraft#1", "photocraft#5"]);
    const p = await boss.get<Progress>("/api/progress");
    assert.equal(p.funnel.open, 5);
    assert.equal(p.perHour.length, 24);
  });

  test("semantic search ranks in the requested repo and respects its visibility", async () => {
    const at = new Date().toISOString();
    await db.run(db.k.insertInto("item_embeddings").values([
      { repo: "filmcraft", number: 3, model: "test", hash: "a", vec: toBlob(new Float32Array([1, 0])), at },
      { repo: "photocraft", number: 1, model: "test", hash: "b", vec: toBlob(new Float32Array([0, 1])), at },
      { repo: "photocraft", number: 2, model: "test", hash: "c", vec: toBlob(new Float32Array([0.8, 0.6])), at },
    ]));
    await db.run(db.k.insertInto("main.security_findings").values({ repo: "photocraft", number: 1, scan_id: 1, area: "test", title: "Private finding", severity: "high", refs: "[]", reach: "r", impact: "i", fingerprint: "f", state: "landing", fix_pr: 2, created_at: at, updated_at: at }));

    const path = "/api/search?mode=semantic&q=filter&limit=1";
    const boss = await signedIn("boss");
    const viewer = await signedIn("viewer1");
    assert.deepEqual((await boss.get<SearchHit[]>(path)).map((h) => h.repo), ["filmcraft"]);
    assert.deepEqual((await boss.get<SearchHit[]>(`${path}&repo=photocraft`)).map((h) => `${h.repo}#${h.number}`), ["photocraft#2"]);
    assert.deepEqual((await viewer.get<SearchHit[]>(`${path}&repo=photocraft`)).map((h) => `${h.repo}#${h.number}`), ["photocraft#1"]);
    assert.equal((await viewer.req("GET", `${path}&repo=private-search`)).status, 404);
    assert.equal((await viewer.req("GET", `${path}&repo=untracked-repo`)).status, 404);
  });

  test("a POST without the CSRF header, or from another origin, is refused", async () => {
    const pal = await signedIn("pal");
    const refused: { csrf?: string | null; headers?: Record<string, string> }[] = [
      { csrf: null }, { csrf: "wrong" }, { headers: { origin: "https://evil.example" } }, { headers: { "sec-fetch-site": "cross-site" } },
    ];
    for (const opts of refused) {
      const r = await pal.req("POST", "/api/v2/request", { body: { text: "x" }, ...opts });
      assert.equal(r.status, 403, JSON.stringify(opts));
      assert.match(r.headers.get("content-type") ?? "", /application\/json/);
    }
    const same = await pal.req("POST", "/api/v2/request", { body: { text: "same origin" }, headers: { origin: base } });
    assert.equal(same.status, 200);
  });

  test("selected rows spend the login's command-item budget before anything is applied", async () => {
    const batcher = await signedIn("batcher");
    const one = { repo: "photocraft", number: 1 };
    const stateOf = async () => await db.all(db.k.selectFrom("item_state").select(["state", "updated_at"]).where("repo", "=", "photocraft").where("number", "=", 1));
    const eventsOf = async () => (await batcher.get<{ entries: unknown[] }>("/api/v2/items/photocraft/1/events")).entries.length;
    const before = { state: await stateOf(), events: await eventsOf() };
    // A full batch, refused by visibility, still spends its items.
    const many = Array.from({ length: 200 }, (_, i) => ({ repo: "untracked-repo", number: i + 1 }));
    assert.equal((await batcher.req("POST", "/api/v2/request", { body: { text: "hold", items: many } })).status, 404);
    const refused = await batcher.req("POST", "/api/v2/request", { body: { text: "hold", items: [one] } });
    assert.equal(refused.status, 429);
    assert.ok(Number(refused.headers.get("retry-after")) > 0, "it says how long to wait");
    assert.match(((await refused.json()) as { error: string }).error, /wait \d+ seconds/);
    assert.deepEqual({ state: await stateOf(), events: await eventsOf() }, before, "the refused request applies nothing");
  });
});
