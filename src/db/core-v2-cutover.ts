// The old core's tables as the core v2 cut-over reads them (`core migrate`, design 10.4) and writes them back on a rollback
// (`core export-intent`, design 10.5): item_workflows, workflow_events and item_status, frozen at the switch, and the
// mirror's open items of tracked repos. The old modules that own these tables are deleted at the switch, so the shapes
// they stored are read here as plain JSON, with only the fields the cut-over needs.
import type { Db } from "./index.ts";
import * as kx from "./kx.ts";
import { queryDb } from "./query-db.ts";
import type { ItemKey, ItemKind } from "../item/contract.ts";

// ---- the old shapes ----------------------------------------------------------------------------------------------------

export type OldEntry = "review" | "fixup" | "implement" | "merge";
export type OldState = "running" | "waiting" | "blocked" | "recommending" | "done" | "stopped" | "closed" | "backlog" | "superseded";
export const OLD_LIVE: readonly OldState[] = ["running", "waiting", "blocked", "recommending"];

/** A numbered part of the old plan (src/workflow/types.ts PlanPart, as stored). */
export type OldPart = {
  n: number; title: string; source: "review" | "change" | "implement"; file?: string; major?: boolean; minor?: true;
  droppedBy?: string; droppedAt?: string; state: "planned" | "dropped" | "fixed";
};

/** The old recommendation (Recommendation), the fields a question or a yes is built from. */
export type OldRec = {
  text: string;
  parts?: { fix?: number[]; drop?: number[] };
  merges?: boolean;
  close?: boolean;
  closeAs?: { as: "completed" | "not-planned" } | { as: "duplicate"; of: { repo: string | null; number: number } };
  backlog?: true;
  author?: "ask" | "scope";
  issue?: { review: number; action: "implement" | "backlog" | "ask"; question?: string };
  again?: "review" | "fixup";
  /** A stuck implementation's Try again: a yes answers the implementation's question with this option. */
  answer?: { question: { implementation: number; round: number }; option: string; label?: string };
  /** The open question of the implementation the recommendation stands for. */
  question?: { implementation: number; round: number };
};

/** The author ask of a workflow that waits for its PR's author (blocker_params.author). */
export type OldAuthorAsk = { login: string | null; head: string; text: string; by: string; at: string };

/** What a held workflow goes back to (blocker_params.held). */
export type OldHeld = { unstarted?: true; rec?: OldRec; blocker?: string; params?: Record<string, unknown> };

export type OldWorkflow = {
  id: number;
  kind: ItemKind;
  entry: OldEntry;
  weight: number;
  state: OldState;
  startedBy: string; startedAt: string; startedVia: string;
  baseHead: string | null; acceptedHead: string | null;
  approvedBy: string | null; approvedAt: string | null; approvedVia: string | null;
  stoppedBy: string | null; stoppedAt: string | null;
  blocker: string | null;
  blockerParams: Record<string, unknown> | null;
  rec: OldRec | null; recAt: string | null; recHead: string | null;
  plan: OldPart[];
  prNumber: number | null;
  reviewAskedAt: string | null;
  takenBy: string | null;
  version: number;
  updatedAt: string;
};

/** An open item of a tracked repo with what the old core held for it. */
export type OldItem = {
  item: ItemKey;
  kind: ItemKind;
  head: string | null;
  /** The newest workflow row of the item, any state; null when it never had one. */
  workflow: OldWorkflow | null;
  /** The last `backlog` event of that workflow (who sent it to the backlog, and when). */
  backlogBy: { login: string; at: string } | null;
  /** The old status state the planner last showed (item_status.state), null when none. */
  status: string | null;
  /**
   * The old planner put the PR on the automatic merge rule's path (item_plans.view `auto`, src/core/decide.ts onAutoPath): a
   * small or medium bug fix or infra change by a whitelisted author, no unsure label, no needs-decision flag, no duplicate.
   */
  auto: boolean;
};

