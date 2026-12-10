// The outbox worker (design 3.6): sends due effects through src/github/write.ts, idempotently, retried by the infra rule. T1.7.
import type { Db } from "../db/index.ts";
import { claimEffectIn, claimEffects, clearEffectError, dueEffects, insertEffects, ORDERED_KINDS, recordEffectFailed, releaseEffects, settleEffect } from "../data/effects/index.ts";
import { retryRows } from "../db/rows.ts";
import { noteUnits } from "../db/path-meter.ts";
import { loadItemRow, loadItemRows, lockItemRow, writeItemRow } from "../data/item/index.ts";
import { carryEndedKey, itemId, type ItemKey } from "../item/contract.ts";
import { loadRepoGuards, setting, SETTINGS } from "../data/control/index.ts";
import { guardReads, type GuardReads } from "../github/guard.ts";
import { loadStatusCommentIds } from "../data/github/index.ts";
import { flushHeld, releaseHeld, withEffectSend, writeBudget, writeHeld, type BudgetTarget, type EffectClaim, type HeldWrites, type WriteBudget } from "../github/write.ts";
import { FollowUpCapError, followUpCapHold, onPostMergeFinding } from "./followups.ts";
import { EFFECT_BACKOFF_MS, type Effect, type EffectKind, type EffectOutcome, type EffectRow } from "./contract.ts";
import { pacedBy, pacedResultOf } from "./paced.ts";
import { emit } from "../item/events.ts";
import { markChecksRerun } from "../data/mirror/index.ts";
import { itemDomain } from "../db/domains.ts";

/**
 * What one outbox run shares with the writers it calls for one read of due rows (a round): those rows, and `memo`, which runs a
 * load once for them under its key (a load that fails is run again by the next writer that asks). A shared load is for what the
 * round's rows need alike and may be as old as the round (a page of due rows): what a write sent over a row that changed meanwhile
 * would get wrong for good, a writer reads itself. `reads`: what the item core's grant
 * reads (src/github/guard.ts guardCoreEffect), once for the round: the core switch, the rows' item rows and their repos' gates.
 * `budget`: the round's GitHub write budget (src/github/write.ts writeBudget). `now`: the run's clock, used by `open-issue` to
 * check the daily follow-up cap after comparing open issues of the same file.
 */
export type OutboxBatch = { rows: readonly EffectRow[]; memo<T>(key: string, load: () => Promise<T>): Promise<T>; reads?: GuardReads; budget?: WriteBudget; now?: string };

export type EffectSender = (db: Db, row: EffectRow, batch?: OutboxBatch) => Promise<EffectOutcome>;

/**
 * The batch of one read of due rows. With `db`, its guard reads and write budget: `core`, the core switch as the run read it
 * just before (else it is read once for the round).
 */
export function outboxBatch(rows: readonly EffectRow[], db?: Db, o: { core?: boolean; now?: string } = {}): OutboxBatch {
  const loads = new Map<string, Promise<unknown>>();
  const memo = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    const known = loads.get(key);
    if (known) return known as Promise<T>;
    const p = load();
    loads.set(key, p);
    // Not awaited on purpose: the caller awaits `p` and sees its error; this only forgets the failed load.
    void p.catch(() => { if (loads.get(key) === p) loads.delete(key); });
    return p;
  };
  const clock = o.now !== undefined ? { now: o.now } : {};
  if (!db) return { rows, memo, ...clock };
  const items = [...new Map(rows.map((r) => [itemId(r.effect.item), r.effect.item])).values()];
  const repos = [...new Set(rows.map((r) => r.effect.item.repo))];
  // A read of something the round's rows do not name (none of the core's writers asks one) is made on its own.
  const one = guardReads(db);
  const reads: GuardReads = {
    core: () => (o.core !== undefined ? Promise.resolve(o.core) : memo("guard:core", () => one.core())),
    itemRow: async (ref) => (items.some((i) => i.repo === ref.repo && i.number === ref.number)
      ? (await memo("guard:items", () => loadItemRows(db, items))).get(itemId(ref)) ?? null
      : await one.itemRow(ref)),
    repoGate: async (repo) => (repos.includes(repo)
      ? (await memo("guard:repos", () => loadRepoGuards(db, repos))).get(repo) ?? { on: false, pipelineOn: false, mainFix: false }
      : await one.repoGate(repo)),
  };
  return { rows, memo, reads, budget: writeBudget(db, () => budgetTargets(db, rows)), ...clock };
}

