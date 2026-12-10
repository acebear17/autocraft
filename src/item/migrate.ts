// The cut-over migration (design 10.4): copies only what people decided (goal, approval, parts, holds, open questions a
// person must answer, the author ask, the implementation PR link) and lets next() derive the rest through the reducer.
//
// Each item with intent is one write transaction: the row's intent, its question, the old core's clean review of it as a done
// review task (so a review the old core made is not made again), then one event with key MIGRATE_EVENT that the reducer applies,
// so next() sets the state. The migration writes the MIGRATE_EVENT line itself when the reducer wrote none (nothing moved), so
// every migrated item carries the mark. An item with the mark is skipped, so a second run changes nothing and a run cut short is
// completed by the next one. A dry run does the same work and rolls each transaction back after reading the item's state and
// line, so its report shows what a real run writes. Every other open item of a tracked repo gets an idle row with no goal. A real
// run stops at the first item with intent that fails to migrate, naming it; a dry run lists every such item.
//
// A real run refuses while the item core is on, and while old work is still in flight (a running job of an old work step, an
// open merge batch, a fix-session turn): the drain (10.3 step 2) ends those. It ends the old core's live fix sessions and
// releases their workspaces, and retires the old core's breakers of its push stages and of the merge, which nothing in the new
// core trips or reads.
import type { Db } from "../db/index.ts";
import {
  cutoverBlockers, endFixSessionRows, liveFixSessions, loadOldItems, oldReviews, openItemsPage,
  type OldFixSession, type OldItem, type OldPart, type OldRec, type OldReview, type OldWorkflow,
} from "../db/core-v2-cutover.ts";
import { endWorkspace } from "../build/workspaces.ts";
import { loadTrackedRepos, loadTrips, readConfig, resumeTrips, SETTINGS } from "../data/control/index.ts";
import { ensureItemRow, ensureItemRows, eventApplied, insertEventLine, loadItemRows, writeItemRow } from "../data/item/index.ts";
import { insertTask, moveTask } from "../data/task/index.ts";
import { dropDuplicateRunReads } from "../data/merge/index.ts";
import type { Command } from "../commands/contract.ts";
import { AUTO_RULE, WEIGHT_DEFAULT, WEIGHT_MAX, WEIGHT_MIN, itemId, type Ask, type AuthorAsk, type By, type Goal, type ItemKey, type ItemKind, type ItemRow, type Parked, type Part, type Reduced, type RunnerFacts, type State, type Surface, type Via } from "./contract.ts";
import { loadRouteView, ruleTakesUp, runnerRoute } from "../runner/core-route.ts";
import { reduceItem } from "./reduce.ts";
import { ask } from "./questions.ts";
import { view } from "./view.ts";
import { itemDomain } from "../db/domains.ts";

/** The event key of the migration's one event per item: its presence marks the item migrated. */
export const MIGRATE_EVENT = "core-v2-migrate";

/**
 * The bulk CLI start of 11-25/26 (design 11, question 6): unapproved rows started from the CLI in this window that still
 * wait for an answer to their recommendation. They move to Not started; their reviews stay in the item history.
 */
export const BULK_START = { via: "cli", from: "2026-11-25T00:00:00Z", to: "2026-11-27T00:00:00Z" } as const;

/** The old statuses of a PR the automatic rule worked on with no workflow row: shown Working (queued, running, waiting outside). */
export const RULE_STATUSES = ["queued", "running", "external"] as const;

/** The old rows' starter for the automatic rule (RULE_STARTER of the old core): the same words as AUTO_RULE. */
const RULE_STARTER = AUTO_RULE;

/** What the migration writes for one item: the copied intent, the question to open, and the event the reducer applies. */
export type Intent = {
  item: ItemKey;
  kind: ItemKind;
  /** The design 10.4 row the item falls in, as the report shows it. */
  from: string;
  row: Pick<ItemRow, "goal" | "fullReview" | "started" | "approved" | "acceptedHead" | "weight" | "parts" | "authorAsk" | "parked" | "prNumber">;
  ask: Ask | null;
  /** `auto-eligible` for the automatic rule's work, checked eligible (ruleWhy): that event's own transition sets the goal. */
  event: "migrated" | "auto-eligible";
  /** The old row had no accepted_head: the accepted head is its base_head, as the old core read it. */
  acceptedFromBase?: true;
};

