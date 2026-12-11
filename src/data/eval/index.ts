// The self-evaluation's reads (what the detectors look at) and its causes table (eval_causes).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { loadPodPhases } from "../build/pod-phases.ts";
import type { EvalCause, EvalCauseState, EvalEvidence, EvalFacts, EvalIssueRows, EvalLoginRole, EvalNames, EvalVerdict, MonitorFacts } from "./types.ts";

export type * from "./types.ts";

const iso = (ms: number): string => new Date(ms).toISOString();
const refsOf = (s: string | null): { repo: string; number: number }[] => {
  try {
    const v = JSON.parse(s ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is { repo: string; number: number } => !!x && typeof x.repo === "string" && Number.isInteger(x.number)) : [];
  } catch { return []; }
};

/**
 * Everything the detectors read, in two waves. First: queued calls and the Task Runners, queued and running jobs, jobs that
 * ended since `sinceMs`, audit rows since then (only the error of their details), PRs merged since `mergedSinceMs`
 * with their Claude calls by prompt, build tasks that ended since `buildsSinceMs` or run now (their planned step names, and their
 * step times only when they ended since `sinceMs`), and the item core's task runs claimed since `sinceMs`. Then: the runs' first model calls and the
 * pod phase times of the builds and of the runs' workspaces.
 */