// ---- helpers ------------------------------------------------------------------------------------------------------------

const parse = <T>(s: unknown, fallback: T): T => {
  if (typeof s !== "string" || !s) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
};
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const key = (repo: string, number: number): string => `${repo}#${number}`;

const WORKFLOW_COLUMNS = [
  "w.id", "w.repo", "w.number", "w.kind", "w.entry", "w.weight", "w.state", "w.started_by", "w.started_at", "w.started_via", "w.base_head", "w.accepted_head",
  "w.approved_by", "w.approved_at", "w.approved_via", "w.stopped_by", "w.stopped_at", "w.blocker", "w.blocker_params", "w.rec", "w.rec_at", "w.rec_head", "w.plan",
  "w.pr_number", "w.review_asked_at", "w.taken_by", "w.version", "w.updated_at",
] as const;

function workflowOf(r: Record<string, unknown>): OldWorkflow {
  return {
    id: Number(r.id), kind: r.kind === "issue" ? "issue" : "pr", entry: String(r.entry) as OldEntry, weight: Number(r.weight), state: String(r.state) as OldState,
    startedBy: String(r.started_by), startedAt: String(r.started_at), startedVia: String(r.started_via),
    baseHead: str(r.base_head), acceptedHead: str(r.accepted_head),
    approvedBy: str(r.approved_by), approvedAt: str(r.approved_at), approvedVia: str(r.approved_via),
    stoppedBy: str(r.stopped_by), stoppedAt: str(r.stopped_at),
    blocker: str(r.blocker), blockerParams: parse<Record<string, unknown> | null>(r.blocker_params, null),
    rec: parse<OldRec | null>(r.rec, null), recAt: str(r.rec_at), recHead: str(r.rec_head),
    plan: parse<OldPart[]>(r.plan, []), prNumber: num(r.pr_number), reviewAskedAt: str(r.review_asked_at), takenBy: str(r.taken_by),
    version: Number(r.version ?? 0), updatedAt: String(r.updated_at),
  };
}

/** The newest workflow row of each item in `refs` (any state). */
async function newestWorkflows(db: Db, refs: readonly ItemKey[] | null): Promise<Map<string, OldWorkflow>> {
  const q = queryDb(db);
  const out = new Map<string, OldWorkflow>();
  const lists = refs === null ? [null] : kx.batches(refs);
  for (const part of lists) {
    if (part && part.length === 0) continue;
    const rows = await q.all(q.k.selectFrom("item_workflows as w").select([...WORKFLOW_COLUMNS])
      .where((eb) => eb("w.id", "=", eb.selectFrom("item_workflows as n").select((e) => e.fn.max("n.id").as("m")).whereRef("n.repo", "=", "w.repo").whereRef("n.number", "=", "w.number")))
      .$if(part !== null, (b) => b.where(kx.refIn(db, "w", part!.map((r) => [r.repo, r.number] as const)))));
    for (const r of rows) out.set(key(String(r.repo), Number(r.number)), workflowOf(r as Record<string, unknown>));
  }
  return out;
}

// ---- migrate: reads ------------------------------------------------------------------------------------------------------

/** The attempt states that end an implementation (the old link rule's ENDED_ATTEMPTS). */
const ENDED_ATTEMPTS = ["merged", "closed", "failed", "cancelled"];

/**
 * The PR each implement workflow without a stored link works on, as the old link rule read it (src/data/workflow/fragments.ts
 * linkRows, its unlinked arm): the newest attempt of the issue with a PR that belongs to this workflow (still going, or made or
 * moved since the workflow started, or the newest attempt at all).
 */