/** Whether the automatic rule's in-flight work may go on under the rule in the new core: null when it may, else why not. */
export type RuleCheck = (o: OldItem) => string | null;

export type MigrationRow = {
  item: ItemKey; from: string; goal: string | null; state: State; line: string;
  /** The old core's review carried over as a done review task, or null. */
  carried: string | null;
  /** next() starts a review (full, final or delta) right after the switch. */
  reviewAgain: boolean;
};
export type MigrationReport = {
  /** Open items of tracked repos covered: rows with intent plus idle rows. */
  items: number;
  /** The states of the rows this run writes (or, in a dry run, would write). */
  byState: Partial<Record<State, number>>;
  /** Every item with intent: its old state, its new state and line. */
  rows: MigrationRow[];
  /** Items an earlier run migrated, left as they are. */
  already: number;
  /** Open items with no intent whose row existed before this run, left as they are. */
  existing: number;
  /** Items whose state line came back empty: no item may map to unknown (design 10.2). */
  noLine: ItemKey[];
  /** The automatic rule's in-flight work that does not go on under the rule, and why: these items get no goal. */
  notEligible: { item: ItemKey; why: string }[];
  /** Items whose accepted head is the old row's base_head (it had no accepted_head). */
  acceptedFromBase: ItemKey[];
  /** The old core's live fix sessions: ended with their workspaces by a real run. */
  fixSessions: OldFixSession[];
  /** Why a real run refused to run (old work in flight, the core on); a dry run lists what a real run would refuse on. */
  refused: string[];
  /** The old core's live breakers of its push stages and of the merge, with their reasons: retired by a real run, listed by a dry run. */
  breakers: { key: string; reason: string }[];
  /** Stored head reads with a check marked bad for several runs of its name: deleted by a real run so they are read again, counted by a dry run. */
  rereadHeads: number;
  /** Items whose migration failed, in a dry run; a real run stops at the first one instead. */
  failed: { item: ItemKey; error: string }[];
  dryRun: boolean;
};

// ---- the mapping (pure) -----------------------------------------------------------------------------------------------------

const SURFACES: readonly string[] = ["github", "discord", "agent", "dashboard", "cli"];
const asVia = (v: string | null): Via => (v !== null && SURFACES.includes(v) ? (v as Surface) : "migration");
const by = (login: string | null, at: string | null, via: string | null): By | null => (login && at ? { login, at, via: login === RULE_STARTER ? "auto" : asVia(via) } : null);
const clampWeight = (w: number): number => (Number.isFinite(w) ? Math.min(WEIGHT_MAX, Math.max(WEIGHT_MIN, Math.round(w))) : WEIGHT_DEFAULT);

/** An old plan part as a part. A minor finding that is still planned is filed as a follow-up at the merge: `listed`. */
export function partOf(p: OldPart): Part {
  const state = p.state === "planned" && p.minor ? "listed" : p.state;
  return {
    n: p.n, title: p.title, source: p.source === "change" ? "person" : p.source, blocking: p.major === true && !p.minor, state,
    ...(p.file ? { file: p.file } : {}),
    ...(p.state === "dropped" && p.droppedBy ? { droppedBy: p.droppedBy } : {}),
  };
}

/** What a yes to an old recommendation runs, as commands. */
export function commandsOfRec(rec: OldRec, item: ItemKey): Command[] {
  if (rec.close) {
    const a = rec.closeAs;
    if (!a) return [{ word: "close" }];
    return [{ word: "close", reason: a.as === "duplicate" ? { as: "duplicate", of: { repo: a.of.repo ?? item.repo, number: a.of.number } } : { as: a.as } }];
  }
  if (rec.issue?.action === "implement") return [{ word: "implement", thenMerge: false }];
  if (rec.issue?.action === "ask") return [rec.issue.question ? { word: "ask-author", words: rec.issue.question } : { word: "ask-author" }];
  if (rec.backlog || rec.issue?.action === "backlog") return [{ word: "backlog" }];
  if (rec.author) return [{ word: "ask-author" }];
  const out: Command[] = [];
  const fix = rec.parts?.fix ?? [];
  if (fix.length) out.push({ word: "fix", parts: fix });
  for (const n of rec.parts?.drop ?? []) out.push({ word: "drop", part: n });
  if (rec.merges) out.push({ word: "merge", fullReview: false });
  else if (rec.again === "fixup" && !fix.length) out.push({ word: "fix", parts: null });
  if (!out.length) out.push({ word: "review" });
  return out;
}