/** Kinds whose writes may create content on GitHub, the writes the budget paces: the round books a slot for each that makes one. */
const POSTS: readonly EffectKind[] = ["comment", "reply", "ask-author", "close", "open-issue", "status-comment", "open-red-main-pr", "carry-pr"];

/**
 * The paced writes the round's rows are expected to make, each with the audit target its owner is paced under. A row that makes
 * none takes no slot: a close without a comment (the close itself is no content action), a reply that is not a GitHub comment,
 * and a status comment that edits the one it posted before. A row refused by its guard cannot be known beforehand.
 */
async function budgetTargets(db: Db, rows: readonly EffectRow[]): Promise<BudgetTarget[]> {
  const posts = rows.filter((r) => POSTS.includes(r.effect.kind));
  const statuses = posts.filter((r) => r.effect.kind === "status-comment");
  const posted = statuses.length ? await loadStatusCommentIds(db, statuses.map((r) => itemId(r.effect.item))) : new Map<string, string>();
  const out: BudgetTarget[] = [];
  const labelled = new Set<string>();
  for (const r of posts) {
    const e = r.effect;
    if (e.kind === "close" && !e.comment) continue;
    if (e.kind === "reply" && e.via !== "github") continue;
    if (e.kind === "status-comment") {
      if (posted.has(itemId(e.item))) continue;
      out.push({ target: itemId(e.item), bulk: true });
      continue;
    }
    // The issue is paced under the item's owner (createIssue's target); the follow-up label, made first in a repo that has none
    // yet, under the filing repo's. One label slot per repo.
    if (e.kind === "open-issue") {
      const repo = e.repo ?? e.item.repo;
      if (!labelled.has(repo)) {
        labelled.add(repo);
        out.push({ target: repo });
      }
    }
    out.push({ target: itemId(e.item) });
  }
  return out;
}

/** Adds effects to the outbox (inside the reducer's transaction); an effect whose key is there already is not added again. */
export async function enqueue(db: Db, effects: Effect[], at: string): Promise<number[]> {
  return insertEffects(db, effects, at);
}

/** How long a claimed effect is left to its worker before another run may send it again. */
export const EFFECT_LEASE_MS = 10 * 60_000;

/** Effects of different items one run sends at the same time; an item's own effects go one after another, in order. */
export const EFFECTS_AT_ONCE = 4;

/**
 * How long one run takes new effects: well inside the effects job's 15 minutes (the CI reads and merge passes run in the merge
 * job). A run that reaches it gives back the claims it did not send, and the next run goes on from there.
 */
export const OUTBOX_BUDGET_MS = 6 * 60_000;

/**
 * Kinds whose writer reads only, before its first GitHub write, so their claim can go with that write's audit row (EffectClaim):
 * the claim and the row are one round trip. Another run that claimed the row first makes that write refuse, before GitHub is
 * written. A send that begins no write takes its claim before it settles.
 */
const CLAIMED_WITH_WRITE: readonly EffectKind[] = ["merge-check", "status-comment"];

/** Kinds that no longer make sense once the item is waiting on a person or parked. */
const RUN_KINDS: readonly EffectKind[] = ["approve-runs", "rerun-failed", "restart-ci", "build-check"];

type Tally = { /** The ids of the rows sent, kept while a run goes on for the `effects` round (src/db/path-meter.ts); not in the result. */ ids?: number[]; /** The items of the round's rows GitHub's limit began or stopped holding back (recheckHeld); not in the result. */ held?: Map<string, ItemKey>; sent: number; failed: number; retried: number; paced: number; left: number; /** Follow-ups the daily cap held for the next day. */ capped?: number };

