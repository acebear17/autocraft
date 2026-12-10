// The helper-claim permission read through the GitHub App: no dashboard session needed, one request per login and repo per minute.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { appPermission, clearPermissionCache, unreadWhy, writeAccess, type PermissionFn } from "../src/remote/permission.ts";
import { PERM_READ_TTL, PERM_WRITE_TTL, savePermissions } from "../src/data/access/index.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";

mkdirSync(SCRATCH, { recursive: true });

test("the app token path answers without a session and one request serves parallel lookups", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-permission-")), "t.db"));
  await putRepos(db, { name: "photocraft", owner: "acme" });
  const seen: string[] = [];
  const srv = createServer((req, res) => {
    seen.push(`${req.url} ${req.headers.authorization}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ permission: "write", role_name: "maintain" }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    clearPermissionCache();
    const deps = { mint: async () => "tok", apiBase: `http://127.0.0.1:${(srv.address() as { port: number }).port}` };
    const all = await Promise.all([1, 2, 3].map(() => appPermission(db, "Alice", "photocraft", deps)));
    assert.deepEqual(all.map((a) => a.kind === "ok" && a.permission), ["maintain", "maintain", "maintain"]);
    await appPermission(db, "alice", "photocraft", deps);
    assert.deepEqual(seen, ["/repos/acme/photocraft/collaborators/Alice/permission Bearer tok"]);
    const row = await db.get(db.k.selectFrom("repo_permissions").select("permission").where("login", "=", "Alice").where("repo", "=", "photocraft"));
    assert.equal(row!.permission, "maintain");
    clearPermissionCache();
    assert.equal((await appPermission(db, "bob", "photocraft", { ...deps, mint: async () => { throw new Error("no app"); } })).kind, "unavailable");
  } finally { srv.close(); }
});

test("a write check the app cannot read and no recent check decides is refused with a reason, not as a no", async () => {
  const db = await connectDb(join(mkdtempSync(join(SCRATCH, "remote-permission-")), "t.db"));
  const unavailable: PermissionFn = async () => ({ kind: "unavailable" });
  const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
  // A few minutes old: past the write window, inside the read window.
  const minutes = (PERM_WRITE_TTL + PERM_READ_TTL) / 2;
  await savePermissions(db, [
    { login: "old", repo: "photocraft", permission: "write", checkedAt: ago(PERM_READ_TTL + 60_000) },
    { login: "reader", repo: "photocraft", permission: "read", checkedAt: ago(minutes) },
    { login: "writer", repo: "photocraft", permission: "write", checkedAt: ago(minutes) },
  ]);
  for (const login of ["nobody", "old"]) {
    const w = writeAccess(db, login, unavailable);
    assert.equal(await w.canWrite("photocraft"), false, login);
    assert.equal(await w.writeError("photocraft"), unreadWhy(login, "photocraft"), login);
  }
  const reader = writeAccess(db, "reader", unavailable);
  assert.equal(await reader.canWrite("photocraft"), false);
  assert.equal(await reader.writeError("photocraft"), null);
  assert.equal(await writeAccess(db, "writer", unavailable).canWrite("photocraft"), true);
});