/** The goal of an old row: on a PR an approval is a merge, otherwise where it entered; an issue implements or is reviewed. */
function goalOf(w: OldWorkflow): { goal: Goal; fullReview: boolean } {
  if (w.kind === "issue") return { goal: w.entry === "implement" ? "implement" : "review", fullReview: false };
  if (w.approvedBy) return { goal: "merge", fullReview: w.entry === "review" || w.entry === "fixup" || w.reviewAskedAt !== null };
  return { goal: w.entry === "implement" ? "implement" : "review", fullReview: false };
}

function baseRow(o: OldItem, w: OldWorkflow, goal: { goal: Goal | null; fullReview: boolean }): Intent["row"] {
  return {
    goal: goal.goal, fullReview: goal.goal === "merge" && goal.fullReview,
    started: goal.goal === null ? null : by(w.startedBy, w.startedAt, w.startedVia),
    approved: goal.goal === null ? null : by(w.approvedBy, w.approvedAt, w.approvedVia),
    acceptedHead: o.kind === "pr" ? w.acceptedHead ?? w.baseHead : null,
    weight: clampWeight(w.weight),
    parts: w.plan.map(partOf),
    authorAsk: null, parked: null,
    prNumber: o.kind === "issue" ? w.prNumber : null,
  };
}

const NONE: Intent["row"] = { goal: null, fullReview: false, started: null, approved: null, acceptedHead: null, weight: WEIGHT_DEFAULT, parts: [], authorAsk: null, parked: null, prNumber: null };

// The bulk start recorded its rows under the automatic rule's name (started_by), via cli, entry review, never approved, on
// days 11-26 to 11-28; a person's start from the CLI counts only inside BULK_START's window. A real rule stop has entry merge.
const inBulkStart = (w: OldWorkflow): boolean => w.startedVia === BULK_START.via && !w.approvedBy
  && (w.startedBy === RULE_STARTER ? w.entry === "review" : w.startedAt >= BULK_START.from && w.startedAt < BULK_START.to);

/** The open question a recommending row keeps, as an ask. */
function recommendationAsk(o: OldItem, w: OldWorkflow, kind: "recommendation" | "decision", recommendation: Command[]): Ask {
  return { kind, text: w.rec!.text, recommendation, cause: { kind, head: o.kind === "pr" ? w.recHead : null, taskId: null } };
}

/**
 * The intent of one item's workflow row, by the rows of design 10.4; null for an item with none (no workflow, or an ended
 * one). The automatic rule's work and implementation PRs, which have no row, are intentsOf's. Pure.
 */
