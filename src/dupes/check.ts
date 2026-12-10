// The pair check: Jev for every pair, accepted at 0.9 either way; Haiku for the
// pairs Jev is not sure about, and for every pair while Jev is unavailable.
import { loadLiveConfig } from "../data/control/index.ts";
import { poolRoom, repoBatches } from "../agents/call.ts";
import { inRound } from "../agents/runs.ts";
import { jevAvailable } from "../agents/jev.ts";
import { askClaude, pool } from "../classify/run.ts";
import { jevRequestHash, runModelStep } from "../agents/step.ts";
import { DUPES_HAIKU, DUPES_JEV } from "../agents/steps.ts";
import { CLAUDE_PROMPTS } from "../prompts/index.ts";
import { canonInfoAll, compareCanonical } from "./canonical.ts";
import { groupPairs, pairRef, settlePair, type DupeAsk, type DupePair, type PairVerdict } from "./pair.ts";
import { loadUnsure, saveUnsure } from "../data/inference/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import { ensurePrompts } from "../data/prompts/index.ts";
import { savePairVerdicts, type PairKey, type PairVerdictPut } from "../data/triage/index.ts";
import type { Db } from "../db/index.ts";
import { hasConnectionLost, isConflict, isConnectionLost, isLockTimeout, isStatementTimeout } from "../db/errors.ts";
import { isFenced } from "../db/fence.ts";
import { withoutBotBlocks } from "../itemtools/server/bot-text.ts";

/** The two items of a pair, as its call names them. */
const pairRefs = (p: DupePair): { repo: string; number: number }[] => [{ repo: p.repo, number: p.a.number }, { repo: p.repo, number: p.b.number }];

const HAIKU = CLAUDE_PROMPTS["dupes.haiku"];
/** Jev requests whose answers are stored in one write while the requests run. */
const SAVE_EVERY = 50;

export type { PairKey };

/** The model inputs of the pairs, in the order given: the items of all pairs are read in one load. */
export async function pairInputs(db: Db, keys: readonly PairKey[]): Promise<DupePair[]> {
  const items = await loadItems(db, keys.flatMap((k) => [{ repo: k.repo, number: k.a }, { repo: k.repo, number: k.b }]), "text");
  const item = (repo: string, n: number) => {
    const r = items.get(`${repo}#${n}`);
    if (!r) throw new Error(`${repo}#${n} is not in the database`);
    return { number: r.number, kind: r.kind as "pr" | "issue", state: r.state, title: r.title ?? "", body: withoutBotBlocks(r.body) };
  };
  return keys.map((k) => ({ ref: pairRef(k.repo, k.a, k.b), repo: k.repo, a: item(k.repo, k.a), b: item(k.repo, k.b) }));
}

export type CheckDeps = {
  /** Jev's yes-probability, by pair ref, that each candidate of the item is the same bug or request; a candidate without a valid answer is left out. `stop`: no further attempt starts once it is true. */
  jev(ask: DupeAsk, stop?: Stop): Promise<Record<string, number>>;
  /** Haiku's reply text for a batch of pairs; null when there was none. */
  haiku(pairs: DupePair[]): Promise<string | null>;
  /** False while Jev is unavailable: Haiku then decides the pairs alone. Absent means available. */
  jevUsable?(): Promise<boolean>;
  now(): Date;
};

type Stop = () => Promise<boolean>;

export function defaultCheckDeps(db: Db): CheckDeps {
  return {
    async jev(ask, stop) {
      const r = await runModelStep(db, DUPES_JEV, ask, { ...(stop && { cancelled: stop }) });
      return r.ok ? Object.assign({}, ...r.values) : {};
    },
    async haiku(pairs) {
      return (await askClaude("dupes.haiku", HAIKU.models[0]!, pairs, db))?.text ?? null;
    },
    jevUsable: async () => await jevAvailable(db),
    now: () => new Date(),
  };
}

