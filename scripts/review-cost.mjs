// Where a full review's time and money go, per pull request and on average: read from the instance's database. It writes no row
// of its own. On Postgres it opens the configured database without migrating it. On SQLite the open itself applies this checkout's
// schema when the file's differs (src/db.ts open), so run it from a checkout of the instance's version; a SQLite file that does
// not exist is refused rather than created.
//
//   node --no-warnings scripts/review-cost.mjs <repo> <number> [<number> ...] [--json]
//   node --no-warnings scripts/review-cost.mjs --since 2026-12-01 [--repo <repo>] [--json]
//
// Run it from an AutoCraft checkout or image whose database (AUTOCRAFT_DB_URL or AUTOCRAFT_DB) is the instance's; like
// review-replay-facts.mjs it also runs from stdin (`node --input-type=module - <args> < review-cost.mjs`), with module paths
// resolved against the working directory, the AutoCraft root.
//
// Tasks name a repository by its short name ("designcraft"), so an owner given with <repo> or --repo ("storytold/designcraft") is
// dropped. With <repo> and numbers, each named pull request that has no ended full review gets its tasks listed under the table
// (id, kind, scope, state, outcome, created, ended), which shows why it did not match; --json gives them as `unmatched`.
//
// Limit: the model calls (remote_calls) are deleted 24 hours after they end (src/data/runners/calls-shared.ts KEEP_MS). For a review
// that began earlier the call figures (workspace start, passes, integrator, rest) can be missing or partial: they show as "-" when
// no call is left (and are left out of the averages), and the script says so on stderr. The cost comes from the task's result and
// does not expire. Measure a review within a day of its end to get all the figures.
//
// It reads ended full-review tasks (kind review, scope full). Per task:
// - queue: the task created (tasks.created_at) to its first run claimed (task_runs.claimed_at);
// - workspace start: that claim to the review's first model call queued (remote_calls.since, set when the call is inserted), the
//   time the run spends binding its workspace and placing its inputs; the workspace's own request to pod creation
//   (workspaces.created_at to pod_created_at, the pod's last create, so a retried create counts up to its last attempt) is shown
//   beside it, only for a workspace created after the review's first claim (a workspace an earlier task made, or one resumed,
//   has a created_at that has nothing to do with this review);
// - passes: the specialist passes' calls (task.review.find) from the first queued to the last ended (remote_calls.ended_at), and
//   their call queue time (remote_calls.queued_ms, the time each spent queued for a Task Runner), summed and the longest;
// - integrator: its calls (task.review.integrate, or task.review.full for a small change) from queued to ended, and their queue time;
// - rest: the task's time not in the above, up to its end (tasks.ended_at): report handling, retries, gaps between steps; "-" when
//   no call of the review is left to account for the rest;
// - cost per step and model: the review's record on the task's result (result.passes.totals), and the runs' summed cost
//   (task_runs.cost). A done task whose last run ended stopped or infra keeps that try's partial state in task_runs.pass_record
//   (the writer clears it for other ends, and at the task's end on its earlier runs, src/data/task/index.ts endRun and moveTask);
//   when the result has no record, the script reads the passes' calls from it (the merged calls, else the finished passes'),
//   without the integrator, and the variant and tier from its plan.
//   A review with no cost record shows "-" for its cost and is left out of the cost average. Cancelled tasks are not read.
// - floored and checked: from the record, the passes' candidates the minor floor dropped before the merge, and the candidates the
//   integrator was given to check; "-" for a review whose record has none (a small change, or one recorded before they were).
// Each row is labelled with its variant and tier together (auto/normal).
// A model call belongs to a task when its items name the pull request and it was queued between the task's first claim and its end.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const argv = process.argv.slice(2).filter((a) => a !== "-");
const flag = (name) => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const json = argv.includes("--json");
if (json) argv.splice(argv.indexOf("--json"), 1);
// Tasks keep a repository's short name: an owner given with it is dropped.
const short = (r) => (r === undefined ? undefined : r.split("/").pop());
const since = flag("--since"), repoFlag = short(flag("--repo"));
const [repoGiven, ...numArgs] = argv;
const repoArg = short(repoGiven);
const numbers = [...new Set(numArgs.map(Number))];
const usage = "usage: review-cost.mjs <repo> <number> [<number> ...] [--json] | review-cost.mjs --since <date> [--repo <repo>] [--json]";
if (since !== undefined ? Number.isNaN(Date.parse(since)) || argv.length > 0 : repoFlag !== undefined || !repoArg || !numbers.length || numbers.some((n) => !Number.isInteger(n) || n <= 0)) {
  console.error(usage);
  process.exit(2);
}
const mod = (p) => import(pathToFileURL(join(process.cwd(), p)).href);
const [{ connectDb, dbTarget, isPgUrl }, { queryDb }] = await Promise.all([mod("src/db/open.ts"), mod("src/db/query-db.ts")]);
// The calls table keeps a call 24 hours after it ends (src/data/runners/calls-shared.ts KEEP_MS).
const CALLS_KEEP_MS = 24 * 3600_000;

