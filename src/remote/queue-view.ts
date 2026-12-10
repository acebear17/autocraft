// The model call queue as the dashboard shows it (GET /api/model-queue, src/dash/api/model-queue.ts): every queued call with
// a live caller in claim order, why it waits, and the ready Task Runners. Reads only; picks are in picks.ts.
import type { ItemRef, ModelQueueWhyCode } from "../../web/src/api/types.ts";
import { orderedOf, releaseSkip, skipsRunner, type ReleaseSkip } from "./cands.ts";
import { t } from "../i18n/index.ts";
import { claimClass, gating } from "./claim-class.ts";
import { pickCounts } from "./picks-rules.ts";
import { hhmm, loginRenewalOf, loginWaitIn, runnerWaitText, waitingOnIn, type RunnerWait } from "./takers.ts";
import { runnerTakes } from "./rules.ts";
import { skipsIn, taskOfStep, TASK_CHOICES } from "./my-tasks.ts";
import { itemsFit, type ItemFilter } from "./task-items.ts";
import type { Tier } from "./protocol.ts";
import { CALLER_STALE_MS } from "./room.ts";
import type { Db } from "../db/index.ts";
import { loadQueue, pickerLoginsOf, readyRunnersOf, type QueueSnapshot } from "../data/runners/index.ts";
import { canWriteOf as roomCanWrite, freshReady, heldUntil, itemFilterIn, loadView, takesCalls, tiersOf, tooOldForWorkspaces, type RemoteView } from "./view.ts";
import { STATUS_FRESH_MS } from "./helpers.ts";
import { interactivePoolHasRoom, poolHasRoom, startedOf } from "./started.ts";
import { scaled } from "./time-scale.ts";
import { interactive } from "./interactive-slots.ts";
import { POOL_ROOM_WAIT_MS } from "../stages/registry.ts";
import { keepsForHold, TURN_QUEUE_WAIT_MS, unreadyWhy } from "../runner/core-route.ts";

/** A fresh, ready Task Runner of a user who is not cooled off. `free`: slots without the fast lane its token does not use, within its Max calls at once. */
export type ReadyRunner = { tokenId: number; login: string; role: string; manual: boolean; tiers: ReadonlySet<Tier>; free: number; repos: ReadonlySet<string> | null; skip: ReadonlySet<string>; items?: ItemFilter };

export async function readyRunners(db: Db, nowMs: number): Promise<ReadyRunner[]> {
  return readyIn(await loadView(db, nowMs));
}

/** The ready runners of one reading, with their users' offered tasks and item filters. */
export const readyIn = (v: RemoteView): ReadyRunner[] =>
  readyRunnersOf(v.snapshot, (m) => tiersOf(m, v.accepted)).map((r) => ({ ...r, skip: skipsIn([...r.skip]), items: itemFilterIn(v.snapshot, r.login) }));

/** What whyWaiting reads of a queued call. `picked`: its live pick (login null when the viewer may not see it). */
export type WhyCall = { tier: Tier; promptId: string; step: string; repos: readonly string[]; refs?: readonly ItemRef[]; followUp: boolean; picked: { login: string | null } | null;
  /** The user whose own runners take it; `shown`: the viewer may see the logins. */
  bound?: { login: string; shown: boolean } | null;
  /** The one person whose runner it waits for (waitOf); `shown` as for `bound`. */
  waits?: ({ kind: "owner-off" } & RunnerWait | { kind: "login"; login: string; renewsAt: number }) & { shown: boolean } | null;
  /** The runner (`tokenId`; null: every runner of the lowercase `login`) that skips it after its give-back or failed try, until when (cands.ts releaseSkip); `shown` as for `bound`. */
  released?: ReleaseSkip & { shown: boolean } | null;
  /** A follow-up or bound call whose only runners wait for their harness login to renew (takers.ts loginRenewalOf): whose, and when. */
  renews?: { login: string; at: number; shown: boolean } | null;
  /**
   * A follow-up or bound call whose only runners hold for their usage limit until a known time, none of them ready, while the
   * turn's give-back check keeps the call for that end (src/runner/core-route.ts giveBackCheck, keepsForHold): usageHoldOf;
   * `shown` as for `bound`.
   */
  held?: RunnerWait & { shown: boolean } | null;
  /**
   * A call of a person's work (started or approved, or made for them) while a shared runner reports room for it: whose own runner
   * takes it too once it has waited POOL_ROOM_WAIT_MS (`at`, ms since epoch); `shown` as for `bound`.
   */
  pool?: { login: string; at: number; shown: boolean } | null };

const skippedBy = (r: NonNullable<WhyCall["released"]>, login = r.login): string =>
  r.shown ? t("Skipped by {login}'s Task Runner until {time} UTC after its last try", { login, time: hhmm(r.until) }) : t("Waiting for a Task Runner");

