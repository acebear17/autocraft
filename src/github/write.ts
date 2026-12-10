// The only module that writes to GitHub. Every function performs the write
// and records it in the audit table itself, failed attempts included, so a
// caller cannot write without leaving a record. Writes to a pull request take a
// `Guarded` value that only core/guard.ts makes, so the compiler enforces that the
// guard ran right before. Transports (querier, exec, git, merge command) stay
// injected so tests fake them and assert the rows.
import type { Grant, Guarded, GuardedFiling, GuardedItem, GuardedLand, GuardedRepo, Live } from "./guard.ts";
import { auditIdentity, githubIdentity, identityFor, ownLoginTest, type WriteKind } from "./identity.ts";

/** The PR writes that push to a contributor's branch: a fix-up, a CI fix, a merge of the default branch. */
export type AskKind = "fixup" | "conflict" | "cifix";
/** What a comment write takes: a PR step's grant for its own kinds, or an item or repo grant (never a merge or CI grant). */
export type CommentGrant = Guarded<AskKind> | GuardedItem | GuardedRepo;
import type { Exec, ExecResult, Git } from "./git.ts";
import { Client, type Querier } from "../mirror.ts";
import { appChildEnv, AppNotInstalledError, installationToken, RepoNotInInstallationError, type TokenScope } from "./install-token.ts";
import { type Note, withNote } from "./note.ts";
import { isUnsent, markUnsent, rateLimited, refusedWrite, unclearWrite } from "./unsent.ts";
import { byUs, commentMade, issueMade, type GhRead } from "./made.ts";
import { scrub } from "../runner/scrub.ts";
import { editedBody } from "./edited-body.ts";
import { knownOwner, ownerOf, slugOf } from "../owners.ts";
import { AppError, appJwt, call, GITHUB_API } from "./app.ts";
import type { AppOwner, AppSecrets } from "../dash/server/config.ts";
import { currentJobId } from "../agents/call.ts";
import { currentScope, JobEndedError, refuseEnded, scoped } from "../runner/job-scope.ts";
import { resumedRun } from "../runner/resuming.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { filterSeq, mapSeq } from "../async-seq.ts";
import type { Db } from "../db/index.ts";
import { getBatch } from "../data/merge/index.ts";
import { abandonWrites, addOwnCommits, addOwnPush, beginPacedWrite, beginWrite, beginWrites, BULK_ACTIONS, CONTENT_ACTIONS, finishWrite, finishWrites, landOwnPush, loadMadeBefore, loadPaceWaits, loadTakenWrites, loadWriteTries, releasePace, reservePace, SECONDARY_LIMIT, secondaryPause, type WritePace } from "../data/control/index.ts";
import { effect } from "../db/effects.ts";
import { retryRows } from "../db/rows.ts";

export { GITHUB_ACTIONS } from "./actions.ts";
export { unclearWrite } from "./unsent.ts";
export type { Note } from "./note.ts";

/** Who writes (the audit login: the stage name, or the operator for manual actions) and where the row goes. */
export type Writer = { db: Db; login: string; /** Replaces the clock (tests). */ now?: () => number; /** Replaces the pacing sleep (tests). */ sleep?: (ms: number) => Promise<void>; /** Replaces the installation-token minter (tests). */ mint?: (owner: string, repo: string, scope?: TokenScope) => Promise<string>; /** Replaces the app lane's GraphQL client (tests). */ appClient?: (env: Record<string, string>) => Pick<Querier, "query"> };
type Details = Record<string, unknown>;
type Retry = <T>(f: () => Promise<T>) => Promise<T>;

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, 300);
const direct: Retry = (f) => f();
const refOf = (repo: string, number: number): string => `${repo}#${number}`;

/** Every grant a write takes; a filing grant only createBotIssue and labelBotIssue take. */
type AnyGrant = Guarded | Grant | GuardedFiling;