export async function loadEvalFacts(db: Db, o: { sinceMs: number; mergedSinceMs: number; buildsSinceMs: number }): Promise<EvalFacts> {
  const q = queryDb(db);
  const since = iso(o.sinceMs);
  const buildsWhere = (eb: kx.AnyEb) => eb.or([eb.and([eb("ended_at", ">=", iso(o.buildsSinceMs)), eb("state", "in", ["done", "failed"])]), eb("state", "in", ["claimed", "running"])]);
  const planName = kx.jsonEachField(db, "b.plan", "name", "p");
  const [calls, runners, live, ended, audit, merged, builds, planned, runs] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("remote_calls").select(["id", "job_id", "step", "prompt_id", "repo", "queued_since", "no_taker_since", "items"]).where("state", "=", "queued")),
    q.all(q.k.selectFrom("remote_helpers").select(["readiness", "reported_at", "slots", "busy"])),
    q.all(q.k.selectFrom("jobs").select(["id", "step", "repo", "state", "requested_at", "started_at"]).where(kx.inList(db, "state", ["queued", "running"]))),
    q.all(q.k.selectFrom("jobs").select(["id", "step", "repo", "state", "error", "summary", "items", "acted", "ended_at"]).where(kx.inList(db, "state", ["done", "failed"])).where("ended_at", ">=", since)),
    q.all(q.k.selectFrom("audit").select([kx.rowid("audit").as("rowid"), "at", "action", "target", kx.jsonText(db, "details", "$.error").as("error")]).where("at", ">=", since)),
    q.all(q.k.selectFrom("items as i").innerJoin("agent_run_items as ari", (j) => j.onRef("ari.repo", "=", "i.repo").onRef("ari.number", "=", "i.number"))
      .innerJoin("agent_runs as ar", "ar.id", "ari.run_id")
      .select((eb) => ["i.repo", "i.number", "i.merged_at", "ar.prompt_id", eb.fn.countAll<number>().as("calls"), eb.fn.sum<number | null>("ar.cost_usd").as("cost")])
      .where("i.kind", "=", "pr").where("i.state", "=", "MERGED").where("i.merged_at", ">=", iso(o.mergedSinceMs)).where("ar.provider", "=", "claude")
      .groupBy(["i.repo", "i.number", "i.merged_at", "ar.prompt_id"])),
    q.all(q.k.selectFrom("build_tasks").select((eb) => ["id", "step", "repo", "number", "state", "queued_at", "claimed_at", "ended_at",
      eb.case().when("ended_at", ">=", since).then(eb.ref("results")).else(eb.lit(null)).end().as("results")])
      .where(buildsWhere)),
    q.all(q.k.selectFrom("build_tasks as b").crossJoin(planName.from).select(["b.id", planName.value.as("name")]).where(buildsWhere)),
    q.all(q.k.selectFrom("task_runs as r").innerJoin("tasks as t", "t.id", "r.task_id")
      .select(["r.id", "r.task_id", "t.kind", "t.repo", "t.number", "r.try", "r.claimed_at", "r.ended_at", "r.end_kind", "r.outcome", "r.layer", "r.error", "r.workspace_id", "r.first_call_id", "t.state", kx.jsonText(db, "r.end_data", "$.movedTo").as("moved_to")])
      // A try on its starter's restricted Task Runner is left out: its error is that runner's own text (src/remote/restricted.ts).
      .where("r.claimed_at", ">=", since).where("r.restricted", "=", 0)),
  ]));
  const num = (v: string | number | null): number | null => (v === null || !/^\d+$/.test(String(v)) ? null : Number(v));
  const recent = builds.filter((b) => (b.claimed_at ?? "") >= since || (b.ended_at ?? "") >= since).map((b) => Number(b.id));
  const firstIds = runs.flatMap((r) => { const n = num(r.first_call_id); return n === null ? [] : [n]; });
  const wsIds = runs.flatMap((r) => { const n = num(r.workspace_id); return n === null ? [] : [n]; });
  const [firsts, buildPhases, wsPhases] = await db.together(() => Promise.all([
    Promise.all(kx.chunks(firstIds).map((part) => q.all(q.k.selectFrom("remote_calls").select(["id", "state", "since", "leased_at", "started_at"]).where(kx.inList(db, "id", part, "bigint"))))).then((x) => x.flat()),
    loadPodPhases(db, "build", recent),
    loadPodPhases(db, "workspace", wsIds),
  ]));
  const plans = new Map<number, string[]>();
  for (const r of planned) if (r.name !== null) (plans.get(Number(r.id)) ?? plans.set(Number(r.id), []).get(Number(r.id))!).push(r.name);
  const byPr = new Map<string, EvalFacts["merged"][number]>();
  for (const r of merged) {
    const k = `${r.repo}#${r.number}`;
    const m = byPr.get(k) ?? byPr.set(k, { repo: r.repo, number: Number(r.number), mergedAt: r.merged_at ?? "", calls: 0, costUsd: 0, byPrompt: {} }).get(k)!;
    m.calls += Number(r.calls); m.costUsd += Number(r.cost ?? 0); m.byPrompt[r.prompt_id] = Number(r.calls);
  }
  return {
    queuedCalls: calls.filter((r) => r.queued_since !== null).map((r) => ({ id: Number(r.id), jobId: r.job_id === null ? null : Number(r.job_id), step: r.step, promptId: r.prompt_id, repo: r.repo, queuedSince: Number(r.queued_since), noTakerSince: r.no_taker_since === null ? null : Number(r.no_taker_since), refs: refsOf(r.items) })),
    runners: runners.map((r) => ({ readiness: r.readiness, reportedAt: Number(r.reported_at), slots: r.slots === null ? null : Number(r.slots), busy: r.busy === null ? null : Number(r.busy) })),
    liveJobs: live.map((r) => ({ id: Number(r.id), step: r.step, repo: r.repo, state: r.state as "queued" | "running", requestedAt: r.requested_at, startedAt: r.started_at })),
    endedJobs: ended.map((r) => ({ id: Number(r.id), step: r.step, repo: r.repo, state: r.state, error: r.error, summary: r.summary, items: Number(r.items ?? 0), acted: Number(r.acted ?? 0), endedAt: r.ended_at ?? "" })),
    audit: audit.map((r) => ({ rowid: Number(r.rowid), at: r.at, action: r.action, target: r.target, error: r.error === null ? null : String(r.error) })),
    merged: [...byPr.values()],
    builds: builds.map((b) => ({
      id: Number(b.id), step: b.step, repo: b.repo, number: b.number === null ? null : Number(b.number), state: b.state, queuedAt: b.queued_at, claimedAt: b.claimed_at, endedAt: b.ended_at,
      plan: (plans.get(Number(b.id)) ?? []).sort(), steps: b.results === null ? null : stepTimes(b.results),
    })),
    taskRuns: runs.map((r) => ({
      id: Number(r.id), taskId: Number(r.task_id), kind: r.kind, repo: r.repo, number: Number(r.number), try: Number(r.try), claimedAt: r.claimed_at, endedAt: r.ended_at, endKind: r.end_kind, outcome: r.outcome,
      layer: r.layer, error: r.error, workspaceId: num(r.workspace_id), firstCallId: num(r.first_call_id), taskState: r.state, moved: r.moved_to !== null,
    })),
    firstCalls: firsts.map((c) => ({ id: Number(c.id), state: c.state, since: Number(c.since), leasedAt: c.leased_at === null ? null : Number(c.leased_at), startedAt: c.started_at === null ? null : Number(c.started_at) })),
    podPhases: [...buildPhases, ...wsPhases].map((p) => ({ kind: p.kind, refId: p.ref_id, pod: p.pod, podCreatedAt: p.pod_created_at, stage: p.stage, phase: p.phase, startedAt: p.started_at, endedAt: p.ended_at })),
  };
}

