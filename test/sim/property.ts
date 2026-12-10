// One random history of the property test (design 10.2), run through the real core on the simulator and checked as it goes.
// A trigger on item_state logs every row the reducer commits, so every reachable state is checked against the row
// invariants (I3, I5, I7 and the state set); the invariants across tables (I1, I2, I4, I5, I10) are checked on a second
// connection after every act and every core step, synchronously, so no write lands half-way through a check. When the
// history ends, each open item gets the generator's moves that should end its state (the exit probe): a state none of them
// ends is a state with no exit. Run as a script, it runs a shard of seeds and prints one JSON line per history.
import { DatabaseSync } from "node:sqlite";
import { AUTO_RULE, STATES, WAIT_KINDS, itemId, type ItemKey, type Wait, type WaitKind } from "../../src/item/contract.ts";
import { mainWaitViolation } from "../../src/item/sweep.ts";
import { testDatabase } from "../test-db.ts";
import { coreSimDeps } from "../core-sim.ts";
import type { TrainPassRunner } from "./merge-real.ts";
import { applyMove, ENDS, HISTORY_MAINTAINERS, HISTORY_REPO, MOVE_KINDS, randomHistory, type Move, type MoveKind } from "./generate.ts";
import { realSteps, runScenario } from "./run.ts";
import type { CoreSteps, SimWorld } from "./contract.ts";
import { sim, simWorld } from "./world.ts";
import { classFindings } from "./check.ts";
import { fileURLToPath } from "node:url";
import { isStopLayer, STOP_LAYERS } from "../../src/data/task/index.ts";
import { STOPS_CONTINUED_MAX } from "../../src/task/contract.ts";

const START = "2026-12-01T08:00:00.000Z";
const MIN = 60_000;
const HOUR = 60 * MIN;
/** How long the probe waits after an exit move before it reads the state again. */
const PROBE_MS = 2 * HOUR;

export type Finding = {
  seed: number;
  /**
   * I1–I7, I10, "ask-churn" (a withdrawn question asked again unchanged), "exit" (a state no generator move ends), "wait-exit" (a wait kind or ref no generator move can end), "reducer" (an
   * event not applied), "run", "fork-conflict" (a fork's author asked to resolve a conflict AutoCraft had not failed to resolve
   * twice), the failure classes G1, G4, G9-G12 (check.ts `classFindings`), and on the merge train "train-a" (the default branch
   * moved to a commit with no green run there and new failures against its own failing set) and "train-b" (an ejected culprit's head
   * became reachable from the default branch), both seen by the fake GitHub as the branch moved.
   */
  check: string;
  item?: string;
  detail: string;
  at: string;
  /** The history's moves up to the finding, last first. */
  lastMoves: string[];
  /** The item's last event lines at the end. */
  lastLines: string[];
};

export type HistoryResult = {
  seed: number;
  ms: number;
  moves: number;
  /** Each item's state when the history ended, before the exit probe: `state` or `waiting:<kind>`. */
  ended: string[];
  /** Distinct states and wait kinds the history passed through. */
  seen: string[];
  /** Exit-probe outcomes: `<state> -> <state>` per probed item. */
  probed: string[];
  findings: Finding[];
  /** Not failures: pushes or merges outside the simulator's I8 check, sweep corrections, wall-clock stamps. */
  notes: string[];
};

/** The ref forms of each wait kind (WaitRefs, src/item/contract.ts). */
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

type Row = {
  repo: string; number: number; kind: string; state: string; goal: string | null; wait_kind: string | null; wait_ref: string | null;
  wait_since: string | null; wait_until: string | null; wait_detail: string | null; parked_kind: string | null; parked_by: string | null;
  parked_at: string | null; merge_started_head: string | null; red_main: string | null; updated_at: string;
};
const ROW_COLS = ["repo", "number", "kind", "state", "goal", "wait_kind", "wait_ref", "wait_since", "wait_until", "wait_detail", "parked_kind", "parked_by", "parked_at", "merge_started_head", "red_main", "updated_at"] as const;

