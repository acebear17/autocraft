// Dev only: round trips and time under the write lock, and in all, of a few reducer steps on a Postgres database the way the
// suite opens one (test/pg-suite.ts), with SIZE other PRs in the repo. Point it at the server through scripts/latency-proxy.ts
// to count each round trip as the cluster does (10 ms each way). SITES=1 lists the statements' call sites; SCANS=1 the
// sequential scans of one merge command (waits for the server's statistics, about 25 s).
//   AUTOCRAFT_TEST_PG_URL=<url> SIZE=1000 node --no-warnings --import ./test/suite-preload.ts test/reduce-lock.bench.ts
import { AUTO_RULE, type ItemEvent } from "../src/item/contract.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { reduceItem, recheckItem, REDUCE_DEPS, type ReduceDeps } from "../src/item/reduce.ts";
import { T0, T1, world } from "./world-db.ts";

const w = await (await world()).repo();
installFactsDeps({ sensitive: async () => [] });
for (const n of [1, 2, 3]) {
  await w.pr(n);
  await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(n);
}
await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
  VALUES ('app', 1, 'pr', 'waiting', 'merge', ?, ?, 'sha1', 'ci', 'queue:app', ?, 'sha1', 'direct', ?, ?)`).run(AUTO_RULE, T0, T0, T0, T0);
await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
  VALUES ('app', 1, 'review', 'final', 0, '{}', 'sha1', 'done', 'replied', ?, ?)`).run(T0, T0);
await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1') ON CONFLICT (key) DO NOTHING").run();
// Other items of the repo, as a day's work leaves them: SIZE PRs with their state, checks, comments, a task, history lines.
const SIZE = Number(process.env.SIZE ?? "0");
if (SIZE) {
  const g = `FROM generate_series(100, ${99 + SIZE}) n`;
  for (const q of [
    `INSERT INTO items (repo, number, kind, state, title, author, additions, deletions, head_oid, head_ref, base_ref, created_at, updated_at) SELECT 'app', n, 'pr', 'OPEN', 'PR ' || n, 'regular', 20, 0, 'sha' || n, 'fix-' || n, 'main', '${T0}', '${T0}' ${g}`,
    `INSERT INTO pr_checks (repo, number, head_oid, state, is_draft, overall, checks, mergeable, maintainer_can_modify, fetched_at) SELECT 'app', n, 'sha' || n, 'OPEN', 0, 'success', '[]', 'MERGEABLE', 1, '${T1}' ${g}`,
    `INSERT INTO item_state (repo, number, kind, state, updated_at) SELECT 'app', n, 'pr', 'idle', '${T0}' ${g}`,
    `INSERT INTO comments (repo, number, id, kind, author, created_at, body) SELECT 'app', n, 'c' || n || '-' || k, 'comment', 'regular', '${T0}', 'text' ${g}, generate_series(1, 2) k`,
    `INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at) SELECT 'app', n, 'review', 'final', 0, '{}', 'sha' || n, 'done', 'replied', '${T0}', '${T0}' ${g}`,
    `INSERT INTO item_events (repo, number, at, kind, state_after, line) SELECT 'app', n, '${T0}', 'command', 'idle', 'x' ${g}, generate_series(1, 3) k`,
    `INSERT INTO merges (repo, number, head_oid, run_id, at, path, outcome) SELECT 'app', n, 'sha' || n, 'r', '${T1}', 'direct', 'merged' ${g}`,
    `INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) SELECT 'app', 'm' || n, 'main', 'green', '[]', '[]', '${T0}', '${T0}', '${T0}' ${g}`,
    "ANALYZE",
  ]) await w.db.prepare(q).run();
}

let inside = false;
const sites = new Map<string, number>();
let trips = 0, holdMs = 0;
w.db.observe((e) => {
  if (e.kind === "write-lock") { if (inside) holdMs += e.holdMs; inside = false; return; }
  if (!inside) return;
  trips++;
  const s = e.site.replace(/\(?file:\S*\/(?=src\/)/, "").replace(/\)$/, "");
  sites.set(s, (sites.get(s) ?? 0) + 1);
}, { sites: true });
const deps: Partial<ReduceDeps> = { lockItemRowApplied: async (db, item, key) => { if (db.inTransaction("write")) inside = true; return REDUCE_DEPS.lockItemRowApplied(db, item, key); }, emit: async () => {} };

async function measure(name: string, run: () => Promise<unknown>) {
  trips = 0; holdMs = 0; sites.clear();
  const t0 = performance.now();
  await run();
  console.log(`${name}: ${trips} round trips under the write lock, ${Math.round(holdMs)} ms held, ${Math.round(performance.now() - t0)} ms in all`);
  if (process.env.SITES) for (const [s, n] of [...sites].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`  ${n} ${s}`);
}

const by = { login: "op", at: T1, via: "github" as const };
await measure("recheck of a queued PR", () => recheckItem(w.db, { repo: "app", number: 1 }, T1, "recheck", { deps }));
await measure("recheck of a queued PR (again)", () => recheckItem(w.db, { repo: "app", number: 1 }, T1, "recheck", { deps }));
const cmd = (n: number, k: string): ItemEvent => ({ item: { repo: "app", number: n }, at: T1, key: k, kind: "command", by, commands: [{ word: "merge", fullReview: false }], text: "merge" });
await measure("merge command on an idle PR", () => reduceItem(w.db, cmd(2, "comment:b1"), deps));
await measure("merge command on another idle PR", () => reduceItem(w.db, cmd(3, "comment:c1"), deps));
await measure("checks-changed on a started PR", () => reduceItem(w.db, { item: { repo: "app", number: 2 }, at: T1, key: "checks:2:x", kind: "checks-changed", head: "sha2" }, deps));
await measure("20 re-checks of other PRs (a sweep's page)", async () => { for (let n = 100; n < 120; n++) await recheckItem(w.db, { repo: "app", number: SIZE ? n : 1 }, T1, "sweep", { deps }); });
if (process.env.SCANS) {
  const scans = async () => new Map((await w.rows("SELECT relname, seq_scan, seq_tup_read FROM pg_stat_user_tables")).map((r) => [String(r.relname), [Number(r.seq_scan), Number(r.seq_tup_read)]] as const));
  await new Promise((r) => setTimeout(r, 11_000));
  const a = await scans();
  await measure("merge command (scans)", () => reduceItem(w.db, cmd(1, "comment:a9"), deps));
  await new Promise((r) => setTimeout(r, 11_000));
  const b = await scans();
  for (const [t, [n, rows]] of b) { const [n0, r0] = a.get(t) ?? [0, 0]; if (n > n0) console.log(`  seq ${t}: ${n - n0} scans, ${rows - r0} rows`); }
}
await w.db.close();