/** A grant covers writes to its own repo (and, for a PR or item grant, its own number); a write elsewhere is a bug. */
function covers(g: AnyGrant, repo: string, number?: number, o: { closeOwn?: true } = {}): void {
  if (g.repo !== repo || (number !== undefined && "number" in g && g.number !== number)) throw new Error(`the guard covers ${g.repo}${"number" in g ? `#${g.number}` : ""}, not ${repo}${number === undefined ? "" : `#${number}`}`);
  // A close-own grant passes every switch, so it makes no write but the cleanup ones that ask for it.
  if (g.scope === "repo" && g.need === "close-own" && !o.closeOwn) throw new Error("a grant to clean up AutoCraft's own work allows no other write");
}

/** A push to the pipeline's own branch and a new PR are made only under the grants of the steps that open the pipeline's own PRs. */
function opensOwnPr(g: Grant | Guarded<"implement">, repo: string): void {
  covers(g, repo);
  const ok = g.scope === "repo" ? g.need === "main-fix" || g.need === "merge" : g.action.kind === "implement";
  if (!ok) throw new Error(`a ${g.scope === "repo" ? `grant for ${g.need ?? "no approval"}` : `${g.action.kind} grant`} does not allow a push to a new branch or a new pull request`);
}

/**
 * Who a write is made as, for the audit row's `identity`: `legacy` while the grant's repo is on the box account, else
 * the grant's identity (src/github/identity.ts). Every write takes it from its grant, so none goes unmapped.
 */
const idOf = async (w: Writer, g: AnyGrant, kind: WriteKind = "other"): Promise<string> => await auditIdentity(w.db, g, kind);

/** The text a write puts on GitHub: the note line and the text, with anything that looks like a credential hidden. */
const posted = (note: Note, text: string): string => withNote(note, scrub(text));

// ---- identity lanes -------------------------------------------------------------
// A write made under a grant `as: "app"` while the GitHub identity is `app` runs with an installation token: gh and
// git children get a replaced environment (the box account's tokens are not in it) and GraphQL goes through a client
// with that environment. Every other write is unchanged: the box account's own credentials.
// A merge or close for a grant `as: user:<login>` belongs to the user lane (the person's own token): it never gets the
// app token, and the caller supplies the person's transport. Every other write of such a grant is the app's
// (`actsAsPerson` in identity.ts), whatever transport the caller passes.

/** Read before the request a lane is chosen for, so a failure of it sent nothing. */
const inAppLane = async (w: Writer, g: AnyGrant, kind: WriteKind = "other"): Promise<boolean> =>
  await githubIdentity(w.db).catch((e) => { throw markUnsent(e); }) === "app" && identityFor(g, kind) === "app";

/**
 * The child environment for a grant's repo, holding an installation token that reaches that repo only (and `scope`'s).
 * Never falls back to the box account: a failure is a clear error.
 */
async function appEnv(w: Writer, g: AnyGrant, scope?: TokenScope): Promise<Record<string, string>> {
  // A filing grant names its owner: a filing-only repo has no `repos` row.
  const owner = g.scope === "filing" ? g.owner : ownerOf(g.repo);
  try {
    return appChildEnv(await (w.mint ?? installationToken)(owner, g.repo, scope));
  } catch (e) {
    const fix = "install it on the repository or set the repository's identity back to legacy";
    if (e instanceof AppNotInstalledError) throw markUnsent(new AppNoAccessError(`app identity: the GitHub App is not installed on ${owner}; ${fix}`));
    if (e instanceof RepoNotInInstallationError) throw markUnsent(new AppNoAccessError(`app identity: ${owner}/${g.repo} is not in the GitHub App's installation; ${fix}`));
    throw markUnsent(new Error(`app identity: no installation token for ${owner}/${g.repo}: ${oneLine(String((e as Error).message ?? e))}`));
  }
}

/** The GitHub App's installation does not reach the repo (not installed on its owner, or the repo left out). */
export class AppNoAccessError extends Error {}

/** A failed command result for a mint failure: callers already handle a non-zero exit. No request went out, so it is marked not sent. */
const failedResult = (e: unknown): ExecResult => ({ code: 1, stdout: "", stderr: String((e as Error).message ?? e), sent: false });

async function laneExec(w: Writer, g: AnyGrant, exec: Exec, kind: WriteKind = "other"): Promise<Exec> {
  if (!await inAppLane(w, g, kind)) return exec;
  return async (cmd, args, opts) => {
    let env: Record<string, string>;
    try { env = await appEnv(w, g); } catch (e) { return failedResult(e); }
    return exec(cmd, args, { ...opts, env, replaceEnv: true });
  };
}

async function laneGit(w: Writer, g: Guarded | Grant, git: Pick<Git, "git">, scope?: TokenScope): Promise<Pick<Git, "git">> {
  if (!await inAppLane(w, g)) return git;
  return {
    git: async (args, opts) => {
      let env: Record<string, string>;
      try { env = await appEnv(w, g, scope); } catch (e) { return failedResult(e); }
      return git.git(args, { ...opts, app: { env } });
    },
  };
}

async function laneQuery(w: Writer, g: Guarded | Grant, q: Querier, kind: WriteKind = "other", scope?: TokenScope): Promise<Querier> {
  if (!await inAppLane(w, g, kind)) return q;
  return {
    query: async (query, variables) => (w.appClient ?? ((env) => new Client(0, env, { waits: false })))(await appEnv(w, g, scope)).query(query, variables),
    get spent() { return q.spent; },
    get remaining() { return q.remaining; },
  };
}

// ---- write pacing -----------------------------------------------------------
// GitHub limits content-creating requests per account (about 80 a minute, 500 an hour). Content-creating writes are paced
// per (identity, repo owner) under a margin, inside begin(), so every write path is covered. Operator presses (`user:`
// identities) and every write outside CONTENT_ACTIONS (edits, assignments, label changes, closes, merges, check runs, pushes,
// CI run controls), which create no content, are neither held back nor counted; a failure of an unpaced write that names a
// secondary rate limit still pauses the key.
export const PACE_PER_MINUTE = 80;
// Bulk writes (the PR status comments) start only while the key has used less than a share of each limit, so they leave room for the comments and reviews that move PRs.
/** The longest a write waits for the budget; past it the write is refused as paced and the caller retries later. */
export const PACE_MAX_WAIT_MS = 15_000;

/** The write was held back by pacing for longer than the bound and nothing was written or recorded. Retry later. */
export class WritePacedError extends Error {
  readonly retryable = true;
  readonly key: string;
  readonly waitMs: number;
  constructor(key: string, waitMs: number) {
    super(`write paced: the GitHub write budget for ${key} is used up; retry in ${Math.ceil(waitMs / 1000)} s`);
    this.name = "WritePacedError";
    this.key = key;
    this.waitMs = waitMs;
  }
}

/**
 * The key's owner: the owner of the repo the audit target names (`repo#number`, `repo:branch`, or an org name). The
 * box account (`legacy`) has one key for all owners, since GitHub limits a user token per account.
 */
function paceOwner(identity: string, target: string, owner?: string | null): string {
  if (identity === "legacy") return "";
  const name = target.split(/[#:]/)[0]!;
  return owner ?? knownOwner(name) ?? name;
}

/**
 * How long the pipeline's write of `action` on each of `repos` (made as the app, or the box account while writes use it) waits for
 * the budget now; 0 when it may start. The planner reads it so it does not queue a job whose writes would be refused as paced.
 */
export async function pipelineWriteWaits(db: Db, action: string, repos: readonly string[], now: number = Date.now()): Promise<Map<string, number>> {
  if (!repos.length) return new Map();
  if (!CONTENT_ACTIONS.has(action)) return new Map(repos.map((r) => [r, 0]));
  const identity = await githubIdentity(db) === "box" ? "legacy" : "app";
  const owners = new Map(repos.map((r) => [r, paceOwner(identity, r)] as const));
  const waits = await loadPaceWaits(db, [...new Set(owners.values())].map((owner) => ({ action, identity, owner })), now);
  return new Map(repos.map((r) => [r, waits.get(`${action}\t${identity}\t${owners.get(r)!}`) ?? 0]));
}

/** The wait line of work held for the GitHub write budget until `at` (ms): "GitHub write budget: retry at hh:mm UTC". */
export const budgetLine = (at: number): string => `GitHub write budget: retry at ${new Date(at).toISOString().slice(11, 16)} UTC`;
/** When a paced write may be tried again (ms). */
export const pacedAt = (e: WritePacedError, now: number = Date.now()): number => now + e.waitMs;
/**
 * The pacing budget of one round of outbox sends (src/effects/outbox.ts): per key, the writes booked at once by reservePace, at
 * the key's first paced write of the round, for as many of the round's `targets` (the audit targets of the writes it expects)
 * as fall under the key. A write that takes a slot is audited without a pacing check of its own; one that finds none left takes
 * the usual way (beginWrite). A booking is used only inside the minute window it counts in for every other writer. `release`
 * deletes the bookings once the round is over: the writes made on them count through their own audit rows.
 */
export type WriteBudget = {
  take(pace: WritePace, now: number): Promise<boolean>;
  /** GitHub answered a write of the key with its secondary rate limit: the round makes no more writes of it on its booking. */
  spoil(pace: { identity: string; owner: string }): void;
  /**
   * How long the key is paused by a secondary-limit failure another writer of it recorded since the booking (0: not paused).
   * Read from the audit rows at most once per PAUSE_CHECK_MS per key, so a write on a slot costs no statement of its own.
   */
  pausedFor(pace: { identity: string; owner: string }, now: number): Promise<number>;
  /** Gives back a slot `take` gave for a write that was not begun (its effect was another run's). */
  giveBack?(pace: WritePace): Promise<void>;
  release(): Promise<void>;
};

/**
 * How long a booking is used before it is booked again. Its rows count for every other writer from the booking until it is
 * released: in the minute window for 60 s, and in the hourly window until releasePace runs (a renewal releases the old booking
 * first, the round's end the last). reservePace may take the key's whole remaining room, so a booking can leave other writers
 * of the key little or no room for the round.
 */
const BOOKING_MS = 45_000;
/** How long a read of a key's secondary-limit pause (WriteBudget.pausedFor) holds for the writes on its booking. */
const PAUSE_CHECK_MS = 1000;
/** The latest booking time per key in this process, so two rounds never book a key at the same time (releasePace deletes by it). */
const bookedAt = new Map<string, number>();

/** A write the round expects: its audit target, and whether it is a bulk write (BULK_ACTIONS). */
export type BudgetTarget = { target: string; bulk?: boolean };

/** `targets`: read once, at the first paced write of the round. */
export function writeBudget(db: Db, targets: () => Promise<readonly BudgetTarget[]>): WriteBudget {
  type Booking = { at: string; reserved: number; bulk: number; used: number; usedBulk: number };
  const keys = new Map<string, Promise<Booking | null>>();
  const spoiled = new Set<string>();
  const made: { pace: { identity: string; owner: string }; at: string }[] = [];
  // Per key, the writes the round has asked a slot for: what a renewal no longer books.
  const asked = new Map<string, { normal: number; bulk: number }>();
  let expected: Promise<readonly BudgetTarget[]> | undefined;
  const checked = new Map<string, { at: number; wait: Promise<number> }>();
  const book = async (pace: WritePace, now: number, old: Booking | null): Promise<Booking | null> => {
    const key = `${pace.identity}\t${pace.owner}`;
    try {
      // The old booking's writes count through their own audit rows: it is released first, so a renewal does not count it twice.
      if (old?.reserved) {
        await releasePace(db, pace, old.at);
        const i = made.findIndex((m) => m.pace.identity === pace.identity && m.pace.owner === pace.owner && m.at === old.at);
        if (i >= 0) made.splice(i, 1);
      }
      // A read that failed is made again by the next booking.
      expected ??= targets().catch((err) => { expected = undefined; throw err; });
      const mine = (await expected).filter((x) => paceOwner(pace.identity, x.target) === pace.owner);
      const spent = asked.get(key) ?? { normal: 0, bulk: 0 };
      const want = { normal: mine.filter((x) => !x.bulk).length - spent.normal, bulk: mine.filter((x) => x.bulk).length - spent.bulk };
      const t = Math.max(now, (bookedAt.get(key) ?? 0) + 1);
      bookedAt.set(key, t);
      const at = new Date(t).toISOString();
      const r = want.normal > 0 || want.bulk > 0 ? await reservePace(db, pace, want, at) : { reserved: 0, bulk: 0 };
      if (r.reserved) made.push({ pace: { identity: pace.identity, owner: pace.owner }, at });
      return { at, ...r, used: 0, usedBulk: 0 };
    } catch (e) {
      // The write goes the usual way, which reports the failure if it lasts.
      console.error(`github: no write budget booked for ${pace.identity} on ${pace.owner || "all owners"}: ${oneLine(String((e as Error).message ?? e))}`);
      return null;
    }
  };
  return {
    async take(pace, now) {
      const key = `${pace.identity}\t${pace.owner}`;
      if (spoiled.has(key)) return false;
      let known = keys.get(key);
      let b = known ? await known : null;
      // None yet, or too old to use: booked again. A booking that failed is not tried again this round.
      if (!known || (b && now - Date.parse(b.at) >= BOOKING_MS)) {
        // A worker that held the same old booking may have renewed it while this one waited: its booking is used, not another.
        const current = keys.get(key);
        if (current && current !== known) known = current;
        else {
          known = book(pace, now, b);
          keys.set(key, known);
        }
        b = await known;
      }
      const spent = asked.get(key) ?? asked.set(key, { normal: 0, bulk: 0 }).get(key)!;
      if (pace.bulk) spent.bulk++; else spent.normal++;
      if (!b || spoiled.has(key) || b.used >= b.reserved || (pace.bulk && b.usedBulk >= b.bulk)) return false;
      b.used++;
      if (pace.bulk) b.usedBulk++;
      return true;
    },
    spoil(pace) {
      spoiled.add(`${pace.identity}\t${pace.owner}`);
    },
    async giveBack(pace) {
      const b = await keys.get(`${pace.identity}\t${pace.owner}`);
      if (!b || b.used === 0) return;
      b.used--;
      if (pace.bulk && b.usedBulk > 0) b.usedBulk--;
    },
    async pausedFor(pace, now) {
      const key = `${pace.identity}\t${pace.owner}`;
      let c = checked.get(key);
      if (!c || now - c.at >= PAUSE_CHECK_MS || now < c.at) {
        const wait = secondaryPause(db, pace, now);
        c = { at: now, wait };
        checked.set(key, c);
      }
      try {
        return Math.max(0, await c.wait - (now - c.at));
      } catch (e) {
        // A read that failed is made again by the next write.
        if (checked.get(key) === c) checked.delete(key);
        throw e;
      }
    },
    async release() {
      const all = made.splice(0);
      keys.clear();
      // Each booking is deleted even when an earlier delete failed; the first failure is thrown after.
      let failure: { e: unknown } | undefined;
      for (const m of all) {
        try {
          await releasePace(db, m.pace, m.at);
        } catch (e) {
          failure ??= { e };
        }
      }
      if (failure) throw failure.e;
    },
  };
}

/**
 * What the outbox gives the writes of one effect's send (withEffectSend): whether an earlier send of it may have reached GitHub
 * (src/effects/outbox.ts mayHaveSent; when not, no write looks for an earlier run's), the round's pacing budget, and `held`:
 * the final details of the writes the send made, which the outbox records in the write that settles the effect (writeHeld).
 * `claim`: the effect's lease when the outbox left it to the send's first write (EffectClaim), taken in that write's audit row.
 */
export type EffectSend = { mayHaveSent: boolean; budget?: WriteBudget; held: HeldWrites; claim?: EffectClaim };

/**
 * An effect's lease that goes with the first audit row its send begins (beginWrite `claim`), so the claim and the row cost one round
 * trip. `state`: "open" until a write takes it; "taken" once it is the send's; "lost" when another run had it first, and the write
 * was not made (EffectClaimLostError).
 */
export type EffectClaim = { take: () => Promise<boolean>; state: "open" | "taken" | "lost" };

/** A write not made because the effect it was for is another run's (EffectClaim "lost"). */
export class EffectClaimLostError extends Error {}
/**
 * Writes finished but not yet recorded: each audit row stays in flight (stopWrites waits for it) until releaseHeld. A `record` is
 * what the writer stores about its write once made (recordWithSettle), recorded in the same place as the audit rows.
 */
export type HeldWrites = ({ id: number; details: Details } | { record: () => Promise<void> })[];

const sending = new AsyncLocalStorage<EffectSend>();

/** Runs one effect's send with its context (EffectSend). */
export const withEffectSend = <T>(ctx: EffectSend, fn: () => Promise<T>): Promise<T> => sending.run(ctx, fn);

/**
 * Stores what a writer keeps about a GitHub write it made: in an effect's send (EffectSend) it is held for the outbox's settle
 * and commits with it, in the same message; anywhere else it is written at once.
 */
export async function recordWithSettle(write: () => Promise<void>): Promise<void> {
  const send = sending.getStore();
  if (send) send.held.push({ record: write });
  else await write();
}

/** Records the held writes, inside the caller's transaction: one statement each. releaseHeld follows once it commits. */
export async function writeHeld(db: Db, held: HeldWrites): Promise<void> {
  for (const h of held) {
    if ("record" in h) await h.record();
    else await finishWrite(db, h.id, h.details);
  }
}

/** The held writes are recorded: they leave the writes in flight. */
export function releaseHeld(held: HeldWrites): void {
  for (const h of held.splice(0)) if ("id" in h) untrack(h.id);
}

/**
 * Records the held writes on their own (a send that ended without its settle), each in a statement of its own and released once
 * recorded, so a failure of one leaves the others recorded. The first failure is thrown after all were tried.
 */
export async function flushHeld(db: Db, held: HeldWrites): Promise<void> {
  let failure: { e: unknown } | undefined;
  for (const h of held.splice(0)) {
    try {
      if ("record" in h) await h.record();
      else await finishWrite(db, h.id, h.details);
    } catch (e) {
      failure ??= { e };
    } finally {
      if ("id" in h) untrack(h.id);
    }
  }
  if (failure) throw failure.e;
}

/**
 * Adds the `started` row of a write, when the key is under budget. A write on a slot of the round's booking (EffectSend budget)
 * is inserted at once, with no count: the key's budget was checked when the slot was booked. The key's secondary-limit pause is read
 * again (WriteBudget.pausedFor), as another writer may have started one since. Any other write of a paced key is
 * added after counting the key's rows of the last hour under the key's lock; else it returns how long to wait before the window frees.
 */
async function tryBegin(w: Writer, action: string, target: string, details: Details, now: number, ownerArg?: string | null): Promise<{ id: number; paceOwner: string | null; unpaced?: boolean } | { wait: number } | { lost: true }> {
  const identity = String(details.identity ?? "");
  const owner = paceOwner(identity, target, ownerArg);
  const unpaced = !CONTENT_ACTIONS.has(action);
  const pace = identity.startsWith("user:") || unpaced ? null : { identity, owner, bulk: BULK_ACTIONS.has(action) };
  const at = new Date(now).toISOString();
  // A slot of the outbox round's booking: the key's budget was checked when it was booked.
  const budget = sending.getStore()?.budget;
  if (pace && budget) {
    // The booking checked the key's room once; another writer of the key may have hit the secondary limit since. The write
    // then waits as an unbooked one does (and takes no slot), and is left paced if the pause outlasts the wait.
    const wait = await budget.pausedFor(pace, now);
    if (wait > 0) return { wait };
  }
  if (pace && budget && await budget.take(pace, now)) {
    const r = await withClaim((claim) => beginWrite(w.db, { at, login: w.login, action, target, details: { ...details, paceOwner: owner }, pace: null, ...(claim && { claim }) }));
    if ("lost" in r) await budget.giveBack?.(pace);
    return "id" in r ? { id: r.id, paceOwner: owner } : r;
  }
  const r = await withClaim((claim) => beginWrite(w.db, { at, login: w.login, action, target, details, pace, ...(claim && { claim }) }));
  // An unpaced write keeps its key so a secondary-limit failure can still pause it (finish).
  return "id" in r && unpaced && !identity.startsWith("user:") ? { ...r, paceOwner: owner, unpaced } : r;
}

/**
 * Runs a begin with the send's open effect claim (EffectClaim), if any, and records what became of it: lost when the begin says
 * so, else taken (a begin that returned a wait committed the claim too).
 */
async function withClaim<R extends object>(begin: (claim?: () => Promise<boolean>) => Promise<R>): Promise<R> {
  const c = sending.getStore()?.claim;
  // A send whose effect is another run's makes no write at all, also when its writer goes on after the first refusal.
  if (c?.state === "lost") throw new EffectClaimLostError("its effect is another run's");
  if (c?.state !== "open") return await begin();
  const r = await begin(c.take);
  c.state = "lost" in r ? "lost" : "taken";
  return r;
}

/** The running job's id, joined to the audit row so a write can be traced to its job. Absent outside a job. */
const jobOf = (): { jobId?: number } => { const j = currentJobId(); return j === null ? {} : { jobId: j }; };

/**
 * The running job's write gate (src/runner/job-scope.ts; outside a job, the process's): the audit rows of writes it has begun and
 * not yet finished, with what resolves when they finish; why writes are refused, once its stop began; `owed`, writes that
 * finished whose caller has not asked for another write since: it may still be recording what the write did (a review's row,
 * a push's outcome), and a stopping job waits a little for them (stopWrites).
 */
type Gate = { inFlight: Map<number, { done: Promise<void>; end: () => void; owner: string | null; unpaced: boolean }>; stoppedWhy: string | null; owed: number; wake: (() => void) | null };
const gate = scoped<Gate>(() => ({ inFlight: new Map(), stoppedWhy: null, owed: 0, wake: null }));

/** How long a stopping process waits, once its writes in flight finished, for their callers to record what they did. */
const BOOKKEEPING_MS = 1000;

/**
 * Refuses writes from now on: a write asked for now is not made and its caller waits until the process exits (park), so no
 * caller records it as failed, and a resumed run makes it. Waits up to `ms` for the writes in flight to finish and be
 * recorded, so a stopped job leaves no write with an unknown outcome, then up to BOOKKEEPING_MS more for their callers'
 * bookkeeping, cut short once each has asked for its next write or `ended` resolves (the job's step returned). Returns how
 * many writes are still in flight.
 */
export async function stopWrites(why: string, ms: number, ended?: Promise<unknown>): Promise<number> {
  const g = gate(), { inFlight } = g;
  g.stoppedWhy = why;
  const end = Date.now() + ms;
  const until = async (p: Promise<unknown>, by: number): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([p, new Promise<void>((r) => { timer = setTimeout(r, Math.max(0, by - Date.now())); })]);
    clearTimeout(timer);
  };
  while (inFlight.size && Date.now() < end) await until(Promise.all([...inFlight.values()].map((f) => f.done)), end);
  if (inFlight.size) return inFlight.size;
  let over = false;
  void ended?.then(() => { over = true; g.wake?.(); });
  const quietBy = Math.min(end, Date.now() + BOOKKEEPING_MS);
  while (g.owed > 0 && !over && Date.now() < quietBy) await until(new Promise<void>((r) => { g.wake = r; }), quietBy);
  g.wake = null;
  return inFlight.size;
}

/** For tests: writes start again after stopWrites. */
export function resumeWritesForTests(): void {
  const g = gate();
  g.stoppedWhy = null;
  g.owed = 0;
}

/**
 * The write is not made, and its caller waits here until its job ends (a job process exits then), so no caller records it as
 * failed; then it throws JobEndedError and the job's leftover work unwinds. `cleanup` runs first.
 */
async function park(cleanup?: () => Promise<void>): Promise<never> {
  if (cleanup) await cleanup();
  const s = currentScope();
  if (!s) return await new Promise<never>(() => {});
  s.parked++;
  try {
    await new Promise<void>((r) => s.onEnd(r));
  } finally {
    s.parked--;
  }
  throw new JobEndedError(s.jobId);
}

function track(id: number, owner: string | null, unpaced = false): void {
  let end = (): void => {};
  const done = new Promise<void>((r) => { end = r; });
  gate().inFlight.set(id, { done, end, owner, unpaced });
}

function untrack(id: number): void {
  const { inFlight } = gate();
  inFlight.get(id)?.end();
  inFlight.delete(id);
}

/**
 * Adds the row before the write, so a crash during the call leaves a "started" row: an unknown outcome. Paces the write;
 * throws WritePacedError when the wait would pass the bound. After stopWrites it parks instead, once `beforePark` has undone
 * what the caller began (the rows of a batch it added before this one).
 */
async function begin(w: Writer, action: string, target: string, details: Details, owner?: string | null, beforePark?: () => Promise<void>): Promise<number> {
  refuseEnded();
  const g = gate();
  // The caller is past the bookkeeping of its earlier write.
  g.owed = Math.max(0, g.owed - 1);
  g.wake?.();
  const clock = w.now ?? Date.now;
  const sleep = w.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const t0 = clock();
  // An effect's send parked here records the writes it made before (held, EffectSend) first, so they leave the writes in flight.
  const held = sending.getStore()?.held;
  const cleanup = async (): Promise<void> => {
    if (held) await flushHeld(w.db, held);
    await beforePark?.();
  };
  for (;;) {
    if (g.stoppedWhy !== null) return await park(cleanup);
    const now = clock();
    const r = await tryBegin(w, action, target, details, now, owner);
    if ("id" in r) {
      // Checked and tracked in one turn of the event loop: stopWrites either waits for this write, or it is not made.
      const id = r.id;
      if (g.stoppedWhy !== null) return await park(async () => { await abandonWrites(w.db, [id]); await cleanup(); });
      track(id, r.paceOwner, r.unpaced);
      return id;
    }
    if ("lost" in r) throw new EffectClaimLostError(`${action} on ${target}: its effect is another run's`);
    if (now - t0 + r.wait > PACE_MAX_WAIT_MS) throw new WritePacedError(`${String(details.identity)} on ${paceOwner(String(details.identity), target, owner) || "all owners"}`, r.wait);
    // The wait may outlast a stop's patience (stopWrites): the send's held writes are recorded first and leave the writes in flight.
    if (held?.length) await flushHeld(w.db, held);
    await sleep(r.wait);
  }
}

/**
 * begin() for writes of `action` made by one GitHub request, one row per target, added to `ids` as they are begun: an unpaced
 * action's rows in one statement, any other's one by one. `beforePark` as begin's.
 */
async function beginMany(w: Writer, action: string, rows: readonly { target: string; details: Details }[], ids: number[], beforePark?: () => Promise<void>): Promise<void> {
  const claim = sending.getStore()?.claim?.state;
  if (rows.length < 2 || CONTENT_ACTIONS.has(action) || claim === "open" || claim === "lost") {
    for (const r of rows) ids.push(await begin(w, action, r.target, r.details, undefined, beforePark));
    return;
  }
  refuseEnded();
  const g = gate();
  g.owed = Math.max(0, g.owed - 1);
  g.wake?.();
  const held = sending.getStore()?.held;
  const cleanup = async (): Promise<void> => {
    if (held) await flushHeld(w.db, held);
    await beforePark?.();
  };
  if (g.stoppedWhy !== null) return await park(cleanup);
  const at = new Date((w.now ?? Date.now)()).toISOString();
  const made = await beginWrites(w.db, rows.map((r) => ({ at, login: w.login, action, target: r.target, details: r.details })));
  if (g.stoppedWhy !== null) return await park(async () => { await abandonWrites(w.db, made); await cleanup(); });
  // Tracked as begin() tracks an unpaced write: its key kept, so a secondary-limit failure can still pause it.
  made.forEach((id, k) => {
    const identity = String(rows[k]!.details.identity ?? "");
    const user = identity.startsWith("user:");
    track(id, user ? null : paceOwner(identity, rows[k]!.target), !user);
  });
  ids.push(...made);
}

/** finish() of the rows of one GitHub request, recorded in one statement. */
async function finishMany(w: Writer, rows: readonly { id: number; details: Details; error?: string }[]): Promise<void> {
  const g = gate();
  const send = sending.getStore();
  const now: { id: number; details: Details }[] = [];
  for (const r of rows) {
    const d = r.error === undefined ? { ...r.details, state: "done" } : { ...r.details, state: "failed", error: r.error };
    const f = g.inFlight.get(r.id);
    const limited = f !== undefined && f.owner !== null && r.error !== undefined && SECONDARY_LIMIT.test(r.error);
    const owner = f && (!f.unpaced || limited) ? f.owner : null;
    const final = owner === null ? d : { ...d, paceOwner: owner };
    if (send) {
      if (limited && owner !== null) send.budget?.spoil({ identity: String(r.details.identity ?? ""), owner });
      if (f && !limited) {
        send.held.push({ id: r.id, details: final });
        continue;
      }
    }
    now.push({ id: r.id, details: final });
  }
  if (!now.length) return;
  try {
    await finishWrites(w.db, now);
  } finally {
    g.owed++;
    for (const r of now) untrack(r.id);
  }
}

/**
 * Marks the row done or failed. `owes`: the caller may record what the write did next (false for all but the last row of a batch).
 * In an effect's send (EffectSend) the final details are held for the outbox's settle, which records them, and the write stays in
 * flight until then; a failure naming a secondary rate limit is recorded at once, as it pauses the key for every writer.
 */
async function finish(w: Writer, id: number, details: Details, error?: string, owes = true): Promise<void> {
  const d = error === undefined ? { ...details, state: "done" } : { ...details, state: "failed", error };
  // The pacing key's owner, set by begin(), stays on the row.
  const g = gate();
  const f = g.inFlight.get(id);
  const owner = f && (!f.unpaced || (error !== undefined && SECONDARY_LIMIT.test(error))) ? f.owner : null;
  const final = owner === null ? d : { ...d, paceOwner: owner };
  const send = sending.getStore();
  if (send) {
    const limited = owner !== null && error !== undefined && SECONDARY_LIMIT.test(error);
    if (limited) send.budget?.spoil({ identity: String(details.identity ?? ""), owner });
    // Recorded now: a write begun outside this send (not tracked), and a secondary-limit failure, whose row pauses the key
    // for every writer (paceWait) and so cannot wait for the settle.
    if (f && !limited) {
      send.held.push({ id, details: final });
      return;
    }
  }
  try {
    await finishWrite(w.db, id, final);
  } finally {
    if (owes) g.owed++;
    untrack(id);
  }
}

/**
 * A creating write is made once, also when the job resumed after a restart (src/runner/resuming.ts) or a later run tries it again: `key`
 * tells this write from the other writes of the same action on the same target (a hash of the text, a run id, a commit), and `replay`
 * rebuilds the result from the row of the earlier write. `lasting`: the key names one write for good (it holds the id of the card,
 * command or call the write carries out), so an earlier done row of any run is that write; without it only a done row of this job's own
 * earlier run is. `find` looks on GitHub for a write begun at `since` whose outcome was never learned, whichever run began it, leaving out
 * `taken`: what other writes are recorded to have made. Its details complete that row. Without `find` GitHub itself refuses a repeat (one open PR per head, a push over a moved branch) or the repeat does
 * no harm (a rerun).
 */
type Once<T> = { key: string; also?: string[]; lasting?: boolean; replay: (d: Details) => T; find?: (since: string, taken: ReadonlySet<string>) => Promise<Details | null> };

/** An earlier write's outcome is unknown and could not be settled (`cause`: GitHub could not be read, or what it shows not recorded): the write was not made again. */
export class UnsettledError extends Error {}

/** The key of a write made once: a hash of what tells it apart. */
const onceKey = (...parts: unknown[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);

/** What tells two comments with the same text apart: what they answer (a decision, card, comment, command, action, call or repin), or the commit they are about: the `head` an ask is made at, the commit a push note reports (`to`). */
const answered = (d: Details): unknown[] => [...["decision", "card", "comment", "command", "action", "call", "repin", "head", "to"].map((k) => d[k] ?? null), ...(d.groom === undefined ? [] : [d.groom])];
/** Whether the details name by id what the comment answers: a comment with the same text and id is then the same one. `groom`: the references a grooming comment names (src/groom/act.ts). */
const answersOne = (d: Details): boolean => ["decision", "card", "comment", "action", "call", "repin", "groom"].some((k) => d[k] !== undefined && d[k] !== null);

const earlier = new WeakMap<Db, Map<string, Promise<Awaited<ReturnType<typeof loadMadeBefore>>>>>();
/** A resumed job's rows from before its run started: they cannot change while it runs, so every write of the run shares one read. */
const earlierWrites = (db: Db, job: number, before: string): Promise<Awaited<ReturnType<typeof loadMadeBefore>>> => {
  const byJob = earlier.get(db) ?? earlier.set(db, new Map()).get(db)!;
  const key = `${job}@${before}`;
  return byJob.get(key) ?? byJob.set(key, loadMadeBefore(db, job, before).catch((e) => { byJob.delete(key); throw e; })).get(key)!;
};

type Tried = { id: number; at: string; details: Details };
/**
 * The details of the write when an earlier run made it, or the row of a try whose outcome is unknown (the run was stopped before
 * recording it, or its request went out and failed without GitHub refusing it) with the time of the earliest such try. Null when there is neither.
 */
async function madeBefore(w: Writer, action: string, target: string, once: Pick<Once<unknown>, "key" | "also" | "lasting" | "find">): Promise<{ done: Details } | { unknown: Tried } | null> {
  const keys = [once.key, ...once.also ?? []];
  const open = (rows: Tried[]): { unknown: Tried } | null => {
    const list = rows.filter((r) => unclearWrite(r.details));
    const row = list.find((r) => r.details.state === "started") ?? list[0];
    return row ? { unknown: { ...row, at: list[list.length - 1]!.at } } : null;
  };
  const job = currentJobId();
  const run = job === null ? null : await resumedRun(w.db, job);
  const mine = job !== null && run ? (await earlierWrites(w.db, job, run.startedAt)).get(`${action}\t${target}`)?.filter((r) => typeof r.details.writeKey === "string" && keys.includes(r.details.writeKey)) ?? [] : [];
  const made = mine.find((r) => r.details.state === "done");
  if (made) return { done: made.details };
  if (once.find) {
    const tries = await loadWriteTries(w.db, { action, target, keys });
    const at = tries.findIndex((r) => r.details.state === "done");
    if (once.lasting && at >= 0) return { done: tries[at]!.details };
    // A try older than a done one was settled by it: the same text may be posted again later.
    const left = open(at < 0 ? tries : tries.slice(0, at));
    if (left) return left;
  }
  return open(mine);
}

/**
 * What comes before a write's request: the result of the earlier run that made it (`was`), or the row of the write now begun. It sends
 * nothing, so an error of it leaves nothing made by this call; an UnsettledError leaves open what the earlier run made.
 */
async function started<T>(w: Writer, identity: string, action: string, target: string, details0: Details, once?: Once<T>, owner?: string): Promise<{ was: T } | { id: number; details: Details }> {
  let repeats: number | undefined;
  // An effect no earlier send can have reached GitHub with (EffectSend) has no earlier write to look for.
  if (once && sending.getStore()?.mayHaveSent !== false) {
    const before = await madeBefore(w, action, target, once);
    if (before && "done" in before) {
      console.log(`${action} on ${target}: made by an earlier run, not made again`);
      return { was: once.replay(before.done) };
    }
    if (before && once.find) {
      try {
        const found = await once.find(before.unknown.at, await loadTakenWrites(w.db, { target, action, since: before.unknown.at }));
        if (found) {
          const { error: _, ...was } = before.unknown.details;
          const d = { ...was, ...found, state: "done" };
          await finishWrite(w.db, before.unknown.id, d);
          console.log(`${action} on ${target}: made by an earlier run (found on GitHub), not made again`);
          return { was: once.replay(d) };
        }
      } catch (e) {
        throw new UnsettledError(`${action} on ${target} may have been made by an earlier run and its outcome could not be read: ${oneLine(String((e as Error).message ?? e))}`, { cause: e });
      }
    }
    if (before && before.unknown.details.state === "started") {
      repeats = before.unknown.id;
      console.log(`${action} on ${target}: an earlier run began it with an unknown outcome (audit row ${repeats}); made again`);
    }
  }
  const details = { ...details0, identity, ...jobOf(), ...(once && { writeKey: once.key }), ...(repeats !== undefined && { repeats }) };
  effect("github-write");
  return { id: await begin(w, action, target, details, owner), details };
}

/**
 * Records the row first, runs the write, then marks the row done with `view`'s extra details or failed with the error. In an
 * effect's send (EffectSend) the final details are held for the outbox's settle instead, which records them (finish), except a
 * failure naming a secondary rate limit, which is recorded at once.
 * With `once`, a write the job's earlier run made is not made again: its recorded result, or what GitHub shows of it, is returned.
 * An error from before the request is marked unsent; one of the bookkeeping after it is not.
 */
async function recorded<T>(w: Writer, identityOf: string | Promise<string>, action: string, target: string, details0: Details, f: () => Promise<T>, view?: (r: T) => Details, failure?: (r: T) => string | null, once?: Once<T>, /** The pacing key's owner when the target's repo has no `repos` row. */ owner?: string): Promise<T> {
  let begun: Awaited<ReturnType<typeof started<T>>>;
  try {
    begun = await started(w, await identityOf, action, target, details0, once, owner);
  } catch (e) {
    throw e instanceof UnsettledError ? e : markUnsent(e);
  }
  if ("was" in begun) return begun.was;
  const { id, details } = begun;
  let r: T;
  try {
    r = await f();
  } catch (e) {
    await finish(w, id, isUnsent(e) ? { ...details, sent: false } : details, oneLine(String((e as Error).message ?? e)));
    throw e;
  }
  const bad = failure?.(r) ?? null;
  // What is known not to have gone out is recorded as such: a later run makes the write without looking for it.
  if (bad !== null) await finish(w, id, (r as { sent?: false } | undefined)?.sent === false ? { ...details, sent: false } : details, bad);
  else await finish(w, id, { ...details, ...view?.(r) });
  return r;
}

/**
 * A paced write that leaves no audit row of its own: a check run's live output, which one run writes many times. It waits for
 * the pacing budget like every other write and counts toward it (beginPacedWrite). Only a failure leaves an audit row, so the
 * write log shows it and a secondary rate limit pauses the key.
 */
async function unaudited(w: Writer, identity: string, action: string, target: string, details: Details, f: () => Promise<ExecResult>, failure: (r: ExecResult) => string | null): Promise<ExecResult> {
  const clock = w.now ?? Date.now;
  const sleep = w.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const owner = paceOwner(identity, target);
  const unpaced = !CONTENT_ACTIONS.has(action);
  const pace = identity.startsWith("user:") || unpaced ? null : { identity, owner, bulk: BULK_ACTIONS.has(action) };
  const t0 = clock();
  refuseEnded();
  for (;;) {
    if (gate().stoppedWhy !== null) return await park();
    if (!pace) break;
    const now = clock();
    const r = await beginPacedWrite(w.db, { at: new Date(now).toISOString(), pace });
    if ("ok" in r) break;
    if (now - t0 + r.wait > PACE_MAX_WAIT_MS) throw new WritePacedError(`${identity} on ${owner || "all owners"}`, r.wait);
    await sleep(r.wait);
  }
  // A write with no audit row takes the send's open effect claim on its own first.
  const c = sending.getStore()?.claim;
  if (c?.state === "lost") throw new EffectClaimLostError(`${action} on ${target}: its effect is another run's`);
  if (c?.state === "open") {
    c.state = await retryRows(w.db, () => w.db.write(() => c.take(), { rows: true })) ? "taken" : "lost";
    if (c.state === "lost") throw new EffectClaimLostError(`${action} on ${target}: its effect is another run's`);
  }
  effect("github-write");
  const r = await f();
  const bad = failure(r);
  if (bad !== null) {
    const d = { ...details, identity, ...jobOf(), ...(pace || (unpaced && !identity.startsWith("user:") && SECONDARY_LIMIT.test(bad)) ? { paceOwner: owner } : {}) };
    const row = await beginWrite(w.db, { at: new Date(clock()).toISOString(), login: w.login, action, target, details: d, pace: null });
    if ("id" in row) await finishWrite(w.db, row.id, { ...d, state: "failed", error: bad });
  }
  return r;
}

// ---- GraphQL mutations ------------------------------------------------------

const CLOSE_ISSUE = `mutation($id: ID!) { closeIssue(input: { issueId: $id }) { clientMutationId } }`;
const CLOSE_ISSUE_AS = `mutation($id: ID!, $reason: IssueClosedStateReason!) { closeIssue(input: { issueId: $id, stateReason: $reason }) { clientMutationId } }`;
const CLOSE_ISSUE_DUPLICATE = `mutation($id: ID!, $reason: IssueClosedStateReason!, $dup: ID!) { closeIssue(input: { issueId: $id, stateReason: $reason, duplicateIssueId: $dup }) { clientMutationId } }`;
const CLOSE_PR = `mutation($id: ID!) { closePullRequest(input: { pullRequestId: $id }) { clientMutationId } }`;
/** The item as an assignment left it, so the mirror can take the change without reading the item again (src/github/claim.ts). */
const ASSIGNED = `assignable { ... on Issue { updatedAt assignees(first: 5) { nodes { login } } } ... on PullRequest { updatedAt assignees(first: 5) { nodes { login } } } }`;
const ASSIGN = `mutation($id: ID!, $user: ID!) {
  addAssigneesToAssignable(input: { assignableId: $id, assigneeIds: [$user] }) { ${ASSIGNED} }
}`;
const UNASSIGN = `mutation($id: ID!, $user: ID!) {
  removeAssigneesFromAssignable(input: { assignableId: $id, assigneeIds: [$user] }) { ${ASSIGNED} }
}`;
const TRANSFER_ISSUE = `mutation($id: ID!, $repo: ID!) { transferIssue(input: { issueId: $id, repositoryId: $repo }) { issue { url number } } }`;
const CREATE_LABEL = `mutation($input: CreateLabelInput!) { createLabel(input: $input) { label { id } } }`;
const DISMISS_REVIEW = `mutation($id: ID!, $message: String!) { dismissPullRequestReview(input: { pullRequestReviewId: $id, message: $message }) { pullRequestReview { state } } }`;

/** One aliased `addLabelsToLabelable` per item, with variables `i<k>` (node id) and `l<k>` (label ids). */
export function addLabelsMutation(count: number): string {
  const ks = Array.from({ length: count }, (_, k) => k);
  const decl = ks.flatMap((k) => [`$i${k}: ID!`, `$l${k}: [ID!]!`]);
  // The item as the write left it, so the mirror can take the change without reading the item again (src/labels/github.ts).
  const after = "updatedAt labels(first: 100) { nodes { name } }";
  const body = ks.map((k) => `m${k}: addLabelsToLabelable(input: {labelableId: $i${k}, labelIds: $l${k}}) { labelable { ... on Issue { ${after} } ... on PullRequest { ${after} } } }`);
  return `mutation(${decl.join(", ")}) { ${body.join("\n")} }`;
}

export type ItemRef = { repo: string; number: number; id: string };

export type CloseReason = "COMPLETED" | "NOT_PLANNED" | "DUPLICATE";
export type CloseHow = CloseReason | { reason: CloseReason; /** Node id of the kept issue (DUPLICATE only). */ duplicateOf?: string; /** Ref of the kept item, recorded in the audit details. */ keptRef?: string };

/** The reason for closing a duplicate of `kept`: GitHub links duplicates to issues only, so a kept PR gives NOT_PLANNED. */
export function duplicateClose(kept: { id: string; pr: boolean }, keptRef?: string): CloseHow {
  return kept.pr ? "NOT_PLANNED" : { reason: "DUPLICATE", duplicateOf: kept.id, keptRef };
}

/** Closes an issue or PR. Issues get a state reason; a DUPLICATE close that GitHub rejects is retried once as NOT_PLANNED. */
export async function closeItem(w: Writer, g: Grant, q: Querier, item: ItemRef & { pr: boolean }, details: Details = {}, how?: CloseHow): Promise<void> {
  covers(g, item.repo, item.number);
  q = await laneQuery(w, g, q, "close");
  const o = typeof how === "string" ? { reason: how } as Exclude<CloseHow, string> : how;
  // GitHub has a state reason for issues only.
  const reason = o && !item.pr ? o.reason : undefined;
  const duplicateOf = reason === "DUPLICATE" ? o?.duplicateOf : undefined;
  const d0 = reason ? { ...details, reason, ...(o?.keptRef ? { kept: o.keptRef } : {}) } : details;
  let fellBack = false;
  await recorded(w, idOf(w, g, "close"), "act-close", refOf(item.repo, item.number), d0, async () => {
    if (item.pr) return q.query(CLOSE_PR, { id: item.id });
    if (!reason) return q.query(CLOSE_ISSUE, { id: item.id });
    if (reason !== "DUPLICATE") return q.query(CLOSE_ISSUE_AS, { id: item.id, reason });
    try {
      return await q.query(duplicateOf ? CLOSE_ISSUE_DUPLICATE : CLOSE_ISSUE_AS, duplicateOf ? { id: item.id, reason, dup: duplicateOf } : { id: item.id, reason });
    } catch (e) {
      if (!/validat|stateReason|duplicateIssueId|IssueClosedStateReason|argument/i.test(String((e as Error).message ?? e))) throw e;
      fellBack = true;
      return q.query(CLOSE_ISSUE_AS, { id: item.id, reason: "NOT_PLANNED" });
    }
  }, () => (fellBack ? { reason: "NOT_PLANNED", requestedReason: "DUPLICATE", fallback: "GitHub rejected DUPLICATE" } : {}));
}

/** The assignees and update time GitHub answered an assignment with; a field it did not give is null. */
export type AssignApplied = { assignees: string[] | null; updatedAt: string | null };

const assignedOf = (d: unknown, field: string): AssignApplied => {
  const a = (d as Record<string, { assignable?: { updatedAt?: unknown; assignees?: { nodes?: ({ login?: unknown } | null)[] } } | null } | null> | null)?.[field]?.assignable;
  const nodes = a?.assignees?.nodes;
  return { assignees: Array.isArray(nodes) ? nodes.flatMap((x) => (typeof x?.login === "string" ? [x.login] : [])) : null, updatedAt: typeof a?.updatedAt === "string" ? a.updatedAt : null };
};

export async function assignTo(w: Writer, g: Grant, q: Querier, item: ItemRef, user: { id: string; login: string }, details: Details = {}): Promise<AssignApplied> {
  covers(g, item.repo, item.number);
  q = await laneQuery(w, g, q);
  return assignedOf(await recorded(w, idOf(w, g), "assign", refOf(item.repo, item.number), { ...details, assignee: user.login }, () => q.query(ASSIGN, { id: item.id, user: user.id })), "addAssigneesToAssignable");
}

export async function unassignFrom(w: Writer, g: Grant, q: Querier, item: ItemRef, user: { id: string; login: string }, details: Details = {}): Promise<AssignApplied> {
  covers(g, item.repo, item.number);
  q = await laneQuery(w, g, q);
  return assignedOf(await recorded(w, idOf(w, g), "unassign", refOf(item.repo, item.number), { ...details, assignee: user.login }, () => q.query(UNASSIGN, { id: item.id, user: user.id })), "removeAssigneesFromAssignable");
}

export async function transferIssue(w: Writer, g: Grant, gTo: Grant, q: Querier, item: ItemRef, to: { repo: string; id: string }, details: Details = {}): Promise<string> {
  covers(g, item.repo, item.number);
  covers(gTo, to.repo);
  // The move needs both repositories.
  q = await laneQuery(w, g, q, "other", { also: [to.repo] });
  const r = await recorded(w, idOf(w, g), "act-transfer", refOf(item.repo, item.number), { ...details, to: to.repo },
    () => q.query(TRANSFER_ISSUE, { id: item.id, repo: to.id }) as Promise<{ transferIssue?: { issue?: { url?: string } } }>,
    (x) => ({ url: x.transferIssue?.issue?.url ?? undefined }), undefined,
    { key: onceKey(to.repo), replay: (d) => ({ transferIssue: { issue: { url: typeof d.url === "string" ? d.url : "" } } }) });
  return r.transferIssue?.issue?.url ?? "";
}

/**
 * Dismisses a review on a PR with a message (GraphQL dismissPullRequestReview), under a grant for that PR at `head`: a live read
 * that finds the PR anywhere else refuses it, so a dismissal never lands on code its proof did not read. Made once per job and
 * review (a review already dismissed is not dismissed again). Audited as `core-dismiss-review`.
 */
export async function ghDismissReview(w: Writer, g: Guarded<"dismiss-review">, q: Querier, live: Live, o: { repo: string; number: number; reviewId: string; head: string; message: string }, note: Note, details: Details = {}): Promise<{ state: string | null } | { refused: string }> {
  covers(g, o.repo, o.number);
  if (g.action.kind !== "dismiss-review") throw new Error(`a grant for ${g.action.kind} does not allow dismissing a review`);
  if (g.head !== o.head) throw new Error(`the grant holds ${o.repo}#${o.number} at ${g.head.slice(0, 7)}, not ${o.head.slice(0, 7)}`);
  const read = await live(o.repo, o.number);
  if (!read || read.state !== "OPEN") return { refused: `${o.repo}#${o.number}: ${read ? `no longer open on GitHub (${read.state.toLowerCase()})` : "GitHub returned no such PR"}` };
  if (read.head !== o.head) return { refused: `${o.repo}#${o.number}: the head moved from ${o.head.slice(0, 7)} to ${read.head.slice(0, 7)}` };
  const message = posted(note, o.message);
  q = await laneQuery(w, g, q);
  const r = await recorded(w, idOf(w, g), "core-dismiss-review", refOf(o.repo, o.number), { ...details, review: o.reviewId, head: o.head, text: message },
    () => q.query(DISMISS_REVIEW, { id: o.reviewId, message }) as Promise<{ dismissPullRequestReview?: { pullRequestReview?: { state?: string } | null } | null }>,
    (x) => ({ state: x.dismissPullRequestReview?.pullRequestReview?.state ?? null }), undefined,
    { key: onceKey(o.reviewId), replay: (d) => ({ dismissPullRequestReview: { pullRequestReview: { state: typeof d.state === "string" ? d.state : "DISMISSED" } } }) });
  return { state: r.dismissPullRequestReview?.pullRequestReview?.state ?? null };
}

export async function createLabel(w: Writer, g: GuardedRepo, q: Querier, repo: string, repoId: string, label: { name: string; color: string; description: string }, retry: Retry = direct, details: Details = {}): Promise<void> {
  covers(g, repo);
  q = await laneQuery(w, g, q);
  await recorded(w, idOf(w, g), "label-create", repo, { ...details, name: label.name }, () => retry(() => q.query(CREATE_LABEL, { input: { repositoryId: repoId, ...label } })));
}

export type LabelWrite = { number: number; id: string; labelIds: string[]; names: string[]; /** The guard that let this item's labels through (an item grant, or the repo grant of a conversation card). */ g: GuardedItem | GuardedRepo };

/** An item whose labels were added, with its labels and update time as GitHub answered the write (null when it gave none). */
export type LabelApplied = { number: number; labels: string[] | null; updatedAt: string | null };

/** Adds labels to several items in one request. One row per item: labelled with the names, or the failure. Returns the items that succeeded. */
export async function addLabels(w: Writer, q: Querier, repo: string, items: LabelWrite[], retry: Retry = direct, details: Details = {}): Promise<LabelApplied[]> {
  for (const it of items) covers(it.g, repo, it.number);
  // Items of different lanes go out in separate requests, each with its own token.
  const app = await filterSeq(items, async (it) => await inAppLane(w, it.g));
  if (app.length > 0 && app.length < items.length) {
    const first = await addLabels(w, q, repo, app, retry, details);
    return [...first, ...(await addLabels(w, q, repo, await filterSeq(items, async (it) => !await inAppLane(w, it.g)), retry, details))];
  }
  if (app.length > 0) q = await laneQuery(w, items[0]!.g, q);
  const vars: Record<string, unknown> = {};
  items.forEach((it, k) => { vars[`i${k}`] = it.id; vars[`l${k}`] = it.labelIds; });
  const det = async (it: LabelWrite): Promise<Details> => ({ ...details, labels: it.names, identity: await idOf(w, it.g), ...jobOf() });
  const ids: number[] = [];
  // Paced or stopped partway: the rows already added were never sent.
  const unsent = async (): Promise<void> => {
    for (const id of ids) untrack(id);
    await abandonWrites(w.db, ids);
  };
  const dets = await mapSeq(items, det);
  try {
    effect("github-write");
    await beginMany(w, "labels-apply", items.map((it, k) => ({ target: refOf(repo, it.number), details: dets[k]! })), ids, unsent);
  } catch (e) {
    await unsent();
    throw e;
  }
  let d: Record<string, unknown> | null;
  try {
    d = await retry(() => q.query(addLabelsMutation(items.length), vars));
  } catch (e) {
    const msg = oneLine(String((e as Error).message ?? e));
    await finishMany(w, items.map((_, k) => ({ id: ids[k]!, details: dets[k]!, error: msg })));
    throw e;
  }
  const done: LabelApplied[] = [];
  const ends: { id: number; details: Details; error?: string }[] = [];
  items.forEach((it, k) => {
    const m = d?.[`m${k}`] as { labelable?: { updatedAt?: unknown; labels?: { nodes?: ({ name?: unknown } | null)[] } } | null } | null | undefined;
    if (m !== null && m !== undefined) {
      const l = m.labelable;
      done.push({ number: it.number, labels: Array.isArray(l?.labels?.nodes) ? l.labels.nodes.flatMap((x) => (typeof x?.name === "string" ? [x.name] : [])) : null, updatedAt: typeof l?.updatedAt === "string" ? l.updatedAt : null });
      ends.push({ id: ids[k]!, details: dets[k]! });
    } else ends.push({ id: ids[k]!, details: dets[k]!, error: "GitHub did not apply the labels" });
  });
  await finishMany(w, ends);
  return done;
}

// ---- gh commands -------------------------------------------------------------

const GH_URL = /https:\/\/github\.com\/\S+/;

/** The page URL of what a gh write made: the `html_url` of an API answer, else the URL gh printed. */
const urlOf = (stdout: string): string | undefined => {
  try {
    const u = (JSON.parse(stdout) as { html_url?: unknown } | null)?.html_url;
    if (typeof u === "string") return u;
  } catch { /* not JSON */ }
  return stdout.match(GH_URL)?.[0];
};

/** The result of a gh write the job made before it resumed: success, with the URL gh printed. */
const ghReplay = (d: Details): ExecResult => ({ code: 0, stdout: typeof d.url === "string" ? `${d.url}\n` : "", stderr: "" });

/** `gh` as a read that throws when it fails. */
const ghRead = (exec: Exec): GhRead => async (args) => {
  const r = await exec("gh", args);
  if (r.code !== 0) throw new Error(oneLine(r.stderr || r.stdout) || `exit code ${r.code}`);
  return r.stdout;
};

/** `once`: the key of a creating write, made once per job (Once), with other keys the earlier run may have made it under, or how to find it on GitHub. */
async function viaGh(w: Writer, identity: string | Promise<string>, exec: Exec, action: string, target: string, details: Details, args: string[], input?: string, once?: string | Pick<Once<ExecResult>, "key" | "also" | "lasting" | "find">): Promise<ExecResult> {
  return recorded(w, identity, action, target, details, async () => {
    const legacy = await identity === "legacy";
    return exec("gh", args, input === undefined && !legacy ? undefined : { ...(input === undefined ? {} : { input }), ...(legacy ? { inherit: true } : {}) });
  },
    (r) => ({ url: urlOf(r.stdout) }),
    (r) => (r.code === 0 ? null : oneLine(r.stderr || r.stdout) || `exit code ${r.code}`),
    once === undefined ? undefined : typeof once === "string" ? { key: once, replay: ghReplay } : { ...once, replay: ghReplay });
}

/**
 * `action` is the audit action of the caller's stage. With `stored` the comment is posted through the REST API, so `stdout` is the
 * comment as GitHub stored it (JSON), and `before` is the item's update time read just before the post (null when that read
 * failed or the write was made by an earlier run), for the mirror (src/prstatus/write.ts).
 */
export async function ghComment(w: Writer, g: CommentGrant, exec: Exec, action: string, o: { repo: string; number: number; pr: boolean; stored?: boolean }, note: Note, text: string, details: Details = {}): Promise<ExecResult & { before?: string | null }> {
  covers(g, o.repo, o.number);
  exec = await laneExec(w, g, exec);
  const body = posted(note, text);
  let before: string | null = null;
  const lane = exec;
  const post: Exec = !o.stored ? exec : async (cmd, args, opts) => {
    const r = await lane("gh", ["api", `repos/${slugOf(o.repo)}/issues/${o.number}`, "--jq", ".updated_at"], opts?.inherit ? { inherit: true } : undefined);
    before = r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
    return lane(cmd, args, opts);
  };
  const r = await viaGh(w, idOf(w, g), post, action, refOf(o.repo, o.number), { ...details, text: body },
    o.stored ? ["api", "-X", "POST", `repos/${slugOf(o.repo)}/issues/${o.number}/comments`, "-F", "body=@-"] : [o.pr ? "pr" : "issue", "comment", String(o.number), "--repo", `${slugOf(o.repo)}`, "--body-file", "-"], body,
    { key: onceKey(body, ...answered(details)), lasting: answersOne(details), find: async (since, taken) => { const url = await commentMade(ghRead(exec), { repo: o.repo, number: o.number, body, since, mine: await byUs(w.db), taken }); return url === null ? null : { url }; } });
  return o.stored ? { ...r, before } : r;
}

/**
 * Posts a review that ran on its author's own restricted Task Runner as that author (src/remote/restricted.ts): only under a grant
 * made as the author (`user:<login>`) and only on the user transport the caller supplies (`userExec`: the author's GitHub App user
 * token as GH_TOKEN and none of the box's or the app's, src/github/user-lane.ts laneOf), never the app's or the box account's, under
 * either GitHub identity. Refused, unsent, without one. The audit row records the author's identity.
 */
export async function ghOwnReview(w: Writer, g: CommentGrant, userExec: Exec | null, action: string, o: { repo: string; number: number; pr: boolean }, note: Note, text: string, details: Details = {}): Promise<ExecResult> {
  covers(g, o.repo, o.number);
  const identity = identityFor(g, "own-review");
  if (!identity.startsWith("user:")) throw markUnsent(new Error(`${o.repo}#${o.number}: a review run on its author's Task Runner is posted only as its author`));
  if (!userExec) throw markUnsent(new Error(`${o.repo}#${o.number}: no posting authorization of ${identity.slice(5)}`));
  const body = posted(note, text);
  return viaGh(w, identity, userExec, action, refOf(o.repo, o.number), { ...details, text: body },
    [o.pr ? "pr" : "issue", "comment", String(o.number), "--repo", `${slugOf(o.repo)}`, "--body-file", "-"], body);
}

/** Replaces the body of a comment we posted (`commentId` is the number in its `#issuecomment-` URL). */
export async function ghEditComment(w: Writer, g: CommentGrant, exec: Exec, action: string, o: { repo: string; number: number; commentId: string }, note: Note, text: string, details: Details = {}): Promise<ExecResult> {
  covers(g, o.repo, o.number);
  exec = await laneExec(w, g, exec);
  const body = posted(note, text);
  return viaGh(w, idOf(w, g), exec, action, refOf(o.repo, o.number), { ...details, text: body, comment: o.commentId },
    ["api", "-X", "PATCH", `repos/${slugOf(o.repo)}/issues/comments/${o.commentId}`, "-F", "body=@-"], body);
}

/** Replaces an issue's title and body (`gh issue edit`); `action` is the audit action of the caller's stage. */
export async function ghEditIssue(w: Writer, g: Grant, exec: Exec, action: string, o: { repo: string; number: number; title: string; body: string }, note: Note, details: Details = {}): Promise<ExecResult> {
  covers(g, o.repo, o.number);
  exec = await laneExec(w, g, exec);
  const body = posted(note, o.body), title = scrub(o.title);
  return viaGh(w, idOf(w, g), exec, action, refOf(o.repo, o.number), { ...details, title, text: body },
    ["issue", "edit", String(o.number), "--repo", `${slugOf(o.repo)}`, "--title", title, "--body-file", "-"], body);
}

/**
 * Edits the title and description of one of AutoCraft's own PRs (a fix's description-only parts, effect `pr-description`). The PR
 * is read live first: one whose author is not AutoCraft's is refused. An edit whose text is not in the body once is left out
 * (editedBody, src/github/edited-body.ts) and named in `left`; the other edits and the title are still made, and when none can
 * be made the call is refused. The rest of the body, its note line and line ends included, stays as it is, and only the new texts are scrubbed; an edit
 * already made is not made again, and with nothing left to change nothing is sent. Audited as `core-pr-description`.
 */
export async function ghEditOwnPr(w: Writer, g: GuardedItem, exec: Exec, o: { repo: string; number: number; title?: string; edits: readonly { old: string; new: string }[] }, details: Details = {}): Promise<(ExecResult & { left?: string[] }) | { refused: string } | { unchanged: string }> {
  covers(g, o.repo, o.number);
  exec = await laneExec(w, g, exec);
  const ref = refOf(o.repo, o.number);
  const read = await exec("gh", ["api", `repos/${slugOf(o.repo)}/pulls/${o.number}`]);
  if (read.code !== 0) return read;
  let pr: { user?: { login?: string } | null; title?: string; body?: string | null };
  try { pr = JSON.parse(read.stdout) as typeof pr; } catch { return { code: 1, stdout: "", stderr: `${ref}: GitHub's answer for the pull request is not JSON`, sent: false }; }
  const author = pr.user?.login ?? null;
  if (!(await ownLoginTest(w.db, o.repo))(author)) return { refused: `${ref}: its author ${author ?? "(unknown)"} is not AutoCraft, so its description is not edited` };
  const body = pr.body ?? "";
  const edited = editedBody(body, o.edits.map((e) => ({ old: e.old, new: scrub(e.new) })));
  const title = o.title ? scrub(o.title) : undefined;
  const patch: { title?: string; body?: string } = {
    ...(title && title !== pr.title && { title }),
    ...(edited.body !== body && { body: edited.body }),
  };
  if (!Object.keys(patch).length) return edited.skipped.length ? { refused: `${ref}: ${edited.skipped.join("; ")}` } : { unchanged: `${ref}: the description already says it` };
  const sent = await viaGh(w, idOf(w, g), exec, "core-pr-description", ref, { ...details, ...patch, ...(edited.skipped.length && { skipped: edited.skipped }) },
    ["api", "-X", "PATCH", `repos/${slugOf(o.repo)}/pulls/${o.number}`, "--input", "-"], JSON.stringify(patch));
  return edited.skipped.length ? { ...sent, left: edited.skipped } : sent;
}

/** Opens a PR from the pipeline's own branch; `draft` opens it as a draft. */
export async function ghOpenPr(w: Writer, g: Grant, exec: Exec, action: string, o: { repo: string; target: string; base: string; head: string; title: string; body: string; draft?: boolean }, note: Note, details: Details = {}): Promise<ExecResult> {
  opensOwnPr(g, o.repo);
  exec = await laneExec(w, g, exec);
  const body = posted(note, o.body);
  // GitHub keeps one open PR per head and base: a resumed job's PR is the one its earlier run opened, whatever the text.
  return viaGh(w, idOf(w, g), exec, action, o.target, { ...details, text: body, ...(o.draft && { draft: true }) },
    ["pr", "create", "--repo", `${slugOf(o.repo)}`, "--base", o.base, "--head", o.head, "--title", scrub(o.title), "--body-file", "-", ...(o.draft ? ["--draft"] : [])], body, onceKey(o.repo, o.base, o.head));
}

export async function ghClosePr(w: Writer, g: Grant, exec: Exec, o: { repo: string; number: number }, note: Note, text: string, details: Details = {}): Promise<ExecResult> {
  covers(g, o.repo, o.number, { closeOwn: true });
  exec = await laneExec(w, g, exec, "close");
  const comment = posted(note, text);
  return viaGh(w, idOf(w, g, "close"), exec, "batch-pr-close", refOf(o.repo, o.number), { ...details, text: comment },
    ["pr", "close", String(o.number), "--repo", `${slugOf(o.repo)}`, "--comment", comment], undefined, onceKey(comment));
}

/**
 * Closes a fork's PR AutoCraft carries in a pull request of its own (src/item/carry.ts), with a comment that links it, only while it
 * is still at the carried `head`: a live read that finds it open at another head refuses the close (someone pushed, and the work
 * goes on there). Under the repo grant of the PR's merge, which the carry serves.
 */
export async function ghCloseCarried(w: Writer, g: GuardedRepo, exec: Exec, live: Live, o: { repo: string; number: number; head: string }, note: Note, text: string, details: Details = {}): Promise<ExecResult | { refused: string }> {
  covers(g, o.repo, o.number);
  if (g.need !== "merge") throw new Error(`a grant for ${g.need ?? "no approval"} does not allow closing a carried pull request`);
  if (!/^[0-9a-f]{40,64}$/.test(o.head)) throw new Error("a carried pull request is closed only at its carried head");
  const read = await live(o.repo, o.number);
  if (read && read.state === "OPEN" && read.head !== o.head) return { refused: `${o.repo}#${o.number}: the head moved from ${o.head.slice(0, 7)} to ${read.head.slice(0, 7)}` };
  exec = await laneExec(w, g, exec, "close");
  const comment = posted(note, text);
  return viaGh(w, idOf(w, g, "close"), exec, "carry-close", refOf(o.repo, o.number), { ...details, text: comment, head: o.head },
    ["pr", "close", String(o.number), "--repo", `${slugOf(o.repo)}`, "--comment", comment], undefined, onceKey(comment, o.head));
}

/** The merge train's integration branches (src/data/merge/train.ts openBurst): `integration-<repo>-<yyyymmdd>-<n>`. */
const INTEGRATION_BRANCH = /^integration-[A-Za-z0-9._-]+-\d{8}-\d+$/;

/**
 * Deletes one of the pipeline's own branches (`autocraft/…`, or a merge train car's integration branch) of `remote`: the base
 * repository on the app identity, else the pipeline account's fork. A branch that is gone already counts as deleted.
 */
export async function ghDeleteOwnBranch(w: Writer, g: GuardedRepo, exec: Exec, o: { repo: string; remote: string; branch: string }, details: Details = {}, action = "branch-delete"): Promise<ExecResult> {
  // An ended car's branch is cleanup of AutoCraft's own, as closing the car's PR is: a close-own grant covers it.
  covers(g, o.repo, undefined, INTEGRATION_BRANCH.test(o.branch) ? { closeOwn: true } : {});
  if (!(/^autocraft\/[A-Za-z0-9._/-]+$/.test(o.branch) || INTEGRATION_BRANCH.test(o.branch)) || o.branch.includes("..")) throw new Error("not one of the pipeline's own branches");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/.test(o.remote)) throw new Error("the branch's repository is not owner/name");
  exec = await laneExec(w, g, exec);
  const gone: ExecResult = { code: 0, stdout: "gone", stderr: "" };
  return recorded(w, idOf(w, g), action, `${o.repo}:${o.branch}`, { ...details, branch: o.branch, remote: o.remote },
    async () => {
      const r = await exec("gh", ["api", "-X", "DELETE", `repos/${o.remote}/git/refs/heads/${o.branch}`]);
      return r.code !== 0 && /HTTP 404|HTTP 422|Reference does not exist/i.test(`${r.stderr} ${r.stdout}`) ? gone : r;
    },
    (r) => (r.stdout === "gone" ? { gone: true } : {}),
    (r) => (r.code === 0 ? null : oneLine(r.stderr || r.stdout) || `exit code ${r.code}`));
}

/** GitHub refused the request for good: a 403 that is not a rate limit, a 404 or a 422. Retrying the same request cannot succeed. */
export const refusedForGood = (r: ExecResult): boolean => {
  const status = httpStatus(r);
  if (status === 403) return !/rate limit|abuse|secondary|retry-after/i.test(`${r.stderr} ${r.stdout}`);
  return status === 404 || status === 422;
};

/** Creates the pipeline account's fork of `repo` when it has none. */
export async function ghFork(w: Writer, g: GuardedRepo, exec: Exec, repo: string, details: Details = {}): Promise<ExecResult> {
  covers(g, repo);
  // An app has no account to own a fork: its branches go to the base repository (forkOf returns it), so no fork is made.
  if (await inAppLane(w, g)) return Promise.resolve({ code: 1, stdout: "", stderr: "app identity: the app has no fork; push to the base repository" });
  return viaGh(w, idOf(w, g), exec, "fork-create", repo, details, ["repo", "fork", `${slugOf(repo)}`, "--clone=false"]);
}

/** `clear`: GitHub refused the request or it never went out, so no issue can exist. Otherwise the outcome is unknown (a timeout, a lost response, a success without a URL, an answer that could not be recorded). */
export class IssueError extends Error {
  clear: boolean;
  /** Nothing was made and a later run may simply try again: the write pacing (WritePacedError) or a rate limit of GitHub held the create back, or it failed before its request. */
  later: boolean;
  /** Nothing was sent: something before the request failed (`noAccess`: the installation does not reach the repo), or GitHub's rate limit refused it. */
  unsent: boolean;
  noAccess: boolean;
  /** This call sent nothing: whether an earlier try made the issue is not known (UnsettledError). */
  unsettled: boolean;
  constructor(message: string, clear: boolean, later = false, o: { unsent?: boolean; noAccess?: boolean; unsettled?: boolean } = {}) {
    super(message); this.clear = clear; this.later = later; this.unsent = o.unsent ?? false; this.noAccess = o.noAccess ?? false; this.unsettled = o.unsettled ?? false;
  }
}

/**
 * What a create that threw says about the issue. Only an error from before the request (marked unsent, the pacing's included) shows that this
 * call made none: anything else may have come after GitHub made it, a failed write of the audit row included.
 */
function issueErrorOf(e: unknown): IssueError {
  const unsent = isUnsent(e), unsettled = e instanceof UnsettledError;
  return new IssueError(oneLine(String((e as Error).message ?? e)), unsent, unsent && !(e instanceof AppNoAccessError), { unsent, noAccess: (unsettled ? e.cause : e) instanceof AppNoAccessError, unsettled });
}

/** The same of a create whose command failed. */
function issueFailed(r: ExecResult): IssueError {
  const m = oneLine(r.stderr || r.stdout) || `exit code ${r.code}`;
  const unsent = r.sent === false || rateLimited(m);
  return new IssueError(m, unsent || refusedWrite(m), rateLimited(m), { unsent });
}

/**
 * Opens an issue; returns its number and URL. Throws an IssueError when `gh` fails or prints no issue URL; `clear` tells
 * whether the failure certainly left no issue behind. `target` is the item the issue follows up.
 */
export async function createIssue(w: Writer, g: Grant, exec: Exec, o: { repo: string; target: string; title: string; body: string; /** The audit action; the post-merge step's by default. */ action?: string; /** Labels the issue gets; each must exist in the repo (ensureLabel). */ labels?: string[] }, note: Note, details: Details = {}): Promise<{ number: number; url: string }> {
  covers(g, o.repo);
  const body = posted(note, o.body);
  let r: ExecResult;
  try {
    const run = await laneExec(w, g, exec);
    r = await viaGh(w, idOf(w, g), run, o.action ?? "postmerge-file", o.target, { ...details, title: scrub(o.title), text: body },
      ["issue", "create", "--repo", `${slugOf(o.repo)}`, "--title", scrub(o.title), ...(o.labels ?? []).flatMap((l) => ["--label", l]), "--body-file", "-"], body,
      { key: onceKey(o.repo, scrub(o.title), body), find: async (since, taken) => { const made = await issueMade(ghRead(run), { repo: o.repo, title: scrub(o.title), body, since, mine: await byUs(w.db), taken }); return made === null ? null : { url: made.url }; } });
  } catch (e) {
    throw issueErrorOf(e);
  }
  const url = r.stdout.match(/https:\/\/github\.com\/\S+\/issues\/(\d+)/);
  if (r.code !== 0) throw issueFailed(r);
  if (!url) throw new IssueError(oneLine(r.stderr || r.stdout) || "gh printed no issue URL", false);
  return { number: Number(url[1]), url: url[0] };
}

/** Creates a label in the repo, or updates its colour and description when it exists (`gh label create --force`); audited as `label-create`. Throws when gh fails. */
export async function ensureLabel(w: Writer, g: GuardedRepo, exec: Exec, o: { repo: string; name: string; color: string; description: string }): Promise<void> {
  covers(g, o.repo);
  const run = await laneExec(w, g, exec);
  const r = await viaGh(w, idOf(w, g), run, "label-create", o.repo, { name: o.name },
    ["label", "create", o.name, "--repo", `${slugOf(o.repo)}`, "--color", o.color, "--description", o.description, "--force"]);
  if (r.code !== 0) throw new Error(oneLine(r.stderr || r.stdout) || `exit code ${r.code}`);
}

/** `found`: an earlier press made the issue and lost its answer; when that press's write began. */
export type FiledIssue = { number: number; url: string; found?: string };

/**
 * Opens an issue as a Discord reporter (the person's own token is in `exec`'s environment): audited under their GitHub
 * login as `discord-issue-open`, with the URL and number but not the text. Throws an IssueError like createIssue.
 */
/** Files an issue with a Discord reporter's own token; `w.login` is the reporter's GitHub login. */
export async function createReporterIssue(w: Writer, exec: Exec, o: { repo: string; title: string; body: string }): Promise<FiledIssue> {
  let r: ExecResult;
  let found: string | undefined;
  try {
    r = await recorded(w, `user:${w.login}`, "discord-issue-open", o.repo, {}, () => exec("gh", ["issue", "create", "--repo", slugOf(o.repo), "--title", o.title, "--body-file", "-"], { input: o.body }),
      (x) => { const m = x.stdout.match(/https:\/\/github\.com\/\S+\/issues\/(\d+)/); return m ? { url: m[0], number: Number(m[1]) } : {}; },
      (x) => (x.code === 0 && /https:\/\/github\.com\/\S+\/issues\/\d+/.test(x.stdout) ? null : oneLine(x.stderr || x.stdout) || `exit code ${x.code}`),
      { key: onceKey(o.repo, w.login, o.title, o.body), replay: ghReplay, find: async (since, taken) => {
        const made = await issueMade(ghRead(exec), { repo: o.repo, title: o.title, body: o.body, since, mine: (login) => login?.toLowerCase() === w.login.toLowerCase(), taken });
        if (made) found = since;
        return made;
      } });
  } catch (e) {
    throw issueErrorOf(e);
  }
  const url = r.stdout.match(/https:\/\/github\.com\/\S+\/issues\/(\d+)/);
  if (r.code !== 0) throw issueFailed(r);
  if (!url) throw new IssueError(oneLine(r.stderr || r.stdout) || "gh printed no issue URL", false);
  return { number: Number(url[1]), url: url[0], ...(found !== undefined && { found }) };
}

/** Adds a label to an issue a Discord reporter filed, with their token; audited as `discord-issue-label`. A refusal is recorded and returned as false, never thrown. */
export async function labelReporterIssue(w: Writer, exec: Exec, o: { repo: string; number: number; label: string }): Promise<boolean> {
  try {
    const r = await recorded(w, `user:${w.login}`, "discord-issue-label", refOf(o.repo, o.number), { label: o.label },
      () => exec("gh", ["issue", "edit", String(o.number), "--repo", slugOf(o.repo), "--add-label", o.label]), undefined, (x) => (x.code === 0 ? null : oneLine(x.stderr || x.stdout) || `exit code ${x.code}`));
    return r.code === 0;
  } catch {
    return false;
  }
}

/** Runs `gh` under the grant's app lane; a not-sent failure when the write would not be the GitHub App's (the instance writes as the box account). Never the box account. */
async function asBot(w: Writer, g: GuardedFiling, exec: Exec, args: string[], input?: string): Promise<ExecResult> {
  if (!await inAppLane(w, g)) return { code: 1, stdout: "", stderr: "app identity: the instance writes as the box account, not the GitHub App", sent: false };
  let env: Record<string, string>;
  // Lost access is thrown, so the caller can tell it from a failure to reach GitHub.
  try { env = await appEnv(w, g); } catch (e) { if (e instanceof AppNoAccessError) throw e; return failedResult(e); }
  return exec("gh", args, { ...(input === undefined ? {} : { input }), env, replaceEnv: true });
}

/**
 * Opens an issue as the GitHub App for a Discord reporter who chose "Submit for me": audited as `discord-issue-bot`
 * with the grant's identity, with the URL and number but not the text. Throws an IssueError like createIssue.
 */
export async function createBotIssue(w: Writer, g: GuardedFiling, exec: Exec, o: { repo: string; title: string; body: string }, note: Note): Promise<FiledIssue> {
  covers(g, o.repo);
  const body = posted(note, o.body);
  const title = scrub(o.title);
  let r: ExecResult;
  let found: string | undefined;
  try {
    r = await recorded(w, idOf(w, g), "discord-issue-bot", o.repo, {}, () => asBot(w, g, exec, ["issue", "create", "--repo", `${g.owner}/${g.repo}`, "--title", title, "--body-file", "-"], body),
      (x) => { const m = x.stdout.match(/https:\/\/github\.com\/\S+\/issues\/(\d+)/); return m ? { url: m[0], number: Number(m[1]) } : {}; },
      (x) => (x.code === 0 && /https:\/\/github\.com\/\S+\/issues\/\d+/.test(x.stdout) ? null : oneLine(x.stderr || x.stdout) || `exit code ${x.code}`),
      { key: onceKey(o.repo, title, body), replay: ghReplay, find: async (since, taken) => {
        const made = await issueMade(ghRead((_cmd, args) => asBot(w, g, exec, args)), { repo: o.repo, owner: g.owner, title, body, since, mine: await byUs(w.db), taken });
        if (made) found = since;
        return made;
      } }, g.owner);
  } catch (e) {
    throw issueErrorOf(e);
  }
  const url = r.stdout.match(/https:\/\/github\.com\/\S+\/issues\/(\d+)/);
  if (r.code !== 0) throw issueFailed(r);
  if (!url) throw new IssueError(oneLine(r.stderr || r.stdout) || "gh printed no issue URL", false);
  return { number: Number(url[1]), url: url[0], ...(found !== undefined && { found }) };
}

/** Adds a label to an issue the GitHub App filed for a Discord reporter; audited as `discord-issue-label` with the grant's identity. A refusal is recorded and returned as false, never thrown. */
export async function labelBotIssue(w: Writer, g: GuardedFiling, exec: Exec, o: { repo: string; number: number; label: string }): Promise<boolean> {
  try {
    covers(g, o.repo);
    const r = await recorded(w, idOf(w, g), "discord-issue-label", refOf(o.repo, o.number), { label: o.label },
      () => asBot(w, g, exec, ["issue", "edit", String(o.number), "--repo", `${g.owner}/${g.repo}`, "--add-label", o.label]), undefined, (x) => (x.code === 0 ? null : oneLine(x.stderr || x.stdout) || `exit code ${x.code}`), undefined, g.owner);
    return r.code === 0;
  } catch {
    return false;
  }
}

/** GitHub's answer for a run that waits for no approval any more. */
export const NOT_WAITING = /not waiting for approval/i;
const NOT_WAITING_ANSWER = "not waiting for approval";

/**
 * Approves one Actions run that waits for a maintainer's approval (a run from an outside contributor's PR). GitHub's answer that the run
 * waits for no approval is returned as GitHub gave it (a non-zero exit) and audited as an answered write, with `answer` in its details:
 * asking again gets the same answer, so it is no failed write.
 */
export async function ghApproveRun(w: Writer, exec: Exec, g: Guarded<"approve-ci">, runId: number, details: Details = {}): Promise<ExecResult> {
  exec = await laneExec(w, g, exec);
  const identity = idOf(w, g);
  const notWaiting = (r: ExecResult): boolean => r.code !== 0 && NOT_WAITING.test(`${r.stderr} ${r.stdout}`);
  return recorded(w, identity, "ci-run-approve", refOf(g.repo, g.number), { ...details, run: runId },
    async () => exec("gh", ["api", "-X", "POST", `repos/${slugOf(g.repo)}/actions/runs/${runId}/approve`], await identity === "legacy" ? { inherit: true } : undefined),
    (r) => (notWaiting(r) ? { answer: NOT_WAITING_ANSWER } : { url: urlOf(r.stdout) }),
    (r) => (r.code === 0 || notWaiting(r) ? null : oneLine(r.stderr || r.stdout) || `exit code ${r.code}`),
    { key: onceKey(runId), replay: (d) => (d.answer === NOT_WAITING_ANSWER ? { code: 1, stdout: "", stderr: NOT_WAITING_ANSWER } : ghReplay(d)) });
}

/**
 * Reads the run a rerun is asked for. Refuses (as a failed result) a run that does not belong to the commit: the run id comes
 * from a check's link, which the PR's own CI can set. Otherwise the rerun's once-per-job key (Once): the run and its
 * attempt, as one job may rerun a run again once the rerun failed too. A run still going whose earlier attempt this job
 * reran is the job's own rerun, made before it resumed.
 */
async function rerunOf(identity: string, exec: Exec, repo: string, runId: number, head: string): Promise<{ off: ExecResult } | { key: string; also: string[] }> {
  const fail = (why: string): { off: ExecResult } => ({ off: { code: 1, stdout: "", stderr: `run ${runId} not rerun: ${why}` } });
  try {
    const r = await exec("gh", ["api", `repos/${slugOf(repo)}/actions/runs/${runId}`], identity === "legacy" ? { inherit: true } : undefined);
    // A read that never went out (no installation token) says so: the caller asks again instead of counting a refusal.
    if (r.code !== 0) return r.sent === false ? { off: { ...fail(`the run could not be read: ${oneLine(r.stderr).slice(0, 120)}`).off, sent: false } } : fail("the run could not be read");
    const run = JSON.parse(r.stdout) as { head_sha?: string; run_attempt?: number; status?: string };
    if (run.head_sha !== head) return fail("it belongs to another commit");
    const attempt = typeof run.run_attempt === "number" ? run.run_attempt : 1;
    return { key: onceKey(runId, attempt), also: run.status !== "completed" && attempt > 1 ? [onceKey(runId, attempt - 1)] : [] };
  } catch {
    return fail("the run could not be read");
  }
}

/** Reruns the failed jobs of one Actions run of a PR's head commit. */
export async function ghRerunFailed(w: Writer, exec: Exec, g: Guarded<"cifix">, runId: number, details: Details = {}): Promise<ExecResult> {
  exec = await laneExec(w, g, exec);
  const run = await rerunOf(await idOf(w, g), exec, g.repo, runId, g.head);
  if ("off" in run) return run.off;
  return viaGh(w, idOf(w, g), exec, "ci-rerun", refOf(g.repo, g.number), { ...details, run: runId },
    ["run", "rerun", String(runId), "--failed", "--repo", `${slugOf(g.repo)}`], undefined, run);
}

/**
 * Reruns the failed jobs of one Actions run on a head that belongs to no item (a default-branch head, or an integration batch tip): the
 * audit target names the repo and the commit. `all`: every job of the run (a run that passed has no failed job to rerun).
 */
export async function ghRerunMainFailed(w: Writer, g: GuardedRepo, exec: Exec, o: { repo: string; head: string; runId: number; all?: boolean }, details: Details = {}): Promise<ExecResult> {
  covers(g, o.repo);
  exec = await laneExec(w, g, exec);
  const run = await rerunOf(await idOf(w, g), exec, o.repo, o.runId, o.head);
  if ("off" in run) return run.off;
  return viaGh(w, idOf(w, g), exec, "ci-rerun", `${o.repo}:${o.head.slice(0, 8)}`, { ...details, run: o.runId, ...(o.all && { all: true }) },
    ["run", "rerun", String(o.runId), ...(o.all ? [] : ["--failed"]), "--repo", `${slugOf(o.repo)}`], undefined, run);
}

/** Workflow run states GitHub gives a run that has not ended. */
const RUN_OPEN = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);

/** What a cancel of a run that had already completed gives: nothing was left to cancel. */
const COMPLETED: ExecResult = { code: 0, stdout: "completed", stderr: "" };

/** What a cancel of a run GitHub has not queued yet gives: nothing can be cancelled yet. */
const NOT_QUEUED: ExecResult = { code: 0, stdout: "not queued", stderr: "" };

/**
 * Cancels one workflow run, made once per job (`ci-cancel`, keyed by the run). A run that ended between the read and the cancel
 * counts as done, recorded with `completed: true` and no error; `completed` says so. GitHub answers that race with HTTP 409 in one of
 * two wordings: "Cannot cancel a workflow run that is completed" or "Cannot cancel a workflow run that is not in progress". A run GitHub
 * has not queued yet ("Cannot cancel a workflow run that has not been queued yet") is also not a failure, recorded with `notQueued: true`,
 * no error, and no `writeKey` so a resumed run of the same job tries cancelling it again rather than replaying `notQueued`; `notQueued`
 * says so. Every other failure is recorded as failed.
 */
async function cancelRun(w: Writer, identity: string, exec: Exec, o: { repo: string; target: string; runId: number; head: string }, details: Details): Promise<{ r: ExecResult; completed: boolean; notQueued: boolean }> {
  const r = await recorded(w, identity, "ci-cancel", o.target, { ...details, run: o.runId, head: o.head },
    async () => {
      const x = await exec("gh", ["api", "-X", "POST", `repos/${slugOf(o.repo)}/actions/runs/${o.runId}/cancel`], identity === "legacy" ? { inherit: true } : undefined);
      if (x.code !== 0 && httpStatus(x) === 409) {
        const msg = `${x.stderr} ${x.stdout}`;
        if (/completed|not in progress/i.test(msg)) return COMPLETED;
        if (/has not been queued/i.test(msg)) return NOT_QUEUED;
      }
      return x;
    },
    (x) => (x === COMPLETED ? { completed: true } : x === NOT_QUEUED ? { notQueued: true, writeKey: undefined } : {}),
    (x) => (x.code === 0 ? null : oneLine(x.stderr || x.stdout) || `exit code ${x.code}`),
    { key: onceKey("cancel", o.runId), replay: (d) => (d.completed === true ? COMPLETED : ghReplay(d)) });
  return { r, completed: r === COMPLETED, notQueued: r === NOT_QUEUED };
}

/**
 * Cancels the workflow runs still open at the tip of one of AutoCraft's own batches that ended (a superseded or closed car): its CI no
 * longer decides anything. Part of the close-own cleanup, so a close-own grant makes it too. A run waiting for a maintainer's approval
 * uses no runner and is left alone. A run that completed before its cancel or has not been queued yet is not a failure and is not in
 * `cancelled` (the retry loop in `src/merge/train/failure.ts` retries unqueued runs on a later pass; one-shot cleanups leave them alone).
 */
export async function ghCancelOwnRuns(w: Writer, g: Grant, exec: Exec, b: { id: number; repo: string; commit_sha: string }, details: Details = {}): Promise<{ cancelled: number[] } | { off: ExecResult }> {
  covers(g, b.repo, undefined, { closeOwn: true });
  // Only the tip of one of our own cars, as its batch row has it now: never the runs of another commit.
  const car = await getBatch(w.db, b.id);
  if (!car || car.repo !== b.repo || car.commit_sha !== b.commit_sha) throw new Error(`batch ${b.id} of ${b.repo} is not at ${b.commit_sha.slice(0, 8)}`);
  const o = { repo: car.repo, head: car.commit_sha };
  if (!/^[0-9a-f]{40}$/.test(o.head)) throw new Error("not a commit id");
  exec = await laneExec(w, g, exec);
  const identity = await idOf(w, g);
  const r = await exec("gh", ["api", `repos/${slugOf(o.repo)}/actions/runs?head_sha=${o.head}&per_page=100`], identity === "legacy" ? { inherit: true } : undefined);
  if (r.code !== 0) return { off: r };
  type Reply = { workflow_runs?: { id: number; head_sha?: string; status?: string | null }[] };
  let reply: Reply;
  try { reply = JSON.parse(r.stdout) as Reply; } catch { return { off: { code: 1, stdout: "", stderr: "GitHub's list of workflow runs did not parse" } }; }
  const open = (reply.workflow_runs ?? []).filter((x) => x.head_sha === o.head && RUN_OPEN.has(x.status ?? ""));
  const cancelled: number[] = [];
  for (const run of open) {
    const c = await cancelRun(w, identity, exec, { repo: o.repo, target: `${o.repo}:${o.head.slice(0, 8)}`, runId: run.id, head: o.head }, details);
    if (c.completed || c.notQueued) continue;
    if (c.r.code !== 0) return { off: c.r };
    cancelled.push(run.id);
  }
  return { cancelled };
}

/**
 * Restarts CI at a PR's head commit that never reported a check (design 5.1): each first-attempt workflow run still open is
 * cancelled, and each first-attempt run that ended cancelled is rerun in full, once (the rerun is attempt 2, which a later call
 * leaves alone). A run that completed before its cancel counts as done: it is not in `cancelled`, and it is rerun only if it
 * ended cancelled. A run GitHub has not queued yet is also not a failure: it is not in `cancelled`, and if still open on the
 * follow-up read it goes into `waiting`. A run whose cancel has not ended yet is left in `waiting`: the caller sends again. Runs
 * waiting for a maintainer's approval are left to the fork-run approval.
 */
export async function ghRestartRuns(w: Writer, exec: Exec, g: Guarded<"cifix">, details: Details = {}): Promise<{ runs: number; cancelled: number[]; rerun: number[]; waiting: number[] } | { off: ExecResult }> {
  exec = await laneExec(w, g, exec);
  const identity = await idOf(w, g);
  const read = async (): Promise<{ id: number; status: string; conclusion: string | null; attempt: number }[] | { off: ExecResult }> => {
    const r = await exec("gh", ["api", `repos/${slugOf(g.repo)}/actions/runs?head_sha=${g.head}&per_page=100`], identity === "legacy" ? { inherit: true } : undefined);
    if (r.code !== 0) return { off: r };
    type Reply = { workflow_runs?: { id: number; head_sha?: string; status?: string | null; conclusion?: string | null; run_attempt?: number }[] };
    return ((JSON.parse(r.stdout) as Reply).workflow_runs ?? []).filter((x) => x.head_sha === g.head && x.status !== "action_required")
      .map((x) => ({ id: x.id, status: x.status ?? "", conclusion: x.conclusion ?? null, attempt: typeof x.run_attempt === "number" ? x.run_attempt : 1 }));
  };
  const before = await read();
  if ("off" in before) return before;
  const first = before.filter((x) => x.attempt === 1);
  const cancelled: number[] = [], rerun: number[] = [], waiting: number[] = [];
  let asked = false;
  for (const run of first.filter((x) => RUN_OPEN.has(x.status))) {
    const c = await cancelRun(w, identity, exec, { repo: g.repo, target: refOf(g.repo, g.number), runId: run.id, head: g.head }, details);
    asked = true;
    if (c.completed || c.notQueued) continue;
    if (c.r.code !== 0) return { off: c.r };
    cancelled.push(run.id);
  }
  // A run that completed before its cancel still reads as open in `before`: read again whenever a cancel was asked.
  const after = asked ? await read() : before;
  if ("off" in after) return after;
  for (const run of after.filter((x) => x.attempt === 1 && (x.status === "completed" ? x.conclusion === "cancelled" : RUN_OPEN.has(x.status)))) {
    if (run.status !== "completed") { waiting.push(run.id); continue; }
    const r = await viaGh(w, identity, exec, "ci-restart", refOf(g.repo, g.number), { ...details, run: run.id, head: g.head },
      ["api", "-X", "POST", `repos/${slugOf(g.repo)}/actions/runs/${run.id}/rerun`], undefined, onceKey("restart", run.id));
    if (r.code !== 0) return { off: r };
    rerun.push(run.id);
  }
  return { runs: before.length, cancelled, rerun, waiting };
}

// ---- check runs -----------------------------------------------------------------

/** One check run of the app at a PR's commit, as written. */
export type CheckRunWrite = {
  repo: string; number: number; head: string; name: string;
  status: "in_progress" | "completed"; conclusion?: "success" | "neutral" | "failure" | "cancelled" | "timed_out";
  title: string; summary: string; detailsUrl: string | null;
  /** The output's details (GitHub keeps at most 65,535 characters) and its annotations (at most 50 per write). */
  text?: string; annotations?: CheckAnnotation[];
  /** The run to update; absent or null: a new run is created at `head`. */
  checkRunId?: string | null;
  /** A live update of an in-progress run's output: paced, but audited only when it fails (only the create and the completion are). */
  live?: boolean;
};

/** One annotation of a check run's output: a line of a file at the checked commit. */
export type CheckAnnotation = { path: string; line: number; level: "failure" | "warning" | "notice"; message: string; title?: string };

const checkRunIdOf = (r: ExecResult): string | null => {
  try { const id = (JSON.parse(r.stdout) as { id?: unknown }).id; return typeof id === "number" || typeof id === "string" ? String(id) : null; } catch { return null; }
};

/**
 * Creates or updates one check run of the app at a PR's commit (`action`: the audit action). Only a GitHub App writes check runs,
 * so the write always takes an installation token, whatever the instance's identity. `checkRunId` of the result: the run's id.
 */
export async function ghCheckRun(w: Writer, g: Guarded<"merge"> | GuardedRepo, exec: Exec, action: string, o: CheckRunWrite, details: Details = {}): Promise<ExecResult & { checkRunId: string | null }> {
  // In progress is the one check write of a close-own grant: it takes back a success of AutoCraft's own.
  covers(g, o.repo, g.scope === "pr" ? o.number : undefined, o.status === "in_progress" ? { closeOwn: true } : {});
  if (!/^[0-9a-f]{40,64}$/.test(o.head)) throw new Error("a check run needs a full commit id");
  const update = !!o.checkRunId && /^\d+$/.test(o.checkRunId);
  const body = {
    ...(update ? {} : { name: o.name, head_sha: o.head }), status: o.status, ...(o.status === "completed" ? { conclusion: o.conclusion ?? "neutral" } : {}),
    ...(o.detailsUrl ? { details_url: o.detailsUrl } : {}), external_id: refOf(o.repo, o.number),
    output: { title: o.title, summary: o.summary, ...(o.text ? { text: o.text } : {}), ...(o.annotations?.length ? { annotations: o.annotations.slice(0, 50).map((a) => ({ path: a.path, start_line: a.line, end_line: a.line, annotation_level: a.level, message: a.message, ...(a.title ? { title: a.title } : {}) })) } : {}) },
  };
  const path = `repos/${slugOf(o.repo)}/check-runs${update ? `/${o.checkRunId}` : ""}`;
  // The grant's identity for a write that is not a person's merge or close: the app, also while other writes use the box account,
  // since a ruleset requires the check from the app.
  const identity = identityFor(g);
  const auditDetails = { ...details, head: o.head, status: o.status, ...(o.conclusion ? { conclusion: o.conclusion } : {}), text: o.summary, ...(update ? { checkRun: o.checkRunId } : {}) };
  const send = async (): Promise<ExecResult> => {
    let env: Record<string, string>;
    try { env = await appEnv(w, g); } catch (e) { return failedResult(e); }
    return await exec("gh", ["api", "-X", update ? "PATCH" : "POST", path, "--input", "-"], { input: JSON.stringify(body), env, replaceEnv: true });
  };
  const failure = (r: ExecResult): string | null => (r.code === 0 ? null : oneLine(r.stderr || r.stdout) || `exit code ${r.code}`);
  const r = o.live && update && o.status === "in_progress"
    ? await unaudited(w, identity, action, refOf(o.repo, o.number), auditDetails, send, failure)
    : await recorded(w, identity, action, refOf(o.repo, o.number), auditDetails, send, (r) => ({ checkRun: checkRunIdOf(r) }), failure);
  return { ...r, checkRunId: r.code === 0 ? checkRunIdOf(r) ?? (update ? o.checkRunId! : null) : null };
}

// ---- git pushes ---------------------------------------------------------------

/** Pushes `sha` to a PR's branch `branch` of `remote` (owner/name); refused by git when the branch is no longer at the guarded head. */
export function pushBranch(w: Writer, git: Pick<Git, "git">, action: string, g: Guarded<AskKind>, o: { remote: string; branch: string; sha: string }, details: Details = {}): Promise<ExecResult> {
  const b = g.action.bucket;
  // The remote is the PR's head repository, which is a fork for an outside PR: only its shape can be checked here.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/.test(o.remote) || o.branch.startsWith("-") || !/^[0-9a-f]{40,64}$/.test(o.sha)) throw new Error("the push target is not a repository and branch");
  if ((g.action.kind === "fixup" && b === "ask") || (g.action.kind === "cifix" && b === "rerun")) throw new Error(`a ${g.action.kind}:${b} grant does not allow a push`);
  return pushed(w, g, git, action, refOf(g.repo, g.number), o, `--force-with-lease=refs/heads/${o.branch}:${g.head}`, details, { repo: g.repo, number: g.number });
}

/**
 * Pushes `sha` to `branch` of the pipeline's own fork, replacing the branch. Under a PR grant (a revision of our open PR) the commit goes on top of the guarded head, and git refuses the push when the branch has moved since
 * (a base merge or someone else's push).
 */
export function pushOwnBranch(w: Writer, g: Grant | Guarded<"implement">, git: Pick<Git, "git">, action: string, o: { repo: string; number?: number; remote: string; branch: string; sha: string }, details: Details = {}): Promise<ExecResult> {
  opensOwnPr(g, o.repo);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/.test(o.remote) || o.branch.startsWith("-") || !/^[0-9a-f]{40,64}$/.test(o.sha)) throw new Error("the push target is not a repository and branch");
  const lease = g.scope === "pr" ? `--force-with-lease=refs/heads/${o.branch}:${g.head}` : "--force";
  return pushed(w, g, git, action, o.number === undefined ? `${o.repo}:${o.branch}` : refOf(o.repo, o.number), o, lease, details, { repo: o.repo, number: g.scope === "pr" ? g.number : null }).then(async (r) => {
    // Without this row the pipeline's own PR at this commit is not counted as its own (a person is asked), so a failed write only holds it.
    if (r.code === 0) try { await addOwnCommits(w.db, [{ repo: o.repo, sha: o.sha, action }]); } catch (e) { console.error(`own commit not recorded: ${oneLine(String((e as Error).message ?? e))}`); }
    return r;
  });
}

