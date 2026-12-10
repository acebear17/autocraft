// The Overview read: slot use averaged over its windows, the items that have not moved, the car CI jobs that never started, the
// rebuilds by reason and the approval-to-merge percentiles, all over the repos the reader sees, with the staff-only parts empty
// for viewers.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { get } from "../src/dash/api/v2/overview.ts";
import type { Req } from "../src/dash/types.ts";
import { putRepos } from "./helpers/repos.ts";
import { world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

const as = (login: string, role: "viewer" | "operator"): Req => ({
  method: "GET", path: "/api/v2/overview", params: {}, query: new URLSearchParams(), form: new URLSearchParams(),
  // The viewer may not read the private repo `secret`.
  user: { login, role, canWrite: async () => role === "operator", canRead: async (repo) => repo !== "secret" }, csrf: "", nonce: "",
});

test("the overview measures capacity, flow, throughput and trains over the repos the reader sees, and keeps staff parts from viewers", async () => {
  const w = (current = await (await world()).repo());
  const db = w.db;
  const now = Date.now();
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  await putRepos(db, { name: "secret", visibility: "private", default_branch: "main" });
  await db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES ('secret', 'op', ?, 0)").run(ago(9000));

  // Two connected Task Runners of a maintainer, one per model family, and one whose status went stale.
  await db.prepare("INSERT INTO access (login, role) VALUES ('mira', 'maintainer')").run();
  for (const [id, harness, slots, busy, reportedMin] of [[1, "claude", 6, 3, 0], [2, "codex", 2, 1, 0], [3, "claude", 9, 9, 600]] as const) {
    await db.prepare("INSERT INTO mcp_tokens (id, login, token_hash, created_at, expires_at, kind, can_run) VALUES (?, 'mira', ?, ?, ?, 'runner', 1)").run(id, `h${id}`, ago(9000), new Date(now + 86_400_000).toISOString());
    await db.prepare("INSERT INTO remote_helpers (token_id, login, readiness, harness, models, reserve, reported_at, slots, busy) VALUES (?, 'mira', 'ready', ?, '{}', '{}', ?, ?, ?)")
      .run(id, harness, now - reportedMin * 60_000, slots, busy);
  }
  // Runner model calls: one running for the last half hour, one that ran hours ago (inside the day, outside the hour).
  const run = (harness: string, start: number, end: number | null) => db.prepare(`INSERT INTO agent_runs (step, stage, prompt_id, prompt_version, provider, model, state, started_at, ended_at, user_login, harness)
    VALUES ('review', 1, 'p', '1', 'claude', 'opus', ?, ?, ?, 'mira', ?)`).run(end === null ? "running" : "done", ago(start), end === null ? null : ago(end), harness);
  await run("claude", 30, null);
  await run("claude", 600, 300);
  await run("codex", 600, 140);
  // Model calls queued: one of app, one of no repo, one of the hidden repo.
  for (const [repo, queuedMin] of [["app", 7], [null, 3], ["secret", 50]] as const) {
    await db.prepare(`INSERT INTO remote_calls (step, stage, prompt_id, prompt_version, tier, effort, asked_model, bundle, state, repo, since, seen_at, queued_since, max_attempts, timeout_ms)
      VALUES ('review', 1, 'p', '1', 'top', 'high', 'opus', '{}', 'queued', ?, ?, ?, ?, 2, 60000)`).run(repo, now, now, now - queuedMin * 60_000);
  }

  // Items: working for long and lately, waiting on CI for long and on the author lately, asking, held; one of the hidden repo.
  const state = (repo: string, n: number, s: string, changedMin: number, extra: { wait?: string; parked?: boolean } = {}) => db.prepare(`INSERT INTO item_state
    (repo, number, kind, state, goal, wait_kind, wait_ref, wait_since, parked_kind, parked_by, parked_at, updated_at) VALUES (?, ?, 'pr', ?, 'review', ?, ?, ?, ?, ?, ?, ?)`)
    .run(repo, n, s, extra.wait ?? null, extra.wait ? "x" : null, extra.wait ? ago(changedMin) : null, extra.parked ? "hold" : null, extra.parked ? "mira" : null, extra.parked ? ago(changedMin) : null, ago(changedMin));
  await state("app", 1, "working", 300);
  await state("app", 2, "working", 10);
  await state("app", 3, "waiting", 500, { wait: "ci" });
  await state("app", 4, "waiting", 20, { wait: "author" });
  await state("app", 5, "asking", 200);
  await state("app", 6, "parked", 900, { parked: true });
  await state("secret", 7, "working", 400);

  // Merges of the day, carried by AutoCraft (approved) or not, each with its approval; one of the hidden repo.
  for (const [repo, n, closedMin, approvedMin] of [["app", 10, 60, 180], ["app", 11, 120, 125], ["app", 12, 30, null], ["secret", 13, 40, 90]] as const) {
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, created_at, updated_at, closed_at, merged_at) VALUES (?, ?, 'pr', 'MERGED', 't', ?, ?, ?, ?)").run(repo, n, ago(9000), ago(closedMin), ago(closedMin), ago(closedMin));
    if (approvedMin !== null) {
      await db.prepare("INSERT INTO item_state (repo, number, kind, state, approved_by, approved_at, approved_via, updated_at) VALUES (?, ?, 'pr', 'merged', 'mira', ?, 'github', ?)").run(repo, n, ago(approvedMin), ago(closedMin));
    }
  }
  for (const [kind, outcome] of [["review", "replied"], ["review", "failed"], ["fix", "pushed"], ["implement", "pushed"]] as const) {
    await db.prepare("INSERT INTO tasks (repo, number, kind, pushes, state, outcome, created_at, ended_at) VALUES ('app', 1, ?, ?, 'done', ?, ?, ?)").run(kind, kind === "review" ? 0 : 1, outcome, ago(100), ago(50));
  }

  // app's train: a queued PR in an open car whose CI started 40 minutes ago, a workflow run that never started and a check still
  // queued on it, and cars superseded today by reason (one from before the reason was stored).
  await db.prepare("UPDATE item_state SET merge_head = 'sha2', merge_mode = 'batch', merge_queued_at = ? WHERE repo = 'app' AND number = 2").run(ago(60));
  const car = async (state: string, reason: string | null, updatedMin: number, prAtMin: number | null) => Number((await db.prepare(`INSERT INTO merge_batches
    (repo, branch, state, base_sha, commit_sha, created_at, updated_at, pr_number, pr_at, rebuild_reason) VALUES ('app', 'b', ?, 'm', 't', ?, ?, ?, ?, ?) RETURNING id`)
    .get(state, ago(updatedMin), ago(updatedMin), prAtMin === null ? null : 900, prAtMin === null ? null : ago(prAtMin), reason))!.id);
  const open = await car("open", null, 40, 40);
  for (const [reason, updated] of [["outside", 100], ["outside", 200], ["left", 300], [null, 400], ["left", 3000]] as const) await car("superseded", reason, updated, null);
  await db.prepare("INSERT INTO merge_car_runs (repo, batch_id, run_id, workflow, created_at) VALUES ('app', ?, 1, 'CI', ?)").run(open, ago(35));
  await db.prepare("INSERT INTO merge_car_runs (repo, batch_id, run_id, workflow, created_at) VALUES ('app', ?, 2, 'Fresh', ?)").run(open, ago(2));
  await db.prepare("INSERT INTO merge_car_checks (repo, batch_id, name, role, status) VALUES ('app', ?, 'build (macos)', 'required', 'queued')").run(open);
  await db.prepare("INSERT INTO merge_car_checks (repo, batch_id, name, role, status, started_at) VALUES ('app', ?, 'test', 'required', 'in_progress', ?)").run(open, ago(30));

  await db.prepare("INSERT INTO effects (repo, number, kind, payload, state, next_at, created_at) VALUES ('app', 1, 'comment', '{}', 'pending', ?, ?)").run(ago(5), ago(5));
  await db.prepare("INSERT INTO jobs (step, params, requested_by, requested_at, state, started_at, ended_at, repo) VALUES ('review', '{}', 'pipeline', ?, 'failed', ?, ?, 'app')").run(ago(30), ago(30), ago(20));
  for (const key of ["merge:app", "merge:secret"]) {
    await db.prepare("INSERT INTO stage_trips (stage, active, reason, evidence, tripped_at) VALUES (?, 1, 'three red cars', '[]', ?)").run(key, ago(15));
  }

  const staff = await get(db, as("op", "operator"));
  const viewer = await get(db, as("vic", "viewer"));

  // Capacity: the stale runner is not connected; the averages lie within the slots, and the day's differs from the hour's.
  assert.equal(staff.capacity.runners?.n, 2);
  const slots = staff.capacity.slots!;
  assert.ok(slots.busy <= slots.total);
  for (const v of [slots.avg1h, slots.avg24h]) assert.ok(v > 0 && v <= slots.total, `${v} within 0 and ${slots.total}`);
  assert.notEqual(slots.avg1h, slots.avg24h);
  assert.deepEqual(staff.capacity.families?.map((f) => f.harness), ["claude", "codex"]);
  const codex = staff.capacity.families!.find((f) => f.harness === "codex")!;
  assert.ok(codex.avg1h < codex.avg24h, "a codex run outside the hour counts only in the day");
  assert.ok(viewer.capacity.waiting.n < staff.capacity.waiting.n, "the viewer does not count the hidden repo's call");
  assert.ok(viewer.capacity.waiting.oldest! > staff.capacity.waiting.oldest!);

  // Flow: only rows unchanged for two hours count as stuck; the held item is not in the stuck total.
  const st = (r: typeof staff, s: string) => r.flow.states.find((x) => x.state === s)!;
  assert.equal(st(viewer, "working").count.n, 2);
  assert.equal(st(viewer, "working").stuck.n, 1);
  assert.deepEqual(st(viewer, "working").oldest?.item, { repo: "app", number: 1 });
  assert.equal(st(viewer, "waiting").stuck.n, 1);
  assert.equal(st(viewer, "held").count.n, 1);
  assert.equal(viewer.flow.stuck.n, st(viewer, "working").stuck.n + st(viewer, "waiting").stuck.n + st(viewer, "asking").stuck.n);
  assert.deepEqual(viewer.flow.waits.map((x) => x.kind).sort(), ["author", "ci"]);
  assert.ok(st(staff, "working").count.n > st(viewer, "working").count.n, "staff who see the hidden repo count its item");

  // Throughput: approval to merge only over merges approved first; p50 at most p90.
  const t = viewer.throughput;
  assert.equal(t.merged.ours.n + t.merged.others.n, 3);
  assert.equal(t.hours.reduce((n, h) => n + h.ours + h.others, 0), 3);
  assert.equal(t.approvalToMerge.n, 2);
  assert.ok(t.approvalToMerge.p50! <= t.approvalToMerge.p90!);
  assert.equal(t.finished.reviews, 1, "a failed review is not finished work");
  assert.ok(t.finished.fixups > 0 && t.finished.implementations > 0);

  // The train: the job that never started and the queued check show, the fresh run does not; rebuilds of the day by reason.
  const train = viewer.train.find((r) => r.repo === "app")!;
  assert.equal(train.inCi, 1);
  assert.deepEqual(train.waitingJobs.map((j) => j.name).sort(), ["CI", "build (macos)"]);
  const by = Object.fromEntries(train.rebuilt.map((r) => [r.reason, r.n]));
  assert.deepEqual(by, { outside: 2, left: 1, other: 1 });

  // Queues and the parts only staff see.
  assert.equal(viewer.queues.effects.n, 1);
  assert.deepEqual(viewer.queues.failedJobs.map((j) => j.step), ["review"]);
  assert.deepEqual(viewer.queues.breakers.map((b) => b.key), ["merge:app"]);
  assert.deepEqual(staff.queues.breakers.map((b) => b.key).sort(), ["merge:app", "merge:secret"]);
  assert.equal(viewer.capacity.runners, null);
  assert.equal(viewer.capacity.slots, null);
  assert.equal(viewer.queues.writeBudget, null);
  assert.equal(viewer.service, null);
  assert.ok(staff.queues.writeBudget !== null && staff.service !== null);
  assert.ok(!JSON.stringify(viewer).includes("secret"), "nothing of the hidden repo reaches the viewer");
});