export function intentOf(o: OldItem): Intent | null {
  const w = o.workflow;
  const make = (from: string, row: Intent["row"], q: Ask | null = null): Intent => ({
    item: o.item, kind: o.kind, from, row, ask: q, event: "migrated",
    ...(o.kind === "pr" && w && w.acceptedHead === null && row.goal !== null ? { acceptedFromBase: true as const } : {}),
  });
  if (!w || w.state === "superseded") return null;
  const approved = w.approvedBy !== null;
  switch (w.state) {
    case "done": case "closed":
      return null;
    case "running":
      return make(`running, ${approved ? "approved" : "not approved"}`, baseRow(o, w, goalOf(w)));
    case "blocked":
      // The old question is not copied: next() derives what is due (a CI fix, a rerun, a conflict) or asks its own.
      return make(`blocked, ${approved ? "approved" : "not approved"}`, baseRow(o, w, goalOf(w)));
    case "waiting": {
      const a = w.blockerParams?.author as { by?: unknown; at?: unknown; text?: unknown } | undefined;
      const authorAsk: AuthorAsk | null = a && typeof a.by === "string" && typeof a.at === "string"
        ? { by: { login: a.by, at: a.at, via: "migration" }, at: a.at, ...(typeof a.text === "string" && a.text ? { text: a.text } : {}) }
        : null;
      return make("waiting for the author", { ...baseRow(o, w, goalOf(w)), authorAsk });
    }
    case "stopped": case "backlog": {
      const held = (w.blockerParams?.held ?? {}) as { unstarted?: true };
      const goal = held.unstarted ? { goal: null, fullReview: false } : goalOf(w);
      const parked: Parked = w.state === "stopped"
        ? { kind: "hold", by: w.stoppedBy ?? w.startedBy, at: w.stoppedAt ?? w.updatedAt }
        : { kind: "backlog", by: w.stoppedBy ?? o.backlogBy?.login ?? w.startedBy, at: w.stoppedAt ?? o.backlogBy?.at ?? w.updatedAt };
      return make(w.state, { ...baseRow(o, w, goal), parked });
    }
    case "recommending": {
      if (!w.rec) return make("recommending, no recommendation", baseRow(o, w, goalOf(w)));
      if (w.kind === "issue" && w.entry === "implement") {
        // A stuck implementation's Try again is derived again (an implement task, or wait infra); its question is not copied.
        if (w.rec.answer || !w.rec.question) return make("recommending, implement stuck", baseRow(o, w, goalOf(w)));
        return make("recommending, implement asked", baseRow(o, w, goalOf(w)), recommendationAsk(o, w, "decision", [{ word: "implement", thenMerge: approved }]));
      }
      if (inBulkStart(w)) return make("recommending, bulk CLI start", NONE);
      if (w.startedBy === RULE_STARTER) {
        // The automatic rule stopped for a person's judgement (an unsure review): a person's answer decides the merge, so the
        // rule's approval is not copied. Goal review keeps the recommendation; an author push withdraws it and the review goes on.
        const row = { ...baseRow(o, w, { goal: "review", fullReview: false }), started: { login: AUTO_RULE, at: w.startedAt, via: "auto" as const }, approved: null };
        return make("recommending, automatic rule", row, recommendationAsk(o, w, "recommendation", commandsOfRec(w.rec, o.item)));
      }
      // An approved item asks only at a hard blocker: next() derives what is due.
      if (approved) return make("recommending, approved", baseRow(o, w, goalOf(w)));
      return make("recommending", baseRow(o, w, { goal: "review", fullReview: false }), recommendationAsk(o, w, "recommendation", commandsOfRec(w.rec, o.item)));
    }
  }
  return null;
}

/**
 * An issue's implementation PR takes the issue's intent when it has none of its own: approved → goal merge with a full
 * review, by the same approver; otherwise goal review. Pure.
 */
export function prIntentOf(issue: Intent, pr: OldItem): Intent | null {
  if (issue.row.goal !== "implement" || issue.row.parked || pr.kind !== "pr") return null;
  const approved = issue.row.approved;
  return {
    item: pr.item, kind: "pr", from: `implementation PR of ${itemId(issue.item)}`, ask: null, event: "migrated",
    row: { ...NONE, goal: approved ? "merge" : "review", fullReview: approved !== null, started: issue.row.started, approved, acceptedHead: pr.workflow?.acceptedHead ?? pr.head, weight: issue.row.weight },
  };
}

/** The automatic rule's work in flight: a PR with no live workflow that the old planner showed working (RULE_STATUSES). */
const ruleWork = (o: OldItem): boolean =>
  o.kind === "pr" && (!o.workflow || o.workflow.state === "superseded") && o.status !== null && (RULE_STATUSES as readonly string[]).includes(o.status);

/**
 * Every item's intent, the implementation PRs included; and the automatic rule's work that does not go on under the rule.
 * `openPr` finds an open PR among the old items; `ruleWhy` checks the rule's conditions. Pure.
 */