const PROMPTS = { find: "task.review.find", integrate: "task.review.integrate", full: "task.review.full" };
const ms = (iso) => (iso ? Date.parse(iso) : NaN);
const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
const names = (items, repo, number) => (parse(items) ?? []).some((x) => x && x.repo === repo && Number(x.number) === number);
const n = (v) => (v === null || v === undefined ? null : Number(v));

const target = dbTarget();
// Opening a SQLite file creates it (and its directory) when it is missing; a database to read must already be there.
if (!isPgUrl(target) && !existsSync(target)) {
  console.error(`no database at ${target}: set AUTOCRAFT_DB_URL or AUTOCRAFT_DB to the instance's database`);
  process.exit(2);
}
const db = await connectDb(target, { role: "cli", migrate: false });
const out = [];
const stale = [];
/** Each named pull request without an ended full review, with all its tasks. */
const unmatched = [];
try {
  const q = queryDb(db);
  let tq = q.k.selectFrom("tasks").select(["id", "repo", "number", "created_at", "ended_at", "result", "outcome"])
    .where("kind", "=", "review").where("scope", "=", "full").where("state", "=", "done").where("ended_at", "is not", null);
  if (since !== undefined) {
    tq = tq.where("created_at", ">=", new Date(Date.parse(since)).toISOString());
    if (repoFlag) tq = tq.where("repo", "=", repoFlag);
  } else tq = tq.where("repo", "=", repoArg).where("number", "in", numbers);
  const tasks = await q.all(tq.orderBy("id"));
  for (const t of tasks) {
    // A retry after an infra end has its try's number again; the id orders the runs of one try, so the last is the one with the record.
    const runs = await q.all(q.k.selectFrom("task_runs").select(["id", "try", "claimed_at", "ended_at", "workspace_id", "cost", "pass_record"]).where("task_id", "=", t.id).orderBy("try").orderBy("id"));
    const created = ms(t.created_at), ended = ms(t.ended_at);
    const claimed = runs.length ? ms(runs[0].claimed_at) : NaN;
    const number = Number(t.number);
    const calls = Number.isNaN(claimed) ? [] : (await q.all(q.k.selectFrom("remote_calls")
      .select(["id", "prompt_id", "items", "since", "started_at", "ended_at", "queued_ms", "model", "asked_model", "state"])
      .where("prompt_id", "in", Object.values(PROMPTS)).where("since", ">=", claimed).where("since", "<=", ended)))
      .filter((c) => names(c.items, t.repo, number))
      .map((c) => ({ id: Number(c.id), prompt: c.prompt_id, since: Number(c.since), ended: n(c.ended_at), queuedMs: Number(c.queued_ms ?? 0), model: c.model ?? c.asked_model, state: c.state }));
    // A call is deleted 24 hours after it ends, so one that began longer ago may be gone, or only some of its calls left.
    if (created < Date.now() - CALLS_KEEP_MS) stale.push(`${t.repo}#${number}${calls.length ? "" : " (no call left)"}`);
    const of = (...ps) => calls.filter((c) => ps.includes(c.prompt));
    const span = (cs) => {
      if (!cs.length) return null;
      const end = Math.max(...cs.map((c) => c.ended ?? ended));
      return end - Math.min(...cs.map((c) => c.since));
    };
    const busy = (cs) => cs.reduce((s, c) => s + ((c.ended ?? ended) - c.since), 0);
    const passes = of(PROMPTS.find), integ = of(PROMPTS.integrate, PROMPTS.full);
    const first = calls.length ? Math.min(...calls.map((c) => c.since)) : null;
    const ws = runs.length && runs[0].workspace_id && /^\d+$/.test(String(runs[0].workspace_id))
      ? await q.get(q.k.selectFrom("workspaces").select(["created_at", "pod_created_at"]).where("id", "=", Number(runs[0].workspace_id))) : undefined;
    // The result's record (ReviewPasses), else the last run's kept state (PassRecord.plan is a SavedReview: run, done, merged): the
    // variant name and plan are on `run`, the calls on `merged` once the passes merged, else on each finished pass in `done`.
    const saved = parse(runs.at(-1)?.pass_record)?.plan;
    const record = parse(t.result)?.passes ?? (saved?.run ? {
      variant: saved.run.name, plan: saved.run.plan,
      calls: Array.isArray(saved.merged?.calls) ? saved.merged.calls : Object.values(saved.done ?? {}).map((d) => d?.call).filter(Boolean),
      // Once the passes merged, the saved state holds the floor's count and the candidates the integrator was given.
      floored: saved.merged?.floored, checked: Array.isArray(saved.merged?.listed) ? saved.merged.listed.length : undefined,
    } : null);
    const totals = Array.isArray(record?.totals) ? record.totals : totalsOf(Array.isArray(record?.calls) ? record.calls : []);
    const step = {
      totalMs: ended - created,
      queueMs: Number.isNaN(claimed) ? null : claimed - created,
      workspaceStartMs: first === null ? null : first - claimed,
      // Only a workspace this review's run asked for: one made before its first claim was reused or resumed.
      podMs: ws?.created_at && ws?.pod_created_at && ms(ws.created_at) >= claimed ? ms(ws.pod_created_at) - ms(ws.created_at) : null,
      passesMs: span(passes), passesCallQueueMs: passes.reduce((s, c) => s + c.queuedMs, 0), passesCallQueueMaxMs: passes.length ? Math.max(...passes.map((c) => c.queuedMs)) : null,
      integratorMs: integ.length ? busy(integ) : null, integratorCallQueueMs: integ.reduce((s, c) => s + c.queuedMs, 0),
    };
    const accounted = (step.queueMs ?? 0) + (step.workspaceStartMs ?? 0) + (step.passesMs ?? 0) + (step.integratorMs ?? 0);
    out.push({
      task: Number(t.id), repo: t.repo, number, outcome: t.outcome, tries: runs.length, variant: record?.variant ?? null, tier: record?.plan?.tier ?? null,
      // Without a call of the review (pruned, or none made) nothing says where the time went: no figure, not the whole task.
      ...step, restMs: calls.length ? Math.max(0, step.totalMs - accounted) : null,
      passCalls: passes.length, integratorCalls: integ.length,
      cost: totals.map((x) => ({ step: x.step, model: x.model, calls: x.calls, ms: x.ms, cost: x.cost })),
      costTotal: totals.length ? totals.reduce((s, x) => s + (Number(x.cost) || 0), 0) : null,
      runsCost: runs.reduce((s, r) => s + Number(r.cost ?? 0), 0),
      floored: n(record?.floored), checked: n(record?.checked),
    });
  }
  if (since === undefined) {
    for (const number of numbers) {
      if (out.some((r) => r.number === number)) continue;
      const rows = await q.all(q.k.selectFrom("tasks").select(["id", "kind", "scope", "state", "outcome", "created_at", "ended_at"])
        .where("repo", "=", repoArg).where("number", "=", number).orderBy("id"));
      unmatched.push({ repo: repoArg, number, tasks: rows.map((t) => ({ id: Number(t.id), kind: t.kind, scope: t.scope, state: t.state, outcome: t.outcome ?? null, created: t.created_at ?? null, ended: t.ended_at ?? null })) });
    }
  }
} finally {
  await Promise.race([db.close(), new Promise((r) => setTimeout(r, 3000))]);
}