/**
 * Why a queued call waits, most specific first: its pick; the login renewal or the usage hold with a known end that the runners
 * of its session or binding wait out; the runner that holds its session; the user it is bound to (their
 * runners not ready, busy or next); the people whose started work it is, whose runners alone take it and cannot claim now
 * (src/remote/takers.ts waitingOn); the harness login every runner
 * that takes it waits to renew (takers.ts loginWaitIn); no ready runner for its tier;
 * every such runner Manual only; no such runner's user may take it (role rules, write permission as last confirmed, My
 * repos); none of them takes its task (my-tasks.ts); none of those takes its items (task-items.ts); every runner that may take
 * it busy; else the calls ahead of it. The skip after a give-back or failed try (WhyCall.released) is the reason while the runners
 * that skip it are the only ones that would take it.
 */
export function whyWaiting(c: WhyCall, runners: readonly ReadyRunner[], ahead: number, canWrite: (login: string, repo: string) => boolean): { code: ModelQueueWhyCode; text: string } {
  if (c.picked) return { code: "picked", text: c.picked.login ? `Picked by ${c.picked.login}` : "Picked by a user" };
  if (c.renews && (c.followUp || c.bound)) return { code: c.followUp ? "session" : "bound", text: runnerWaitText({ login: c.renews.login, renewsAt: c.renews.at }, c.renews.shown) };
  if (c.held && (c.followUp || c.bound)) return { code: c.followUp ? "session" : "bound", text: runnerWaitText(c.held, c.held.shown) };
  if (c.followUp) return { code: "session", text: "Waiting for the Task Runner that holds its session" };
  if (c.bound) {
    const whose = c.bound.shown ? `${c.bound.login}'s Task Runner` : "the asker's own Task Runner";
    const own = runners.filter((r) => r.login.toLowerCase() === c.bound!.login.toLowerCase() && r.tiers.has(c.tier));
    if (!own.length) return { code: "bound-off", text: `Runs only on ${whose}, which is not ready` };
    const open = own.filter((r) => !skipsRunner(c.released, r));
    if (c.released && !open.length) return { code: "bound", text: skippedBy(c.released, c.bound.login) };
    return { code: "bound", text: open.some((r) => r.free > 0) ? `Next on ${whose}` : `Waiting for ${whose}: it is busy` };
  }
  const w = c.waits;
  if (w?.kind === "owner-off") return { code: "owner-off", text: runnerWaitText(w, w.shown) };
  if (w?.kind === "login") return { code: "login", text: runnerWaitText(w, w.shown) };
  if (c.pool) return { code: "behind", text: t("Next on a shared Task Runner; {whose} takes it at {time} UTC if none has", { whose: c.pool.shown ? t("{login}'s Task Runner", { login: c.pool.login }) : t("the person's own Task Runner"), time: hhmm(c.pool.at) }) };
  const rel = c.released;
  if (!rel) return takerWhy(c, runners, ahead, canWrite);
  const rest = takerWhy(c, runners.filter((r) => !skipsRunner(rel, r)), ahead, canWrite);
  if (rest.code === "behind" || rest.code === "busy") return rest;
  const theirs = runners.filter((r) => skipsRunner(rel, r));
  const mine = takerWhy(c, theirs, ahead, canWrite);
  return mine.code === "behind" || mine.code === "busy" ? { code: "login", text: skippedBy(rel, theirs[0]!.login) } : rest;
}

/** whyWaiting past the call's pick, session, binding and people: what the ready runners' tiers, modes, rules, tasks, items and room say. */
function takerWhy(c: WhyCall, runners: readonly ReadyRunner[], ahead: number, canWrite: (login: string, repo: string) => boolean): { code: ModelQueueWhyCode; text: string } {
  const forTier = runners.filter((r) => r.tiers.has(c.tier));
  if (!forTier.length) return { code: "no-runner", text: `No Task Runner is ready for the ${c.tier} tier` };
  const auto = forTier.filter((r) => !r.manual);
  if (!auto.length) return { code: "manual-only", text: "Every ready Task Runner is Manual only" };
  // The items are the last question: here only the role, the repos and write permission.
  const may = auto.filter((r) => runnerTakes({ ...r, items: null }, { prompt_id: c.promptId, repos: c.repos }, canWrite));
  if (!may.length) return { code: "no-repo-access", text: c.repos.length ? "No ready Task Runner's user takes calls on its repo" : "No ready Task Runner's user may take it" };
  const task = taskOfStep(c.step);
  const takes = may.filter((r) => !r.skip.has(task));
  if (!takes.length) return { code: "task-off", text: `No ready Task Runner's user takes ${TASK_CHOICES.find((t) => t.id === task)?.title ?? task} tasks` };
  const forItems = takes.filter((r) => itemsFit(r.items ?? null, { repos: c.repos, refs: c.refs }));
  if (!forItems.length) return { code: "items-off", text: "No ready Task Runner's user takes its items: they take started items only" };
  if (!forItems.some((r) => r.free > 0)) return { code: "busy", text: "Every Task Runner that may take it is busy" };
  return { code: "behind", text: ahead === 0 ? "Next in line" : `${ahead} call${ahead === 1 ? "" : "s"} ahead` };
}