async function unlinkedPrs(db: Db, ws: readonly { item: ItemKey; w: OldWorkflow }[]): Promise<Map<string, number>> {
  const q = queryDb(db);
  const out = new Map<string, number>();
  const want = ws.filter((x) => x.w.kind === "issue" && x.w.entry === "implement" && x.w.prNumber === null);
  for (const part of kx.batches(want)) {
    const rows = await q.all(q.k.selectFrom("implementations").select(["id", "repo", "number", "state", "pr_number", "created_at", "updated_at"])
      .where(kx.refIn(db, "implementations", part.map((x) => [x.item.repo, x.item.number] as const))).orderBy("id"));
    for (const x of part) {
      const mine = rows.filter((r) => r.repo === x.item.repo && Number(r.number) === x.item.number);
      const newestId = mine.length ? Number(mine[mine.length - 1]!.id) : null;
      const started = x.w.startedAt;
      const of = mine.filter((r) => r.pr_number !== null && Number(r.pr_number) !== 0
        && (!ENDED_ATTEMPTS.includes(String(r.state)) || r.created_at >= started || (r.updated_at >= started && Number(r.id) === newestId)));
      const link = of[of.length - 1];
      if (link) out.set(key(x.item.repo, x.item.number), Number(link.pr_number));
    }
  }
  return out;
}

/**
 * The open items of tracked repos the old core holds something for: every one whose newest workflow row is not superseded,
 * done or closed; every PR the planner last showed in `statuses` (the automatic rule's work, which has no workflow row); and
 * the open PR each implement workflow works on (its stored link, or the one the old link rule reads), which has none either.
 */
export async function loadOldItems(db: Db, statuses: readonly string[]): Promise<OldItem[]> {
  const q = queryDb(db);
  const open = (b: any) => b.innerJoin("items as i", (j: any) => j.onRef("i.repo", "=", "w.repo").onRef("i.number", "=", "w.number"))
    .innerJoin("tracked_repos as t", "t.name", "w.repo").where("i.state", "=", "OPEN");
  const ended = ["done", "closed", "superseded"];
  const withRows = await q.all(open(q.k.selectFrom("item_workflows as w")).select(["w.repo", "w.number"]).distinct()
    .where((eb: any) => eb("w.id", "=", eb.selectFrom("item_workflows as n").select((e: any) => e.fn.max("n.id").as("m")).whereRef("n.repo", "=", "w.repo").whereRef("n.number", "=", "w.number")))
    .where(kx.inList(db, "w.state", ended, "text", true))) as { repo: string; number: number }[];
  const statusRows = statuses.length === 0 ? [] : await q.all(q.k.selectFrom("item_status as s")
    .innerJoin("items as i", (j) => j.onRef("i.repo", "=", "s.repo").onRef("i.number", "=", "s.number"))
    .innerJoin("tracked_repos as t", "t.name", "s.repo")
    .select(["s.repo", "s.number"]).where("i.state", "=", "OPEN").where("i.kind", "=", "pr").where(kx.inList(db, "s.state", statuses)));
  const refs = new Map<string, ItemKey>();
  for (const r of [...withRows, ...statusRows]) refs.set(key(String(r.repo), Number(r.number)), { repo: String(r.repo), number: Number(r.number) });
  if (refs.size === 0) return [];
  const workflows = await newestWorkflows(db, [...refs.values()]);

  // The implementation PRs: an issue's link, stored or read by the old rule; the PR joins the list when it is open.
  const live = [...refs.values()].flatMap((item) => {
    const w = workflows.get(key(item.repo, item.number));
    return w && w.kind === "issue" && w.entry === "implement" ? [{ item, w }] : [];
  });
  const unlinked = await unlinkedPrs(db, live);
  for (const { item, w } of live) w.prNumber ??= unlinked.get(key(item.repo, item.number)) ?? null;
  const prRefs = live.flatMap(({ item, w }) => (w.prNumber !== null ? [{ issue: item, w, pr: { repo: item.repo, number: w.prNumber } }] : []));
  const all = new Map(refs);
  for (const p of prRefs) all.set(key(p.pr.repo, p.pr.number), p.pr);
  const list = [...all.values()];

  const items = new Map<string, { kind: ItemKind; head: string | null; status: string | null; open: boolean; closedAt: string | null; auto: boolean }>();
  for (const part of kx.batches(list)) {
    const rows = await q.all(q.k.selectFrom("items as i")
      .leftJoin("item_status as s", (j) => j.onRef("s.repo", "=", "i.repo").onRef("s.number", "=", "i.number"))
      .leftJoin("item_plans as p", (j) => j.onRef("p.repo", "=", "i.repo").onRef("p.number", "=", "i.number"))
      .select(["i.repo", "i.number", "i.kind", "i.head_oid", "i.state", "i.closed_at", "s.state as status", "p.view as plan_view"]).where(kx.refIn(db, "i", part.map((r) => [r.repo, r.number] as const))));
    for (const r of rows) {
      const view = parse<{ auto?: unknown }>(r.plan_view, {});
      items.set(key(r.repo, Number(r.number)), { kind: r.kind === "issue" ? "issue" : "pr", head: r.head_oid ?? null, status: r.status ?? null, open: r.state === "OPEN", closedAt: r.closed_at ?? null, auto: view.auto === true });
    }
  }
  // The old link rule leaves out a PR that was over before the workflow started (prOverBefore).
  for (const p of prRefs) {
    const i = items.get(key(p.pr.repo, p.pr.number));
    if (i && !i.open && i.closedAt !== null && i.closedAt < p.w.startedAt) p.w.prNumber = null;
  }
  const prWorkflows = await newestWorkflows(db, prRefs.map((p) => p.pr).filter((k) => !refs.has(key(k.repo, k.number))));
  for (const [k, w] of prWorkflows) workflows.set(k, w);

  const backlogIds = [...workflows.values()].filter((w) => w.state === "backlog").map((w) => w.id);
  const backlog = new Map<number, { login: string; at: string }>();
  for (const part of kx.batches(backlogIds)) {
    const rows = await q.all(q.k.selectFrom("workflow_events").select(["workflow_id", "login", "at"]).where("kind", "=", "backlog")
      .where(kx.inList(db, "workflow_id", part, "bigint")).orderBy("id"));
    for (const r of rows) backlog.set(Number(r.workflow_id), { login: r.login, at: r.at });
  }
  return list.flatMap((item) => {
    const i = items.get(key(item.repo, item.number));
    if (!i || !i.open) return [];
    const workflow = workflows.get(key(item.repo, item.number)) ?? null;
    return [{ item, kind: i.kind, head: i.head, workflow, backlogBy: workflow ? backlog.get(workflow.id) ?? null : null, status: i.status, auto: i.auto }];
  });
}