/**
 * Sends the due effects, each claimed first (a lease on next_at) so overlapping runs send a row once. Up to `atOnce` items'
 * effects go out at the same time, each item's one after another in id order; an item whose older effect another run holds
 * waits for it (dueEffects). A write GitHub's budget or rate limit held back stays pending until the limit frees and counts no
 * try. A thrown error is retried on the series; only the writer's explicit `retry: false` is final. A failure past the last
 * retry is an `effect-failed` history line; it never changes the item's state. After `budgetMs` it takes no new effect and
 * gives back the claims it did not send. `timeUp`, asked before each row after the run's first: once true, the run likewise
 * starts no other row. The due rows it read and did not reach for either reason stay pending for the next run (`left`). `kinds`
 * narrows the run to some kinds of effect (dueEffects). Does nothing while core_v2 is off.
 */
export async function runOutbox(db: Db, now: string, o?: { limit?: number; send?: EffectSender; atOnce?: number; budgetMs?: number; timeUp?: () => Promise<boolean>; kinds?: { only?: readonly EffectKind[]; not?: readonly EffectKind[] } }): Promise<Tally> {
  const out: Tally = { sent: 0, failed: 0, retried: 0, paced: 0, left: 0 };
  if (!SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name))) return out;
  const send = o?.send ?? sendEffect;
  const started = Date.now();
  // The run's `now` moved on by the time it has run: claims and leases taken late in a long run last their full time.
  const clock = (): string => new Date(Date.parse(now) + Date.now() - started).toISOString();
  let begun = false;
  let late = false;
  const over = (): boolean => late || Date.now() - started >= (o?.budgetMs ?? OUTBOX_BUDGET_MS);
  // Asked as each row is about to start; the run's first starts without asking `timeUp`.
  const stop = async (): Promise<boolean> => {
    if (over() || !o?.timeUp) return over();
    if (!begun) {
      begun = true;
      return false;
    }
    if (await o.timeUp()) late = true;
    return over();
  };
  // Rows this run has had: one it tried and left pending, or gave back, waits for the next run.
  const had = new Set<number>();
  // The core switch the run read just now holds for its first round; each later round reads it once.
  let core: boolean | undefined = true;
  // How long each row taken had waited since it came due, by id.
  const waited = new Map<number, number>();
  try {
    while (!over()) {
      // A row this run had waits for the next run, and so do its item's newer rows: they must not go out before it.
      const waiting = new Set<string>();
      const due = (await dueEffects(db, clock(), o?.limit ?? 50, o?.kinds)).filter((r) => {
        if (had.has(r.id)) waiting.add(itemId(r.effect.item));
        return !waiting.has(itemId(r.effect.item));
      });
      if (!due.length) break;
      const t = Date.parse(clock());
      for (const r of due) waited.set(r.id, t - Date.parse(r.nextAt));
      const batch = outboxBatch(due, db, { core, now });
      core = undefined;
      const items = new Map<string, EffectRow[]>();
      for (const r of due) {
        had.add(r.id);
        const k = itemId(r.effect.item);
        (items.get(k) ?? items.set(k, []).get(k)!).push(r);
      }
      const queue = [...items.values()];
      let next = 0;
      // A failure stops the other workers taking new items; the run ends once those they have are done, with the first failure.
      let failure: { e: unknown } | undefined;
      try {
        await Promise.all(Array.from({ length: Math.min(o?.atOnce ?? EFFECTS_AT_ONCE, queue.length) }, async () => {
          while (!failure && next < queue.length && !over()) {
            try {
              await sendItem(db, queue[next++]!, now, clock(), send, stop, out, batch, send === sendEffect);
            } catch (e) {
              failure ??= { e };
            }
          }
        }));
      } finally {
        // The round's writes count through their own audit rows now.
        await batch.budget?.release().catch((e) => console.error(`core: the outbox round's write budget was not released: ${e instanceof Error ? e.message : String(e)}`));
        await recheckHeld(db, out, now);
      }
      if (failure) throw failure.e;
      // Items no worker took before the time was over: never claimed.
      out.left += queue.slice(next).reduce((n, rows) => n + rows.length, 0);
    }
  } finally {
    // For the round this run is part of (the `effects` path, src/db/path-meter.ts): the effects sent, aged from when each came due.
    const ids = out.ids ?? [];
    delete out.ids;
    delete out.held;
    noteUnits(ids.length, { ages: ids.flatMap((id) => (waited.has(id) ? [waited.get(id)!] : [])) });
  }
  return out;
}