const OPEN_ITEM_STATES = ["working", "waiting", "asking", "parked"];
const LIVE_CARS = ["checking", "open"];

/**
 * What the monitor's detectors read beside loadEvalFacts, in two waves. First: the open items, the active train cars with their
 * PRs, checks and runs, car runs and landings of the last 7 days, the day's ejections, questions, model call runs and finished
 * jobs, the leased calls and the live tasks with their live run. Then: the stored checks of the PRs that wait on CI at a head,
 * and the last run of each task a question names.
 */
export async function loadMonitorFacts(db: Db, o: { nowMs: number }): Promise<MonitorFacts> {
  const q = queryDb(db);
  const day = iso(o.nowMs - 24 * 3_600_000), week = iso(o.nowMs - 7 * 24 * 3_600_000);
  const [items, cars, runs, landed, ejections, questions, calls, leased, tasks, jobs] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("item_state").select(["repo", "number", "kind", "state", "wait_kind", "wait_ref", "wait_since", "wait_until", "updated_at", "merge_queued_at", "approved_at"]).where(kx.inList(db, "state", OPEN_ITEM_STATES))),
    q.all(q.k.selectFrom("merge_batches").select(["id", "repo", "state", "summary", "created_at", "updated_at", "below_id", "side", "pr_at", "first_failed_at", "failed_job", "ci_rerun_at", "build_state", "fix_at", "fix_task"]).where(kx.inList(db, "state", LIVE_CARS))),
    q.all(q.k.selectFrom("merge_car_runs as r").select(["r.batch_id", "r.repo", "r.created_at", "r.started_at", "r.completed_at", "r.conclusion", "r.cancelled"])
      .where((eb) => eb.or([eb("r.created_at", ">=", week), eb("r.batch_id", "in", eb.selectFrom("merge_batches").select("id").where(kx.inList(db, "state", LIVE_CARS)))]))),
    q.all(q.k.selectFrom("merge_batches").select(["id", "repo", "parent_id", "created_at", "updated_at"]).where("state", "=", "merged").where("updated_at", ">=", week)),
    q.all(q.k.selectFrom("merge_ejections").select(["id", "repo", "number", "batch_id", "at", "reason"]).where("at", ">=", day)),
    q.all(q.k.selectFrom("questions as qu").leftJoin("tasks as t", "t.id", "qu.task_id").select(["qu.id", "qu.repo", "qu.number", "qu.kind", "qu.task_id", "t.kind as task_kind", "qu.text", "qu.asked_at", "qu.state", "qu.withdrawn_at"]).where("qu.asked_at", ">=", day)),
    q.all(q.k.selectFrom("agent_runs").select(["id", "step", "harness", "provider", "prompt_id", "state", "started_at", "ended_at", "error"]).where((eb) => eb.or([eb("started_at", ">=", day), eb("state", "=", "running")]))
      // A run of a restricted review's call is left out: its error is that restricted Task Runner's own text (src/remote/restricted.ts). The call
      // row is still there: calls are kept a day past their end (calls-expiry.ts), and every run read here is running or started within the day.
      .where((eb) => eb.or([eb("call_id", "is", null), eb.not(eb.exists(eb.selectFrom("remote_calls as c").select(eb.lit(1).as("one")).whereRef("c.id", "=", "agent_runs.call_id").where("c.restricted", "=", 1)))]))),
    q.all(q.k.selectFrom("remote_calls").select(["id", "step", "prompt_id", "repo", "leased_at", "started_at", "timeout_ms", "lease_timeout_ms", "items"]).where("state", "=", "leased")),
    q.all(q.k.selectFrom("tasks as t").leftJoin("task_runs as r", (j) => j.onRef("r.task_id", "=", "t.id").on("r.ended_at", "is", null))
      .select(["t.id", "t.repo", "t.number", "t.kind", "t.state", "t.created_at", "t.infra_failures", "t.head_at_start", "r.id as run_id", "r.claimed_at"]).where(kx.inList(db, "t.state", ["queued", "running"]))),
    q.all(q.k.selectFrom("jobs").select(["step", "started_at", "ended_at"]).where("state", "=", "done").where("ended_at", ">=", day).where("started_at", "is not", null)),
  ]));
  const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
  const activeIds = cars.map((c) => Number(c.id));
  const ciWaits = items.filter((r) => r.state === "waiting" && r.wait_kind === "ci" && r.wait_ref?.startsWith("head:"));
  const ciHeads = new Set(ciWaits.map((r) => `${r.repo}#${r.number}`));
  const ciNumbers = [...new Set(ciWaits.map((r) => Number(r.number)))];
  const taskIds = [...new Set(questions.flatMap((r) => (r.task_id === null ? [] : [Number(r.task_id)])))];
  const parents = new Map<number, { parentId: number | null; createdAt: string }>();
  for (const c of landed) parents.set(Number(c.id), { parentId: n(c.parent_id), createdAt: c.created_at });
  const askedParents = new Set<number>();
  const firstParentIds: number[] = [];
  for (const c of landed) {
    const p = n(c.parent_id);
    if (p !== null && !parents.has(p) && !askedParents.has(p)) {
      askedParents.add(p);
      firstParentIds.push(p);
    }
  }
  const [members, checks, prChecks, lastRuns, firstParents] = await db.together(() => Promise.all([
    Promise.all(kx.chunks(activeIds).map((part) => q.all(q.k.selectFrom("merge_batch_prs").select(["batch_id", "number", "position"]).where(kx.inList(db, "batch_id", part, "bigint"))))).then((x) => x.flat()),
    Promise.all(kx.chunks(activeIds).map((part) => q.all(q.k.selectFrom("merge_car_checks").select(["batch_id", "name", "status", "conclusion", "started_at", "completed_at"]).where(kx.inList(db, "batch_id", part, "bigint"))))).then((x) => x.flat()),
    Promise.all(kx.chunks(ciNumbers).map((part) => q.all(q.k.selectFrom("pr_checks").select(["repo", "number", "head_oid", "overall", "checks", "mergeable", "fetched_at"])
      .where(kx.inList(db, "number", part, "bigint"))))).then((x) => x.flat().filter((r) => ciHeads.has(`${r.repo}#${r.number}`))),
    Promise.all(kx.chunks(taskIds).map((part) => q.all(q.k.selectFrom("task_runs").select(["task_id", "id", "error"]).where(kx.inList(db, "task_id", part, "bigint")).where("ended_at", "is not", null)))).then((x) => x.flat()),
    Promise.all(kx.chunks(firstParentIds).map((part) => q.all(q.k.selectFrom("merge_batches").select(["id", "parent_id", "created_at"]).where(kx.inList(db, "id", part, "bigint"))))).then((x) => x.flat()),
  ]));
  let fetchedParents = firstParents;
  while (fetchedParents.length) {
    const next: number[] = [];
    for (const r of fetchedParents) {
      const id = Number(r.id), parentId = n(r.parent_id);
      parents.set(id, { parentId, createdAt: r.created_at });
      if (parentId !== null && !parents.has(parentId) && !askedParents.has(parentId)) {
        askedParents.add(parentId);
        next.push(parentId);
      }
    }
    if (!next.length) break;
    fetchedParents = (await Promise.all(kx.chunks(next).map((part) => q.all(q.k.selectFrom("merge_batches").select(["id", "parent_id", "created_at"]).where(kx.inList(db, "id", part, "bigint")))))).flat();
  }
  const chainStart = (id: number, fallback: string): string => {
    let cur = id, first = fallback;
    const seen = new Set<number>();
    while (!seen.has(cur)) {
      seen.add(cur);
      const row = parents.get(cur);
      if (!row) break;
      first = row.createdAt;
      if (row.parentId === null) break;
      cur = row.parentId;
    }
    return first;
  };
  const prsOf = new Map<number, { number: number; position: number }[]>();
  for (const m of members) (prsOf.get(Number(m.batch_id)) ?? prsOf.set(Number(m.batch_id), []).get(Number(m.batch_id))!).push({ number: Number(m.number), position: Number(m.position) });
  const lastError = new Map<number, { id: number; error: string | null }>();
  for (const r of lastRuns) {
    const was = lastError.get(Number(r.task_id));
    if (!was || Number(r.id) > was.id) lastError.set(Number(r.task_id), { id: Number(r.id), error: r.error });
  }
  const running = (s: string): number => {
    try {
      const v = JSON.parse(s) as unknown;
      return Array.isArray(v) ? v.filter((c) => c && (c as { state?: unknown }).state === "pending").length : 0;
    } catch { return 0; }
  };
  return {
    items: items.map((r) => ({
      repo: r.repo, number: Number(r.number), kind: r.kind, state: r.state, waitKind: r.wait_kind, waitRef: r.wait_ref, waitSince: r.wait_since, waitUntil: r.wait_until,
      updatedAt: r.updated_at, mergeQueuedAt: r.merge_queued_at, approvedAt: r.approved_at,
    })),
    prChecks: prChecks.map((r) => ({ repo: r.repo, number: Number(r.number), head: r.head_oid, overall: r.overall, running: running(r.checks), mergeable: r.mergeable, fetchedAt: r.fetched_at })),
    cars: cars.map((c) => ({
      id: Number(c.id), repo: c.repo, state: c.state, summary: c.summary, createdAt: c.created_at, updatedAt: c.updated_at, belowId: n(c.below_id), side: Number(c.side) === 1, prAt: c.pr_at,
      firstFailedAt: c.first_failed_at, failedJob: c.failed_job, ciRerunAt: c.ci_rerun_at, buildState: c.build_state, fixAt: c.fix_at, fixTask: n(c.fix_task),
      prs: (prsOf.get(Number(c.id)) ?? []).sort((a, b) => a.position - b.position).map((p) => p.number),
    })),
    carRuns: runs.map((r) => ({ batchId: Number(r.batch_id), repo: r.repo, createdAt: r.created_at, startedAt: r.started_at, completedAt: r.completed_at, conclusion: r.conclusion, cancelled: Number(r.cancelled) === 1 })),
    carChecks: checks.map((c) => ({ batchId: Number(c.batch_id), name: c.name, status: c.status, conclusion: c.conclusion, startedAt: c.started_at, completedAt: c.completed_at })),
    landed: landed.map((c) => ({ id: Number(c.id), repo: c.repo, createdAt: chainStart(Number(c.id), c.created_at), at: c.updated_at })),
    ejections: ejections.map((e) => ({ id: Number(e.id), repo: e.repo, number: Number(e.number), batchId: n(e.batch_id), at: e.at, reason: e.reason })),
    questions: questions.map((r) => ({
      id: Number(r.id), repo: r.repo, number: Number(r.number), kind: r.kind, taskId: n(r.task_id), taskKind: r.task_kind ?? null,
      taskError: r.task_id === null ? null : lastError.get(Number(r.task_id))?.error ?? null, text: r.text, askedAt: r.asked_at, state: r.state, withdrawnAt: r.withdrawn_at,
    })),
    calls: calls.map((r) => ({ id: Number(r.id), step: r.step, harness: r.harness ?? r.provider, promptId: r.prompt_id, state: r.state, startedAt: r.started_at, endedAt: r.ended_at, error: r.error })),
    leasedCalls: leased.filter((r) => r.leased_at !== null).map((r) => ({ id: Number(r.id), step: r.step, promptId: r.prompt_id, repo: r.repo, leasedAt: Number(r.leased_at), startedAt: n(r.started_at), timeoutMs: Number(r.timeout_ms), leaseTimeoutMs: n(r.lease_timeout_ms), refs: refsOf(r.items) })),
    liveTasks: tasks.map((t) => ({
      id: Number(t.id), repo: t.repo, number: Number(t.number), kind: t.kind, state: t.state, createdAt: t.created_at, infraFailures: Number(t.infra_failures ?? 0), headAtStart: t.head_at_start,
      runId: n(t.run_id), runClaimedAt: t.claimed_at ?? null,
    })),
    jobRuns: jobs.flatMap((j) => (j.started_at && j.ended_at ? [{ step: j.step, startedAt: j.started_at, endedAt: j.ended_at }] : [])),
  };
}