/**
 * Pushes a carried PR's head, unchanged, to AutoCraft's branch `branch` (`autocraft/carry-<n>`) of `remote` (src/item/carry.ts), with
 * a lease: git refuses the push unless the branch is where the writer read it (`expect`; null: the branch does not exist). The
 * commits are the author's, so none is recorded as AutoCraft's own.
 */
export function pushCarryBranch(w: Writer, g: GuardedRepo, git: Pick<Git, "git">, o: { repo: string; number: number; remote: string; branch: string; sha: string; expect: string | null }, details: Details = {}): Promise<ExecResult> {
  opensOwnPr(g, o.repo);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/.test(o.remote) || !/^autocraft\/carry-\d+$/.test(o.branch) || !/^[0-9a-f]{40,64}$/.test(o.sha)) throw new Error("the push target is not a repository and carry branch");
  if (o.expect !== null && !/^[0-9a-f]{40,64}$/.test(o.expect)) throw new Error("the carry branch's expected commit is not a commit id");
  return pushed(w, g, git, "carry-push", refOf(o.repo, o.number), o, `--force-with-lease=refs/heads/${o.branch}:${o.expect ?? ""}`, details, { repo: o.repo, number: null });
}

async function pushed(w: Writer, g: Guarded | Grant, git: Pick<Git, "git">, action: string, target: string, o: { remote: string; branch: string; sha: string }, lease: string, details: Details, pr: { repo: string; number: number | null }): Promise<ExecResult> {
  // A contributor's fork is outside the installation: that push keeps the installation-wide token.
  git = await laneGit(w, g, git, o.remote.toLowerCase() === slugOf(g.repo).toLowerCase() ? undefined : { wide: true });
  const identity = idOf(w, g);
  const own = typeof details.from === "string" && pr.number !== null
    ? { repo: pr.repo, number: pr.number, from: details.from, to: o.sha, action, lines: typeof details.changed === "number" ? details.changed : null } : null;
  const r = await recorded(w, identity, action, target, { ...details, branch: o.branch, remote: o.remote, commit: o.sha },
    async () => {
      // Without this row the new head would look like someone else's push, so a push that cannot be recorded is not made.
      if (own) try { await addOwnPush(w.db, own); } catch (e) { throw markUnsent(e); }
      return await git.git(["push", "--quiet", lease, `https://github.com/${o.remote}.git`, `${o.sha}:refs/heads/${o.branch}`]);
    },
    undefined,
    (r) => (r.code === 0 ? null : oneLine(r.stderr) || `exit code ${r.code}`),
    { key: onceKey(o.remote, o.branch, o.sha), replay: () => ({ code: 0, stdout: "", stderr: "" }) });
  // Also for a push the job's earlier run made: that run may have stopped before recording it as done.
  // The push stands even when its bookkeeping cannot be written.
  if (r.code === 0 && own) try { await landOwnPush(w.db, own); } catch (e) { console.error(`push not recorded as done: ${oneLine(String((e as Error).message ?? e))}`); }
  return r;
}