/** The checks on one committed row: the state set, I3 (the wait's kind and ref form), I5 (parked, idle's goal) and I7. */
export function rowViolations(r: Row): { invariant: string; detail: string }[] {
  const out: { invariant: string; detail: string }[] = [];
  const v = (invariant: string, detail: string) => out.push({ invariant, detail });
  if (!(STATES as readonly string[]).includes(r.state)) v("I1", `state ${r.state} is not one of the 7 states`);
  const kind = r.wait_kind as WaitKind | null;
  const waitOk = kind !== null && (WAIT_KINDS as readonly string[]).includes(kind) && r.wait_ref !== null && REF_FORMS[kind].test(r.wait_ref) && r.wait_since !== null;
  if ((r.state === "waiting") !== waitOk) v("I3", r.state === "waiting" ? `waiting on ${kind ?? "nothing"} ${r.wait_ref ?? ""}`.trim() : `${r.state} with wait ${kind}`);
  if (r.wait_detail !== null) {
    let detail: unknown = null;
    try { detail = JSON.parse(r.wait_detail); } catch { v("I3", `wait detail is not JSON: ${r.wait_detail}`); }
    const main = kind && detail ? mainWaitViolation({ kind, ref: r.wait_ref ?? "", since: r.wait_since ?? "", detail } as Wait, r.red_main !== null) : null;
    if (main) v("I3", main);
  }
  const parked = r.parked_kind !== null && r.parked_by !== null && r.parked_at !== null;
  if ((r.state === "parked") !== parked) v("I5", `${r.state} with parked ${r.parked_kind ?? "none"}`);
  if (r.state === "idle" && r.goal !== null) v("I5", `idle with goal ${r.goal}`);
  const limit = kind === "paused" && (r.wait_ref ?? "").startsWith("limit:");
  if (r.wait_until !== null && !(kind === "backoff" || limit)) v("I7", `wait ${kind} ${r.wait_ref} carries a time (${r.wait_until})`);
  if ((kind === "backoff" || limit) && r.wait_until === null) v("I7", `wait ${kind} ${r.wait_ref} has no time`);
  return out;
}

/**
 * The generator's moves that can end a wait in this world, by its ref: ENDS narrowed to what the generator can actually do
 * (it connects, signs in and comments as the history's maintainers only, flips only the history repo's switch, trips and
 * resumes only the history repo's breakers, and never opts a Task Runner in for a repo). Empty: no move of the generator ends it.
 */
export function exitMoves(kind: WaitKind, ref: string): MoveKind[] {
  const ours = (login: string) => (HISTORY_MAINTAINERS as readonly string[]).includes(login);
  const base = ENDS[kind].filter((m) => MOVE_KINDS.includes(m));
  switch (kind) {
    // The merge queue's close rule (quiet, hold, pace) and a car's CI end with time: no move but the clock's.
    case "ci": return ref.startsWith("queue:") || ref.startsWith("batch:") ? [...base, "wait"] : base;
    case "runner": return ref.startsWith("login:") && ours(ref.slice(6)) ? base : [];
    case "access": return ref.startsWith("login:") && ours(ref.slice(6)) ? base : [];
    case "paused":
      if (ref === `switch:${HISTORY_REPO}` || ref === "switch:*") return ref === "switch:*" ? [] : base.filter((m) => m !== "breaker");
      if (ref.startsWith("limit:")) return ["wait"];
      if (ref === `breaker:fixup:${HISTORY_REPO}` || ref === `breaker:merge:${HISTORY_REPO}`) return ["breaker"];
      return [];
    default: return base;
  }
}

function moveLabel(m: Move): string {
  switch (m.kind) {
    case "outcome": return `outcome #${m.item} ${m.task} ${typeof m.end === "string" ? `infra:${m.end}` : "minutes" in m.end ? `work:${m.end.minutes}m${m.end.stalls ? `+${m.end.stalls} stalls` : ""}` : m.end.outcome}`;
    case "command": return `command #${m.item} ${m.by}: ${m.text}`;
    case "ci": return `ci #${m.item} ${m.state}${m.transient ? " transient" : ""}`;
    case "wait": return `wait ${m.ms / MIN} min`;
    default: {
      const { kind, ...rest } = m;
      return `${kind} ${Object.values(rest).join(" ")}`.trim();
    }
  }
}