/** Each plan step's reported time from a build task's results (StepResult[]); unreadable entries are left out. */
function stepTimes(results: string): { step: string; durationMs: number }[] {
  try {
    const v = JSON.parse(results) as unknown;
    return Array.isArray(v) ? v.flatMap((x) => (x && typeof x.step === "string" && Number.isFinite(x.durationMs) ? [{ step: x.step as string, durationMs: Number(x.durationMs) }] : [])) : [];
  } catch { return []; }
}

const RANK: Record<EvalLoginRole, number> = { operator: 0, maintainer: 1, runner: 2, user: 3, owner: 4, author: 5 };
const hostOf = (machine: string | null): string | null => {
  try {
    const h = (JSON.parse(machine ?? "null") as { hostname?: unknown } | null)?.hostname;
    return typeof h === "string" && h.trim() ? h.trim() : null;
  } catch { return null; }
};

/**
 * Every login AutoCraft knows with its strongest role (access list, Task Runner credentials and helpers, user settings,
 * repository owners, item authors and mergers; bots left out), and the host names and labels of Task Runner machines.
 */
export async function loadEvalNames(db: Db): Promise<EvalNames> {
  const q = queryDb(db);
  const [access, tokens, helpers, logins, settings, owners, authors, mergers] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("access").select(["login", "role"])),
    q.all(q.k.selectFrom("mcp_tokens").select(["login", "kind", "label", "machine"])),
    q.all(q.k.selectFrom("remote_helpers").select(["login", "machine"])),
    q.all(q.k.selectFrom("runner_logins").select(["login", "label", "machine"])),
    q.all(q.k.selectFrom("user_settings").select("login").distinct()),
    q.all(q.k.selectFrom("repos").select("owner").distinct()),
    q.all(q.k.selectFrom("items").select("author").distinct().where("author", "is not", null).where((eb) => eb.or([eb("author_type", "is", null), eb("author_type", "!=", "Bot")]))),
    q.all(q.k.selectFrom("items").select("merged_by").distinct().where("merged_by", "is not", null)),
  ]));
  const roles = new Map<string, { login: string; role: EvalLoginRole }>();
  const add = (login: string | null, role: EvalLoginRole) => {
    const l = login?.trim();
    if (!l || /\[bot\]$/i.test(l) || l.toLowerCase() === "ghost") return;
    const was = roles.get(l.toLowerCase());
    if (!was || RANK[role] < RANK[was.role]) roles.set(l.toLowerCase(), { login: l, role });
  };
  for (const r of access) add(r.login, r.role === "operator" ? "operator" : r.role === "maintainer" ? "maintainer" : "user");
  for (const r of tokens) add(r.login, r.kind === "runner" ? "runner" : "user");
  for (const r of helpers) add(r.login, "runner");
  for (const r of logins) add(r.login, "runner");
  for (const r of settings) add(r.login, "user");
  for (const r of owners) add(r.owner, "owner");
  for (const r of authors) add(r.author, "author");
  for (const r of mergers) add(r.merged_by, "author");
  const hosts = new Set<string>(), labels = new Set<string>();
  for (const r of [...tokens, ...helpers, ...logins]) { const h = hostOf(r.machine); if (h) hosts.add(h); }
  for (const r of [...tokens, ...logins]) { const l = r.label?.trim(); if (l) labels.add(l); }
  return { logins: [...roles.values()], hosts: [...hosts], labels: [...labels] };
}