export function intentsOf(items: readonly OldItem[], openPr: (k: ItemKey) => OldItem | null, ruleWhy: RuleCheck): { intents: Intent[]; notEligible: { item: ItemKey; why: string }[] } {
  const out = new Map<string, Intent>();
  const notEligible = new Map<string, { item: ItemKey; why: string }>();
  for (const o of items) {
    const i = intentOf(o);
    if (i) { out.set(itemId(o.item), i); continue; }
    if (!ruleWork(o)) continue;
    const why = ruleWhy(o);
    if (why === null) out.set(itemId(o.item), { item: o.item, kind: "pr", from: "automatic rule in flight", row: NONE, ask: null, event: "auto-eligible" });
    else notEligible.set(itemId(o.item), { item: o.item, why });
  }
  // The issue's workflow worked on its PR: its intent comes before anything the PR's old status says.
  for (const i of [...out.values()]) {
    if (i.kind !== "issue" || i.row.prNumber === null) continue;
    const k = { repo: i.item.repo, number: i.row.prNumber };
    const own = out.get(itemId(k));
    if (own && own.event !== "auto-eligible") continue;
    const pr = openPr(k);
    const p = pr ? prIntentOf(i, pr) : null;
    if (!p) continue;
    out.set(itemId(k), p);
    notEligible.delete(itemId(k));
  }
  return { intents: [...out.values()], notEligible: [...notEligible.values()] };
}

/**
 * The automatic rule's conditions (design 2.4, 10.4): the old planner put the PR on the rule's path (classification, author
 * whitelist, no duplicate), the repo's switch is on, and a Task Runner that opted in for the repo takes up its review as the
 * reducer's `auto-eligible` does (ruleTakesUp). `review` is the repo's review route for work nobody started. Null when they hold.
 */
export function ruleWhyOf(o: OldItem, repoOn: (repo: string) => boolean, review: (repo: string) => RunnerFacts): string | null {
  if (!o.auto) return "not on the automatic merge rule's path (an automatic review or other automatic work)";
  if (!repoOn(o.item.repo)) return "the repo's switch is off";
  const r = review(o.item.repo);
  if (ruleTakesUp(r)) return null;
  if (r.why === "manual-only") return "the repo's ready Task Runners take only work a person asks for (Manual only)";
  return "no Task Runner that opted in for the repo can review now (none opted in, or each is offline, not ready or without the model)";
}

/**
 * The old core's review the new core counts as made (facts.ts reviewFacts): the newest review since the goal started, when it
 * let the merge go on. A full review for a full-review goal; for a merge without one, any clean review. None for work the
 * new core reviews before anything else: an unstarted or implementing item, a review not yet answered by a recommendation,
 * the automatic rule's work (its review's findings were not copied as parts).
 */
export function coverOf(i: Intent, reviews: readonly OldReview[] | undefined): { scope: "full" | "final"; head: string; at: string } | null {
  if (i.kind !== "pr" || i.event !== "migrated" || i.row.goal === null || i.row.goal === "implement") return null;
  if (i.row.goal === "review" && !i.ask) return null;
  const full = i.row.goal === "review" || i.row.fullReview;
  const since = Date.parse(i.row.started?.at ?? "") || 0;
  const newest = [...(reviews ?? [])].reverse().find((r) => Date.parse(r.at) >= since && (!full || r.full));
  return newest && newest.clean ? { scope: full ? "full" : "final", head: newest.head, at: newest.at } : null;
}

/** The state an item holds between its intent and the reducer's event, inside one transaction, so the row's checks hold. */
function interimState(i: Intent): State {
  if (i.row.parked) return "parked";
  if (i.ask) return "asking";
  return i.row.goal === null ? "idle" : "working";
}

/** The stage_trips stages of the old core's push steps and its merge; only the outside-surge breaker has a writer in the new core. */
const OLD_STAGES = ["fixup", "cifix", "implement", "fixissue", "merge"];

/** Whether a stage_trips key (`<stage>` or `<stage>:<repo>`) is a breaker of the old core's push stages or merge. */
export function oldStageTrip(key: string): boolean {
  const i = key.indexOf(":");
  return OLD_STAGES.includes(i < 0 ? key : key.slice(0, i));
}

// ---- the run ------------------------------------------------------------------------------------------------------------------