/**
 * Claims one item's due effects in one statement and sends them in order. A row claimed after one it could not claim (another
 * run holds that one) is given back, and so is the rest once the run's time is over (`stop`), or an ordered kind (ORDERED_KINDS)
 * after an older one of its kind that stayed pending.
 */
async function sendItem(db: Db, rows: readonly EffectRow[], now: string, at: string, send: EffectSender, stop: () => Promise<boolean>, out: Tally, batch: OutboxBatch, writers: boolean): Promise<void> {
  const leaseUntil = new Date(Date.parse(at) + EFFECT_LEASE_MS).toISOString();
  // The writers' rows (CLAIMED_WITH_WRITE) are claimed one by one, each with its send's first write: none is claimed before it is
  // sent, so none is given back. Only sendEffect's writers are known to read only before their writes; any other sender's rows
  // are claimed here.
  if (writers && rows.every((r) => CLAIMED_WITH_WRITE.includes(r.effect.kind))) return await sendEach(db, rows, now, at, leaseUntil, send, stop, out, batch);
  const claimed = await claimEffects(db, rows.map((r) => r.id), at, leaseUntil);
  const gap = rows.findIndex((r) => !claimed.has(r.id));
  const mine = gap < 0 ? rows : rows.slice(0, gap);
  const giveBack = rows.slice(mine.length).filter((r) => claimed.has(r.id));
  const pendingKinds = new Set<EffectKind>();
  let i = 0;
  try {
    for (; i < mine.length; i++) {
      const row = mine[i]!;
      if (pendingKinds.has(row.effect.kind)) { giveBack.push(row); continue; }
      if (await stop()) { giveBack.push(row); out.left++; continue; }
      if (RUN_KINDS.includes(row.effect.kind)) {
        const it = batch.reads ? await batch.reads.itemRow(row.effect.item) : await loadItemRow(db, row.effect.item);
        if (it && (it.state === "parked" || it.state === "asking")) {
          if (await settleDone(db, row, now, { skipped: `item is ${it.state}` })) { out.sent++; (out.ids ??= []).push(row.id); }
          continue;
        }
      }
      if (!(await sendOne(db, row, now, send, batch, out)) && ORDERED_KINDS.includes(row.effect.kind)) pendingKinds.add(row.effect.kind);
    }
  } finally {
    // A row given back is due again at once, as if never claimed; one the release misses is due when its lease ends. After a
    // failure the rows behind the one that failed go back too; that one keeps its lease, since its write may have been made.
    giveBack.push(...mine.slice(i + 1));
    await releaseEffects(db, giveBack.map((r) => ({ id: r.id, nextAt: r.nextAt })), leaseUntil)
      .catch((e) => console.error(`core: effects ${giveBack.map((r) => r.id).join(", ")} not given back: ${e instanceof Error ? e.message : String(e)}`));
  }
}

/**
 * sendItem over rows whose claim goes with their send's first write (CLAIMED_WITH_WRITE), in order: a row another run claimed
 * first ends the item's turn, and so does the run's time (`stop`) or an ordered kind after an older one that stayed pending. The
 * rows not reached were never claimed and stay due.
 */