/** A queued call of the view, before the role's redaction. `pickedBy`: the login of its live pick. */
export type QueuedCall = {
  id: number; step: string; promptId: string; tier: Tier; model: string; refs: ItemRef[]; repos: string[]; forLogin: string | null;
  waitedMs: number; followUp: boolean; gating: boolean; pickedBy: string | null; pickUntil: number | null; seenAt: number; lastError: string | null;
  why: { code: ModelQueueWhyCode; text: string };
  /**
   * Its place in its tier's line: `ahead` the calls before it that count (as whyWaiting's "N calls ahead"), `of` the calls of its tier
   * that count, itself included when it does; `cls` the class it ranks with in the claim order (claim-class.ts claimClass).
   */
  ahead: number; of: number; cls: number;
};

/**
 * The queued calls with a live caller in claim order, why each waits (`showPicker`: name the picker), and the ready runners.
 * Write permission follows the room's rule (a non-write permission confirmed lately leaves a login out), unless `canWriteOf`
 * gives the rule for the runners' logins. One read wave.
 */
export async function queueView(db: Db, nowMs: number, showPicker: boolean, canWriteOf?: (logins: string[]) => (login: string, repo: string) => boolean): Promise<{ calls: QueuedCall[]; runners: ReadyRunner[] }> {
  const [v, queue] = await db.together(() => Promise.all([loadView(db, nowMs), loadQueue(db, nowMs)]));
  return queueViewIn(v, queue, showPicker, { ...(canWriteOf && { canWriteOf }) });
}

/**
 * queueView over a reading already made. `about`: only the calls that name one of these items (`repo#n`) are returned and asked who
 * they wait for; the others still count toward the calls ahead.
 */
export function queueViewIn(v: RemoteView, queue: QueueSnapshot, showPicker: boolean, o: { canWriteOf?: (logins: string[]) => (login: string, repo: string) => boolean; about?: ReadonlySet<string> } = {}): { calls: QueuedCall[]; runners: ReadyRunner[] } {
  const nowMs = v.now, canWriteOf = o.canWriteOf, about = o.about;
  const runners = readyIn(v);
  const snap = orderedOf(queue, nowMs).all.filter((r) => r.seen_at >= nowMs - CALLER_STALE_MS);
  if (!snap.length) return { calls: [], runners };
  const canWrite = canWriteOf?.(runners.map((r) => r.login)) ?? roomCanWrite(v.snapshot);
  const fresh = pickerLoginsOf(v.snapshot, nowMs);
  const ahead = new Map<Tier, number>();
  const calls: QueuedCall[] = [];
  for (const r of snap) {
    const picked = pickCounts(r, nowMs, (l) => fresh.has(l)) ? r.pickedBy : null;
    const followUp = r.parent_id !== null;
    const n = ahead.get(r.tier) ?? 0;
    const asked = !about || r.refs.some((x) => about.has(`${x.repo}#${x.number}`));
    const waits = !asked || followUp || picked !== null || r.forLogin !== null ? null : waitOf(v, r, showPicker);
    const released = releaseSkip(r, nowMs);
    const own = followUp ? r.sticky_login : r.forLogin;
    const renewsAt = asked && picked === null && own ? loginRenewalOf(v, own) : null;
    const waitedMs = r.queuedMs + (r.queuedSince === null ? 0 : Math.max(0, nowMs - r.queuedSince));
    const held = renewsAt === null && asked && picked === null && own ? usageHoldOf(v, own, r.tier, r.repos, waitedMs, canWrite, r.refusedToken) : null;
    const pool = waits === null && asked && !followUp && picked === null && r.forLogin === null ? poolWaitOf(v, r, nowMs, showPicker) : null;
    const why = whyWaiting({ released: released && { ...released, shown: showPicker }, renews: renewsAt === null ? null : { login: own!, at: renewsAt, shown: showPicker }, held: held && { ...held, shown: showPicker }, tier: r.tier, promptId: r.prompt_id, step: r.step, repos: r.repos, refs: r.refs, followUp, picked: picked === null ? null : { login: showPicker ? picked : null }, bound: r.forLogin === null ? null : { login: r.forLogin, shown: showPicker }, waits, pool }, runners, n, canWrite);
    // A call of repos or a task no ready runner takes is passed over, so it is no call ahead of the next; nor is one bound to a user.
    if (!followUp && picked === null && r.forLogin === null && why.code !== "task-off" && why.code !== "items-off" && why.code !== "no-repo-access") ahead.set(r.tier, n + 1);
    if (!asked) continue;
    const cls = claimClass(r, nowMs);
    calls.push({
      id: r.id, step: r.step, promptId: r.prompt_id, tier: r.tier, model: r.askedModel, refs: r.refs, repos: r.repos, forLogin: r.forLogin,
      waitedMs, followUp, gating: gating(r),
      pickedBy: picked, pickUntil: picked === null ? null : r.pickUntil, seenAt: r.seen_at, lastError: r.error, why, ahead: n, of: 0, cls,
    });
  }
  for (const c of calls) c.of = Math.max(ahead.get(c.tier) ?? 0, c.ahead + 1);
  return { calls, runners };
}