// ---- the eval repo's open issues (grooming) ---------------------------------------------------------------------------

/**
 * The open issues of `repo` labelled `label` in the mirror, the authors of their mirrored comments, and the PRs of the repo
 * merged since the oldest of them was opened, with what their closing links and text name (title and body only where
 * `text_refs` is not stored).
 */
export async function loadEvalIssues(db: Db, repo: string, label: string): Promise<EvalIssueRows> {
  const q = queryDb(db);
  const open = (await q.all(q.k.selectFrom("items").select(["number", "title", "author", "created_at", "labels"])
    .where("repo", "=", repo).where("kind", "=", "issue").where("state", "=", "OPEN").where("labels", "like", `%${JSON.stringify(label)}%`), { label: "eval.loadEvalIssues" }))
    .filter((r) => { try { const v = JSON.parse(r.labels ?? "[]") as unknown; return Array.isArray(v) && v.includes(label); } catch { return false; } });
  if (!open.length) return { issues: [], comments: [], merged: [] };
  const numbers = open.map((r) => Number(r.number));
  const since = open.reduce((m, r) => (r.created_at && r.created_at < m ? r.created_at : m), open[0]!.created_at ?? "");
  const comments: EvalIssueRows["comments"] = [];
  for (const part of kx.chunks(numbers)) {
    for (const c of await q.all(q.k.selectFrom("comments").select(["number", "author"]).where("repo", "=", repo).where(kx.inList(db, "number", part, "bigint")))) comments.push({ number: Number(c.number), author: c.author });
  }
  const merged = await q.all(q.k.selectFrom("items")
    .select((eb) => ["number", "merged_at", "author", "closing_issues", "text_refs",
      eb.case().when("text_refs", "is", null).then(eb.ref("title")).end().as("title"),
      eb.case().when("text_refs", "is", null).then(eb.ref("body")).end().as("body")])
    .where("repo", "=", repo).where("kind", "=", "pr").where("state", "=", "MERGED").where("merged_at", ">=", since), { label: "eval.loadEvalIssues.merged" });
  return {
    issues: open.map((r) => ({ number: Number(r.number), title: r.title ?? "", author: r.author, createdAt: r.created_at })),
    comments,
    merged: merged.filter((p) => p.merged_at).map((p) => ({ number: Number(p.number), mergedAt: p.merged_at!, author: p.author, closing_issues: p.closing_issues, text_refs: p.text_refs, title: p.title, body: p.body })),
  };
}

