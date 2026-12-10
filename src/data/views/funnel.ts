// reads: mirror.items, item_state, tasks, control.tracked_repos, main.settings
// The Progress page's item numbers: open items by label per repo, what is done, open items per day and the closes of the last day.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { trackedRepo, hiddenRepos } from "../control/fragments.ts";
import { labelOf } from "../../item/view.ts";
import type { ItemRow, ViewLabel } from "../../item/contract.ts";
import type { HiddenRepos } from "./types.ts";

const DAY = 86_400_000;

/** The repo in `col` is a tracked repo. */
export const trackedExpr = (_db: Db, eb: kx.AnyEb, col: kx.Ex = "repo") => trackedRepo(eb, col);

/** Open items of a tracked repo by the label the item page shows; `open` is every open mirror item, so an item the core holds no row for counts as not started. */
export type FunnelRow = {
  repo: string; open: number; notStarted: number; working: number; waitingForAuthor: number; waiting: number; needsAnswer: number; onHold: number; backlog: number;
};
export type DoneRow = { repo: string; merged_pipeline: number; closed_pipeline: number; closed_others: number; total: number };

/** When tracking began; now when it was never set. */
export async function trackingStart(db: Db): Promise<string> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.settings").select("value").where("key", "=", "tracking_started_at"));
  return r?.value ?? new Date().toISOString();
}

/** Changes whenever an item row of the core changes; the Progress page's cache key. */
export async function itemStateVersion(db: Db): Promise<string> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("item_state").select((eb) => [eb.fn.max("updated_at").as("at"), eb.fn.countAll<number>().as("n")]));
  return `${r?.at ?? ""}/${Number(r?.n ?? 0)}`;
}

/** Open items per tracked repo: the mirror's open count, split by the label of each item's row in item_state. */
export async function funnelByRepo(db: Db, repo?: string): Promise<FunnelRow[]> {
  const q = queryDb(db);
  const [open, states] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("main.items as i").select(["i.repo"]).select((eb) => eb.fn.countAll<number>().as("n"))
      .where("i.state", "=", "OPEN").where((eb) => trackedRepo(eb, "i.repo")).$if(!!repo, (b) => b.where("i.repo", "=", repo!)).groupBy("i.repo")),
    q.all(q.k.selectFrom("item_state as s").innerJoin("main.items as i", (j) => j.onRef("i.repo", "=", "s.repo").onRef("i.number", "=", "s.number"))
      .select(["s.repo", "s.state", "s.goal", "s.wait_kind", "s.parked_kind"]).select((eb) => eb.fn.countAll<number>().as("n"))
      .where("i.state", "=", "OPEN").where((eb) => trackedRepo(eb, "i.repo")).$if(!!repo, (b) => b.where("i.repo", "=", repo!))
      .groupBy(["s.repo", "s.state", "s.goal", "s.wait_kind", "s.parked_kind"])),
  ]));
  const out = new Map<string, FunnelRow>(open.map((r) => [r.repo, { repo: r.repo, open: Number(r.n), notStarted: 0, working: 0, waitingForAuthor: 0, waiting: 0, needsAnswer: 0, onHold: 0, backlog: 0 }]));
  const field: Partial<Record<ViewLabel, keyof FunnelRow>> = { "Not started": "notStarted", Working: "working", "Waiting for author": "waitingForAuthor", Waiting: "waiting", "Needs answer": "needsAnswer", "On hold": "onHold", Backlog: "backlog" };
  const counted = new Map<string, number>();
  for (const r of states) {
    const row = out.get(r.repo);
    const f = field[labelOf({ state: r.state, goal: r.goal, wait: r.wait_kind ? { kind: r.wait_kind } : null, parked: r.parked_kind ? { kind: r.parked_kind } : null } as unknown as ItemRow)];
    if (!row || !f) continue;
    (row[f] as number) += Number(r.n);
    counted.set(r.repo, (counted.get(r.repo) ?? 0) + Number(r.n));
  }
  for (const row of out.values()) row.notStarted += Math.max(0, row.open - (counted.get(row.repo) ?? 0));
  return [...out.values()];
}