if (stale.length) console.error(`warning: ${stale.join(", ")} began over 24 hours ago, when the model calls are deleted: their call figures (workspace start, passes, integrator, rest) may be missing or partial`);

/** Each step and model's calls, time and cost, from a record's calls (src/task/review/variant.ts totalsOf). */
function totalsOf(calls) {
  const m = new Map();
  for (const c of calls) {
    const k = `${c.step} ${c.model}`;
    const x = m.get(k) ?? { step: c.step, model: c.model, calls: 0, ms: 0, cost: 0 };
    x.calls++;
    x.ms += Number(c.ms) || 0;
    x.cost += Number(c.cost) || 0;
    m.set(k, x);
  }
  return [...m.values()];
}

const KEYS = ["totalMs", "queueMs", "workspaceStartMs", "podMs", "passesMs", "passesCallQueueMs", "integratorMs", "integratorCallQueueMs", "restMs", "costTotal", "runsCost", "floored", "checked"];
const mean = (k) => {
  const vs = out.map((r) => r[k]).filter((v) => typeof v === "number" && !Number.isNaN(v));
  return vs.length ? vs.reduce((s, v) => s + v, 0) / vs.length : null;
};
const average = Object.fromEntries(KEYS.map((k) => [k, mean(k)]));
const byStep = new Map();
for (const r of out) for (const c of r.cost) {
  const k = `${c.step} ${c.model}`;
  const x = byStep.get(k) ?? { step: c.step, model: c.model, calls: 0, ms: 0, cost: 0 };
  x.calls += c.calls; x.ms += c.ms; x.cost += c.cost;
  byStep.set(k, x);
}
const perStep = [...byStep.values()].map((x) => ({ ...x, costPerReview: out.length ? x.cost / out.length : 0, msPerReview: out.length ? x.ms / out.length : 0 }));

