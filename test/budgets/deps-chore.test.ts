// The round-trip budget of the deps chore (src/deps/links.ts syncPrDeps): the open PR heads whose dependency manifests are due
// are found in one read, read from GitHub ten heads to a query, and every read, the links it finds and the events that tell
// the items go in one write; then the pins not known to be on their default branch are checked again and stored in one more.
// So a round costs a fixed amount, however many heads it reads.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { loadLinks } from "../../src/data/deps/index.ts";
import { ensureItemRow, loadItemRow, writeItemRow } from "../../src/data/item/index.ts";
import { DEPS_PER_PASS, syncPrDeps } from "../../src/deps/links.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { putRepos, TEST_OWNER } from "../helpers/repos.ts";
import { tmpdir } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

const NOW = new Date("2026-12-01T10:00:00Z");
const MAIN = "1".repeat(40);
const head = (i: number) => i.toString(16).padStart(40, "a");
const upstream = (i: number) => i.toString(16).padStart(40, "b");

test("a deps chore round costs a fixed amount, however many heads it reads", async () => {
  await expectBudget("deps chore round", async (k) => {
    const file = join(tmpdir("budget-deps"), "t.db");
    const db = await connectDb(file);
    await db.run(db.k.deleteFrom("tracked_repos"));
    await db.run(db.k.insertInto("tracked_repos").values([{ name: "app", added_by: "t", added_at: "x", pipeline: 1 }, { name: "lib", added_by: "t", added_at: "x", pipeline: 1 }]));
    await putRepos(db, [{ name: "app" }, { name: "lib" }]);
    await db.run(db.k.insertInto("settings").values({ key: "core_v2", value: "1" }).onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" })));
    // app's default branch depends on lib, so every app PR's head manifests are read; each pins the head of the lib PR of its number.
    await db.run(db.k.insertInto("repo_deps").values({ repo: "app", upstream: "lib", sha: "m", pins: "[]", read_at: "t" }));
    const n = Array.from({ length: k }, (_, i) => i + 1);
    await db.run(db.k.insertInto("items").values(n.flatMap((i) => [
      { repo: "app", number: i, kind: "pr", state: "OPEN", title: "t", head_oid: head(i), head_ref: `use-${i}`, head_repo: `${TEST_OWNER}/app`, body: "" },
      { repo: "lib", number: i, kind: "pr", state: "OPEN", title: "t", head_oid: upstream(i), head_ref: `f-${i}`, head_repo: `${TEST_OWNER}/lib`, body: "" },
    ])));
    for (const i of n) {
      const item = { repo: "app", number: i };
      await ensureItemRow(db, item, "pr", "t");
      const r = (await loadItemRow(db, item))!;
      await writeItemRow(db, { ...r, state: "working", goal: "merge", started: { login: "mira", at: "t", via: "github" } }, r.version);
    }
    const shaOf = new Map(n.map((i) => [head(i), i]));
    const client = {
      spent: 0, remaining: null,
      query: async (q: string, vars: Record<string, string>) => {
        const out: Record<string, Record<string, unknown>> = {};
        if (q.includes("compare(")) {
          for (let j = 0; `h${j}` in vars; j++) out[`a${j}`] = { defaultBranchRef: { target: { oid: MAIN }, compare: { status: "DIVERGED" } } };
          return out;
        }
        // The manifest reads: each head's Cargo.toml, under the alias field its variable names.
        for (const [name, v] of Object.entries(vars)) {
          const m = /^x([a-z])(\d+)$/.exec(name);
          if (!m || !v.endsWith(":Cargo.toml")) continue;
          const i = shaOf.get(v.slice(0, v.indexOf(":")))!;
          const toml = `[dependencies]\nlib-core = { git = "https://github.com/${TEST_OWNER}/lib", rev = "${upstream(i)}" }\n`;
          (out[`a${m[2]}`] ??= { object: null })[`f${m[1]!.charCodeAt(0) - 97}`] = { __typename: "Blob", text: toml, isTruncated: false };
        }
        return out;
      },
    };
    return {
      db, file,
      run: async (on) => {
        const read = await syncPrDeps(on, client, NOW);
        assert.equal(read, Math.min(k, DEPS_PER_PASS), "every head due is read, up to a pass's share");
        const { from } = await loadLinks(on, [{ repo: "app", number: 1 }]);
        assert.ok(from.get("app#1")?.some((l) => l.source === "manifest" && l.on.repo === "lib" && l.on.number === 1), "the head's pin links it to the lib PR it names");
      },
      close: () => db.close(),
    };
  }, { perUnit: 0 });
});