async function sendEach(db: Db, rows: readonly EffectRow[], now: string, at: string, leaseUntil: string, send: EffectSender, stop: () => Promise<boolean>, out: Tally, batch: OutboxBatch): Promise<void> {
  const pendingKinds = new Set<EffectKind>();
  for (const row of rows) {
    if (pendingKinds.has(row.effect.kind)) continue;
    if (await stop()) { out.left++; continue; }
    const claim: EffectClaim = { take: () => claimEffectIn(db, row.id, at, leaseUntil), state: "open" };
    const settled = await sendOne(db, row, now, send, batch, out, claim);
    if (claim.state === "lost") return;
    if (!settled && ORDERED_KINDS.includes(row.effect.kind)) pendingKinds.add(row.effect.kind);
  }
}

/** What a follow-up the daily cap held says while it waits, when no send of it can have reached GitHub (mayHaveSent). */
export const FOLLOW_UP_CAPPED = "over the daily follow-up cap";
/** The same, for one an earlier send may have filed: its next send looks for that first. */
export const FOLLOW_UP_CAPPED_RESEND = "over the daily follow-up cap, after an earlier send";

/**
 * Sends one claimed effect and settles it. True when it ended done or failed; false when it stays pending. A follow-up issue
 * over the repo's daily cap (followUpCapHold) is not filed: it stays pending until the cap is asked again, with no try counted.
 * A follow-up that names a file (classed blocking post-merge findings aside) may end as a comment on an open issue of the same
 * defect, which does not count toward the cap, so `open-issue`'s writer compares it first and checks the cap before creating a
 * new issue (FollowUpCapError). The send runs with its context (src/github/write.ts EffectSend): whether an earlier send may
 * have reached GitHub, the round's write budget, and the writes it made, whose audit rows are finished in the write that settles it.
 */
async function sendOne(db: Db, row: EffectRow, now: string, send: EffectSender, batch: OutboxBatch, out: Tally, claim?: EffectClaim): Promise<boolean> {
  const capInWriter = send === sendEffect && !!writers["open-issue"] && row.effect.kind === "open-issue" && !!row.effect.file && !row.effect.regression;
  if (row.effect.kind === "open-issue" && !capInWriter) {
    const until = await followUpCapHold(db, row, now);
    if (until !== null) {
      const error = mayHaveSent(row) ? FOLLOW_UP_CAPPED_RESEND : FOLLOW_UP_CAPPED;
      if (await settleEffect(db, row.id, { state: "pending", tries: row.tries, nextAt: until, error })) out.capped = (out.capped ?? 0) + 1;
      return false;
    }
    // The cap lets a held row go: from here its send may reach GitHub, so a claim lost during it is looked up.
    if (row.error === FOLLOW_UP_CAPPED) await clearEffectError(db, row.id);
  }
  const held: HeldWrites = [];
  try {
    return await sendHeld(db, row, now, send, batch, out, { mayHaveSent: mayHaveSent(row), ...(batch.budget && { budget: batch.budget }), held, ...(claim && { claim }) });
  } finally {
    // A send whose settle did not run, or failed, records its writes on their own.
    if (held.length) await flushHeld(db, held).catch((e) => console.error(`core: the writes of effect ${row.id} were not recorded: ${e instanceof Error ? e.message : String(e)}`));
  }
}