/** A closed or merged item AutoCraft carried: a person started it or approved it, so its row has a start or an approval. */
const carried = (eb: kx.AnyEb) => eb.or([eb("s.started_at", "is not", null), eb("s.approved_at", "is not", null)]);

/** Done since `start`. Merged PRs carry closed_at too, so one range covers both. */
export async function doneByRepo(db: Db, start: string, repo?: string): Promise<DoneRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom(kx.indexedBy(db, "main.items", "items_closed", "i"))
    .leftJoin("item_state as s", (j) => j.onRef("s.repo", "=", "i.repo").onRef("s.number", "=", "i.number"))
    .select(["i.repo", "i.state", "s.started_at", "s.approved_at"])
    .where("i.closed_at", ">=", start).where("i.state", "<>", "OPEN").where((eb) => trackedRepo(eb, "i.repo"))
    .$if(!!repo, (b) => b.where("i.repo", "=", repo!)));
  const out = new Map<string, DoneRow>();
  for (const r of rows) {
    const d = out.get(r.repo) ?? { repo: r.repo, merged_pipeline: 0, closed_pipeline: 0, closed_others: 0, total: 0 };
    out.set(r.repo, d);
    d.total++;
    if (!r.started_at && !r.approved_at) d.closed_others++;
    else if (r.state === "MERGED") d.merged_pipeline++;
    else d.closed_pipeline++;
  }
  return [...out.values()];
}

/** Items created and closed per repo and day since `start`, as the deltas the open-count trend is rebuilt from. */
async function dayDeltas(db: Db, start: string, repo?: string): Promise<{ created: { repo: string; d: string; n: number }[]; closed: { repo: string; d: string; n: number }[] }> {
  const q = queryDb(db);
  const day = (eb: kx.Eb, col: string) => eb.fn<string>("substr", [col, eb.lit(1), eb.lit(10)]);
  const [created, closed] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom(kx.indexedBy(db, "main.items", "items_created", "i"))
      .select((eb) => ["repo", day(eb, "created_at").as("d"), eb.fn.countAll<number>().as("n")])
      .where("created_at", ">=", start).where((eb) => trackedRepo(eb, "repo")).$if(!!repo, (b) => b.where("repo", "=", repo!))
      .groupBy((eb) => ["repo", day(eb, "created_at")]).orderBy("repo").orderBy("d")),
    q.all(q.k.selectFrom(kx.indexedBy(db, "main.items", "items_closed", "i"))
      .select((eb) => ["repo", day(eb, "closed_at").as("d"), eb.fn.countAll<number>().as("n")])
      .where("closed_at", ">=", start).where("state", "<>", "OPEN").where((eb) => trackedRepo(eb, "repo")).$if(!!repo, (b) => b.where("repo", "=", repo!))
      .groupBy((eb) => ["repo", day(eb, "closed_at")]).orderBy("repo").orderBy("d")),
  ]));
  const num = (r: { repo: string; d: unknown; n: unknown }) => ({ repo: r.repo, d: String(r.d), n: Number(r.n) });
  return { created: created.map(num), closed: closed.map(num) };
}