/** A page of the open items of tracked repos, after `after` in (repo, number) order. */
export async function openItemsPage(db: Db, after: ItemKey | null, limit: number): Promise<{ item: ItemKey; kind: ItemKind }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("items as i").innerJoin("tracked_repos as t", "t.name", "i.repo").select(["i.repo", "i.number", "i.kind"])
    .where("i.state", "=", "OPEN")
    .$if(after !== null, (b) => b.where((eb) => eb.or([eb("i.repo", ">", after!.repo), eb.and([eb("i.repo", "=", after!.repo), eb("i.number", ">", after!.number)])])))
    .orderBy("i.repo").orderBy("i.number").limit(limit));
  return rows.map((r) => ({ item: { repo: r.repo, number: Number(r.number) }, kind: r.kind === "issue" ? "issue" : "pr" }));
}

/**
 * The old steps whose running job is work in flight (model calls, pushes, merges, GitHub writes about items). The drain (design
 * 10.3 step 2) ends them; the mirror and triage steps go on across the switch.
 */
export const OLD_WORK_STEPS = [
  "act", "ci-approve", "cifix", "cifix-rerun", "conversation", "conversation-maintainer", "fixup", "implement", "issue-review", "issue-review-post",
  "main-fix", "merge", "opus-review", "postmerge", "pr-build", "premerge", "review", "review-carry", "review-post", "verify", "workspace-try",
] as const;