const SHA_TEXT = /^[0-9a-f]{40,64}$/;

/**
 * Moves the default branch `branch` of `repo` from `expected` to `tip` by fast-forward, from the bare cache: refused here unless
 * `expected` is an ancestor of `tip`, and refused by GitHub (the lease) when the branch is no longer at `expected`. That is a
 * compare-and-swap and a fast-forward in one; the push carries the objects, so a tip that was pushed to a fork lands too. Only a land
 * grant (guardLand) makes it, and the audit row names the PRs it lands. Contributors' commits reach the branch unchanged.
 */
export async function ghFastForward(w: Writer, g: GuardedLand, git: Pick<Git, "git">, o: { repo: string; branch: string; expected: string; tip: string }, details: Details = {}): Promise<ExecResult> {
  covers(g, o.repo);
  if (!("land" in g) || g.need !== "merge") throw new Error("a fast-forward of the default branch needs a land grant");
  if (!SHA_TEXT.test(o.expected) || !SHA_TEXT.test(o.tip)) throw new Error("not a commit id");
  if (!/^[A-Za-z0-9._/-]+$/.test(o.branch) || o.branch.startsWith("-") || o.branch.includes("..")) throw new Error("not a branch name");
  const refused = (why: string): ExecResult => ({ code: 1, stdout: "", stderr: why, sent: false });
  if (o.expected === o.tip) return { code: 0, stdout: "", stderr: "" };
  // Exit 1: not an ancestor; anything else: git could not tell (a commit missing from the cache).
  const anc = await git.git(["merge-base", "--is-ancestor", o.expected, o.tip]);
  if (anc.code !== 0) return refused(anc.code === 1 ? `${o.tip.slice(0, 8)} does not descend from ${o.expected.slice(0, 8)}: not a fast-forward` : `the ancestry of ${o.tip.slice(0, 8)} could not be read: ${oneLine(anc.stderr) || `exit code ${anc.code}`}`);
  return pushed(w, g, git, "main-fast-forward", `${o.repo}:${o.branch}`, { remote: slugOf(o.repo), branch: o.branch, sha: o.tip },
    `--force-with-lease=refs/heads/${o.branch}:${o.expected}`, { ...details, expected: o.expected, prs: g.land.map((m) => m.number) }, { repo: o.repo, number: null });
}