/** The parts of the core and of the old tables the migration goes through; the real ones by default. */
export type MigrateDeps = {
  /** The item's state and its one state line, read inside the item's transaction. */
  describe: (db: Db, item: ItemKey) => Promise<{ state: State; line: string } | null>;
  /** The automatic rule's check, as of `now`. */
  ruleCheck: (db: Db, now: string) => Promise<RuleCheck>;
  /** Releases a workspace of an ended fix session. */
  endWorkspace: (db: Db, id: number) => Promise<boolean>;
};

export const migrateDeps: MigrateDeps = {
  describe: async (db, item) => {
    const v = await view(db, item);
    return v ? { state: v.state, line: v.line } : null;
  },
  ruleCheck: async (db, now) => {
    const [tracked, route] = await db.together(() => Promise.all([loadTrackedRepos(db), loadRouteView(db, Date.parse(now))]));
    return (o) => ruleWhyOf(o, (repo) => tracked.get(repo)?.on ?? false, (repo) => runnerRoute(route, { row: null, repo, kind: "review" }));
  },
  endWorkspace: (db, id) => endWorkspace(db, id),
};

const PAGE = 500;

/** Rolls a dry run's transaction back, carrying what it read. */
class DryRun extends Error {
  readonly result: Done;
  constructor(result: Done) {
    super("dry run");
    this.result = result;
  }
}

type Done = { state: State; line: string; carried: string | null; reviewAgain: boolean };

const reviewStarted = (r: Reduced): boolean => r.next.type === "start-task" && r.next.task.kind === "review";