// ---- causes ----------------------------------------------------------------------------------------------------------

type Raw = {
  cause_key: string; detector: string; summary: string; state: string; first_seen: string; last_seen: string; evidence: string; seen: number | string;
  investigated_at: string | null; investigated_seen: number | string; verdict: string | null; failures: number | string; finding: string | null; model: string | null; run_id: string | null;
  issue_number: number | string | null; filed_at: string | null; reported_seen: number | string; commented_at: string | null; attempts: number | string; note: string | null;
};
const parse = <T,>(s: string | null, dflt: T): T => { try { return s === null ? dflt : JSON.parse(s) as T; } catch { return dflt; } };
const causeOf = (r: Raw): EvalCause => ({
  key: r.cause_key, detector: r.detector, summary: r.summary, state: r.state as EvalCauseState, firstSeen: r.first_seen, lastSeen: r.last_seen,
  evidence: parse<EvalEvidence[]>(r.evidence, []), seen: Number(r.seen), investigatedAt: r.investigated_at, investigatedSeen: Number(r.investigated_seen),
  verdict: r.verdict as EvalVerdict | null, failures: Number(r.failures ?? 0), finding: parse<unknown>(r.finding, null), model: r.model, runId: r.run_id,
  issueNumber: r.issue_number === null ? null : Number(r.issue_number), filedAt: r.filed_at, reportedSeen: Number(r.reported_seen), commentedAt: r.commented_at,
  attempts: Number(r.attempts), note: r.note,
});
const rowOf = (c: EvalCause) => ({
  cause_key: c.key, detector: c.detector, summary: c.summary, state: c.state, first_seen: c.firstSeen, last_seen: c.lastSeen, evidence: JSON.stringify(c.evidence), seen: c.seen,
  investigated_at: c.investigatedAt, investigated_seen: c.investigatedSeen, verdict: c.verdict, failures: c.failures, finding: c.finding === null || c.finding === undefined ? null : JSON.stringify(c.finding),
  model: c.model, run_id: c.runId, issue_number: c.issueNumber, filed_at: c.filedAt, reported_seen: c.reportedSeen, commented_at: c.commentedAt, attempts: c.attempts, note: c.note,
});