async function sendHeld(db: Db, row: EffectRow, now: string, send: EffectSender, batch: OutboxBatch, out: Tally, ctx: { mayHaveSent: boolean; budget?: WriteBudget; held: HeldWrites; claim?: EffectClaim }): Promise<boolean> {
  const writes = ctx.held;
  const claim = ctx.claim;
  // Whether the row is this send's to settle. A claim no write took is taken now (one statement): another run may hold the row.
  // A lost one means another run claimed it first, its write was not made, and the row is that run's to settle.
  const owns = async (): Promise<boolean> => {
    if (claim?.state === "open") claim.state = await retryRows(db, () => db.write(() => claim.take(), { rows: true })) ? "taken" : "lost";
    return claim?.state !== "lost";
  };
  let outcome: EffectOutcome;
  try {
    outcome = await withEffectSend(ctx, () => send(db, row, batch));
  } catch (e) {
    if (!(await owns())) return false;
    // A follow-up that did not duplicate an open issue and whose new issue the daily cap holds back: no try counted.
    if (e instanceof FollowUpCapError) {
      const error = mayHaveSent(row) ? FOLLOW_UP_CAPPED_RESEND : FOLLOW_UP_CAPPED;
      const result = e.compared.length ? { compared: e.compared } : (wasPaced(row) ? null : undefined);
      if (await settleWith(db, writes, 1, () => settleEffect(db, row.id, { state: "pending", tries: row.tries, nextAt: e.until, error, ...(result !== undefined && { result }) }))) {
        out.capped = (out.capped ?? 0) + 1;
        if (wasPaced(row)) noteHeld(out, row);
      }
      return false;
    }
    // GitHub's write budget or rate limit held it back: no try counted, pending until the limit frees, and the limit named
    // for the items whose next step waits on it (src/item/next.ts pacedHold).
    const paced = pacedBy(e, Date.parse(now));
    if (paced) {
      const nextAt = new Date(paced.until).toISOString();
      if (await settleWith(db, writes, 1, () => settleEffect(db, row.id, { state: "pending", tries: row.tries, nextAt, error: paced.reason, result: { paced: { ref: paced.ref, reason: paced.reason } } }))) {
        out.paced++;
        // The item's step reads the limit now: its wait names it instead of the step it holds back.
        if (!wasPaced(row)) noteHeld(out, row);
      }
      return false;
    }
    outcome = { ok: false, error: e instanceof Error ? e.message : String(e), retry: true };
  }
  if (!(await owns())) return false;
  // What a filed issue starts is done before the row settles: a send that stops in between is sent again, finds the issue
  // by its marker, and repeats this, which is safe to repeat.
  if (outcome.ok && row.effect.kind === "open-issue") {
    try {
      outcome = { ok: true, result: await afterIssueFiled(db, row.effect, outcome.result, now) };
    } catch (e) {
      outcome = { ok: false, error: `the issue was filed; recording it failed: ${e instanceof Error ? e.message : String(e)}`, retry: true };
    }
  }
  if (outcome.ok) {
    if (await settleDone(db, row, now, outcome.result ?? null, writes)) {
      out.sent++;
      (out.ids ??= []).push(row.id);
      // A write the limit held went through: the limit freed, so every item waiting on it is re-checked.
      const held = pacedResultOf(row.result);
      if (held) await emit(db, { kind: "github-budget", ref: held.ref, at: now, keys: [{ kind: "github", ref: held.ref }] });
    }
    return true;
  }
  const error = outcome.error;
  const tries = row.tries + 1;
  if (outcome.retry && tries <= EFFECT_BACKOFF_MS.length) {
    const nextAt = new Date(Date.parse(now) + EFFECT_BACKOFF_MS[tries - 1]).toISOString();
    if (await settleWith(db, writes, 1, () => settleEffect(db, row.id, { state: "pending", tries, nextAt, error, ...(wasPaced(row) ? { result: null } : {}) }))) {
      out.retried++;
      if (wasPaced(row)) noteHeld(out, row);
    }
    return false;
  }
  // The history line and a carry's end commit with the settle, under the item's domain.
  const failed = await db.write(async () => {
    await writeHeld(db, writes);
    if (!(await settleEffect(db, row.id, { state: "failed", tries, doneAt: now, error }))) return false;
    await recordEffectFailed(db, row, error, now);
    if (row.effect.kind === "carry-pr") await carryFailed(db, row.effect, error, now);
    return true;
  }, { locks: [itemDomain(row.effect.item)] });
  releaseHeld(writes);
  if (failed) {
    out.failed++;
    if (wasPaced(row)) noteHeld(out, row);
  }
  return true;
}

const wasPaced = (row: EffectRow): boolean => pacedResultOf(row.result) !== null;

/**
 * Runs `settle`, a write of `statements` statements, together with the held writes' audit rows (src/github/write.ts writeHeld),
 * in one write; then they leave the writes in flight.
 */