/** What keeps a real migration from running: old work still in flight after the drain, each named. */
export async function cutoverBlockers(db: Db): Promise<string[]> {
  const q = queryDb(db);
  const [jobs, batches, turns] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("jobs").select(["id", "step", "repo"]).where("state", "=", "running").where(kx.inList(db, "step", OLD_WORK_STEPS)).orderBy("id")),
    q.all(q.k.selectFrom("merge_batches").select(["id", "repo", "state"]).where(kx.inList(db, "state", ["checking", "open"])).orderBy("id")),
    q.all(q.k.selectFrom("fix_session_turns as t").innerJoin("fix_sessions as s", "s.id", "t.session_id").select(["s.id", "s.repo", "s.number", "t.step"])
      .where("s.state", "=", "live").where("t.outcome", "=", "queued")
      // A queued turn is in flight only while its call is live; the running jobs of old work are listed above.
      .where((eb) => eb.exists(eb.selectFrom("remote_calls as c").select(eb.lit(1).as("one")).whereRef("c.id", "=", "t.call_id").where(kx.inList(db, "c.state", ["queued", "leased"]))))
      .orderBy("s.id")),
  ]));
  return [
    ...jobs.map((j) => `job ${j.id} (${j.step}${j.repo ? `, ${j.repo}` : ""}) is running`),
    ...batches.map((b) => `merge batch ${b.id} of ${b.repo} is ${b.state}`),
    ...turns.map((t) => `fix session ${t.id} (${t.repo}#${t.number}) has a ${t.step} turn in flight`),
  ];
}

/** A live fix session of the old core, which the migration ends with its workspace (design 10.4). */
export type OldFixSession = { id: number; kind: string; repo: string; number: number; workspaceId: number | null; /** Queued turns no call runs: a real run marks them withdrawn. */ withdrawnTurns: { id: number; step: string }[] };

export async function liveFixSessions(db: Db): Promise<OldFixSession[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("fix_sessions").select(["id", "kind", "repo", "number", "workspace_id"]).where("state", "=", "live").orderBy("id"));
  const turns = await q.all(q.k.selectFrom("fix_session_turns as t").innerJoin("fix_sessions as s", "s.id", "t.session_id").select(["t.id", "t.session_id", "t.step"])
    .where("s.state", "=", "live").where("t.outcome", "=", "queued").orderBy("t.id"));
  return rows.map((r) => ({
    id: Number(r.id), kind: String(r.kind), repo: r.repo, number: Number(r.number), workspaceId: r.workspace_id === null ? null : Number(r.workspace_id),
    withdrawnTurns: turns.filter((t) => Number(t.session_id) === Number(r.id)).map((t) => ({ id: Number(t.id), step: String(t.step) })),
  }));
}

/** Ends the old fix sessions `ids` that are still live; returns the ids it ended. */
export async function endFixSessionRows(db: Db, ids: readonly number[], at: string): Promise<number[]> {
  if (ids.length === 0) return [];
  const q = queryDb(db);
  return await db.write(async () => {
    const rows = await q.all(q.k.updateTable("fix_sessions").set({ state: "ended", end_reason: "core-v2", ended_at: at, updated_at: at })
      .where(kx.inList(db, "id", ids, "bigint")).where("state", "=", "live").returning("id"));
    const ended = rows.map((r) => Number(r.id));
    // The drain ends jobs, not turns: a turn still queued when its session ends is withdrawn with it (cutoverBlockers lets only live calls through).
    if (ended.length) await q.run(q.k.updateTable("fix_session_turns").set({ outcome: "withdrawn", settled_at: at }).where(kx.inList(db, "session_id", ended, "bigint")).where("outcome", "=", "queued"));
    return ended;
  });
}

/**
 * A review the old core made of a PR head: an Opus review (`full` for a full one) or a pre-merge review. `clean`: it let the
 * merge go on (an Opus take or take-fix, whose fixes are the plan's parts; a pre-merge review with no findings and no doubt).
 */