/** The HTTP status in gh's error text, or null. */
export const httpStatus = (r: ExecResult): number | null => {
  const text = `${r.stderr} ${r.stdout}`;
  // gh prints "HTTP 403"; git prints "The requested URL returned error: 403" or "Permission to <repo> denied".
  const m = /HTTP (\d{3})/.exec(text) ?? /returned error: (\d{3})/.exec(text);
  return m ? Number(m[1]) : /Permission to .* denied/i.test(text) ? 403 : /not found/i.test(text) ? 404 : null;
};

// ---- Organization roles -----------------------------------------------------

/**
 * Gives `user` an organization role with the org owner's own token (GitHub
 * documents this only for OAuth tokens with admin:org). The token goes to the
 * call and nowhere else: the audit row names the org, user and role.
 */
export function grantOrgRole(w: Writer, o: { org: string; user: string; role: { id: number; name: string }; token: string; apiBase?: string }): Promise<void> {
  return recorded(w, `user:${w.login}`, "github-app-manager", o.org, { user: o.user, role: o.role.name, roleId: o.role.id },
    () => call(o.apiBase ?? GITHUB_API, `/orgs/${encodeURIComponent(o.org)}/organization-roles/users/${encodeURIComponent(o.user)}/${o.role.id}`, o.token, "PUT").then(() => undefined));
}