async function settleWith<T>(db: Db, held: HeldWrites, statements: number, settle: () => Promise<T>): Promise<T> {
  // A lone settleEffect is a write of its own.
  if (statements + held.length <= 1) return await settle();
  // Pipelined: the held writes and the settle are predictable writes (deferred), so the transaction goes out as one message.
  const r = await retryRows(db, () => db.write(async () => {
    await writeHeld(db, held);
    return await settle();
  }, { rows: true, pipeline: true }));
  releaseHeld(held);
  return r;
}

/**
 * Settles a claimed effect as done, with the audit rows of the writes its send made (`held`). A rerun of failed runs is also
 * marked on the PR's stored checks, in the same write: the first checks read after it is a change of the PR even when GitHub
 * shows the same reading (src/github/pr-checks.ts), which ends the rerun in flight (src/item/facts.ts ciEffects).
 */
async function settleDone(db: Db, row: EffectRow, now: string, result: unknown, held: HeldWrites = []): Promise<boolean> {
  const done = (): Promise<boolean> => settleEffect(db, row.id, { state: "done", tries: row.tries, doneAt: now, result });
  if (row.effect.kind !== "rerun-failed") return await settleWith(db, held, 1, done);
  const { item, head } = row.effect;
  return await settleWith(db, held, 2, async () => {
    if (!(await done())) return false;
    await markChecksRerun(db, item, head, now);
    return true;
  });
}

/**
 * A carry that failed for good ends: the carried PR's wait on it would otherwise never end, so its refusal is asked or answered
 * there as without a carry (ItemEvent `carry-ended`). Emitted in the write that settles the effect failed: the event's inbox row
 * commits with it and is applied (or retried) from there, so the wait always ends.
 */
async function carryFailed(db: Db, e: Extract<Effect, { kind: "carry-pr" }>, error: string, now: string): Promise<void> {
  await emit(db, { kind: "carry-ended", item: e.item, at: now, key: carryEndedKey(e.item, e.head, e.at), head: e.head, since: e.at, why: `the carry failed: ${error}` });
}

/** Kinds no next() wait sends (bookkeeping, often in bulk): their holding back changes no item's step. */
const NOT_WAITED_ON: readonly EffectKind[] = ["status-comment", "comment-edit", "merge-check", "notify", "assignment"];

/** Notes the item of an effect that GitHub's limit began or stopped holding back, for the round's recheckHeld. A write no wait sends needs no step. */
function noteHeld(out: Tally, row: EffectRow): void {
  if (NOT_WAITED_ON.includes(row.effect.kind)) return;
  (out.held ??= new Map()).set(itemId(row.effect.item), row.effect.item);
}

/**
 * Re-checks the items noted in the round (noteHeld) together, once its sends are done: a waiting item's step reads the change
 * (src/item/next.ts pacedHold). An item that is not waiting needs no step. A failure is logged; the sweep re-runs such items.
 */