export type OldReview = { head: string; at: string; full: boolean; clean: boolean };

/** The old core's finished reviews of each PR in `refs`, oldest first: Opus reviews with a verdict, pre-merge reviews without an error. */
export async function oldReviews(db: Db, refs: readonly ItemKey[]): Promise<Map<string, OldReview[]>> {
  const q = queryDb(db);
  const out = new Map<string, OldReview[]>();
  for (const part of kx.batches(refs)) {
    if (part.length === 0) continue;
    const pairs = part.map((r) => [r.repo, r.number] as const);
    const [opus, pre] = await db.together(() => Promise.all([
      q.all(q.k.selectFrom("opus_reviews as o").select(["o.repo", "o.number", "o.head_oid", "o.at", "o.mode", "o.verdict"]).where(kx.refIn(db, "o", pairs)).where("o.verdict", "is not", null)),
      q.all(q.k.selectFrom("premerge_reviews as p").select(["p.repo", "p.number", "p.head_oid", "p.at", "p.findings", "p.unsure"]).where(kx.refIn(db, "p", pairs)).where("p.error", "is", null).where("p.findings", "is not", null)),
    ]));
    const add = (repo: string, number: number, r: OldReview) => {
      const k = key(repo, number);
      out.set(k, [...(out.get(k) ?? []), r]);
    };
    for (const r of opus) add(r.repo, Number(r.number), { head: r.head_oid, at: r.at, full: r.mode === "full", clean: r.verdict === "take" || r.verdict === "take-fix" });
    for (const r of pre) {
      const findings = parse<unknown[] | null>(r.findings, null);
      add(r.repo, Number(r.number), { head: r.head_oid, at: r.at, full: false, clean: Array.isArray(findings) && findings.length === 0 && !Number(r.unsure ?? 0) });
    }
  }
  for (const list of out.values()) list.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return out;
}

// ---- export-intent: reads and writes ----------------------------------------------------------------------------------------

/** One command or answer event of the core since the switch (item_events), with its stored event. */
export type CoreIntentEvent = { id: number; item: ItemKey; at: string; actor: string | null; via: string | null; kind: "command" | "answer"; data: unknown };

/**
 * The commands and answers the core applied since `since`. A refused answer (to a question that was not open, a second
 * answer, an ambiguous one) is stored without its event key (src/item/reduce.ts): it is left out.
 */
export async function intentEventsSince(db: Db, since: string): Promise<CoreIntentEvent[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_events").select(["id", "repo", "number", "at", "actor", "via", "kind", "data"])
    .where("at", ">=", since).where((eb) => eb.or([eb("kind", "=", "command"), eb.and([eb("kind", "=", "answer"), eb("event_key", "is not", null)])])).orderBy("id"));
  return rows.map((r) => ({ id: Number(r.id), item: { repo: r.repo, number: Number(r.number) }, at: r.at, actor: r.actor ?? null, via: r.via ?? null, kind: r.kind as "command" | "answer", data: parse<unknown>(r.data, null) }));
}

/** The line an exported event's workflow event carries: it marks the event as written back, so a second run skips it. */
export const exportedLine = (eventId: number): string => `Carried over from core v2 (event ${eventId}).`;
const EXPORTED = /^Carried over from core v2 \(event (\d+)\)\.$/;