export async function migrate(db: Db, o: { dryRun: boolean; now: string }, deps: MigrateDeps = migrateDeps): Promise<MigrationReport> {
  const now = o.now;
  const report: MigrationReport = { items: 0, byState: {}, rows: [], already: 0, existing: 0, noLine: [], notEligible: [], acceptedFromBase: [], fixSessions: [], refused: [], breakers: [], rereadHeads: 0, failed: [], dryRun: o.dryRun };
  const count = (s: State, n = 1) => { report.byState[s] = (report.byState[s] ?? 0) + n; };

  // 1. Nothing of the old core may still be in flight, and the new core must not be running yet.
  if ((await readConfig(db, [SETTINGS.coreV2.name])).coreV2) report.refused.push("the item core is on (core_v2): the migration runs only before the reducer is switched on");
  report.refused.push(...(await cutoverBlockers(db)));
  report.fixSessions = await liveFixSessions(db);
  if (!o.dryRun && report.refused.length) return report;

  // 2. The old fix sessions end, and their workspaces are released (10.4); a new session starts when a task needs one.
  if (!o.dryRun) {
    const ended = new Set(await endFixSessionRows(db, report.fixSessions.map((x) => x.id), now));
    for (const x of report.fixSessions) if (ended.has(x.id) && x.workspaceId !== null) await deps.endWorkspace(db, x.workspaceId);
  }

  // 2b. The new core trips and reads no breaker of the old push stages or the merge (design 4.3: no pause on red main), so their
  // live trips are retired; each is named in the report with its reason.
  const oldTrips = [...(await loadTrips(db)).values()].filter((t) => oldStageTrip(t.stage));
  report.breakers = o.dryRun ? oldTrips.map((t) => ({ key: t.stage, reason: t.reason })) : await resumeTrips(db, oldTrips.map((t) => t.stage), "migration");

  // 2c. A check with several runs at a head is compared from one of them; reads that marked such a check bad are read again.
  report.rereadHeads = await dropDuplicateRunReads(db, o.dryRun);

  // 3. Every item with intent.
  const old = await loadOldItems(db, RULE_STATUSES);
  const byKey = new Map(old.map((x) => [itemId(x.item), x]));
  const { intents, notEligible } = intentsOf(old, (k) => byKey.get(itemId(k)) ?? null, await deps.ruleCheck(db, now));
  // The rule's conditions change with the runners (one goes offline), so an item a run took up under the rule is migrated
  // whatever the check says later.
  const migrated = new Set<string>();
  for (const x of notEligible) {
    if (!(await eventApplied(db, x.item, MIGRATE_EVENT))) { report.notEligible.push(x); continue; }
    migrated.add(itemId(x.item));
    report.items += 1;
    report.already += 1;
  }
  const reviews = await oldReviews(db, intents.filter((i) => i.kind === "pr").map((i) => i.item));

  for (const i of intents) {
    const one = async (): Promise<Done | "already"> => {
      if (await eventApplied(db, i.item, MIGRATE_EVENT)) return "already";
      const base = await ensureItemRow(db, i.item, i.kind, now);
      const interim = interimState(i);
      const row: ItemRow = { ...base, ...i.row, state: interim, wait: null, mergeQueued: null, updatedAt: now };
      if (!(await writeItemRow(db, row, base.version))) throw new Error("the row was written meanwhile");
      if (i.ask) await ask(db, i.item, i.ask, now);
      const cover = coverOf(i, reviews.get(itemId(i.item)));
      if (cover) {
        const t = await insertTask(db, {
          item: i.item, kind: "review", scope: cover.scope, pushes: false, instruction: `Carried over: the old core's review of ${cover.head} (${cover.at})`,
          trigger: {}, requestedBy: null, headAtStart: cover.head,
        }, now);
        await moveTask(db, t.id, ["queued"], { state: "done", at: now, outcome: "replied", result: null });
      }
      const r = await reduceItem(db, { item: i.item, at: now, key: MIGRATE_EVENT, kind: i.event });
      // The reducer writes a line only when something moved: the mark is written here when it wrote none.
      if (!(await eventApplied(db, i.item, MIGRATE_EVENT))) {
        await insertEventLine(db, { item: i.item, at: now, kind: "migrated", actor: null, via: "migration", data: { kind: "migrated", from: i.from }, before: interim, after: r.after, line: "Moved to the new core" }, MIGRATE_EVENT);
      }
      const d = (await deps.describe(db, i.item)) ?? { state: r.after, line: "" };
      const done: Done = { ...d, carried: cover ? `${cover.scope} review at ${cover.head}` : null, reviewAgain: reviewStarted(r) };
      if (o.dryRun) throw new DryRun(done);
      return done;
    };
    try {
      let got: Done | "already";
      try {
        got = await db.write(one, { locks: [itemDomain(i.item)] });
      } catch (e) {
        if (!(e instanceof DryRun)) throw e;
        got = e.result;
      }
      report.items += 1;
      if (got === "already") { report.already += 1; continue; }
      count(got.state);
      report.rows.push({ item: i.item, from: i.from, goal: i.row.goal, state: got.state, line: got.line, carried: got.carried, reviewAgain: got.reviewAgain });
      if (i.acceptedFromBase) report.acceptedFromBase.push(i.item);
      if (!got.line.trim()) report.noLine.push(i.item);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      // A real run stops here: an item with intent and no row would lose that intent once the reducer is on. Its transaction
      // rolled back, the old tables still hold the intent, and a run after the fix skips the items migrated before it.
      if (!o.dryRun) throw new Error(`core migrate stopped at ${itemId(i.item)} (${i.from}): ${error}; ${report.rows.length} items this run migrated before it keep their rows; run it again after the fix`);
      report.failed.push({ item: i.item, error });
    }
  }

  // 4. Every other open item: an idle row with no goal; an existing row is left as it is and counted apart.
  const intentKeys = new Set([...intents.map((i) => itemId(i.item)), ...migrated]);
  let after: ItemKey | null = null;
  for (;;) {
    const page = await openItemsPage(db, after, PAGE);
    if (page.length === 0) break;
    after = page[page.length - 1]!.item;
    const rest = page.filter((p) => !intentKeys.has(itemId(p.item)));
    const have = rest.length ? await loadItemRows(db, rest.map((p) => p.item)) : new Map<string, ItemRow>();
    const fresh = rest.filter((p) => !have.has(itemId(p.item)));
    if (!o.dryRun && fresh.length) await ensureItemRows(db, fresh, now);
    report.items += rest.length;
    report.existing += rest.length - fresh.length;
    if (fresh.length) count("idle", fresh.length);
    if (page.length < PAGE) break;
  }
  return report;
}