/**
 * The usage hold with a known end that a turn bound to `login`'s Task Runners waits out (WhyCall.held); else null. As the turn's
 * give-back check reads it: the login may write to every repo of the call (`canWrite`), none of its fresh runners that take calls
 * is ready, their reason is quota-held (loginState's rule, core-route.ts unreadyWhy), and the end the turn waits for (heldUntil)
 * keeps a call queued `queuedMs` so far within the turn's queue limit (keepsForHold, TURN_QUEUE_WAIT_MS). Like the check, the end
 * comes only from the runners that would take the turn: the claude harness, recent enough for workspace calls, not `refusedToken`,
 * offering its `tier`. It is named only when that end is
 * a usage hold's: one that is another runner's login refresh or renewal is not. A hold the turn gives the call back
 * for is not named.
 */
function usageHoldOf(v: RemoteView, login: string, tier: Tier, repos: readonly string[], queuedMs: number, canWrite: (login: string, repo: string) => boolean, refusedToken: number | null): RunnerWait | null {
  const key = login.toLowerCase(), s = v.snapshot, nowMs = v.now;
  if (!repos.every((repo) => canWrite(login, repo))) return null;
  const fresh = s.runners.filter((r) => r.login.toLowerCase() === key && takesCalls(r) && r.reportedAt !== null && r.reportedAt >= nowMs - STATUS_FRESH_MS);
  if (!fresh.length || fresh.some((r) => freshReady(s, r, nowMs)) || unreadyWhy(s, fresh) !== "quota-held") return null;
  const until = heldUntil(s, login, nowMs, { tier, accepted: v.accepted, workspace: true, refusedToken });
  const takers = fresh.filter((r) => r.harness === "claude" && !tooOldForWorkspaces(r) && r.tokenId !== refusedToken && tiersOf(r.models, v.accepted).has(tier));
  const quotaEnds = takers.flatMap((r) => (r.readiness === "quota-held" && r.until !== null && Date.parse(r.until) > nowMs ? [Date.parse(r.until)] : []));
  if (until === null || !quotaEnds.length || Math.min(...quotaEnds) !== until) return null;
  return keepsForHold(until, nowMs, queuedMs, TURN_QUEUE_WAIT_MS) ? { login, hold: "usage-limit", until } : null;
}

/** The pool wait of an unbound call of a person's work (WhyCall.pool): while it is within POOL_ROOM_WAIT_MS and a shared runner reports room for it. */
function poolWaitOf(v: RemoteView, r: ReturnType<typeof orderedOf>["all"][number], nowMs: number, shown: boolean): WhyCall["pool"] {
  const [login] = r.fallbackLogin ? [r.fallbackLogin] : [...startedOf(v).owners(r.refs)];
  if (!login) return null;
  const at = (r.queuedSince ?? r.since) + scaled(POOL_ROOM_WAIT_MS);
  if (at <= nowMs) return null;
  return (interactive(r) ? interactivePoolHasRoom(v, r, login) : poolHasRoom(v, r)) ? { login, at, shown } : null;
}

/** The one person whose Task Runner a queued call waits for (WhyCall.waits), from the same rules the claims and the taker rule use; null when none. */
function waitOf(v: RemoteView, r: ReturnType<typeof orderedOf>["all"][number], shown: boolean): WhyCall["waits"] {
  const call = { prompt_id: r.prompt_id, repos: r.repos, step: r.step, refs: r.refs, tier: r.tier, fallbackLogin: r.fallbackLogin };
  const [off] = waitingOnIn(v, call);
  if (off) return { kind: "owner-off", ...off, shown };
  const renew = loginWaitIn(v, call);
  return renew ? { kind: "login", login: renew.login, renewsAt: renew.at, shown } : null;
}