/** The stored causes, all or those of `keys`, by key. */
export async function loadEvalCauses(db: Db, keys?: readonly string[]): Promise<Map<string, EvalCause>> {
  if (keys && !keys.length) return new Map();
  const q = queryDb(db);
  const out = new Map<string, EvalCause>();
  const base = q.k.selectFrom("eval_causes").selectAll();
  for (const part of keys ? kx.chunks(keys) : [null]) {
    for (const r of await q.all(part ? base.where(kx.inList(db, "cause_key", part)) : base)) out.set(r.cause_key, causeOf(r as Raw));
  }
  return out;
}

/** Writes whole cause rows (insert or replace by key). */
export async function saveEvalCauses(db: Db, causes: readonly EvalCause[]): Promise<void> {
  if (!causes.length) return;
  await db.write(async () => { await kx.replaceRows(db, "main.eval_causes", ["cause_key"], causes.map(rowOf)); });
}

/** Moves a cause to `filing` (filed_at holds when) when it is still in `from`; false when another process moved it first. */
export async function claimEvalFiling(db: Db, key: string, from: EvalCauseState, attempts: number, at: string): Promise<boolean> {
  const q = queryDb(db);
  const r = await db.write(() => q.run(q.k.updateTable("main.eval_causes").set({ state: "filing", attempts, filed_at: at }).where("cause_key", "=", key).where("state", "=", from)));
  return Number(r.changes) > 0;
}