async function recheckHeld(db: Db, out: Tally, now: string): Promise<void> {
  const items = [...(out.held?.values() ?? [])];
  out.held?.clear();
  if (!items.length) return;
  try {
    const rows = await loadItemRows(db, items);
    const waiting = items.filter((item) => rows.get(itemId(item))?.state === "waiting");
    if (!waiting.length) return;
    const { recheckItems } = await import("../item/reduce.ts");
    for (const [id, r] of await recheckItems(db, waiting, now, "github-budget")) if (!r.ok) console.error(`core: ${id} not re-checked after a GitHub limit: ${r.error instanceof Error ? r.error.message : String(r.error)}`);
  } catch (e) {
    console.error(`core: ${items.map(itemId).join(", ")} not re-checked after a GitHub limit: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * A filed follow-up: the part it was filed for records the issue number, and a classed blocking post-merge finding
 * (`regression`) starts its automatic fix (src/effects/followups.ts onPostMergeFinding). Safe to repeat. Returns the write's
 * result with what happened to the fix.
 */
async function afterIssueFiled(db: Db, effect: Extract<Effect, { kind: "open-issue" }>, result: unknown, now: string): Promise<unknown> {
  const number = (result as { number?: unknown } | null)?.number;
  if (typeof number !== "number") return result;
  const filedIn = (result as { repo?: unknown }).repo;
  if (effect.part !== undefined) await markFiled(db, effect.item, effect.part, number, typeof filedIn === "string" ? filedIn : effect.repo);
  if (!effect.regression) return result;
  return { ...(result as object), fix: await onPostMergeFinding(db, effect.item, number, effect.class, now) };
}

async function markFiled(db: Db, item: ItemKey, part: number, issue: number, repo?: string): Promise<void> {
  const filedIn = repo && repo !== item.repo ? repo : undefined;
  for (let i = 0; i < 3; i++) {
    const done = await db.write(async () => {
      const row = await lockItemRow(db, item);
      if (!row || row.parts.every((p) => p.n !== part || (p.filedAs === issue && p.filedIn === filedIn))) return true;
      return await writeItemRow(db, { ...row, parts: row.parts.map((p) => (p.n === part ? { ...p, filedAs: issue, ...(filedIn && { filedIn }) } : p)) }, row.version);
    }, { locks: [itemDomain(item)] });
    if (done) return;
  }
  throw new Error(`${itemId(item)}: part ${part} could not record issue #${issue}`);
}

/**
 * What the one sender calls for each effect kind: the wiring to src/github/write.ts (its grants, queriers and the person it
 * runs as) is installed once at start-up by the code that owns those. A kind with no writer is a failure that no retry helps.
 */
export type EffectWriters = { [K in EffectKind]?: (db: Db, effect: Extract<Effect, { kind: K }>, row: EffectRow, batch?: OutboxBatch) => Promise<unknown> };

/** Whether the writers were installed in this process (the effects step installs the real ones once). */
export const effectWritersInstalled = (): boolean => installed;

let writers: EffectWriters = {};
let installed = false;
export function installEffectWriters(w: EffectWriters): void {
  writers = w;
  installed = true;
}

/** Adds writers to the installed ones (a kind installed twice keeps the later one). */
export function addEffectWriters(w: EffectWriters): void {
  writers = { ...writers, ...w };
  installed = true;
}

/** The hidden marker a writer puts in the text it posts (comment, issue, PR) so a resend finds it first. */
export function effectMarker(row: EffectRow): string {
  return `<!-- autocraft-effect:${row.effect.key ?? `id-${row.id}`} -->`;
}

/**
 * Whether an earlier send of the row may have reached GitHub: it was tried and failed, or it was claimed before and its lease
 * ran out (a claim moves next_at off the time the row was added), other than a follow-up the daily cap held before any send
 * (FOLLOW_UP_CAPPED). Only then does a writer look for its marker first.
 */
export const mayHaveSent = (row: EffectRow): boolean => row.tries > 0 || (row.nextAt !== row.createdAt && row.error !== FOLLOW_UP_CAPPED);

/** Kinds that create something on GitHub; their text carries the marker (a red-main PR is also found by its branch, which names its head). */
const MARKED: readonly EffectKind[] = ["comment", "reply", "open-issue", "open-red-main-pr", "ask-author"];

/** The one sender: each effect kind through its writer, as the person it runs as. A missing writer before start-up wiring is retried. */
export const sendEffect: EffectSender = async (db, row, batch) => {
  const kind = row.effect.kind;
  const write = writers[kind] as ((db: Db, e: Effect, row: EffectRow, batch?: OutboxBatch) => Promise<unknown>) | undefined;
  if (!write) return { ok: false, error: installed ? `no writer for ${kind}` : "effect writers are not installed yet", retry: !installed };
  let effect = row.effect;
  if (MARKED.includes(kind) && "body" in effect) effect = { ...effect, body: `${effect.body}\n\n${effectMarker(row)}` } as Effect;
  return { ok: true, result: (await write(db, effect, row, batch)) ?? null };
};