/** Open items per repo per day since tracking began, rebuilt backwards from the current open count and the created and closed dates. */
export async function trend(db: Db, start: string, openNow: Map<string, number>, repo?: string): Promise<{ days: string[]; series: Map<string, number[]> }> {
  const today = new Date().toISOString().slice(0, 10);
  const days: string[] = [];
  for (let t = Date.parse(start.slice(0, 10)); ; t += DAY) {
    const d = new Date(t).toISOString().slice(0, 10);
    days.push(d);
    if (d >= today || days.length > 365) break;
  }
  const { created, closed } = await dayDeltas(db, start, repo);
  const delta = new Map<string, Map<string, number>>();
  const add = (r: string, d: string, n: number) => {
    if (!delta.has(r)) delta.set(r, new Map());
    const m = delta.get(r)!;
    m.set(d, (m.get(d) ?? 0) + n);
  };
  for (const x of created) add(x.repo, x.d, x.n);
  for (const x of closed) add(x.repo, x.d, -x.n);
  const series = new Map<string, number[]>();
  for (const name of new Set([...openNow.keys(), ...delta.keys()])) {
    const m = delta.get(name) ?? new Map<string, number>();
    const out = new Array<number>(days.length);
    let v = openNow.get(name) ?? 0;
    for (let k = days.length - 1; k >= 0; k--) {
      out[k] = v;
      v -= m.get(days[k]) ?? 0;
    }
    series.set(name, out);
  }
  return { days, series };
}

/** Items closed since `hourSince` with whether AutoCraft carried them, for the hourly counts. */
export async function closedSince(db: Db, hourSince: string, hidden: HiddenRepos): Promise<{ closedAt: string; ours: boolean }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.items as i")
    .leftJoin("item_state as s", (j) => j.onRef("s.repo", "=", "i.repo").onRef("s.number", "=", "i.number"))
    .select((eb) => ["i.closed_at", carried(eb).as("ours")])
    .where("i.closed_at", ">=", hourSince).where("i.state", "<>", "OPEN")
    .where((eb) => trackedRepo(eb, "i.repo")).where(hiddenRepos(db, "i.repo", hidden))
    .$narrowType<{ closed_at: string }>());
  return rows.map((r) => ({ closedAt: r.closed_at, ours: !!r.ours }));
}

export type TaskStatRow = { kind: string; done: number; pushed: number; replied: number; nothing: number; needsDecision: number; failed: number; cancelled: number; infraFailures: number };

/** Tasks created since `since` in `repos`, per kind and how they ended; `cost` is the cost of the runs of those tasks. */
/** `cost`: the reported costs of the runs since `since`; `costUnreported`: their turns that reported none. */
export async function taskStats(db: Db, repos: readonly string[], since: string): Promise<{ kinds: TaskStatRow[]; queued: number; running: number; cost: number; costUnreported: number }> {
  if (!repos.length) return { kinds: [], queued: 0, running: 0, cost: 0, costUnreported: 0 };
  const q = queryDb(db);
  const [rows, live, cost] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("tasks").select(["kind", "state", "outcome"]).select((eb) => [eb.fn.countAll<number>().as("n"), eb.fn.sum<number>("infra_failures").as("infra")])
      .where(kx.inList(db, "repo", [...repos])).where("created_at", ">=", since).groupBy(["kind", "state", "outcome"])),
    q.all(q.k.selectFrom("tasks").select("state").select((eb) => eb.fn.countAll<number>().as("n")).where(kx.inList(db, "repo", [...repos])).where("state", "in", ["queued", "running"]).groupBy("state")),
    q.get(q.k.selectFrom("task_runs as r").innerJoin("tasks as t", "t.id", "r.task_id").select((eb) => [eb.fn.sum<number>("r.cost").as("cost"), eb.fn.sum<number>("r.cost_unreported").as("unreported")])
      .where(kx.inList(db, "t.repo", [...repos])).where("r.claimed_at", ">=", since)),
  ]));
  const by = new Map<string, TaskStatRow>();
  for (const r of rows) {
    const k = by.get(r.kind) ?? { kind: r.kind, done: 0, pushed: 0, replied: 0, nothing: 0, needsDecision: 0, failed: 0, cancelled: 0, infraFailures: 0 };
    by.set(r.kind, k);
    const n = Number(r.n);
    k.infraFailures += Number(r.infra ?? 0);
    if (r.state === "cancelled") k.cancelled += n;
    else if (r.state === "done") {
      k.done += n;
      if (r.outcome === "pushed") k.pushed += n;
      else if (r.outcome === "replied") k.replied += n;
      else if (r.outcome === "nothing-to-do") k.nothing += n;
      else if (r.outcome === "needs-decision") k.needsDecision += n;
      else if (r.outcome === "failed") k.failed += n;
    }
  }
  const count = (s: string) => Number(live.find((l) => l.state === s)?.n ?? 0);
  return { kinds: [...by.values()].sort((a, b) => a.kind.localeCompare(b.kind)), queued: count("queued"), running: count("running"), cost: Number(cost?.cost ?? 0), costUnreported: Number(cost?.unreported ?? 0) };
}