export type CheckOptions = {
  /**
   * The running count of pairs sent to a model. Pairs of a Haiku batch the pool skipped (no Task Runner took it) are taken off
   * again, so a job whose only work was skipped counts as idle.
   */
  onHandled?: (n: number) => void;
  /** Once true, no new call starts: pairs not asked keep no verdict, the answers that came are stored, and the unsure ones are kept. */
  stop?: Stop;
};
export type CheckCounts = { checked: number; jev: number; haiku: number; haikuAlone: number; verdicts: Record<string, number>; unanswered: number };

type Verdicted = { key: PairKey; jev: number | null; haiku: PairVerdict | null; verdict: PairVerdict };

/**
 * Whether a failed store failed for the whole write rather than for one of its rows: a lock, statement or answer that timed out,
 * a conflict, a lost connection or a fenced writer. Writing each entry again on its own would fail each the same way, after
 * the same wait.
 */
const failsWhole = (e: unknown): boolean =>
  isLockTimeout(e) || isConflict(e) || hasConnectionLost(e) || isConnectionLost(e) || isStatementTimeout(e) || isFenced(e);

/**
 * Stores the verdicts and the kept-answer changes in one write; the canonical item of each duplicate comes from one load of its
 * items, read before the write.
 */
async function store(db: Db, rows: Verdicted[], at: string, unsure: { keep: { ref: string; hash: string; answer: string; at: string }[]; drop: string[] }): Promise<void> {
  if (!rows.length && !unsure.keep.length && !unsure.drop.length) return;
  const dups = rows.filter((r) => r.verdict === "duplicate");
  const info = dups.length ? await canonInfoAll(db, dups.flatMap((r) => [{ repo: r.key.repo, number: r.key.a }, { repo: r.key.repo, number: r.key.b }])) : new Map();
  const canonical = (r: Verdicted): number => {
    const both = [r.key.a, r.key.b].map((n) => {
      const i = info.get(`${r.key.repo}#${n}`);
      if (!i) throw new Error(`${r.key.repo}#${n} is not in the database`);
      return i;
    }).sort(compareCanonical);
    return both[0]!.number;
  };
  const puts = rows.map((r): PairVerdictPut => ({
    repo: r.key.repo, a: r.key.a, b: r.key.b, a_hash: r.key.a_hash, b_hash: r.key.b_hash, jev_p: r.jev, haiku: r.haiku, verdict: r.verdict,
    canonical: r.verdict === "duplicate" ? canonical(r) : null, checked_at: at,
  }));
  await db.write(async () => {
    await savePairVerdicts(db, puts);
    await saveUnsure(db, { promptId: DUPES_JEV.id, ...unsure });
  });
}

/** Jev's kept answers (jev_unsure) to the pairs' current requests, by pair ref, and the hash of the request each pair is in. */
async function keptAnswers(db: Db, pairs: readonly DupePair[], asks: readonly DupeAsk[]): Promise<{ answers: Map<string, number>; hashOf: Map<string, string> }> {
  await ensurePrompts(db);
  const hashOf = new Map<string, string>();
  for (const ask of asks) {
    const h = jevRequestHash(DUPES_JEV, ask, undefined);
    for (const c of ask.candidates) hashOf.set(c.ref, h);
  }
  const rows = await loadUnsure(db, DUPES_JEV.id, pairs.map((p) => p.ref));
  const answers = new Map<string, number>();
  for (const p of pairs) {
    const r = rows.get(p.ref);
    if (!r || r.hash !== hashOf.get(p.ref)) continue;
    const v: unknown = JSON.parse(r.answer);
    if (typeof v === "number") answers.set(p.ref, v);
  }
  return { answers, hashOf };
}

/**
 * Checks the pairs and stores each answered one. Jev's unsure answers are kept (jev_unsure) until Haiku has settled their pair, so a
 * pair whose Haiku batch did not run or gave no answer goes straight to Haiku in a later job.
 */