/** What the old tables hold for the items a rollback writes back: the newest workflow, the item's kind and the core's accepted head, and which events were written back before. */
export async function loadExportTargets(db: Db, refs: readonly ItemKey[]): Promise<Map<string, { kind: ItemKind; workflow: OldWorkflow | null; acceptedHead: string | null; exported: Set<number> }>> {
  const q = queryDb(db);
  const out = new Map<string, { kind: ItemKind; workflow: OldWorkflow | null; acceptedHead: string | null; exported: Set<number> }>();
  if (refs.length === 0) return out;
  const workflows = await newestWorkflows(db, refs);
  for (const part of kx.batches(refs)) {
    const pairs = part.map((r) => [r.repo, r.number] as const);
    const items = await q.all(q.k.selectFrom("items as i").leftJoin("item_state as s", (j) => j.onRef("s.repo", "=", "i.repo").onRef("s.number", "=", "i.number"))
      .select(["i.repo", "i.number", "i.kind", "i.head_oid", "s.accepted_head"]).where(kx.refIn(db, "i", pairs)));
    for (const r of items) out.set(key(r.repo, Number(r.number)), { kind: r.kind === "issue" ? "issue" : "pr", workflow: workflows.get(key(r.repo, Number(r.number))) ?? null, acceptedHead: r.accepted_head ?? r.head_oid ?? null, exported: new Set() });
    const lines = await q.all(q.k.selectFrom("workflow_events as e").select(["e.repo", "e.number", "e.line"]).where(kx.refIn(db, "e", pairs)).where("e.line", "like", "Carried over from core v2 (event %"));
    for (const r of lines) {
      const m = EXPORTED.exec(r.line ?? "");
      if (m) out.get(key(r.repo, Number(r.number)))?.exported.add(Number(m[1]));
    }
  }
  return out;
}

/** The old workflow row a rollback leaves: `id` null inserts a new one, `deleted` removes the row (a resumed hold nobody had started). */
export type ExportRow = {
  id: number | null; repo: string; number: number; kind: ItemKind; entry: OldEntry; weight: number; state: OldState;
  startedBy: string; startedAt: string; startedVia: string; baseHead: string | null;
  approvedBy: string | null; approvedAt: string | null; approvedVia: string | null;
  stoppedBy: string | null; stoppedAt: string | null;
  blocker: string | null; blockerParams: Record<string, unknown> | null; rec: OldRec | null;
  plan: OldPart[];
  deleted?: true;
};

export type ExportEvent = { login: string; via: string; kind: string; parsed: unknown; line: string; at: string };

/** Writes one item's row and its events, in the caller's write transaction. */
export async function writeExport(db: Db, row: ExportRow, events: readonly ExportEvent[], at: string): Promise<void> {
  const q = queryDb(db);
  const k = q.k as any;
  let id = row.id;
  if (row.deleted) {
    if (id !== null) await q.run(k.deleteFrom("main.item_workflows").where("id", "=", id));
    id = null;
  } else {
    const cols = {
      entry: row.entry, weight: row.weight, state: row.state, approved_by: row.approvedBy, approved_at: row.approvedAt, approved_via: row.approvedVia,
      stopped_by: row.stoppedBy, stopped_at: row.stoppedAt, blocker: row.blocker, blocker_params: row.blockerParams ? JSON.stringify(row.blockerParams) : null,
      rec: row.rec ? JSON.stringify(row.rec) : null, plan: JSON.stringify(row.plan), updated_at: at,
    };
    if (id === null) {
      const got = await q.get(k.insertInto("main.item_workflows").values({
        ...cols, repo: row.repo, number: row.number, kind: row.kind, started_by: row.startedBy, started_at: row.startedAt, started_via: row.startedVia,
        base_head: row.baseHead, accepted_head: row.kind === "pr" ? row.baseHead : null, person_head: row.kind === "pr" ? row.baseHead : null,
      }).returning(["id"])) as { id: number } | undefined;
      id = got ? Number(got.id) : null;
    } else {
      await q.run(k.updateTable("main.item_workflows").set((eb: any) => ({ ...cols, version: eb("version", "+", 1) })).where("id", "=", id));
    }
  }
  if (events.length === 0) return;
  await q.run(k.insertInto("main.workflow_events").values(events.map((e) => ({
    workflow_id: id, repo: row.repo, number: row.number, login: e.login, via: e.via, kind: e.kind, parsed: JSON.stringify(e.parsed), line: e.line, at: e.at,
  }))));
}