/** The Stats headline's facts for `repos` since `from`: merges per UTC day split by whether AutoCraft carried them, items created and closed, open now, and the PRs reviewed and issues implemented by tasks that ended since `from`. */
export type HeadlineFacts = { merged: { day: string; ours: boolean; n: number }[]; created: number; closed: number; open: number; reviewed: number; implemented: number };

export async function headlineFacts(db: Db, repos: readonly string[], from: string): Promise<HeadlineFacts> {
  if (!repos.length) return { merged: [], created: 0, closed: 0, open: 0, reviewed: 0, implemented: 0 };
  const q = queryDb(db);
  const day = (eb: kx.Eb, col: string) => eb.fn<string>("substr", [col, eb.lit(1), eb.lit(10)]);
  const inRepos = (col: string) => kx.inList(db, col, [...repos]);
  const count = (b: any) => q.get(b.select((eb: kx.Eb) => eb.fn.countAll<number>().as("n"))).then((r: any) => Number(r?.n ?? 0));
  // Items with a task of `kind` that ended since `from` with one of `outcomes`, each item once however many tasks it had.
  const tasked = (kind: string, outcomes: string[], itemKind: string) => count(q.k.selectFrom((eb) => eb.selectFrom("tasks as t")
    .innerJoin("main.items as i", (j) => j.onRef("i.repo", "=", "t.repo").onRef("i.number", "=", "t.number"))
    .select(["t.repo", "t.number"]).distinct()
    .where("t.kind", "=", kind).where("t.state", "=", "done").where("t.outcome", "in", outcomes).where("t.ended_at", ">=", from)
    .where("i.kind", "=", itemKind).where(inRepos("t.repo")).as("m")));
  const [merged, created, closed, open, reviewed, implemented] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom(kx.indexedBy(db, "main.items", "items_closed", "i"))
      .leftJoin("item_state as s", (j) => j.onRef("s.repo", "=", "i.repo").onRef("s.number", "=", "i.number"))
      .select((eb) => [day(eb, "i.closed_at").as("day"), carried(eb).as("ours"), eb.fn.countAll<number>().as("n")])
      .where("i.closed_at", ">=", from).where("i.state", "=", "MERGED").where(inRepos("i.repo"))
      .groupBy((eb) => [day(eb, "i.closed_at"), carried(eb)])),
    count(q.k.selectFrom(kx.indexedBy(db, "main.items", "items_created", "i")).where("i.created_at", ">=", from).where(inRepos("i.repo"))),
    count(q.k.selectFrom(kx.indexedBy(db, "main.items", "items_closed", "i")).where("i.closed_at", ">=", from).where("i.state", "<>", "OPEN").where(inRepos("i.repo"))),
    count(q.k.selectFrom("main.items as i").where("i.state", "=", "OPEN").where(inRepos("i.repo"))),
    tasked("review", ["pushed", "replied", "nothing-to-do", "needs-decision"], "pr"),
    tasked("implement", ["pushed"], "issue"),
  ]));
  return { merged: merged.map((r) => ({ day: String(r.day), ours: !!r.ours, n: Number(r.n) })), created, closed, open, reviewed, implemented };
}