export async function checkPairs(db: Db, keys: PairKey[], deps: CheckDeps, o: CheckOptions = {}): Promise<CheckCounts> {
  const c: CheckCounts = { checked: 0, jev: 0, haiku: 0, haikuAlone: 0, verdicts: {}, unanswered: 0 };
  const stop: Stop = o.stop ?? (async () => false);
  const inputs = await pairInputs(db, keys);
  const pairs = new Map(keys.map((k, i) => [pairRef(k.repo, k.a, k.b), { k, pair: inputs[i]! }]));
  const asks = groupPairs(inputs);
  const kept = await keptAnswers(db, inputs, asks);
  const jevP = new Map<string, number | null>(kept.answers);
  /** Pairs Jev could not be asked because it is unavailable. */
  const alone = new Set<string>();
  const sent = new Set<string>();
  const at = deps.now().toISOString();
  const keep = new Set(kept.answers.keys());
  /** Saves not written yet, each with the settling of the promise its caller awaits. */
  const queued: { rows: Verdicted[]; unsettled: string[]; resolve: () => void; reject: (e: unknown) => void }[] = [];
  /** The loop writing `queued`, while one runs. */
  let writing: Promise<void> | null = null;
  /**
   * Writes everything queued in one store at a time, so the job's units, running at once, never wait for the writer lock on
   * more than one write: each waits on the job's one pool connection, and a queue of writes there outlasts any wait.
   */
  const writeQueued = async (): Promise<void> => {
    /**
     * Writes `group` in one store and resolves its callers; false when the store failed and the group is left for the caller to
     * retry. A failed store rejects every caller at once when the group is a lone entry or the error fails the whole write
     * (failsWhole).
     */
    const writeGroup = async (group: typeof queued): Promise<boolean> => {
      const rows = group.flatMap((b) => b.rows);
      const settled = new Set(rows.map((r) => pairRef(r.key.repo, r.key.a, r.key.b)));
      const unsettled = [...new Set(group.flatMap((b) => b.unsettled))].filter((ref) => !settled.has(ref));
      const drop = [...settled].filter((ref) => keep.has(ref));
      try {
        await store(db, rows, at, { drop, keep: unsettled.map((ref) => ({ ref, hash: kept.hashOf.get(ref)!, answer: JSON.stringify(jevP.get(ref)), at })) });
      } catch (e) {
        if (group.length > 1 && !failsWhole(e)) return false;
        for (const b of group) b.reject(e);
        return true;
      }
      for (const ref of drop) keep.delete(ref);
      for (const ref of unsettled) keep.add(ref);
      for (const r of rows) {
        c.checked++;
        c.verdicts[r.verdict] = (c.verdicts[r.verdict] ?? 0) + 1;
      }
      for (const b of group) b.resolve();
      return true;
    };
    // While the Jev requests run, a write waits until SAVE_EVERY saves are queued.
    while (queued.length && (!gathering || queued.length >= SAVE_EVERY)) {
      const batch = queued.splice(0);
      // A batch that failed for one of its rows is written again one entry at a time, so one bad row rejects only its own caller.
      // A batch that failed whole (a timeout, a conflict, a lost connection) was rejected whole: each entry would fail the same way.
      if (!await writeGroup(batch)) for (const b of batch.length > 1 ? batch : []) await writeGroup([b]);
    }
    writing = null;
  };
  /**
   * Stores settled pairs, drops their kept Jev answers, and keeps the answers of `unsettled` (Jev unsure, Haiku still to ask):
   * with the other saves queued by then, once the write before has ended. Resolves once they are committed.
   */
  const save = (rows: Verdicted[], unsettled: string[] = []): Promise<void> => {
    if (!rows.length && !unsettled.length) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      queued.push({ rows, unsettled, resolve, reject });
      if (!gathering || queued.length >= SAVE_EVERY) writing ??= writeQueued();
    });
  };
  /** While the Jev requests run, their saves are written SAVE_EVERY at a time and once they end, not one write per request. */
  let gathering = false;
  const row = (ref: string, haiku: PairVerdict | null, verdict: PairVerdict): Verdicted => ({ key: pairs.get(ref)!.k, jev: jevP.get(ref) ?? null, haiku, verdict });
  const jevVerdict = (ref: string): PairVerdict | null => alone.has(ref) ? null : settlePair(jevP.get(ref) ?? null, null);
  /** Stores the pairs among `refs` Jev's answer settles and keeps Jev's unsure answers of the others. */
  const settle = async (refs: string[]): Promise<void> => {
    const first: Verdicted[] = [], unsettled: string[] = [];
    for (const ref of refs) {
      if (!jevP.has(ref)) continue;
      const v = jevVerdict(ref);
      if (v) first.push(row(ref, null, v));
      else if (!keep.has(ref) && jevP.get(ref) !== null) unsettled.push(ref);
    }
    await save(first, unsettled);
  };
  // One request per item; the candidates whose answer is kept are not asked again. The requests' answers are stored SAVE_EVERY
  // requests at a time and when the requests end, so a job interrupted later (a restart while it waits for a Task Runner) does
  // not ask Jev for them again. Their runs are one round (src/agents/runs.ts inRound), written together the same way.
  const saving: Promise<{ e: unknown } | null>[] = [];
  gathering = true;
  try {
    await inRound(db, async () => await pool(asks.map((full) => async () => {
      const ask = { ...full, candidates: full.candidates.filter((c) => !kept.answers.has(c.ref)) };
      if (!ask.candidates.length) return;
      if (await stop()) return;
      const usable = await deps.jevUsable?.() ?? true;
      const got = usable ? await deps.jev(ask, stop) : {};
      const stopped = await stop();
      for (const { ref } of ask.candidates) {
        const p = got[ref] ?? null;
        // A stopped candidate without an answer is asked again by a later job, not handed to Haiku.
        if (p === null && stopped) continue;
        jevP.set(ref, p);
        if (p === null && !(await deps.jevUsable?.() ?? true)) alone.add(ref);
        else c.jev++;
        o.onHandled?.(sent.add(ref).size);
      }
      // Awaited once the requests end; a failed write is held as a value meanwhile, so it is no unhandled rejection, and thrown then.
      saving.push(settle(ask.candidates.map((x) => x.ref)).then(() => null, (e: unknown) => ({ e })));
    }), (await loadLiveConfig(db)).jevParallel));
  } finally {
    gathering = false;
    if (queued.length) writing ??= writeQueued();
    await writing;
  }
  for (const failed of await Promise.all(saving)) if (failed) throw failed.e;
  await settle([...kept.answers.keys()]);
  // In pair order, so a resumed job makes the same Haiku batches and adopts their calls.
  const second = [...pairs.keys()].filter((ref) => jevP.has(ref) && !jevVerdict(ref));
  const batches = await repoBatches(db, second, HAIKU.limits.perCall, (r) => pairs.get(r)!.pair.repo, (r) => pairRefs(pairs.get(r)!.pair));
  await pool(batches.map((batch) => async () => {
    // One entry per batch pair; a pair without a valid answer stays in `rest` and is asked again.
    const input = batch.map((r) => pairs.get(r)!.pair);
    if (await stop()) return void (c.unanswered += input.length);
    for (const ref of batch) sent.add(ref);
    o.onHandled?.(sent.size);
    const r = await runModelStep(db, DUPES_HAIKU, input, { cancelled: stop, ask: async (ps) => {
      const text = await deps.haiku(ps);
      return text === null ? null : { text, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: null } };
    } });
    const out: Verdicted[] = [];
    if (r.ok) for (const answers of r.values) {
      c.haiku += answers.length;
      for (const a of answers) {
        if (alone.has(a.ref)) c.haikuAlone++;
        out.push(row(a.ref, a.verdict, settlePair(jevP.get(a.ref) ?? null, a.verdict, alone.has(a.ref)) ?? "unsure"));
      }
    }
    await save(out);
    const todo = r.ok ? (r.rest ?? []) : input;
    c.unanswered += todo.length;
  }), poolRoom(db, (i) => [...new Set(batches[i]!.map((r) => pairs.get(r)!.pair.repo))], (i) => batches[i]!.flatMap((r) => pairRefs(pairs.get(r)!.pair)), { promptId: HAIKU.id }), { first: true, skipped: (i) => {
    c.unanswered += batches[i]!.length;
    for (const ref of batches[i]!) sent.delete(ref);
    o.onHandled?.(sent.size);
  } });
  return c;
}