// ---- GitHub App installations ------------------------------------------------

/**
 * Uninstalls the GitHub App from one account with the app's own JWT; src/github/allowed-owners.ts decides which. Made
 * as the app itself, which no grant names; audited as `app-install-removed` on the account's login, with the
 * installation id, the account's id and what found it (`webhook` or `sweep`). GitHub's 404 means it is gone already:
 * recorded done with `already`, and the answer is true.
 */
export function removeInstallation(w: Writer, o: { app: Pick<AppSecrets, "clientId" | "privateKey">; installationId: number; account: string; accountId: number | null; found: "webhook" | "sweep"; apiBase?: string }): Promise<boolean> {
  const identity = "app";
  const gone = (e: unknown): boolean => { if (e instanceof AppError && e.status === 404) return true; throw e; };
  return recorded(w, identity, "app-install-removed", o.account, { installation: o.installationId, account: o.account, accountId: o.accountId, found: o.found },
    () => call(o.apiBase ?? GITHUB_API, `/app/installations/${o.installationId}`, appJwt(o.app), "DELETE").then(() => false, gone), (already) => (already ? { already: true } : {}), undefined, undefined, o.account);
}

/**
 * Asks GitHub to send a webhook delivery that failed again (`POST /app/hook/deliveries/{id}/attempts`), as the app itself; audited as
 * `webhook-redeliver` on the delivery's GUID. A redelivery is safe to receive twice: it queues re-reads, and a comment's command once.
 */
export function redeliverWebhook(w: Writer, o: { app: Pick<AppSecrets, "clientId" | "privateKey"> & { owner?: AppOwner | null }; id: string; guid: string; event: string; apiBase?: string }): Promise<void> {
  const identity = "app";
  return recorded(w, identity, "webhook-redeliver", o.guid, { delivery: o.id, event: o.event },
    () => call(o.apiBase ?? GITHUB_API, `/app/hook/deliveries/${o.id}/attempts`, appJwt(o.app), "POST").then(() => undefined), undefined, undefined, undefined, o.app.owner?.login);
}
