// What the simulator reports at the end of a scenario (design 10.2): where each item ended, and invariants I1–I5 and I10
// (design 2.5) checked on the tables. It reads the rows itself, not through the core's loaders, so a loader fault cannot hide
// a state fault; I8 is checked by the fake GitHub when a push or merge is made.
import { AUTO_RULE, itemId, STATES, WAIT_KINDS, type ItemId, type ItemKey, type State, type Wait, type WaitKind } from "../../src/item/contract.ts";
import type { Violation } from "../../src/item/sweep.ts";
import type { SimReport } from "./contract.ts";
import type { SimState, TrainFinding, Write } from "./world.ts";

/** The ref form of each wait kind (WaitRefs, src/item/contract.ts). */
const REF_FORMS: Record<WaitKind, RegExp> = {
  ci: /^(head:\S+|batch:\d+|queue:\S+)$/,
  runner: /^(login|repo):\S+$/,
  pod: /^(workspace|build):\S+$/,
  github: /^(item:\S+#\d+|rate-limit|budget:\S+)$/,
  author: /^login:\S+$/,
  item: /^(\S+#\d+|batch:\d+)$/,
  access: /^login:\S+$/,
  paused: /^(switch:\S+|breaker:\S+|surge|limit:\S+)$/,
  backoff: /^task:\d+$/,
  infra: /^(workspace|pod|cluster|runner|call|github|network|database|lint)$/,
};

/** What a row's wait columns say, as a Wait. The columns are the reducer's own write of one. */
function waitOf(r: { wait_kind: string | null; wait_ref: string | null; wait_since: string | null; wait_until: string | null; wait_detail: string | null }): Wait | null {
  if (!r.wait_kind || !r.wait_ref || !r.wait_since) return null;
  const w = { kind: r.wait_kind, ref: r.wait_ref, since: r.wait_since, detail: r.wait_detail ? JSON.parse(r.wait_detail) as unknown : {}, ...(r.wait_until ? { until: r.wait_until } : {}) };
  return w as Wait;
}

export type SimReportFull = SimReport & {
  /** Pushes and merges outside invariant I8, with why. */
  outsideI8: (Write & { why: string })[];
  writes: Write[];
  events: number;
  /** Items that had a command and still have no row: the command never reached the core. */
  unapplied: ItemKey[];
  /** For each item AutoCraft merged: milliseconds from its first command to the merge. */
  mergeMs: { item: ItemKey; ms: number }[];
  /** The merge train's invariants (a) and (b) broken, as the fake GitHub saw it (world.ts TrainFinding). */
  train: TrainFinding[];
};

export async function report(state: SimState, o: { maxStepMs: number }): Promise<SimReportFull> {
  const { q } = state;
  const keys = [...state.items.values()].map((it) => it.key);
  const repos = [...new Set(keys.map((k) => k.repo))];
  const rows = repos.length ? await q.all(q.k.selectFrom("main.item_state").selectAll().where("repo", "in", repos)) : [];
  const byId = new Map(rows.map((r) => [itemId({ repo: r.repo, number: r.number }) as ItemId, r]));
  const live = repos.length ? await q.all(q.k.selectFrom("main.tasks").select(["repo", "number", "pushes", "state", "id", "requested_by"]).where("repo", "in", repos).where("state", "in", ["queued", "running"])) : [];
  const runs = live.length ? await q.all(q.k.selectFrom("main.task_runs").select(["task_id"]).where("ended_at", "is", null).where("task_id", "in", live.map((t) => t.id))) : [];
  const running = new Set(runs.map((r) => r.task_id));
  // A proposal is an offer beside the workflow: I4 and I5 count only the questions that hold the item.
  const open = (repos.length ? await q.all(q.k.selectFrom("main.questions").select(["repo", "number", "cause"]).where("repo", "in", repos).where("state", "=", "open")) : [])
    .filter((x) => !(JSON.parse(String(x.cause)) as { proposal?: unknown }).proposal);
  const lines = repos.length ? await q.all(q.k.selectFrom("main.item_events").select(["repo", "number", "line", "id", "kind", "state_before", "state_after"]).where("repo", "in", repos).orderBy("id")) : [];
  const count = <T extends { repo: string; number: number }>(xs: T[], pred: (x: T) => boolean = () => true) => {
    const m = new Map<ItemId, number>();
    for (const x of xs) if (pred(x)) { const id = itemId(x); m.set(id, (m.get(id) ?? 0) + 1); }
    return m;
  };
  const liveBy = count(live);
  const pushingBy = count(live, (t) => t.pushes === 1);
  // A pushing task a person asked for runs beside the item's open question: the item works or waits with it (I4).
  const askedBy = count(live, (t) => t.pushes === 1 && t.requested_by !== null && t.requested_by !== AUTO_RULE);
  const claimedBy = count(live, (t) => running.has(t.id));
  const openBy = count(open);
  const lastLine = new Map<ItemId, string>();
  for (const l of lines) lastLine.set(itemId(l), l.line);

  const items: SimReport["items"] = [];
  const violations: Violation[] = [];
  const stuck: ItemKey[] = [];
  const unapplied: ItemKey[] = [];
  for (const it of state.items.values()) {
    // A batch PR is the merge mechanics' own, not an item anyone started.
    if (it.batchOf !== null) continue;
    const id = itemId(it.key);
    const r = byId.get(id);
    const v = (invariant: Violation["invariant"], detail: string) => violations.push({ item: it.key, invariant, detail });
    if (!r) {
      if (it.state === "open") v("I1", "an open item of a tracked repo has no row");
      if (state.commanded.has(id)) unapplied.push(it.key);
      const st: State = it.state === "open" ? "idle" : it.state;
      items.push({ item: it.key, state: st, wait: null, line: "" });
      if (it.state === "open" && state.commanded.has(id)) stuck.push(it.key);
      continue;
    }
    const st = (STATES as readonly string[]).includes(r.state) ? (r.state as State) : "idle";
    const wait = waitOf(r);
    items.push({ item: it.key, state: st, wait, line: lastLine.get(id) ?? "" });
    const claimed = claimedBy.get(id) ?? 0;
    const questions = openBy.get(id) ?? 0;
    const isOpen = st !== "merged" && st !== "closed";
    if (isOpen) {
      if ((st === "working") !== (claimed > 0 || r.merge_started_head !== null)) v("I2", st === "working" ? "working with no claimed run and no merge call" : `${st} with a claimed run or a merge call`);
      const waitOk = wait !== null && (WAIT_KINDS as readonly string[]).includes(wait.kind) && REF_FORMS[wait.kind].test(wait.ref);
      if ((st === "waiting") !== waitOk) v("I3", st === "waiting" ? `waiting on ${r.wait_kind ?? "nothing"} ${r.wait_ref ?? ""}`.trim() : `${st} with a wait`);
      const beside = (st === "working" || st === "waiting") && questions === 1 && (askedBy.get(id) ?? 0) > 0;
      if ((st === "asking") !== (questions === 1) && !beside) v("I4", `${st} with ${questions} open questions`);
      if ((st === "parked") !== (r.parked_kind !== null && r.parked_by !== null && r.parked_at !== null)) v("I5", `${st} with parked ${r.parked_kind ?? "none"}`);
      if (st === "idle" && (r.goal !== null || (liveBy.get(id) ?? 0) > 0 || questions > 0)) v("I5", "idle with a goal, a live task or an open question");
    }
    if ((pushingBy.get(id) ?? 0) > 1) v("I10", `${pushingBy.get(id)} live pushing tasks`);
    // An item nobody started is idle by design, not stuck.
    const owned = r.goal !== null || state.commanded.has(id);
    const settled = !isOpen || st === "parked" || (st === "waiting" && wait !== null) || (st === "asking" && questions === 1) || (st === "working" && (claimed > 0 || r.merge_started_head !== null));
    if (owned && !settled) stuck.push(it.key);
  }
  const sweepCorrections = lines.filter((l) => l.kind === "sweep" && l.state_before !== l.state_after).length;
  const writes = state.writes.map((w) => ({ ...w }));
  const mergeMs = writes.flatMap((w) => {
    const from = w.kind === "merge" && w.item ? state.commanded.get(itemId(w.item)) : undefined;
    return w.item && from !== undefined ? [{ item: w.item, ms: Date.parse(w.at) - from }] : [];
  });
  return {
    items, merged: writes.filter((w) => w.kind === "merge").length, stuck, violations, sweepCorrections, maxStepMs: o.maxStepMs,
    outsideI8: state.outsideI8.map((w) => ({ ...w })), writes, events: state.emitted, unapplied, mergeMs, train: state.trainFindings.map((f) => ({ ...f })),
  };
}

/** A failure class staging found (run 2, G1-G12), seen in a simulated run. */
export type ClassFinding = { check: "G1" | "G4" | "G9" | "G10" | "G11" | "G12"; item: ItemKey; at: string; detail: string };

/** Longest a Task Runner may take no call while one waits for it and it has free slots (G10). A refresh takes under a minute. */
export const RUNNER_IDLE_BOUND_MS = 10 * 60_000;

/**
 * The checks of the failure classes staging found, over what the simulator recorded (`classEvents`) and the core's tables:
 * - G1: a CI read that changed only `mergeable` re-plans the item by its own event; a sweep line first means it did not.
 * - G4: a red-main PR's first task is its CI fix, not a review.
 * - G9: no merge AutoCraft made turns the default branch red.
 * - G10: a Task Runner with free slots takes a waiting call within RUNNER_IDLE_BOUND_MS.
 * - G11: a PR that failed alone in a batch joins no batch again before a new head or a CI fix; a PR the train ejected joins no car
 *   again at the head it was ejected at.
 * - G12: a CI fix for a failure that shows only merged with the default branch is seeded where that failure reproduces.
 */
export async function classFindings(state: SimState): Promise<ClassFinding[]> {
  const { q } = state;
  const out: ClassFinding[] = [];
  const repos = [...new Set([...state.items.values()].map((it) => it.key.repo))];
  if (!repos.length) return out;
  const lines = await q.all(q.k.selectFrom("main.item_events").select(["id", "repo", "number", "at", "kind", "data", "line"]).where("repo", "in", repos).orderBy("id"));
  const tasks = await q.all(q.k.selectFrom("main.tasks").select(["id", "repo", "number", "kind", "scope", "created_at"]).where("repo", "in", repos).orderBy("id"));
  const byItem = <T extends { repo: string; number: number }>(xs: T[]): Map<ItemId, T[]> => {
    const m = new Map<ItemId, T[]>();
    for (const x of xs) { const id = itemId(x); m.set(id, [...(m.get(id) ?? []), x]); }
    return m;
  };
  const linesOf = byItem(lines), tasksOf = byItem(tasks);

  for (const e of state.classEvents) {
    if (e.kind === "mergeable") {
      const next = (linesOf.get(itemId(e.item)) ?? []).find((l) => Number(l.id) > e.lastLine);
      if (next?.kind === "sweep") out.push({ check: "G1", item: e.item, at: e.at, detail: `GitHub's CI read turned it conflicting at ${e.at.slice(11, 16)} with no other change; only the sweep re-planned it at ${next.at.slice(11, 16)} (${next.line})` });
    } else if (e.kind === "landing") {
      out.push({ check: "G9", item: e.item, at: e.at, detail: `AutoCraft's merge turned the default branch red: ${e.why}` });
    } else if (e.kind === "idle") {
      if (e.ms > RUNNER_IDLE_BOUND_MS) out.push({ check: "G10", item: e.item, at: e.at, detail: `${e.login}'s Task Runner took no call for ${Math.round(e.ms / 60_000)} min while the item's task was running on it: ${e.why}` });
    } else if (e.kind === "seed") {
      if (!e.reproduces) out.push({ check: "G12", item: e.item, at: e.at, detail: `a ci-fix try was seeded at ${e.seed}, where its failure (only merged with the default branch) does not reproduce` });
    }
  }
  for (const it of state.items.values()) {
    if (!it.redMain) continue;
    const first = tasksOf.get(itemId(it.key))?.[0];
    if (first && first.kind !== "ci-fix") out.push({ check: "G4", item: it.key, at: first.created_at, detail: `the red-main PR's first task is ${first.kind}${first.scope ? ` ${first.scope}` : ""}, not ci-fix` });
  }
  // G11: after a failed-alone line, a joined-batch line with no new head and no ci-fix task created in between; after an ejected
  // line, a joined-car line at the ejected head, unless the train found that ejection wrong (it went back to the queue).
  const wrong = new Set((await q.all(q.k.selectFrom("main.merge_ejections").select(["repo", "number", "head"]).where("repo", "in", repos).where("outcome", "=", "wrong")))
    .map((e) => `${e.repo}#${e.number}@${e.head}`));
  for (const [id, ls] of linesOf) {
    let failedAt: string | null = null;
    let ejected: { head: string; at: string } | null = null;
    for (const l of ls) {
      const ev = l.kind === "merge-event" && l.data ? (JSON.parse(l.data) as { event?: { kind?: string; batch?: number; car?: number; head?: string } }).event : undefined;
      if (ev?.kind === "ejected" && ev.head && !wrong.has(`${id}@${ev.head}`)) ejected = { head: ev.head, at: l.at };
      else if (ev?.kind === "joined-car" && ejected && ev.head === ejected.head) {
        out.push({ check: "G11", item: state.items.get(id)!.key, at: l.at, detail: `ejected at ${ejected.at.slice(11, 19)}, then joined car ${ev.car} at ${l.at.slice(11, 19)} at the same head ${ejected.head.slice(0, 7)}` });
        ejected = null;
      }
      if (ev?.kind === "failed-alone") failedAt = l.at;
      else if (l.kind === "head-moved") { failedAt = null; ejected = null; }
      else if (ev?.kind === "joined-batch" && failedAt !== null) {
        const since = failedAt;
        const fixed = (tasksOf.get(id) ?? []).some((t) => t.kind === "ci-fix" && t.created_at >= since && t.created_at <= l.at);
        if (!fixed) out.push({ check: "G11", item: state.items.get(id)!.key, at: l.at, detail: `failed alone in a batch at ${since.slice(11, 19)}, then joined batch ${ev.batch} at ${l.at.slice(11, 19)} with no new head and no ci-fix` });
        failedAt = null;
      }
    }
  }
  return out;
}