const TRIGGER_SQL = `
CREATE TABLE IF NOT EXISTS prop_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, ${ROW_COLS.map((c) => c).join(", ")});
CREATE TRIGGER IF NOT EXISTS prop_log_ins AFTER INSERT ON item_state BEGIN
  INSERT INTO prop_log (${ROW_COLS.join(", ")}) VALUES (${ROW_COLS.map((c) => `NEW.${c}`).join(", ")}); END;
CREATE TRIGGER IF NOT EXISTS prop_log_upd AFTER UPDATE ON item_state BEGIN
  INSERT INTO prop_log (${ROW_COLS.join(", ")}) VALUES (${ROW_COLS.map((c) => `NEW.${c}`).join(", ")}); END;
`;

/**
 * Runs history `seed` and returns what it found. `train`: merges go through the merge train, and its moves join the history's;
 * `trainPass` replaces the train's pass.
 */
export async function runHistory(seed: number, o: { train?: boolean; trainPass?: TrainPassRunner } = {}): Promise<HistoryResult> {
  const t0 = Date.now();
  const train = o.train === true;
  // Every other history makes fork branches ones that cannot take the default branch's workflow changes, and half of those
  // open the PR from a fork, conflicting with the default branch and approved for merge, so its conflict is resolved for a batch.
  const forkWorkflows = seed % 2 === 0;
  const h = randomHistory(seed, { ...(forkWorkflows && seed % 4 === 0 ? { fork: true, conflicting: true, approved: true } : {}), train });
  const findings: Finding[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  const probed: string[] = [];
  let ended: string[] = [];
  const applied: string[] = [];
  const found = new Set<string>();

  const t = await testDatabase("", "sqlite");
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
  let raw: DatabaseSync | null = null;
  try {
    const db = await t.open({ app: true });
    raw = new DatabaseSync(t.file!, { timeout: 5000 });
    raw.exec(TRIGGER_SQL);
    const rdb = raw;
    const world = simWorld(db, START);
    const real = await coreSimDeps(world, { realMerge: true, forkWorkflows, train, ...(o.trainPass ? { trainPass: o.trainPass } : {}) });
    const s = sim(world);
    const now = () => s.clock.now();
    const add = (f: Omit<Finding, "seed" | "at" | "lastMoves" | "lastLines">): void => {
      const key = `${f.check}|${f.item ?? ""}|${f.detail}`;
      if (found.has(key)) return;
      found.add(key);
      findings.push({ seed, at: now(), lastMoves: applied.slice(-8).reverse(), lastLines: [], ...f });
    };

    // The invariants across tables, on the second connection: what the app connection last committed. I1 compares the rows
    // with the simulated GitHub, which changes before the mirror writes and emits (an implementation PR the task step opens,
    // an item an act closes), so it is checked only when no other act or step is in flight; a row that stays missing or
    // wrong is still found at the next quiet check.
    // `tasking`: the processes of the task steps in flight; a step of a process a restart stopped never ends and is not counted.
    let busy = 0;
    const tasking: number[] = [];
    const crossCheck = (): void => {
      const quiet = busy + tasking.filter((p) => p === s.state.process).length <= 1;
      const rows = rdb.prepare(`SELECT ${ROW_COLS.join(", ")} FROM item_state`).all() as Row[];
      const byId = new Map(rows.map((r) => [`${r.repo}#${r.number}`, r]));
      const live = rdb.prepare("SELECT id, repo, number, pushes, requested_by FROM tasks WHERE state IN ('queued', 'running')").all() as { id: number; repo: string; number: number; pushes: number; requested_by: string | null }[];
      const claimed = new Set((rdb.prepare("SELECT task_id FROM task_runs WHERE ended_at IS NULL").all() as { task_id: number }[]).map((r) => r.task_id));
      // A proposal is an offer beside the workflow: I4 and I5 count only the questions that hold the item.
      const open = (rdb.prepare("SELECT repo, number, cause FROM questions WHERE state = 'open'").all() as { repo: string; number: number; cause: string }[])
        .filter((x) => !(JSON.parse(x.cause) as { proposal?: unknown }).proposal);
      const per = <T extends { repo: string; number: number }>(xs: T[], p: (x: T) => boolean = () => true) => {
        const m = new Map<string, number>();
        for (const x of xs) if (p(x)) m.set(`${x.repo}#${x.number}`, (m.get(`${x.repo}#${x.number}`) ?? 0) + 1);
        return m;
      };
      const liveBy = per(live), pushingBy = per(live, (x) => x.pushes === 1), claimedBy = per(live, (x) => claimed.has(x.id)), openBy = per(open);
      // A pushing task a person asked for runs beside the item's open question: the item works or waits with it (I4).
      const askedBy = per(live, (x) => x.pushes === 1 && x.requested_by !== null && x.requested_by !== AUTO_RULE);
      for (const it of s.state.items.values()) {
        const id = itemId(it.key);
        const r = byId.get(id);
        if (!r) {
          if (quiet && it.state === "open") add({ check: "I1", item: id, detail: "an open item of a tracked repo has no row" });
          continue;
        }
        seen.add(r.state === "waiting" ? `waiting:${r.wait_kind}` : r.state);
        const isOpen = r.state !== "merged" && r.state !== "closed";
        if (!isOpen) {
          if (quiet && it.state === "open") add({ check: "I1", item: id, detail: `row ${r.state} while GitHub has the item open` });
          continue;
        }
        const cl = claimedBy.get(id) ?? 0, qs = openBy.get(id) ?? 0;
        if ((r.state === "working") !== (cl > 0 || r.merge_started_head !== null)) add({ check: "I2", item: id, detail: r.state === "working" ? "working with no claimed run and no merge call" : `${r.state} with a claimed run or a merge call` });
        const beside = (r.state === "working" || r.state === "waiting") && qs === 1 && (askedBy.get(id) ?? 0) > 0;
        if ((r.state === "asking") !== (qs === 1) && !beside) add({ check: "I4", item: id, detail: `${r.state} with ${qs} open questions` });
        if (r.state === "idle" && ((liveBy.get(id) ?? 0) > 0 || qs > 0)) add({ check: "I5", item: id, detail: `idle with ${liveBy.get(id) ?? 0} live tasks and ${qs} open questions` });
        if ((pushingBy.get(id) ?? 0) > 1) add({ check: "I10", item: id, detail: `${pushingBy.get(id)} live pushing tasks` });
        if (quiet && it.state !== "open") add({ check: "I1", item: id, detail: `row ${r.state} while GitHub has the item ${it.state}` });
      }
    };

    // The task step runs beside the acts and the other steps. An act or step that is mid-await may be between an emitter's
    // commit and the reducer's (GitHub closed an item the mirror has not read yet, events.ts emit), so the task step's end is
    // checked only when none is; the act or step checks once it ends.
    const wrap = (k: keyof CoreSteps): CoreSteps[typeof k] => async (...a: Parameters<CoreSteps["item"]>) => {
      const process = s.state.process;
      if (k !== "task") busy++;
      else tasking.push(process);
      try {
        const r = await (realSteps[k] as CoreSteps["item"])(...a);
        if (k !== "task" || busy === 0) crossCheck();
        return r;
      } finally {
        if (k !== "task") busy--;
        else tasking.splice(tasking.indexOf(process), 1);
      }
    };
    const steps: CoreSteps = { item: wrap("item"), task: wrap("task"), merge: wrap("merge"), effects: wrap("effects"), status: wrap("status"), sweep: wrap("sweep") as CoreSteps["sweep"] };

    // Each act records its move and is checked after it; steps[0] opens the items.
    const items: ItemKey[] = [];
    const sc = h.scenario;
    const setup = sc.steps[0]!;
    sc.steps[0] = { atMs: 0, act: async (w) => { await setup.act(w); for (const it of sim(w).state.items.values()) items.push(it.key); applied.push("open"); crossCheck(); } };
    for (let i = 1; i < sc.steps.length; i++) {
      const st = sc.steps[i]!, m = h.moves[i - 1]!;
      sc.steps[i] = { atMs: st.atMs, act: async (w) => { applied.push(moveLabel(m)); await st.act(w); crossCheck(); } };
    }

    // The exit probe after the history settled: the moves that should end each open item's state, then the state again.
    const lastAt = sc.steps.at(-1)!.atMs;
    const probeAt = lastAt + sc.settleMs;
    type Snap = { id: string; key: ItemKey; state: string; wait: string | null; q: number | null };
    const snap = (): Snap[] => {
      const rows = rdb.prepare(`SELECT ${ROW_COLS.join(", ")} FROM item_state`).all() as Row[];
      const qs = new Map((rdb.prepare("SELECT repo, number, id FROM questions WHERE state = 'open'").all() as { repo: string; number: number; id: number }[]).map((q) => [`${q.repo}#${q.number}`, q.id]));
      return [...s.state.items.values()].flatMap((it) => {
        const id = itemId(it.key);
        const r = rows.find((x) => `${x.repo}#${x.number}` === id);
        return r ? [{ id, key: it.key, state: r.state, wait: r.wait_kind ? `${r.wait_kind} ${r.wait_ref}` : null, q: qs.get(id) ?? null }] : [];
      });
    };
    const same = (a: Snap, b: Snap | undefined) => !!b && a.state === b.state && a.wait === b.wait && a.q === b.q;
    const label = (x: Snap) => (x.wait ? `waiting ${x.wait}` : x.state);
    const index = (key: ItemKey) => Math.max(0, items.findIndex((k) => itemId(k) === itemId(key)));
    const exitsFor = async (w: SimWorld, x: Snap, withPush: boolean): Promise<string[]> => {
      const done: string[] = [];
      const go = async (m: Move) => { done.push(moveLabel(m)); applied.push(`probe ${moveLabel(m)}`); await applyMove(w, items, m); };
      const i = index(x.key);
      const pr = [...s.state.items.values()].find((it) => itemId(it.key) === x.id)?.kind === "pr";
      if (x.state === "asking") { await go({ kind: "command", item: i, by: HISTORY_MAINTAINERS[0], text: "yes" }); return done; }
      if (x.state === "parked") { await go({ kind: "command", item: i, by: HISTORY_MAINTAINERS[0], text: "resume" }); return done; }
      if (x.state !== "waiting" || !x.wait) return done;
      const [kind, ref] = x.wait.split(" ") as [WaitKind, string];
      const moves = exitMoves(kind, ref);
      for (const mk of moves) {
        if (mk === "push") { if (withPush && pr) await go({ kind: "push", item: i }); continue; }
        if (withPush) continue;
        // The generator moves CI, mergeability and drafts of pull requests only.
        if (!pr && (mk === "ci" || mk === "mergeable" || mk === "draft")) continue;
        if (mk === "ci") await go({ kind: "ci", item: i, state: "green", transient: false });
        else if (mk === "mergeable") await go({ kind: "mergeable", item: i, state: "mergeable" });
        else if (mk === "author-comment") await go({ kind: "author-comment", item: i });
        else if (mk === "draft") await go({ kind: "draft", item: i, draft: false });
        else if (mk === "runner") await go({ kind: "runner", login: ref.slice(6), online: true });
        else if (mk === "sign-in") await go({ kind: "sign-in", login: ref.slice(6) });
        else if (mk === "switch") await go({ kind: "switch", on: true });
        else if (mk === "breaker") await go({ kind: "breaker", stage: ref.split(":")[1] as "fixup" | "merge", on: false });
        else if (mk === "pod") { await go({ kind: "pod", pool: "workspace", ready: true }); await go({ kind: "pod", pool: "build", ready: true }); }
        else if (mk === "close" || mk === "merge-by-hand") {
          // An item wait ends when the other item moves: the probe closes the one it names.
          const other = ref.startsWith("item:") ? ref.slice(5) : ref;
          const j = items.findIndex((k) => itemId(k) === other);
          if (j >= 0 && mk === "close") await go({ kind: "close", item: j });
        }
        // `wait` and `command` need no act: the probe's own wait moves the clock; a person's command is not an exit of a wait.
      }
      return done;
    };
    let before: Snap[] = [];
    let probeSeq = 0;
    let mid: Snap[] = [];
    const tracked = (x: Snap) => x.state !== "idle" && x.state !== "merged" && x.state !== "closed";
    sc.steps.push({ atMs: probeAt, act: async (w) => {
      applied.push("probe");
      // Items opened during the history (an implementation PR) join the probe's index.
      for (const it of s.state.items.values()) if (!items.some((k) => itemId(k) === itemId(it.key))) items.push(it.key);
      before = snap();
      probeSeq = (rdb.prepare("SELECT coalesce(max(seq), 0) AS n FROM prop_log").get() as { n: number }).n;
      ended = before.map((x) => (x.wait ? `waiting:${x.wait.split(" ")[0]}` : x.state));
      for (const x of before.filter(tracked)) await exitsFor(w, x, false);
      crossCheck();
    } });
    sc.steps.push({ atMs: probeAt + PROBE_MS, act: async (w) => {
      mid = snap();
      for (const x of before.filter(tracked)) if (same(x, mid.find((y) => y.id === x.id)) && x.state === "waiting") await exitsFor(w, x, true);
      crossCheck();
    } });
    sc.steps.push({ atMs: probeAt + 2 * PROBE_MS, act: async () => {
      const after = snap();
      for (const x of before.filter(tracked)) {
        const m = mid.find((y) => y.id === x.id), a = after.find((y) => y.id === x.id);
        const end = same(x, m) ? a : m;
        probed.push(`${label(x)} -> ${end ? label(end) : "?"}`);
        if (same(x, m) && same(x, a)) {
          const [kind, ref] = (x.wait ?? "").split(" ") as [WaitKind, string];
          const moves = x.state === "waiting" ? exitMoves(kind, ref) : [];
          const [repo, n] = x.id.split("#");
          const writes = (rdb.prepare("SELECT count(*) AS n FROM prop_log WHERE seq > ? AND repo = ? AND number = ? AND state <> ?").get(probeSeq, repo!, Number(n), x.state) as { n: number }).n;
          add({ check: "exit", item: x.id, detail: `${label(x)}: still there ${(2 * PROBE_MS) / HOUR} h after the generator's exit moves (${x.state === "waiting" ? moves.join(", ") || "none" : x.state === "asking" ? "a maintainer's yes" : x.state === "parked" ? "resume" : "time"})${writes ? `; it left and came back ${writes} times (a loop)` : ""}` });
        }
      }
    } });
    sc.settleMs = 30 * MIN;

    let report: Awaited<ReturnType<typeof runScenario>> | null = null;
    try {
      for (const st of sc.steps) { const act = st.act; st.act = async (w) => { busy++; try { await act(w); } finally { busy--; } }; }
      report = await runScenario(world, sc, steps);
    } catch (e) {
      add({ check: "run", detail: e instanceof Error ? e.message : String(e) });
    }

    if (process.env.PROPERTY_DEBUG) {
      for (const r of rdb.prepare(`SELECT ${ROW_COLS.join(", ")} FROM prop_log ORDER BY seq`).all() as Row[]) process.stderr.write(`${r.updated_at.slice(11, 19)} ${r.repo}#${r.number} ${r.state} ${r.wait_kind ?? ""} ${r.wait_ref ?? ""} ${r.wait_until ?? ""} ${r.wait_detail ?? ""}\n`);
      for (const l of rdb.prepare("SELECT at, repo, number, kind, state_after, line FROM item_events ORDER BY id").all() as { at: string; repo: string; number: number; kind: string; state_after: string; line: string }[]) process.stderr.write(`E ${l.at.slice(11, 19)} ${l.repo}#${l.number} ${l.kind} -> ${l.state_after}: ${l.line}\n`);
      process.stderr.write(`moves:\n${h.moves.map((m, i) => `${i} ${moveLabel(m)}`).join("\n")}\n`);
    }
    // Every committed row of every item: the row invariants, and each wait a generator move can end.
    for (const r of rdb.prepare(`SELECT ${ROW_COLS.join(", ")} FROM prop_log ORDER BY seq`).all() as Row[]) {
      const id = `${r.repo}#${r.number}`;
      seen.add(r.state === "waiting" ? `waiting:${r.wait_kind}` : r.state);
      for (const v of rowViolations(r)) add({ check: v.invariant, item: id, detail: v.detail });
      if (r.state === "waiting" && r.wait_kind && (WAIT_KINDS as readonly string[]).includes(r.wait_kind) && exitMoves(r.wait_kind as WaitKind, r.wait_ref ?? "").length === 0) {
        add({ check: "wait-exit", item: id, detail: `waiting ${r.wait_kind} ${r.wait_ref}: no move of the generator ends it` });
      }
    }
    const early = rdb.prepare("SELECT count(*) AS n, min(updated_at) AS at FROM prop_log WHERE updated_at < ?").get(START) as { n: number; at: string | null };
    if (early.n) notes.push(`${early.n} row writes stamped before the simulated start (${early.at}): a wall clock in the core path`);
    for (const q of rdb.prepare("SELECT DISTINCT kind FROM questions").all() as { kind: string }[]) seen.add(`question:${q.kind}`);
    // I4's second half: no merge, and no push of AutoCraft's own work, while a question of the item is open. A push of a task a
    // person asked for (`askedBy`) runs beside it.
    const qs = rdb.prepare("SELECT repo, number, asked_at, answered_at, withdrawn_at FROM questions").all() as { repo: string; number: number; asked_at: string; answered_at: string | null; withdrawn_at: string | null }[];
    for (const w of s.state.writes) {
      if (!w.item || (w.kind !== "push" && w.kind !== "merge") || (w.kind === "push" && w.askedBy !== undefined)) continue;
      const id = itemId(w.item);
      const q = qs.find((x) => `${x.repo}#${x.number}` === id && x.asked_at < w.at && (x.answered_at ?? x.withdrawn_at ?? "9999") > w.at);
      if (q) add({ check: "I4", item: id, detail: `${w.kind} at ${w.at} while a question asked at ${q.asked_at} was open` });
    }
    // No ask/withdraw churn: a withdrawn question is not asked again unchanged (kind, words and cause, which names the head, task
    // and trigger it depends on).
    {
      const all = rdb.prepare("SELECT id, repo, number, kind, text, cause, state, asked_at FROM questions ORDER BY repo, number, id").all() as { id: number; repo: string; number: number; kind: string; text: string; cause: string; state: string; asked_at: string }[];
      for (let i = 1; i < all.length; i++) {
        const a = all[i - 1]!, b = all[i]!;
        if (a.repo !== b.repo || a.number !== b.number || a.state !== "withdrawn") continue;
        if (a.kind === b.kind && a.text === b.text && a.cause === b.cause) add({ check: "ask-churn", item: `${b.repo}#${b.number}`, detail: `question ${a.id} (${a.kind}) was withdrawn and asked again unchanged at ${b.asked_at}` });
      }
    }
    for (const e of errors) if (e.startsWith("core:")) add({ check: "reducer", detail: e.slice(0, 400) });
    for (const [what, n] of real?.unknown ?? []) notes.push(`the merge mechanics called ${what} ${n} times, which the simulator does not answer`);
    // A fork's conflict is resolved on AutoCraft's side and merges through a batch: its author is asked only once two resolutions
    // failed at a head. A resolved one that merged is noted as seen.
    for (const it of s.state.items.values()) {
      if (!it.fork) continue;
      const { repo, number } = it.key;
      const asked = (rdb.prepare("SELECT count(*) AS n FROM comments WHERE repo = ? AND number = ? AND body LIKE '%comes from a fork%'").get(repo, number) as { n: number }).n;
      const failed = (rdb.prepare("SELECT coalesce(max(t), 0) AS n FROM (SELECT sum(tries) AS t FROM tasks WHERE repo = ? AND number = ? AND kind = 'conflict' GROUP BY head_at_start)").get(repo, number) as { n: number }).n;
      if (asked && failed < 2) add({ check: "fork-conflict", item: itemId(it.key), detail: `its author was asked to resolve a conflict after ${failed} failed resolutions at a head` });
      const resolved = (rdb.prepare("SELECT count(*) AS n FROM resolutions WHERE repo = ? AND number = ?").get(repo, number) as { n: number }).n;
      if (resolved) seen.add(it.state === "merged" ? "fork-conflict-merged" : "fork-conflict-resolved");
    }
    // A run after a progress stop goes on in the stopped run's workspace while that workspace lives (design 3.5), and goes on
    // so at most once per task: the next stop at the head counts as a failed try, which starts at the kind's seed.
    {
      const runs = rdb.prepare("SELECT r.id, r.task_id, r.workspace_id, r.end_kind, r.layer, r.outcome, t.repo, t.number FROM task_runs r JOIN tasks t ON t.id = r.task_id ORDER BY r.task_id, r.id").all() as { id: number; task_id: number; workspace_id: string | null; end_kind: string | null; layer: string | null; outcome: string | null; repo: string; number: number }[];
      const went = new Map<number, number>();
      for (let i = 0; i < runs.length; i++) {
        const prev = runs[i]!, run = runs[i + 1];
        if (prev.end_kind !== "infra" || !isStopLayer(prev.layer)) continue;
        seen.add("progress-stop");
        const id = `${prev.repo}#${prev.number}`;
        const before = went.get(prev.task_id) ?? 0;
        if (prev.layer === STOP_LAYERS.wentOn) went.set(prev.task_id, before + 1);
        if ((went.get(prev.task_id) ?? 0) > STOPS_CONTINUED_MAX) add({ check: "stop-continue", item: id, detail: `task ${prev.task_id} went on from a progress stop ${went.get(prev.task_id)} times` });
        if (!run || run.task_id !== prev.task_id || prev.workspace_id === null || run.workspace_id === null) continue;
        if (run.workspace_id === prev.workspace_id) {
          if (run.end_kind === "outcome") seen.add("stop-continued-ended");
        } else if (!s.pods.released(prev.workspace_id) && before < STOPS_CONTINUED_MAX) {
          add({ check: "stop-continue", item: id, detail: `run ${run.id} after the progress stop of run ${prev.id} started in a new workspace while ${prev.workspace_id} still held the tree` });
        }
      }
    }
    // The failure classes staging found (G1, G4, G9-G12).
    for (const c of await classFindings(s.state)) add({ check: c.check, item: itemId(c.item), detail: c.detail });
    // The merge train's invariants (a) and (b), checked by the fake GitHub as the default branch moved.
    for (const f of s.state.trainFindings) add({ check: `train-${f.check}`, detail: `${f.repo} at ${f.at.slice(11, 16)}: ${f.detail}` });
    if (report) {
      // I8 is outside this test's criteria (I1–I7): the simulator's reading of it is kept as a note for the report.
      for (const w of report.outsideI8) notes.push(`I8: ${w.kind} on ${w.item ? itemId(w.item) : "-"} at ${w.at}${w.head ? ` (${w.head.slice(0, 7)})` : ""}: ${w.why}`);
      if (report.sweepCorrections) notes.push(`sweep corrected ${report.sweepCorrections} states`);
      for (const v of report.violations) if (v.invariant === "I10") add({ check: "I10", item: itemId(v.item), detail: v.detail });
    }
    // The item's last lines, for each finding.
    for (const f of findings) {
      if (!f.item) continue;
      const [repo, n] = f.item.split("#");
      f.lastLines = (rdb.prepare("SELECT at, kind, state_after, line FROM item_events WHERE repo = ? AND number = ? ORDER BY id DESC LIMIT 6").all(repo!, Number(n)) as { at: string; kind: string; state_after: string; line: string }[])
        .map((l) => `${l.at.slice(11, 16)} ${l.kind} -> ${l.state_after}: ${l.line}`);
    }
  } finally {
    console.error = origError;
    raw?.close();
    await t.close();
  }
  return { seed, ms: Date.now() - t0, moves: h.moves.length, ended, seen: [...seen].sort(), probed, findings, notes };
}

// As a script: `node test/sim/property.ts <seed> [<seed> ...]`, one JSON line per history on stdout; PROPERTY_TRAIN=1 runs them
// on the merge train.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const a of process.argv.slice(2)) {
    const seed = Number(a);
    let line: HistoryResult;
    try {
      line = await runHistory(seed, { train: process.env.PROPERTY_TRAIN === "1" });
    } catch (e) {
      line = { seed, ms: 0, moves: 0, ended: [], seen: [], probed: [], notes: [], findings: [{ seed, check: "run", detail: e instanceof Error ? `${e.message}\n${e.stack ?? ""}`.slice(0, 1500) : String(e), at: "", lastMoves: [], lastLines: [] }] };
    }
    process.stdout.write(`PROPERTY ${JSON.stringify(line)}\n`);
  }
  process.exit(0);
}