if (json) {
  process.stdout.write(`${JSON.stringify({ reviews: out, average, perStep, unmatched }, null, 1)}\n`);
} else {
  const min = (v) => (typeof v === "number" && !Number.isNaN(v) ? `${(v / 60_000).toFixed(1)}m` : "-");
  const usd = (v) => (typeof v === "number" ? `$${v.toFixed(2)}` : "-");
  const count = (v) => (typeof v === "number" && !Number.isNaN(v) ? String(Math.round(v * 10) / 10) : "-");
  const row = (label, r) => [label, min(r.totalMs), min(r.queueMs), min(r.workspaceStartMs), min(r.podMs), min(r.passesMs), min(r.passesCallQueueMs), min(r.integratorMs), min(r.integratorCallQueueMs), min(r.restMs), usd(r.costTotal), usd(r.runsCost), count(r.floored), count(r.checked)].join("\t");
  console.log(["review", "total", "queue", "ws start", "pod", "passes", "pass queue", "integrator", "integ queue", "rest", "cost", "runs cost", "floored", "checked"].join("\t"));
  for (const r of out) console.log(row(`${r.repo}#${r.number} (task ${r.task}, ${[r.variant, r.tier].filter(Boolean).join("/") || "?"}, ${r.tries} tries)`, r));
  if (out.length) console.log(row(`average of ${out.length}`, average));
  if (perStep.length) {
    console.log("\nstep\tmodel\tcalls\ttime per review\tcost per review");
    for (const x of perStep.sort((a, b) => b.cost - a.cost)) console.log([x.step, x.model, x.calls, min(x.msPerReview), usd(x.costPerReview)].join("\t"));
  }
  for (const u of unmatched) {
    console.log(`\n${u.repo}#${u.number}: no ended full review; its tasks:`);
    if (!u.tasks.length) console.log("(none)");
    else {
      console.log(["task", "kind", "scope", "state", "outcome", "created", "ended"].join("\t"));
      for (const t of u.tasks) console.log([t.id, t.kind, t.scope ?? "-", t.state, t.outcome ?? "-", t.created ?? "-", t.ended ?? "-"].join("\t"));
    }
  }
  if (!out.length) console.log("no ended full reviews match");
}
process.exit(0);
