// Task Runner routing for core tasks (design 3.1, "Where the model runs"), in one place: `runnerRoute` says what a queued
// task of an item waits for (the facts), `routeTasks` binds queued tasks to logins in claim order (the claim), and
// `giveBackCheck` says when a bound call's runner can no longer take it. Every task goes to a shared runner first. A person's
// own `do`: a change to a runner whose user's settings take fix-up work unasked (not Manual only, repos and items fit), in one of
// its slots, counting toward its Max calls at once; their question (a read-only `do`) to another user's free Interactive slot under
// the same repo, item and Manual only rules (as the model reading and Discord calls), never for a quiet pull request; then to their
// own runner, in its own lane. Any other
// task goes first to a runner whose user opted in for the repo, the task kind and the item; a task a person asked for, started or
// approved goes, when no such runner has room, to the runner of who asked for it, else the approver's or starter's; never to a runner that did not opt in. A task next() starts with a `routeAs` kind (the automatic autorepin, a `do`) counts as that kind for the opt-in. A login takes a task only through a runner of a maintainer or operator that reports ready, is claiming (a live lease or
// a recent empty claim), runs the claude harness (every turn is a workspace session) in a helper new enough for workspace sessions,
// offers the models the task needs and whose harness login is not about to refresh; and only while its free slots, less every
// lease it holds and the runs bound to it that are about to make a call, leave room. `runnerReasons` says, from the same rules, why
// each login does or does not take a queued task.
import type { Db } from "../db/index.ts";
import { AUTO_RULE, automatic, itemId, mergeApproved, onMergePath, personOf, type ItemKey, type ItemRow, type RouteRow, type RunnerFacts, type RunnerWhy, type Talk } from "../item/contract.ts";
import { HARNESS_KINDS, pushesOf, type Task, type TaskKind, type TaskScope } from "../task/contract.ts";
import { taskPromptId } from "../task/kinds/prompt-text.ts";
import { runnerDenialsOf } from "../data/access/index.ts";
import { countQueuedInteractive, loadRunnerSnapshot, readRouteRows, snapshotFrom, type RouteNeeds, noteDrops, noteRoomSeen, STATUS_FRESH_MS, type CoolRunner, type UserSettings } from "../data/runners/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import type { RunnerRow, RunnerSnapshot } from "../data/runners/types.ts";
import { queuedRouteCands, runLanesOf, type QueuedRouteCand } from "../data/task/index.ts";
import { loadItemRow } from "../data/item/index.ts";
import { configOf, heldSettings, loadTrackedRepos, readConfig, setting, SETTINGS } from "../data/control/index.ts";
import { ensurePrompts, holdPrompts, promptsRead, type PromptsRead } from "../data/prompts/index.ts";
import { claudePromptOf } from "../prompts/index.ts";
import { acceptedModels, modelsOf, REMOTE_MODELS_KEY, tierOfModel } from "../remote/mode.ts";
import type { Tier } from "../remote/protocol.ts";
import { canWriteOf, freeSlotsOf, freshReady, heldUntil, isActive, settingsOf, slotsLimitOf, takesCalls, tiersOf, tooOldForWorkspaces } from "../remote/view.ts";
import { t } from "../i18n/index.ts";
import { restrictedCapOf, restrictedStarter } from "../remote/restricted.ts";
import { fixRedMainCovers } from "../remote/fix-red-main.ts";
import { skipsIn, taskChoiceOf } from "../remote/my-tasks.ts";
import { questionSlotsOf } from "../remote/interactive-slots.ts";
import { outsideJob } from "./job-scope.ts";
import { bandOfScore, byClaim, DEFAULT_SCORE_CTX, score, taskInput, type ScoreCtx } from "../sched/score.ts";
import { loadScoreContext, SCORE_SETTING_KEYS, scoreReads, withRunnerUnits } from "../sched/score-read.ts";
import { envsOf } from "../data/build/index.ts";

const lower = (s: string) => s.toLowerCase();
const person = (login: string | undefined | null): login is string => !!login && login !== AUTO_RULE;

/** The person whose runner a task of the row goes to first: the approver, else the starter; never the automatic rule. */
const firstLogin = (row: Pick<ItemRow, "approved" | "started">): string | null => personOf(row);

/**
 * What the routing reads: the runners, the accepted model families, and the core runs each login holds that are about to make a
 * call without a lease yet, in its slots (`pending`) and on its Interactive slots (`interactivePending`: other people's questions).
 * `score`: what the scheduler's score reads beside the task (src/sched/score.ts), which orders the claims; absent: its defaults.
 */
export type RouteView = {
  snapshot: RunnerSnapshot; accepted: Record<Tier, string[]>; pending: Map<string, number>; interactivePending: Map<string, number>; now: number; score?: ScoreCtx;
  /** The most calls a restricted Task Runner holds at once (setting restricted_runner_max_calls); absent: its default. */
  restrictedCap?: number;
  /** The reviews a review channel's poster starts on shared Task Runners in 24 hours (setting discord_reviews_per_day); absent: its default. */
  reviewLimit?: number;
};

/**
 * The runners, the accepted models and the runs about to take a slot of each login: a live run whose current call is queued and not
 * yet leased, whose workspace is ready before its first call, or claimed in the last few minutes with neither (liveRunLanes `calling`).
 * A run in its passes holds a slot of its login only while one of its pass calls is still queued there, and each of its pass calls
 * queued on another login (a sibling pass routed elsewhere) holds a slot of that login until it is leased. Max calls at once bounds
 * model calls: a leased call, main or pass, counts among the leases, and a run that waits for its workspace, works between calls
 * (a build, a check, a push) or whose pass calls are all leased or finished takes no slot; the lease (src/remote/calls.ts) stays the hard cap. A person's own `do` on their own runner runs in its own lane
 * and takes no slot. `placed`: the queued pass calls of task `taskId`'s run by login (loadPassRouter); that run's pass calls queued
 * on its own login count one each, and of `placed` only the part the run does not already hold is added, so no call counts twice.
 */
export async function loadRouteView(db: Db, nowMs: number, o: RouteViewOpts = {}): Promise<RouteView> {
  const needs = await routeNeeds(db, nowMs);
  return await routeViewFrom(db, nowMs, needs, await readRouteRows(db, nowMs, needs), o);
}

export type RouteViewOpts = { placed?: { taskId: number; calls: ReadonlyMap<string, number> } };

/** What a route view read at `nowMs` reads beside its fixed queries (RouteNeeds), with the settings a settings snapshot holds. */
export type RouteReadNeeds = RouteNeeds & { prompts?: PromptsRead; models: Map<string, string | null> | undefined; sched: Map<string, string | null> | undefined; restricted?: Map<string, string | null> | undefined };

/** The needs of a route view read at `nowMs`: what the settings snapshot and the caches of the prompts and the score do not hold. */
export async function routeNeeds(db: Db, nowMs: number): Promise<RouteReadNeeds> {
  const [models, sched, restricted] = await Promise.all([heldSettings(db, REMOTE_MODELS_KEY), heldSettings(db, ...SCORE_SETTING_KEYS), heldSettings(db, ...RESTRICTED_KEYS)]);
  const prompts = promptsRead(db);
  return {
    settings: [...(models ? [] : [REMOTE_MODELS_KEY]), ...(sched ? [] : SCORE_SETTING_KEYS), ...(restricted ? [] : RESTRICTED_KEYS)], ...(prompts ? { prompts } : {}), ...scoreReads(db, nowMs),
    models, sched, restricted,
  };
}

/**
 * The view of a route view read's rows (readRouteRows, or the same columns in another statement): the runner snapshot with the
 * denials of live runner logins and no started work, the accepted models, the live run lanes and the score's context, each by its
 * loader's mapper; the prompts cache keeps what was read for it.
 */
export async function routeViewFrom(db: Db, nowMs: number, needs: RouteReadNeeds, rows: Readonly<Record<string, Record<string, unknown>[] | null>>, o: RouteViewOpts = {}): Promise<RouteView> {
  const all = (name: string): Record<string, unknown>[] => rows[name] ?? [];
  const stored = new Map(all("settings").map((r) => [r.key as string, r.value as string | null] as const));
  if (needs.prompts) holdPrompts(db, needs.prompts, Number(all("promptsSeq")[0]?.seq ?? 0), rows.prompts ?? null);
  const [, score] = await Promise.all([
    needs.prompts ? undefined : ensurePrompts(db),
    loadScoreContext(db, nowMs, {
      ...(rows.estimates ? { estimates: rows.estimates } : {}), ...(rows.odds ? { odds: rows.odds } : {}),
      ...(rows.envs ? { envs: envsOf(rows.envs, all("envTasks"), all("envLogSteps"), nowMs) } : {}), cfg: configOf(needs.sched ?? stored),
    }),
  ]);
  const snapshot = snapshotFrom({ creds: all("creds"), userSettings: all("userSettings"), cooled: all("cooled"), leases: all("leases"), marks: all("marks") }, nowMs, { live: [], prs: [] }, runnerDenialsOf(all("denials")));
  const accepted = modelsOf((needs.models ?? stored).get(REMOTE_MODELS_KEY) ?? undefined).accepted;
  const restrictedCap = SETTINGS.restrictedRunnerMaxCalls.read((needs.restricted ?? stored).get(RESTRICTED_CAP_KEY) ?? undefined);
  const reviewLimit = SETTINGS.discordReviewsPerDay.read((needs.restricted ?? stored).get(REVIEW_LIMIT_KEY) ?? undefined);
  const runs = runLanesOf(all("lanes"), all("queued"), nowMs);
  const counted = pendingOf(runs);
  if (o.placed) addPlaced(counted.pending, runs.filter((r) => r.taskId === o.placed!.taskId), o.placed.calls);
  return { snapshot, accepted, ...counted, now: nowMs, score: withRunnerUnits(db, score, snapshot, nowMs), restrictedCap, reviewLimit };
}

/**
 * A live run as the routing counts it (liveRunLanes): `elsewhere` the logins of its pass calls queued on another login, one per
 * call; `taskId` its task; `ownQueued` how many of its pass calls are queued on its own login.
 */
export type LiveRunLane = Parameters<typeof runLane>[0] & { login: string; calling: boolean; elsewhere?: readonly string[]; taskId?: number; ownQueued?: number };

/**
 * The runs of each login about to make a call, in its slots and on its Interactive slots (loadRouteView), and in the slots of each
 * login a run's pass call is queued on beside its own (`elsewhere`). A calling slots-lane run in its passes holds a slot for
 * each pass call queued on its own login (`ownQueued`). Logins compare case-insensitively. Pure.
 */
export function pendingOf(runs: readonly LiveRunLane[]): Pick<RouteView, "pending" | "interactivePending"> {
  const pending = new Map<string, number>(), interactivePending = new Map<string, number>();
  const add = (m: Map<string, number>, login: string) => m.set(lower(login), (m.get(lower(login)) ?? 0) + 1);
  for (const r of runs) {
    for (const login of r.elsewhere ?? []) add(pending, login);
    const lane = runLane(r, r.login);
    if (lane === "own" || !r.calling) continue;
    add(lane === "interactive" ? interactivePending : pending, r.login);
    if (lane === "slots" && (r.ownQueued ?? 0) > 1) pending.set(lower(r.login), pending.get(lower(r.login))! + r.ownQueued! - 1);
  }
  return { pending, interactivePending };
}

/**
 * Adds to `pending` the queued calls `placed` (by login) that `own`, the runs that placed them, do not already hold (pendingOf
 * counts their pass calls queued on their own login and elsewhere): a login gets the calls beyond the runs' count. Pure.
 */
function addPlaced(pending: Map<string, number>, own: readonly LiveRunLane[], placed: ReadonlyMap<string, number>): void {
  const held = pendingOf(own).pending, more = new Map<string, number>();
  for (const [login, n] of placed) more.set(lower(login), (more.get(lower(login)) ?? 0) + n);
  for (const [k, n] of more) {
    const extra = n - (held.get(k) ?? 0);
    if (extra > 0) pending.set(k, (pending.get(k) ?? 0) + extra);
  }
}

// ---- what a task needs, and whether a login's runners give it ------------------------------------------------------------------

/** The model tiers a task's calls need on one login: its kind's prompt first, then the gate's push check for a pushing task. */
export function tiersFor(kind: TaskKind, scope: TaskScope | null): Tier[] {
  const id = taskPromptId({ kind, scope });
  if (!id) return [];
  const tiers = new Set<Tier>([tierOfModel(claudePromptOf(id).models[0]!)]);
  if (pushesOf(kind, scope)) tiers.add(tierOfModel(claudePromptOf("task.push-check").models[0]!));
  return [...tiers];
}

/**
 * `room`: the slots a task may take now; `idle`: of them, those free now rather than held by a background call it goes past.
 * `fault`: the credentials whose own state is the reason (offline, not ready, quota-held, not claiming), not yet cooling off; a
 * give-back for that reason counts toward their cool-off (giveBackCheck). `denied`: `not-ready` because the user may not write to the repo.
 */
type LoginState = { ok: true; room: number; idle: number } | { ok: false; why: RunnerWhy; offlineSince?: string; denied?: true; fault?: CoolRunner[] };

/** Where a login's runners take the task: their slots (or own lane), or their user's Interactive slots. */
type Lane = "slots" | "interactive";

/**
 * The numbers a login's room for a task comes from (loginState), on its `lane`. Slots: `slots` the slots of the runners that would
 * take the task, less each one's fast lane; `free` those not held by a lease (for a person's task, background calls do not hold
 * one); `leased` their leases outside the own lane, `background` of them background calls; `pending` the runs bound to the login
 * that have no call yet. Interactive: `slots` the user's Interactive slots for questions, `leased` their interactive leases,
 * `pending` the questions bound to them without one. `maxCalls`: the Max calls at once of the runners that would take the task, added up; `userLeased`: the leases
 * they hold that count toward it.
 */
export type LoginNumbers = { lane: Lane; slots: number; free: number; leased: number; background: number; pending: number; maxCalls: number; userLeased: number };

/**
 * Why one runner of a login is no room for a task, the first in loginState's order: its status is stale (`offline`), it is not
 * ready (quota-held, its harness login refreshing, or another readiness, also while it cools off), it cools off while it reports
 * ready (`cooled-off`; the login's reason for it is not-ready), it is not claiming, it runs another harness
 * than claude, its helper is too old for workspace sessions (`version`), it offers no model of the task's turn tier, or (on the
 * interactive lane) it runs no interactive lane. Null: it passes every check, and the login's room counts it.
 */
export type RunnerSkip = "offline" | "cooled-off" | "quota-held" | "login-refresh" | "not-ready" | "not-claiming" | "harness" | "version" | "no-model" | "no-lane";

/** One runner of a login as runnerReasons reports it: what it reported and why it is no room, if it is not. */
export type RunnerCheck = { tokenId: number; label: string | null; helperVersion: string | null; slots: number | null; busy: number | null; skip: RunnerSkip | null };

/**
 * Whether the login's runners can take a task needing `tiers` (the first is its turn's) on `repo` now, and the room they have
 * for it; else the first reason in the order a person fixes them: offline, not ready (quota-held, its harness login refreshing
 * or about to refresh, another readiness, or reporting but not claiming; a runner cooling off is named by the readiness it reports, and not-ready when it reports ready, but only when all of the login's fresh runners cool off; otherwise the runners not cooling off name the reason), no claude runner with a model of each needed tier (a turn is a
 * workspace session, which only the claude harness leases: src/remote/calls.ts leaseOne), its claude runners too old for
 * workspace sessions (`version`: calls.ts WORKSPACE_HELPER), or no room: no free slot (`busy`), free slots but their own Max calls
 * at once used up (`at-limit`), or free slots that the runs bound to it without a call yet will take (`reserved`). On the
 * `interactive` lane only runners that run an interactive lane (HelperStatus.interactiveLane) count, and the room is the user's
 * Interactive slots for questions (questionSlotsOf: the number they set, else 1 on a shared runner), less their interactive leases
 * and the questions bound to them without one. `person`: the task is a person's work (asked for, started or approved), which goes
 * past the background calls a slot runs (freeSlotsOf `past`): its bound call takes that slot next. Automatic work waits for a free slot. Pure.
 */
function loginState(v: RouteView, login: string, repo: string, tiers: readonly Tier[], lane: Lane = "slots", person = false): LoginState {
  return loginRead(v, login, repo, tiers, lane, person).state;
}

/** loginState with the numbers its room comes from, once it gets that far (null before). Pure. */
function loginRead(v: RouteView, login: string, repo: string, tiers: readonly Tier[], lane: Lane, person: boolean): { state: LoginState; numbers: LoginNumbers | null } {
  const s = v.snapshot, key = lower(login), now = v.now;
  const no = (why: RunnerWhy, o: { offlineSince?: string; denied?: true; fault?: CoolRunner[] } = {}) => ({ state: { ok: false as const, why, ...o }, numbers: null });
  const mine = s.runners.filter((r) => lower(r.login) === key && takesCalls(r));
  const fresh = mine.filter((r) => r.reportedAt !== null && r.reportedAt >= now - STATUS_FRESH_MS);
  // Only the claude harness runs turns, the calls a give-back returns.
  const fault = (rs: RunnerRow[]): CoolRunner[] => rs.filter((r) => r.harness === "claude" && !s.cooled.has(r.tokenId)).map((r) => ({ tokenId: r.tokenId, login: r.login }));
  if (!fresh.length) {
    const seen = mine.flatMap((r) => (r.reportedAt ? [r.reportedAt] : []));
    return no("offline", { fault: fault(mine), ...(seen.length && { offlineSince: new Date(Math.max(...seen)).toISOString() }) });
  }
  if (!canWriteOf(s)(login, repo)) return no("not-ready", { denied: true });
  const ready = fresh.filter((r) => freshReady(s, r, now));
  if (!ready.length) {
    // The readiness the runners report names the reason; the runners not cooling off name it, and when all of them cool off, the
    // readiness they report does (a cooled-off runner that reports ready is not ready). So a cooled runner does not change what
    // the login's other runners are given back for.
    const why = unreadyWhy(s, fresh);
    return no(why, why !== "login-refresh" ? { fault: fault(fresh) } : {});
  }
  // A harness login that renews soon leaves every core turn (an hour's limit) for after its refresh (src/remote/view.ts LOGIN_CUT_MIN_MS).
  const roomy = ready.filter((r) => (r.loginRenewsAt ?? 0) <= now);
  if (!roomy.length) return no("login-refresh");
  const active = roomy.filter((r) => isActive(r, now));
  if (!active.length) return no("not-ready", { fault: fault(roomy) });
  const offers = (r: RunnerRow, t: Tier) => tiersOf(r.models, v.accepted).has(t);
  const claude = active.filter((r) => r.harness === "claude");
  // The claim leases no workspace session to a helper older than WORKSPACE_HELPER (src/remote/calls.ts), so it is no room.
  const able = claude.filter((r) => !tooOldForWorkspaces(r));
  if (claude.length && !able.length) return no("version");
  const turn = tiers[0];
  const takers = turn ? able.filter((r) => offers(r, turn)) : able;
  if (!takers.length || tiers.some((t) => !able.some((r) => offers(r, t)))) return no("no-model");
  const st = settingsOf(s, login), leases = s.leasedByLogin.get(key);
  const base = { maxCalls: takers.reduce((n, r) => n + r.maxCalls, 0), userLeased: takers.reduce((n, r) => n + r.leased, 0) };
  if (lane === "interactive") {
    const slots = questionSlotsOf(st);
    if (slots <= 0 || !takers.some((r) => r.interactiveLane === true)) return no("not-opted-in");
    const leased = leases?.interactive ?? 0, pending = v.interactivePending.get(key) ?? 0;
    const numbers: LoginNumbers = { lane, slots, free: Math.max(0, slots - leased), leased, background: 0, pending, ...base };
    const room = slots - leased - pending;
    return { state: room > 0 ? { ok: true, room, idle: room } : { ok: false, why: "busy" }, numbers };
  }
  const pending = v.pending.get(key) ?? 0;
  const slotsFree = (past: boolean, max = true) => takers.reduce((n, r) => n + freeSlotsOf(r, { past, max }), 0);
  const roomOf = (past: boolean) => slotsFree(past) - pending;
  const free = slotsFree(person);
  const numbers: LoginNumbers = {
    lane, slots: takers.reduce((n, r) => n + slotsLimitOf(r, false), 0), free,
    leased: takers.reduce((n, r) => n + r.leased, 0), background: takers.reduce((n, r) => n + r.yielding, 0), pending, ...base,
  };
  const room = roomOf(person);
  if (room > 0) return { state: { ok: true, room, idle: roomOf(false) }, numbers };
  // No free slot; free slots, but each runner's own Max calls at once is used up by calls and runs about to make one; or free slots
  // that the runs bound to the login without a call yet will take.
  return { state: { ok: false, why: slotsFree(person, false) - pending > 0 ? "at-limit" : free > 0 ? "reserved" : "busy" }, numbers };
}

/**
 * Why a login whose fresh runners that take calls (`fresh`, none of them ready) cannot take a task, as loginState names it: the
 * readiness of the runners not cooling off, or of all of them when every one cools off; quota-held before login-refresh before
 * not-ready. Pure.
 */
export function unreadyWhy(s: RunnerSnapshot, fresh: readonly RunnerRow[]): "quota-held" | "login-refresh" | "not-ready" {
  const named = fresh.filter((r) => !s.cooled.has(r.tokenId)), by = named.length ? named : fresh;
  return by.some((r) => r.readiness === "quota-held") ? "quota-held" : by.some((r) => r.readiness === "login-refresh") ? "login-refresh" : "not-ready";
}

/** Why each of a login's runners that takes calls is or is not room for a task needing `tiers` on `lane` (RunnerSkip), in loginRead's order. Pure. */
function runnerChecks(v: RouteView, login: string, tiers: readonly Tier[], lane: Lane): RunnerCheck[] {
  const s = v.snapshot, now = v.now, turn = tiers[0];
  const skipOf = (r: RunnerRow): RunnerSkip | null => {
    if (r.reportedAt === null || r.reportedAt < now - STATUS_FRESH_MS) return "offline";
    if (r.readiness !== "ready") return r.readiness === "quota-held" ? "quota-held" : r.readiness === "login-refresh" ? "login-refresh" : "not-ready";
    if (s.cooled.has(r.tokenId)) return "cooled-off";
    if ((r.loginRenewsAt ?? 0) > now) return "login-refresh";
    if (!isActive(r, now)) return "not-claiming";
    if (r.harness !== "claude") return "harness";
    if (tooOldForWorkspaces(r)) return "version";
    if (turn && !tiersOf(r.models, v.accepted).has(turn)) return "no-model";
    if (lane === "interactive" && r.interactiveLane !== true) return "no-lane";
    return null;
  };
  return s.runners.filter((r) => lower(r.login) === lower(login) && takesCalls(r))
    .map((r) => ({ tokenId: r.tokenId, label: r.label, helperVersion: r.helperVersion, slots: r.slots, busy: r.busy, skip: skipOf(r) }));
}

/** Every slot the task could take is in use, held for runs bound to it, or its runners' Max calls at once are: a slot frees in time. */
const full = (why: RunnerWhy | undefined): boolean => why === "busy" || why === "at-limit" || why === "reserved";

/**
 * What holds full shared runners (each `busy`, `at-limit` or `reserved`), as the wait names it: `at-limit` when one of them is held
 * by its own Max calls at once, else `reserved` when one has free slots that runs bound to it will take, else `busy`. So the
 * line says "all slots busy" only when no shared runner that takes the task has a free slot.
 */
const heldBy = (whys: readonly RunnerWhy[]): "busy" | "at-limit" | "reserved" =>
  whys.includes("at-limit") ? "at-limit" : whys.includes("reserved") ? "reserved" : "busy";

/** RunnerFacts' flags for full shared runners held by `why` (heldBy). */
const sharedFlags = (why: "busy" | "at-limit" | "reserved"): Pick<RunnerFacts, "sharedAtLimit" | "sharedHeld"> =>
  why === "at-limit" ? { sharedAtLimit: true } : why === "reserved" ? { sharedHeld: true } : {};

/**
 * Whether a user's Task Runner settings let their runners take the repo's task of `kind` and `scope` on the row that nobody
 * asked them for: My repos, My tasks (taskChoiceOf), the item choice (All; Started: a person started or approved the item, or
 * `asker` asked for the task; Mine: this user did) and Manual only. A person's `do` that changes code goes by the Fix-up choice; their
 * question by none (owner, 12-01). Any task on a red-main PR also passes the Fix red main opt-in for the repo, whatever the rest
 * says (owner, 11-28); a `do` passes `redMain: false`, as that opt-in covers main-fix work only. A null row is automatic work not
 * yet taken up. Pure.
 */
function takesUnasked(st: UserSettings, login: string, o: UnaskedTask): boolean {
  return unaskedSkip(st, login, o) === null;
}

type UnaskedTask = { repo: string; kind: TaskKind; scope: TaskScope | null; row: RouteRow | null; redMain?: boolean; asker?: string | null };

/** The setting that leaves a task out of what a user's runners take unasked (takesUnasked): Manual only, My repos, My tasks, the item choice. */
export type SettingSkip = "manual-only" | "repos" | "task-kind" | "items";

/** The first of the user's settings that leaves the task out (takesUnasked), in that order; null when they take it. Pure. */
function unaskedSkip(st: UserSettings, login: string, o: UnaskedTask): SettingSkip | null {
  if ((o.redMain ?? !!o.row?.redMain) && st.fixRedMain && fixRedMainCovers(st, [o.repo])) return null;
  if (st.manualOnly) return "manual-only";
  if (st.repos.length > 0 && !st.repos.includes(o.repo)) return "repos";
  const choice = o.kind === "do" ? (pushesOf(o.kind, o.scope) ? taskChoiceOf("fix", null) : null) : taskChoiceOf(o.kind, o.scope);
  if ((o.kind !== "do" && choice === null) || (choice !== null && skipsIn(st.skipTasks).has(choice))) return "task-kind";
  if (st.taskItems === "all") return null;
  const by = [o.row?.approved?.login, o.row?.started?.login, o.asker];
  return (st.taskItems === "mine" ? by.some((l) => !!l && lower(l) === lower(login)) : by.some(person)) ? null : "items";
}

/** The logins with a runner of a maintainer or operator, sorted. */
const loginsOf = (s: RunnerSnapshot): string[] => [...new Set(s.runners.filter(takesCalls).map((r) => r.login))].sort();

/** Whether a user's runners take `asker`'s `do` of this form on the repo's item unasked (takesUnasked; the Fix red main opt-in does not count). */
const takesDo = (v: RouteView, login: string, o: { repo: string; pushes: boolean; row: RouteRow | null; asker: string }): boolean =>
  takesUnasked(settingsOf(v.snapshot, login), login, { repo: o.repo, kind: "do", scope: o.pushes ? "push" : "read-only", row: o.row, redMain: false, asker: o.asker });

/**
 * The login whose Interactive slots take `asker`'s question on the repo's item (`row`) now, the one with the most room: its user's
 * settings take the question (takesDo: not Manual only, repos and items fit); `busy` when every such user has all their Interactive
 * slots in use; null when none could. Never the asker. Pure.
 */
function interactiveRoute(v: RouteView, asker: string, repo: string, tiers: readonly Tier[], row: RouteRow | null): { login: string } | "busy" | null {
  let best: { login: string; room: number } | null = null, busy = false;
  for (const login of loginsOf(v.snapshot)) {
    if (lower(login) === lower(asker) || !takesDo(v, login, { repo, pushes: false, row, asker })) continue;
    const st = loginState(v, login, repo, tiers, "interactive");
    if (st.ok) { if (!best || st.room > best.room) best = { login, room: st.room }; }
    else if (full(st.why)) busy = true;
  }
  return best ? { login: best.login } : busy ? "busy" : null;
}

/** A question (a read-only `do`) may go to another user's Interactive slots: never a change, never on a quiet pull request. */
const asksElsewhere = (kind: TaskKind, scope: TaskScope | null, quiet: boolean): boolean => kind === "do" && !pushesOf(kind, scope) && !quiet;

// ---- what an item waits for (the facts) -------------------------------------------------------------------------------------

/**
 * The login among `logins` whose runners have the most room for a task needing `tiers` on the repo now, free slots before those a
 * person's task goes past (loginState `person`); null when none has room.
 */
function mostRoom(v: RouteView, logins: readonly string[], repo: string, tiers: readonly Tier[], person = false): string | null {
  let best: { login: string; room: number; idle: number } | null = null;
  for (const login of logins) {
    const st = loginState(v, login, repo, tiers, "slots", person);
    if (st.ok && (!best || st.idle > best.idle || (st.idle === best.idle && st.room > best.room))) best = { login, room: st.room, idle: st.idle };
  }
  return best?.login ?? null;
}

/** The logins whose runners take `asker`'s pushing `do` on the repo unasked (takesDo: not Manual only, Fix-up work, repos and items fit). */
const doPool = (v: RouteView, asker: string, repo: string, row: RouteRow | null): string[] =>
  loginsOf(v.snapshot).filter((l) => takesDo(v, l, { repo, pushes: true, row, asker }));

/**
 * Whether a task of `kind` a person asked for can run now on the runners it goes to, and why not. Their `do` goes to a shared
 * runner first: a change to one whose settings take it with a free slot (doPool), a question to another user's free Interactive slot
 * (asksElsewhere: never for a quiet pull request); then to their own runner, in its own lane. `shared`: their own runner
 * cannot take it and the shared ones are all busy. Any other kind: their own runner with room (the item's route covers the
 * shared runners). `quiet`: the item is a quiet pull request; `row`: the item's, for the shared runners' item choice.
 */
export function ownRunner(v: RouteView, login: string, repo: string, kind: TaskKind, scope: TaskScope | null = null, o: { quiet?: boolean; row?: RouteRow | null } = {}): RunnerFacts {
  const tiers = tiersFor(kind, scope);
  const st = loginState(v, login, repo, tiers, "slots", true);
  if (kind !== "do") return slotsOf(v, login, repo, tiers, true);
  let busy = false, held: Pick<RunnerFacts, "sharedAtLimit" | "sharedHeld"> = {};
  if (pushesOf(kind, scope)) {
    const pool = doPool(v, login, repo, o.row ?? null);
    if (mostRoom(v, pool, repo, tiers, true)) return { first: login, ready: true };
    const fulls = pool.flatMap((l) => { const x = loginState(v, l, repo, tiers, "slots", true); return !x.ok && full(x.why) ? [x.why] : []; });
    busy = fulls.length > 0;
    if (busy) held = sharedFlags(heldBy(fulls));
  } else if (asksElsewhere(kind, scope, o.quiet ?? false)) {
    const other = interactiveRoute(v, login, repo, tiers, o.row ?? null);
    if (other && other !== "busy") return { first: login, ready: true };
    busy = other === "busy";
  }
  if (st.ok || full(st.why)) return { first: login, ready: true };
  return { first: login, ready: false, why: busy ? "busy" : st.why, ...(busy && { shared: true as const, ...held }), ...(!busy && st.offlineSince && { offlineSince: st.offlineSince }) };
}

/** The kinds of task a person starts on an item (review, fix-up, implement): what readerRoom checks other users' settings against. */
const STARTED_KINDS: readonly TaskKind[] = ["review", "fix", "implement"];

/** A ready runner is near its plan limit when a usage window is within this many points of the reserve its user keeps free. */
export const NEAR_QUOTA_POINTS = 10;

/** Whether runner `r` reports a plan window within NEAR_QUOTA_POINTS of the reserve kept free (`reserve`, percent per window). */
export function nearQuota(r: Pick<RunnerRow, "usage" | "reserve">, reserve: { fiveHour: number; weekly: number }): boolean {
  const u = r.usage as { fiveHour?: { usedPercent?: unknown } | null; weekly?: { usedPercent?: unknown } | null } | null;
  const keep = r.reserve ?? reserve;
  const near = (w: { usedPercent?: unknown } | null | undefined, kept: number): boolean => typeof w?.usedPercent === "number" && w.usedPercent >= 100 - kept - NEAR_QUOTA_POINTS;
  return !!u && (near(u.fiveHour, keep.fiveHour) || near(u.weekly, keep.weekly));
}

/** One user's runners as readerRoom counts them: ready runners, their call slots and those free, and those near their plan limit. */
export type RoomCount = { runners: number; slots: number; free: number; nearQuota: number };

/**
 * The Task Runners that can take `reader`'s work now in `repos`: `shared`, per other user, the ready runners whose settings take a
 * task a person starts (review, fix-up or implement) in at least one of the repos, as the routing tries them first (runnerRoute:
 * takesUnasked, then the login's room for a person's task); `own`, the reader's own runners (`connected`: a fresh status), the
 * fallback when no shared runner has room. A login's runners count (`runners`) only where the routing's own reading of its room
 * gets to numbers: on the first of `repos` where it has write permission, a login not renewing, a helper new enough and a model of
 * the tier; else it counts none. Free slots count leases only, not runs bound without a call yet. Pure.
 */
export function readerRoom(v: RouteView, reader: string, repos: readonly string[]): { shared: (RoomCount & { login: string })[]; own: RoomCount & { connected: number } } {
  const s = v.snapshot, me = lower(reader);
  type Where = { repo: string; kind: TaskKind };
  // The login's room in the first of `where` its runners get to count in (loginRead has numbers: write permission on the repo, a login
  // not renewing, a helper new enough, a model of the tier): the runners the gates refuse are no room, and count for none.
  const count = (login: string, where: readonly Where[]): RoomCount => {
    const key = lower(login);
    for (const { repo, kind } of where) {
      const n = loginRead(v, login, repo, tiersFor(kind, null), "slots", true).numbers;
      if (!n) continue;
      const ready = s.runners.filter((r) => lower(r.login) === key && takesCalls(r) && freshReady(s, r, v.now) && isActive(r, v.now));
      const reserve = settingsOf(s, login).reserve;
      return { runners: ready.length, slots: n.slots, free: n.free, nearQuota: ready.filter((r) => nearQuota(r, reserve)).length };
    }
    return { runners: 0, slots: 0, free: 0, nearQuota: 0 };
  };
  const shared: (RoomCount & { login: string })[] = [];
  for (const login of loginsOf(s)) {
    if (lower(login) === me) continue;
    const st = settingsOf(s, login);
    const where = repos.flatMap((repo): Where[] => {
      const kind = STARTED_KINDS.find((k) => takesUnasked(st, login, { repo, kind: k, scope: null, row: null, asker: reader }));
      return kind ? [{ repo, kind }] : [];
    });
    const c = count(login, where);
    if (c.runners > 0) shared.push({ login, ...c });
  }
  const connected = s.runners.filter((r) => lower(r.login) === me && takesCalls(r) && r.reportedAt !== null && r.reportedAt >= v.now - STATUS_FRESH_MS).length;
  return { shared, own: { connected, ...count(reader, repos.map((repo): Where => ({ repo, kind: "review" }))) } };
}

/**
 * Whether a message a person sends on the item can be read and answered now (Talk): another user's free Interactive slot first
 * (asksElsewhere), else their own runner. The reading of free text runs on the same runners (src/commands/read.ts). `changes`:
 * a change they ask for can run now (ownRunner). `ahead`: the interactive calls queued now; `row`: the item's, for the shared
 * runners' item choice. Pure.
 */
export function talkOf(v: RouteView, login: string, repo: string, o: { quiet: boolean; ahead: number; row?: RouteRow | null }): Talk {
  const row = o.row ?? null;
  const changes = ownRunner(v, login, repo, "do", "push", { row }).ready;
  const tiers = tiersFor("do", "read-only");
  const other = o.quiet ? null : interactiveRoute(v, login, repo, tiers, row);
  if (other && other !== "busy") return { state: "opted-in", changes };
  const st = loginState(v, login, repo, tiers, "slots", true);
  if (st.ok || full(st.why)) return { state: "own", changes };
  if (other === "busy") return { state: "busy", ahead: o.ahead, changes };
  return { state: "none", changes };
}

/** How long one person's talk state on the same items is reused: every change of the core reads an open item again. */
const TALK_KEEP_MS = 3_000;
const talkKept = new Map<string, { at: number; talk: Promise<Talk> }>();

/**
 * Whether a model can read what `login` writes on the items now (talkOf over the routing view and the queued interactive calls):
 * the item page shows it before they type, and request() checks it before it records a message for a later reading. The repo is
 * the first item's; any quiet item among them keeps the question off other users' Interactive slots.
 */
export function talkFor(db: Db, login: string, items: ItemKey | readonly ItemKey[]): Promise<Talk> {
  const list: readonly ItemKey[] = Array.isArray(items) ? items : [items as ItemKey];
  if (!list.length) return Promise.resolve({ state: "none", changes: false });
  const now = Date.now();
  const ids = list.map((i) => itemId(i));
  const key = `${lower(login)}\n${ids.join(",")}`;
  const hit = talkKept.get(key);
  if (hit && now - hit.at < TALK_KEEP_MS) return hit.talk;
  for (const [k, v] of talkKept) if (now - v.at >= TALK_KEEP_MS) talkKept.delete(k);
  // Kept for every job of the process: read as no job's (src/runner/job-scope.ts).
  const talk = outsideJob(async () => {
    const [v, ahead, quiet, row] = await Promise.all([loadRouteView(db, now), countQueuedInteractive(db), loadQuiet(db, ids), loadItemRow(db, list[0]!)]);
    return talkOf(v, login, list[0]!.repo, { quiet: quiet.size > 0, ahead, row });
  });
  talkKept.set(key, { at: now, talk });
  void talk.catch(() => talkKept.delete(key));
  return talk;
}

/**
 * Whether the automatic merge rule takes up a PR with this review route (design 2.4, 10.4): an opted-in runner can review it
 * now, or every opted-in runner that could is busy, so the review waits for a slot. Offline, not ready or without the model,
 * the PR stays idle. The reducer's `auto-eligible` and the cut-over's rule check both go by it.
 */
export function ruleTakesUp(r: RunnerFacts | undefined): boolean {
  return r?.ready === true || (r?.first === null && full(r.why));
}

/**
 * The route of one model kind of an item: the shared runners first (those whose users opted in for the repo, the task kind and the
 * item), then the approver's or starter's runner when none of them has room. Ready while one of them can take the task now. When
 * no shared runner can, the person's runner's facts, with `shared` when some shared runner is full (the task goes to whichever
 * frees first), and `sharedAtLimit` or `sharedHeld` for what holds them (heldBy); without a person, full opted-in runners read
 * what holds them: `at-limit`, `reserved` or `busy` (heldBy). `redMain`: the item is a red-main PR (the
 * row's mark when absent). `routeAs`: the kind whose opt-in routes a task next() starts of this kind (TaskTrigger.routeAs).
 * `asker`: the person who asked for the task, whose work goes past background calls and counts for the item choice. A null row is
 * automatic work not yet taken up.
 */
export function runnerRoute(v: RouteView, o: { row: RouteRow | null; repo: string; kind: TaskKind; scope?: TaskScope | null; redMain?: boolean; routeAs?: TaskKind; asker?: string | null }): RunnerFacts {
  const scope = o.scope ?? null, tiers = tiersFor(o.kind, scope);
  const first = o.row ? firstLogin(o.row) : null;
  const asker = person(o.asker) ? o.asker : null;
  const as = o.routeAs ? { kind: o.routeAs, scope: null } : { kind: o.kind, scope };
  const takers = loginsOf(v.snapshot).filter((l) => takesUnasked(settingsOf(v.snapshot, l), l, { repo: o.repo, ...as, row: o.row, redMain: o.redMain, asker }));
  // A person's work (their item, or a task they asked for) goes past background calls (loginState `person`), as routeTasks binds it.
  const states = takers.map((l) => loginState(v, l, o.repo, tiers, "slots", first !== null || asker !== null));
  if (states.some((x) => x.ok)) return { first: null, ready: true };
  const fulls = states.flatMap((x) => (!x.ok && full(x.why) ? [x.why] : []));
  const own = first ? slotsOf(v, first, o.repo, tiers, true) : null;
  if (own) return fulls.length ? { ...own, shared: true, ...sharedFlags(heldBy(fulls)) } : own;
  if (fulls.length) return { first: null, ready: false, why: heldBy(fulls) };
  const manual = loginsOf(v.snapshot).some((l) => settingsOf(v.snapshot, l).manualOnly && loginState(v, l, o.repo, tiers).ok);
  return { first: null, ready: false, why: manual ? "manual-only" : "not-opted-in" };
}

/** Whether one login's runners have room for a task needing `tiers` now (a person's task: `person`), as RunnerFacts naming them. */
function slotsOf(v: RouteView, login: string, repo: string, tiers: readonly Tier[], person = false): RunnerFacts {
  const st = loginState(v, login, repo, tiers, "slots", person);
  return st.ok ? { first: login, ready: true } : { first: login, ready: false, why: st.why, ...(st.offlineSince && { offlineSince: st.offlineSince }) };
}

// ---- which runner claims a run ------------------------------------------------------------------------------------------------

/**
 * `interactive`: another person's question, on the login's Interactive slots. `restricted`: a review on its starter's restricted Task
 * Runner (src/remote/restricted.ts): its run is restricted, and so are its calls. `counts`: a review-channel start that goes to shared
 * runners and does not count toward its poster's daily limit yet (sharedCount); the claim counts it, at most `limit` in the window.
 */
export type Route = { login: string; ownLane: boolean; interactive?: true; restricted?: true; counts?: ReviewCount };

/** A review-channel start to count toward its poster's daily limit when its review is claimed on a shared runner: the start's time and the limit. */
export type ReviewCount = { at: string; limit: number };

/** Counts a claim on `login`, so one pass does not over-fill its runners. */
const take = (v: RouteView, login: string, ownLane: boolean): Route => {
  if (!ownLane) v.pending.set(lower(login), (v.pending.get(lower(login)) ?? 0) + 1);
  return { login, ownLane };
};
const takeInteractive = (v: RouteView, login: string): Route => {
  v.interactivePending.set(lower(login), (v.interactivePending.get(lower(login)) ?? 0) + 1);
  return { login, ownLane: false, interactive: true };
};

const RESTRICTED_CAP_KEY = SETTINGS.restrictedRunnerMaxCalls.name;
const REVIEW_LIMIT_KEY = SETTINGS.discordReviewsPerDay.name;
const RESTRICTED_KEYS = [RESTRICTED_CAP_KEY, REVIEW_LIMIT_KEY];

/**
 * The view of `login`'s restricted Task Runners as its only runners (src/remote/restricted.ts), so the room, readiness and give-back
 * rules of a login apply to them: each counts as a runner that takes calls, with its Max calls at once at most the restricted cap, and
 * no write permission is asked (it reviews its owner's item in a public repo). The pending counts are the view's own maps. Pure.
 */
export function restrictedView(v: RouteView, login: string): RouteView {
  const cap = v.restrictedCap ?? SETTINGS.restrictedRunnerMaxCalls.read(undefined);
  const runners = (v.snapshot.restricted ?? []).filter((r) => lower(r.login) === lower(login)).map((r) => ({ ...r, role: "maintainer" as const, maxCalls: restrictedCapOf(r, cap) }));
  return { ...v, snapshot: { ...v.snapshot, runners, denied: new Set() } };
}

/**
 * A review whose start is its starter's from a review channel (restrictedStarter) goes first to the starter's restricted Task Runner,
 * when it is fresh, ready, claiming and has room under the restricted cap (restrictedView); null otherwise, and the task goes by
 * the other routes (shared runners first). Counts the claim in `v`.
 */
function restrictedRoute(v: RouteView, task: Task, row: RouteRow): Route | null {
  const starter = restrictedStarter(task, row, v.snapshot.reviewMarks?.get(itemId(task.item)));
  if (!starter || !v.snapshot.restricted?.length) return null;
  if (!loginState(restrictedView(v, starter), starter, task.item.repo, tiersFor(task.kind, task.scope), "slots", true).ok) return null;
  return { ...take(v, starter, false), restricted: true };
}

/**
 * A review whose start is its starter's from a review channel and which its starter's restricted Task Runner does not take now
 * (restrictedRoute) runs on shared runners only as one of the poster's reviews there, which count toward the daily limit
 * (discord_reviews_per_day, src/discord/review-channel.ts). A start that counts already, or none: null, nothing to count. One that
 * does not count yet: the start to count (ReviewCount) while the poster has some of the limit left, else `full`, and the review
 * waits for a runner: their restricted one, or a shared one once the window frees a review. Pure.
 */
function sharedCount(v: RouteView, task: Task, row: RouteRow): ReviewCount | "full" | null {
  const mark = v.snapshot.reviewMarks?.get(itemId(task.item));
  if (!mark || mark.counted !== false || restrictedStarter(task, row, mark) === null) return null;
  const limit = v.reviewLimit ?? SETTINGS.discordReviewsPerDay.read(undefined);
  return (mark.used ?? 0) < limit ? { at: mark.at, limit } : "full";
}

/**
 * The person whose runner a task falls back to when no shared runner has room: who asked for it, else the approver or starter,
 A person's own `do` is not here: it goes by doRoute.
 */
function ownRoute(v: RouteView, task: Task, row: RouteRow, tiers: readonly Tier[] = tiersFor(task.kind, task.scope)): Route | null {
  const repo = task.item.repo;
  const asked = person(task.requestedBy?.login) ? task.requestedBy!.login : null;
  for (const login of [asked, firstLogin(row)]) if (login && loginState(v, login, repo, tiers, "slots", true).ok) return take(v, login, false);
  return null;
}

/**
 * A person's own `do`, shared runners first: a change to the runner with the most room among those whose settings take it
 * (doPool), in one of its slots (runLane); a question to another user's free Interactive slot (asksElsewhere). Then their own
 * runner, in its own lane (no room). Null for a task that is no person's `do`, and `none` when none can take it now. Counts the
 * claim in `v`.
 */
function doRoute(v: RouteView, task: Task, row: RouteRow, quiet: boolean): Route | "none" | null {
  const asked = person(task.requestedBy?.login) ? task.requestedBy!.login : null;
  if (!asked || task.kind !== "do") return null;
  const repo = task.item.repo, tiers = tiersFor(task.kind, task.scope);
  if (pushesOf(task.kind, task.scope)) {
    const shared = mostRoom(v, doPool(v, asked, repo, row), repo, tiers, true);
    if (shared) return take(v, shared, lower(shared) === lower(asked));
  } else if (asksElsewhere(task.kind, task.scope, quiet)) {
    const other = interactiveRoute(v, asked, repo, tiers, row);
    if (other && other !== "busy") return takeInteractive(v, other.login);
  }
  const st = loginState(v, asked, repo, tiers, "slots", true);
  return st.ok || full(st.why) ? take(v, asked, true) : "none";
}

/**
 * Where a run of `task` claimed by `login` runs: a person's `do` on their own runner in its own lane, outside its limit; their
 * question on another user's runner on that user's Interactive slots; their change on a shared runner, and any other task, in one
 * of the runner's slots, counting toward that runner's own Max calls at once. The routes above bind it so (doRoute).
 */
export function runLane(task: Pick<Task, "kind" | "pushes"> & { requestedBy: { login: string } | null }, login: string): "own" | "interactive" | "slots" {
  if (task.kind !== "do") return "slots";
  const asker = person(task.requestedBy?.login) ? task.requestedBy!.login : null;
  if (asker && lower(asker) === lower(login)) return "own";
  return task.pushes ? "slots" : "interactive";
}

/** Whether a task is a person's work: someone asked for it, or a person started or approved its item. */
const personsTask = (task: Task, row: RouteRow): boolean => person(task.requestedBy?.login) || firstLogin(row) !== null;

/**
 * The kind whose opt-in routes a task next() started (TaskTrigger.routeAs). An automatic autorepin a release before routeAs queued
 * has none and routes as a fix-up; drop that fallback after the next deploy after 2026-12-07.
 */
function routeAsOf(task: Task): Exclude<TaskKind, "do"> | undefined {
  if (task.requestedBy !== null) return undefined;
  return task.trigger.routeAs ?? (task.kind === "do" && task.trigger.preset === "autorepin" ? "fix" : undefined);
}

/**
 * An opted-in runner for the task: the login with the most room first, so the work spreads; a person's task (personsTask) goes
 * past background calls (loginState `person`). A person's `do` goes by doRoute; a task next() started with a `routeAs` kind (the
 * automatic autorepin) goes to runners opted in to that kind. Counts the claim in `v`.
 */
function optedInRoute(v: RouteView, task: Task, row: RouteRow, tiers: readonly Tier[] = tiersFor(task.kind, task.scope)): Route | null {
  const routeAs = routeAsOf(task);
  if (task.kind === "do" && !routeAs) return null;
  const repo = task.item.repo;
  const as = routeAs ? { kind: routeAs, scope: null } : { kind: task.kind, scope: task.scope };
  const asker = person(task.requestedBy?.login) ? task.requestedBy!.login : null;
  const best = mostRoom(v, loginsOf(v.snapshot).filter((l) => takesUnasked(settingsOf(v.snapshot, l), l, { repo, ...as, row, asker })), repo, tiers, personsTask(task, row));
  return best ? take(v, best, false) : null;
}

/**
 * The claim class of a task, as the wait line names it: 0 the merge path of people's work (onMergePath: what carries a PR approved
 * for merge into the default branch), 1 the merge path of the automatic merge rule's, 2 the rest of people's work (personsTask), 3
 * the rest of the automatic work. The claim order is the score's (claimOrder); with `sched_strict_people_first` on it keeps these
 * classes in each band.
 */
export const claimClass = (task: Task, row: RouteRow): number => (onMergePath(task, row) ? 0 : 2) + (personsTask(task, row) ? 0 : 1);

/** The scheduler's score of a queued task (src/sched/score.ts) under `ctx` at `nowMs`. */
export const claimScore = (c: RouteCand, ctx: ScoreCtx = DEFAULT_SCORE_CTX, nowMs: number = Date.now()): number => score(taskInput(c.task, c.row, c.sched), ctx, nowMs);

/**
 * Queued tasks in claim order (src/sched/score.ts claimRankOf): a red main's work; then, with people-first on, people's work before
 * automatic work, each with the merge path first (the conflict resolutions, CI fixes, fix-ups and checks that get approved PRs
 * merged); in each the score, highest first (weight × merge odds × urgency, growing with the time waited, over the remaining
 * cost); then the oldest task.
 */
export function claimOrder<C extends RouteCand>(tasks: readonly C[], ctx: ScoreCtx = DEFAULT_SCORE_CTX, nowMs: number = Date.now()): C[] {
  const s = new Map(tasks.map((c) => [c, claimScore(c, ctx, nowMs)]));
  return [...tasks].sort((a, b) => byClaim(s.get(a)!, s.get(b)!) || a.task.id - b.task.id);
}

/**
 * Binds queued tasks to logins in claim order (claimOrder). A person's `do` goes by doRoute. Every other task a person asked
 * for, started or approved goes first to a shared runner with room (optedInRoute), else to the runner of who asked for it, else
 * the approver's or starter's, when it has room (not a review a restricted Task Runner could run: restrictedRoute) (owner, 12-01: the subscriptions set up for AutoCraft take approved work first,
 * and a busy pool never delays it). Automatic work goes only to opted-in runners. A task left out keeps its runner wait and is
 * bound to whichever frees first. Pure; counts the claims in `v`.
 */
export function routeTasks(v: RouteView, tasks: readonly RouteCand[]): Map<number, Route> {
  const out = new Map<number, Route>();
  for (const { task, row, quiet } of claimOrder(tasks, v.score, v.now)) {
    const own = doRoute(v, task, row, quiet ?? false);
    if (own === "none") continue;
    const r = own ?? restrictedRoute(v, task, row) ?? fallRoute(v, task, row);
    if (r) out.set(task.id, r);
  }
  return out;
}

/**
 * A task's route past its own lane and its starter's restricted Task Runner: shared runners first, then, for a person's task, who
 * asked for it or the approver or starter. A review its starter's restricted Task Runner could run (restrictedStarter) falls to
 * shared runners only, never to the starter's other runners, and only within its poster's daily limit (sharedCount).
 */
function fallRoute(v: RouteView, task: Task, row: RouteRow): Route | null {
  if (restrictedStarter(task, row, v.snapshot.reviewMarks?.get(itemId(task.item))) === null) {
    return personsTask(task, row) ? optedInRoute(v, task, row) ?? ownRoute(v, task, row) : optedInRoute(v, task, row);
  }
  const counts = sharedCount(v, task, row);
  if (counts === "full") return null;
  const r = optedInRoute(v, task, row);
  return r && counts ? { ...r, counts } : r;
}

/**
 * The route of a task on a runner that takes it as shared work, never a fallback: a person's change (`do`) on one whose settings
 * take it (doPool), their question on another user's Interactive slots (asksElsewhere); any other task on an opted-in runner
 * (optedInRoute). Null when none has room. Pure; counts the claim in `v`.
 */
function sharedRoute(v: RouteView, task: Task, row: RouteRow, quiet: boolean): Route | null {
  const asked = person(task.requestedBy?.login) ? task.requestedBy!.login : null;
  if (!asked || task.kind !== "do") return optedInRoute(v, task, row);
  const repo = task.item.repo, tiers = tiersFor(task.kind, task.scope);
  if (pushesOf(task.kind, task.scope)) {
    const shared = mostRoom(v, doPool(v, asked, repo, row), repo, tiers, true);
    return shared ? take(v, shared, lower(shared) === lower(asked)) : null;
  }
  const other = asksElsewhere(task.kind, task.scope, quiet) ? interactiveRoute(v, asked, repo, tiers, row) : null;
  return other && other !== "busy" ? takeInteractive(v, other.login) : null;
}

/**
 * Where `login` takes the task now, as routeTasks binds it with no task ahead: by the same rules with only that login's runners
 * (a person's `do` by doRoute; a runner whose settings take it; the asker's, approver's or starter's runner for a person's
 * task), so a login whose user has not opted in takes only what that user asked for, approved or started, and only with room.
 * A login the task falls back to gives way while a runner that takes it as shared work (sharedRoute) has room: shared runners
 * first. A task job checks with it the login the schedule bound its task to; the schedule already took the tasks ahead in claim
 * order (routeRunnable). Null when `login` may not take it now. Pure.
 */
export function routeOn(v: RouteView, c: RouteCand, login: string): Route | null {
  const view = (keep: (l: string) => boolean): RouteView => ({
    ...v, pending: new Map(v.pending), interactivePending: new Map(v.interactivePending),
    snapshot: { ...v.snapshot, runners: v.snapshot.runners.filter((r) => keep(r.login)) },
  });
  const mine = (l: string) => lower(l) === lower(login), quiet = c.quiet ?? false;
  // A review its starter's restricted Task Runner takes now goes there, and to no other login.
  const restricted = restrictedRoute({ ...v, pending: new Map(v.pending), interactivePending: new Map(v.interactivePending) }, c.task, c.row);
  if (restricted) return mine(restricted.login) ? restricted : null;
  const route = routeTasks(view(mine), [c]).get(c.task.id);
  if (!route) return null;
  if (sharedRoute(view(mine), c.task, c.row, quiet)) return route;
  return sharedRoute(view((l) => !mine(l)), c.task, c.row, quiet) ? null : route;
}

// ---- why each runner does or does not take a queued task -----------------------------------------------------------------------

/**
 * Where a login stands in a task's route (routeTasks): `shared` a runner whose settings may take it unasked (a person's change: one
 * that takes their fix-up work); `interactive` another user's Interactive slots, for a person's question; `asker`, `approver` and
 * `starter` the runners it falls back to when no shared runner has room; `own` the asker's own runner, in its own lane, for their `do`.
 */
export type RunnerPlace = "shared" | "interactive" | "asker" | "approver" | "starter" | "own";

/** Why a login does not take a task now: the routing's reason (RunnerWhy), a setting (SettingSkip), `no-write` (no write access to the repo) or `quiet` (a question on a quiet pull request goes to no other user). */
export type RunnerReasonWhy = RunnerWhy | SettingSkip | "no-write" | "quiet";

/**
 * One login's answer for a queued task: `takes` whether routing would bind the task to it now, else `why` not; `numbers` what its
 * room comes from (null when it fails before room is counted); `runners` each of its runners with why it is no room, if it is not.
 */
export type RunnerReason = { login: string; place: RunnerPlace; takes: boolean; why: RunnerReasonWhy | null; numbers: LoginNumbers | null; runners: RunnerCheck[] };

/**
 * For one queued task, each login the routing considers, in its order (routeTasks): a person's `do` goes by doRoute (a change to the
 * runners that take their fix-up work, a question to other users' Interactive slots, then their own runner in its own lane); any
 * other task to the runners that take it unasked (optedInRoute), then, for a person's task, to who asked for it and the approver or
 * starter (ownRoute). Built from the rules routeTasks binds by, so routing `c` alone over `v` binds it exactly when some entry
 * takes it, and to one of those. Reads `v`, counts no claim. Pure.
 */
export function runnerReasons(v: RouteView, c: RouteCand): RunnerReason[] {
  const { task, row } = c, repo = task.item.repo, tiers = tiersFor(task.kind, task.scope);
  const asked = person(task.requestedBy?.login) ? task.requestedBy!.login : null;
  const entry = (login: string, place: RunnerPlace, lane: Lane, personal: boolean, skip: RunnerReasonWhy | null = null, ownLane = false): RunnerReason => {
    const runners = runnerChecks(v, login, tiers, lane);
    if (skip) return { login, place, takes: false, why: skip, numbers: null, runners };
    const { state, numbers } = loginRead(v, login, repo, tiers, lane, personal);
    const takes = state.ok || (ownLane && full(state.why));
    return { login, place, takes, why: takes || state.ok ? null : state.denied ? "no-write" : state.why, numbers, runners };
  };
  const logins = loginsOf(v.snapshot), out: RunnerReason[] = [];
  if (asked && task.kind === "do") {
    const others = logins.filter((l) => lower(l) !== lower(asked));
    const as = { repo, kind: "do" as const, row, redMain: false, asker: asked };
    if (pushesOf(task.kind, task.scope)) for (const l of others) out.push(entry(l, "shared", "slots", true, unaskedSkip(settingsOf(v.snapshot, l), l, { ...as, scope: "push" })));
    else if (asksElsewhere(task.kind, task.scope, c.quiet ?? false)) for (const l of others) out.push(entry(l, "interactive", "interactive", true, unaskedSkip(settingsOf(v.snapshot, l), l, { ...as, scope: "read-only" })));
    else for (const l of others) out.push(entry(l, "interactive", "interactive", true, "quiet"));
    out.push(entry(asked, "own", "slots", true, null, true));
    return out;
  }
  const routeAs = routeAsOf(task), personal = personsTask(task, row);
  if (!(task.kind === "do" && !routeAs)) {
    const as = routeAs ? { kind: routeAs, scope: null } : { kind: task.kind, scope: task.scope };
    for (const l of logins) out.push(entry(l, "shared", "slots", personal, unaskedSkip(settingsOf(v.snapshot, l), l, { repo, ...as, row, asker: asked })));
  }
  if (personal) {
    const first = firstLogin(row);
    if (asked) out.push(entry(asked, "asker", "slots", true));
    if (first && (!asked || lower(first) !== lower(asked))) out.push(entry(first, person(row.approved?.login) ? "approver" : "starter", "slots", true));
  }
  return out;
}

const PLACE_TEXT: Record<RunnerPlace, () => string> = {
  shared: () => t("shared Task Runner"),
  interactive: () => t("Interactive slots"),
  asker: () => t("Task Runner of who asked for it"),
  approver: () => t("approver's Task Runner"),
  starter: () => t("starter's Task Runner"),
  own: () => t("own Task Runner, in its own lane"),
};

const WHY_TEXT: Record<RunnerReasonWhy, () => string> = {
  offline: () => t("offline"),
  busy: () => t("no free slot"),
  "at-limit": () => t("Max calls at once reached"),
  reserved: () => t("its free slots are held for tasks starting on it"),
  "quota-held": () => t("holding back for its usage reserve"),
  "login-refresh": () => t("waiting for its login to refresh"),
  "not-ready": () => t("not ready to take work"),
  "no-model": () => t("it offers no model this task needs"),
  version: () => t("its Task Runner is too old for workspace sessions: update it"),
  "not-opted-in": () => t("no Interactive slots for questions"),
  "manual-only": () => t("set to Manual only"),
  repos: () => t("My repos leave this repo out"),
  "task-kind": () => t("My tasks leave this kind of task out"),
  items: () => t("its item choice leaves this item out"),
  "no-write": () => t("its user may not write to this repo"),
  quiet: () => t("questions on a quiet pull request go to no other user"),
};

const SKIP_TEXT: Record<RunnerSkip, () => string> = {
  offline: () => t("offline"),
  "cooled-off": () => t("cooling off"),
  "quota-held": () => t("holding back for its usage reserve"),
  "login-refresh": () => t("its login refreshes soon"),
  "not-ready": () => t("not ready"),
  "not-claiming": () => t("not claiming"),
  harness: () => t("not a claude harness"),
  version: () => t("helper too old for workspace sessions"),
  "no-model": () => t("no model of the task's tier"),
  "no-lane": () => t("no interactive lane"),
};

/** A login's numbers in one line (LoginNumbers). */
export function numbersText(n: LoginNumbers): string {
  return n.lane === "interactive"
    ? t("{slots} Interactive slots, {leased} leased, {pending} questions bound without a call", { slots: n.slots, leased: n.leased, pending: n.pending })
    : t("{slots} slots, {free} free, {leased} leased ({background} background), {pending} runs bound without a call; Max calls at once {max}, {used} leased", { slots: n.slots, free: n.free, leased: n.leased, background: n.background, pending: n.pending, max: n.maxCalls, used: n.userLeased });
}

/**
 * One English line for a login's answer (RunnerReason): where it stands, whether it takes the task or why not, its numbers, and
 * (unless `runners` is false) its runners that are no room, by label.
 */
export function reasonText(r: RunnerReason, o: { runners?: boolean } = {}): string {
  const verdict = r.takes ? t("takes it now") : WHY_TEXT[r.why ?? "not-ready"]();
  const parts = [t("{login} ({place}): {verdict}", { login: r.login, place: PLACE_TEXT[r.place](), verdict })];
  if (r.numbers) parts.push(numbersText(r.numbers));
  const skipped = r.runners.filter((x) => x.skip !== null);
  if (o.runners !== false && skipped.length && !(r.why && SETTING_WHYS.has(r.why))) {
    parts.push(skipped.map((x) => t("{runner}: {why}", { runner: x.label ?? `#${x.tokenId}`, why: `${SKIP_TEXT[x.skip!]()}${x.skip === "version" && x.helperVersion ? ` (${x.helperVersion})` : ""}` })).join(", "));
  }
  return parts.join("; ");
}

/** The reasons that are the user's settings or the item, not their runners. */
const SETTING_WHYS: ReadonlySet<RunnerReasonWhy> = new Set(["manual-only", "repos", "task-kind", "items", "quiet"]);

/**
 * A queued task with its item's row, as routeTasks reads it. `sched`: the item's rank score (item_rank) and whether the task's
 * session keeps a workspace, which the score reads (absent: unrated, none kept).
 */
export type RouteCand = { task: Task; row: RouteRow; /** A quiet pull request's. */ quiet?: boolean; sched?: { rank: number | null; kept: boolean } };

/**
 * The queued model tasks a routing pass considers, heaviest item first, then the oldest task (claimOrder sorts them by score): none in its backoff,
 * none a switch pauses (automatic work nobody asked for while the pipeline or the repo is off: src/item/facts.ts pausesOf), and a
 * pushing task only on an item that works or waits for a runner. Each question on a pull request carries whether it is quiet
 * (asksElsewhere). `taskId`: only that task, when it is queued.
 */
export async function queuedCands(db: Db, now: string, o: { taskId?: number } = {}): Promise<RouteCand[]> {
  const queued = routable(await queuedRouteCands(db, o), now);
  if (!queued.length) return [];
  const [tracked, cfg] = await db.together(() => Promise.all([loadTrackedRepos(db), readConfig(db, ["pipeline_enabled"])]));
  const cands = switchedOn(queued, tracked, cfg.pipelineEnabled);
  const asks = quietAsks(cands);
  const quiet = asks.length ? await loadQuiet(db, asks) : new Set<string>();
  return cands.map((c) => ({ ...c, quiet: quiet.has(itemId(c.task.item)) }));
}

/**
 * queuedCands over rows read beside other reads (queuedRouteCandsFrom), the tracked repos and the pipeline switch, and the quiet
 * pull requests among the items of quietAsks. Pure.
 */
export function queuedCandsOf(queued: readonly QueuedRouteCand[], now: string, tracked: ReadonlyMap<string, { on: boolean }>, pipelineEnabled: boolean, quiet: ReadonlySet<string>): RouteCand[] {
  const cands = switchedOn(routable(queued, now), tracked, pipelineEnabled), asks = new Set(quietAsks(cands));
  return cands.map((c) => ({ ...c, quiet: asks.has(itemId(c.task.item)) && quiet.has(itemId(c.task.item)) }));
}

/** The queued model tasks out of their backoff. */
const routable = (queued: readonly QueuedRouteCand[], now: string): QueuedRouteCand[] =>
  queued.filter(({ task }) => !HARNESS_KINDS.includes(task.kind) && !(task.notBefore !== null && task.notBefore > now));

/**
 * Of `queued`, those no switch pauses and whose pushing task's item works or waits for a runner, or asks while a person asked for
 * the task (besideAsk), heaviest item first, then the oldest task.
 */
function switchedOn(queued: readonly QueuedRouteCand[], tracked: ReadonlyMap<string, { on: boolean }>, pipelineEnabled: boolean): QueuedRouteCand[] {
  const switchedOff = (task: Task, row: RouteRow): boolean =>
    automatic(row) && !(task.requestedBy && task.requestedBy.login !== AUTO_RULE) && (!pipelineEnabled || !(tracked.get(task.item.repo)?.on ?? false));
  const cands = queued.filter(({ task, row }) => !switchedOff(task, row) && (!task.pushes || routesNow(row) || besideAsk(task, row)));
  return cands.sort((a, b) => b.row.weight - a.row.weight || a.task.id - b.task.id);
}

/** The item works or waits for a runner as last reduced: its queued pushing task routes. */
const routesNow = (row: RouteRow): boolean => row.state === "working" || (row.state === "waiting" && row.wait?.kind === "runner");

/**
 * A pushing task a person asked for on an item that asks: their command is no blocker to wait on, so it pushes beside the open
 * question (src/item/next.ts besideQuestion, src/task/gate.ts itemLease) and routes. AutoCraft's own pushing work there waits for the answer.
 */
const besideAsk = (task: Task, row: RouteRow): boolean => task.pushes && row.state === "asking" && person(task.requestedBy?.login);

/** The items whose quiet state their candidates' routes read: a read-only `do` on a pull request. */
const quietAsks = (cands: readonly QueuedRouteCand[]): string[] =>
  [...new Set(cands.flatMap(({ task, row }) => (task.kind === "do" && !task.pushes && row.kind === "pr" ? [itemId(task.item)] : [])))];

/**
 * The routing view as an item's facts read it: one routing pass over the queued tasks whose item works or waits for a runner as
 * last reduced, in claim order (`order`: claimOrder, as routeTasks binds; `rank` is the entry's claimClass, `score` its score and
 * `band` that score's band, `person` whether it is people's work), with the runner each was bound to. An item reads the runners'
 * room after the claims of the tasks ahead of it only, so a task the pass binds reads room on its runner, and one it leaves out
 * reads the hold that left it out (every slot in use, or Max calls at once reached), which its line names.
 */
export type AheadView = { view: RouteView; order: readonly AheadEntry[] };
export type AheadEntry = { item: string; rank: number; weight: number; route: Route | null; band?: number; score?: number; person?: boolean };

/** The AheadView of a routing pass's tasks (`cands`, in claim order) and the routes it bound. Pure. */
function aheadFrom(v: RouteView, cands: readonly RouteCand[], routes: ReadonlyMap<number, Route>): AheadView {
  const order = claimOrder(cands, v.score, v.now).map((c) => {
    const s = claimScore(c, v.score, v.now);
    return { item: itemId(c.task.item), rank: claimClass(c.task, c.row), weight: c.row.weight, route: routes.get(c.task.id) ?? null, band: bandOfScore(s), score: s, person: personsTask(c.task, c.row) };
  });
  return { view: { ...v, pending: new Map(v.pending), interactivePending: new Map(v.interactivePending) }, order };
}

/**
 * One routing pass over the queued tasks (queuedCands) whose item works or waits for a runner as last reduced, and a person's
 * pushing tasks on an item that asks (besideAsk). Pure.
 */
export function aheadOf(v: RouteView, cands: readonly RouteCand[]): AheadView {
  const waiting = cands.filter(({ task, row }) => routesNow(row) || besideAsk(task, row));
  return aheadFrom(v, waiting, routeTasks({ ...v, pending: new Map(v.pending), interactivePending: new Map(v.interactivePending) }, waiting));
}

/**
 * An item's place in a routing pass (AheadView `order`, the order routeTasks binds in, one entry per queued task): the place of its
 * first queued task from 1 among the items (each counted once, at its first entry), of how many items, with that entry's claim
 * class, weight and score (absent from a pass that has none); null when the pass has no task of the item. Pure.
 */
export function placeIn(a: AheadView, item: string): { place: number; of: number; rank: number; weight: number; score?: number } | null {
  const first = new Map<string, number>();
  a.order.forEach((e, i) => { if (!first.has(e.item)) first.set(e.item, i); });
  const at = first.get(item);
  if (at === undefined) return null;
  const place = [...first.values()].filter((i) => i < at).length + 1;
  const e = a.order[at]!;
  return { place, of: first.size, rank: e.rank, weight: e.weight, ...(e.score !== undefined && { score: e.score }) };
}

/** How long a process's facts reuse the last routing pass (cachedAhead) instead of routing again. */
export const AHEAD_KEEP_MS = 3_000;
const aheadKept = new WeakMap<Db, { at: number; ahead: AheadView }>();

/** Keeps a routing pass's AheadView for the facts this process loads within AHEAD_KEEP_MS. */
export function keepAhead(db: Db, at: number, ahead: AheadView): void {
  aheadKept.set(db, { at, ahead });
}

/** The AheadView kept within AHEAD_KEEP_MS before `now`, if any. */
export function cachedAhead(db: Db, now: number): AheadView | null {
  const k = aheadKept.get(db);
  return k && now >= k.at && now - k.at < AHEAD_KEEP_MS ? k.ahead : null;
}

/**
 * The AheadView an item's facts read: the one kept from this process's last routing pass, else the runners' room with no queue
 * ahead (loadRouteView). Facts load inside the reducer's writes, so they never run a pass themselves; primeAhead runs one outside.
 */
export async function aheadFor(db: Db, nowMs: number): Promise<AheadView> {
  return cachedAhead(db, nowMs) ?? { view: await loadRouteView(db, nowMs), order: [] };
}

/** Runs and keeps one pass over the queued tasks (aheadOf) unless one is kept; called outside any transaction. */
export async function primeAhead(db: Db, nowMs: number): Promise<void> {
  if (cachedAhead(db, nowMs)) return;
  const [v, cands] = await Promise.all([loadRouteView(db, nowMs), queuedCands(db, new Date(nowMs).toISOString())]);
  keepAhead(db, nowMs, aheadOf(v, cands));
}

/**
 * The view one item's facts read (AheadView): the claims of the tasks ahead of the item's first queued task; for an item with no
 * task in the pass, of every task that would bind before work of its row: a red main's work (band 2), then people's work when
 * `sched_strict_people_first` is on, then a higher band (1 for a PR approved for merge, whose next tasks are on the merge path, else
 * 0), then heavier or as heavy. Pure.
 */
export function viewFor(a: AheadView, item: string, row: Pick<ItemRow, "kind" | "goal" | "approved" | "started" | "weight"> & { requests?: ItemRow["requests"]; redMain?: ItemRow["redMain"] }): RouteView {
  const v: RouteView = { ...a.view, pending: new Map(a.view.pending), interactivePending: new Map(a.view.interactivePending) };
  let at = a.order.findIndex((e) => e.item === item);
  if (at < 0) {
    const mine = firstLogin(row) !== null || (row.requests ?? []).some((r) => person(r.requestedBy?.login));
    const band = row.redMain ? 2 : mergeApproved(row) ? 1 : 0;
    const strict = a.view.score?.strict ?? false;
    const bandOf = (e: AheadEntry): number => e.band ?? (e.rank < 2 ? 1 : 0);
    const personOfEntry = (e: AheadEntry): boolean => e.person ?? e.rank % 2 === 0;
    // The claim order's ranks (claimRankOf): red main, then people's work before automatic work, then the band.
    const red = (b: number): boolean => b >= 2;
    const ahead = (e: AheadEntry): boolean => {
      if (red(bandOf(e)) !== red(band)) return red(bandOf(e));
      if (strict && personOfEntry(e) !== mine) return personOfEntry(e);
      if (bandOf(e) !== band) return bandOf(e) > band;
      return e.weight >= row.weight;
    };
    at = a.order.filter(ahead).length;
  }
  for (const { route } of a.order.slice(0, at)) {
    if (!route) continue;
    const key = lower(route.login);
    if (route.interactive) v.interactivePending.set(key, (v.interactivePending.get(key) ?? 0) + 1);
    else if (!route.ownLane) v.pending.set(key, (v.pending.get(key) ?? 0) + 1);
  }
  return v;
}

/**
 * The free workspace slots of the session environment a routing pass may hand out (src/item/facts.ts podsOf): `free` the slots
 * not in use, `readOnly` those a read-only task may take (one fewer, so one stays free for pushing tasks; with one slot, that
 * slot), counting the slots the tasks ahead of it in the pass took, and `holds` whether a pushing task's item already holds a
 * ready workspace that is busy, which its run reuses: such a task takes no slot. (An idle one holds none: it is left out of the
 * slots in use, and its run counts as in use again once it starts, so its task takes a slot like any other.) Either number may be
 * 0 or below.
 */
export type SlotBudget = { free: number; readOnly: number; holds: (c: RouteCand) => boolean };

/** The SlotBudget of an environment of `slots` workspace slots, `active` of them in use, whose items in `holders` hold a busy ready workspace. Pure. */
export function slotBudgetOf(slots: number, active: number, holders: ReadonlySet<string>): SlotBudget {
  return { free: slots - active, readOnly: (slots > 1 ? slots - 1 : slots) - active, holds: (c) => holders.has(itemId(c.task.item)) };
}

/**
 * The ids of `bound` (in claim order) past the slot budget: a pushing task whose item holds a workspace takes no slot; every
 * other task takes one while one is free, and a read-only one only while the slots taken stay within `readOnly`. Pure.
 */
function pastBudget(bound: readonly RouteCand[], b: SlotBudget): number[] {
  const over: number[] = [];
  let used = 0;
  for (const c of bound) {
    if (c.task.pushes && b.holds(c)) continue;
    if (used + 1 <= b.free && (c.task.pushes || used + 1 <= b.readOnly)) used++;
    else over.push(c.task.id);
  }
  return over;
}

/**
 * The ids of the tasks among `order` that no answer of `runnable` could bring within the slot budget: those the pass does not
 * bind (`routes`) and that do not fit the slots the bound tasks before them keep (those not in `over`), as if every task before
 * them that is not bound did not take one. They stay out of this call, so the pass does not bind them to ask about them in turn.
 */
function beyondBudget(order: readonly RouteCand[], routes: ReadonlyMap<number, Route>, over: ReadonlySet<number>, known: ReadonlyMap<number, boolean>, b: SlotBudget): number[] {
  const out: number[] = [];
  let used = 0;
  for (const c of order) {
    const id = c.task.id;
    if (known.get(id) === false || over.has(id) || (c.task.pushes && b.holds(c))) continue;
    if (routes.has(id)) used++;
    else if (!(used + 1 <= b.free && (c.task.pushes || used + 1 <= b.readOnly))) out.push(id);
  }
  return out;
}

/**
 * One routing pass that binds only tasks a runner can claim now: routeTasks over the queued tasks in the order given, where a task
 * whose hold is not the runner wait (a pause, an infra wait, a pod or an upstream: src/item/next.ts queuedHold) takes no room, so
 * the tasks behind it get the room it would have held (the claim would refuse it). `runnable` answers for a batch of tasks which of
 * them wait for a runner; it is asked in claim order (claimOrder) about the tasks the pass would bind
 * whose answer is not known, and as many next in line, so a batch stays a small multiple of the runners' free room, until every
 * bound task is known to wait for a runner. With `slots`, the pass also binds no more tasks than the session environment has free
 * workspace slots for (SlotBudget): once every bound task is known, the bound tasks past the budget in claim order are left out of
 * this pass alone, as a task that does not wait for a runner is, and so are the tasks the budget leaves no slot for whatever
 * `runnable` says of them, which are not asked about; the pass routes again, so the tasks behind them get the runner room.
 * The AheadView `keep` gets holds the tasks the budget cut too, with no route. Counts the claims in `v`; `keep` gets the pass's AheadView, for the facts.
 */
export async function routeRunnable<C extends RouteCand>(v: RouteView, tasks: readonly C[], runnable: (batch: readonly C[]) => Promise<ReadonlySet<number>>, keep?: (ahead: AheadView) => void, slots?: SlotBudget): Promise<Map<number, Route>> {
  const order = claimOrder(tasks, v.score, v.now);
  // false: not runnable, or past the slot budget; both for this call only.
  const known = new Map<number, boolean>();
  // The ids the slot budget cut: out of the routing, but in the AheadView the facts read.
  const cut = new Set<number>();
  for (;;) {
    const pass: RouteView = { ...v, pending: new Map(v.pending), interactivePending: new Map(v.interactivePending) };
    const routes = routeTasks(pass, order.filter(({ task }) => known.get(task.id) !== false));
    const unknown = order.filter(({ task }) => routes.has(task.id) && !known.has(task.id));
    if (!unknown.length) {
      const over = slots ? pastBudget(order.filter(({ task }) => routes.has(task.id)), slots) : [];
      if (over.length && slots) {
        const beyond = beyondBudget(order, routes, new Set(over), known, slots);
        for (const id of [...over, ...beyond]) { known.set(id, false); cut.add(id); }
        continue;
      }
      keep?.(aheadFrom(v, order.filter(({ task }) => known.get(task.id) !== false || cut.has(task.id)), routes));
      for (const [k, n] of pass.pending) v.pending.set(k, n);
      for (const [k, n] of pass.interactivePending) v.interactivePending.set(k, n);
      return routes;
    }
    const ask = new Set(unknown);
    for (const c of order) {
      if (ask.size >= 2 * unknown.length) break;
      if (!known.has(c.task.id)) ask.add(c);
    }
    const batch = [...ask];
    const yes = await runnable(batch);
    for (const { task } of batch) known.set(task.id, yes.has(task.id));
  }
}

// ---- a review's specialist passes -------------------------------------------------------------------------------------------

/** Where a specialist pass runs: the login, and the tier its model is of. */
export type PassPlace = { login: string; tier: Tier };

/** The tiers from the smallest up. */
const TIERS_UP: readonly Tier[] = ["small", "mid", "top"];

/**
 * The router of one review's specialist passes over one view, so every pass it places counts against the room of the next
 * (take) and the passes spread over the runners with room. A pass goes by the review task's own rules (routeTasks) with the
 * pass's tier: a shared runner whose user opted in for the repo, the task and the item, the one with the most room first; then
 * the runner of who asked for the review, the approver's or the starter's. When none
 * has room now the pass queues for `own`, the review's own runner, on the lowest tier at or above the pass's that its runners
 * offer, so it is not given back for a model that runner lacks; but only while `own` can take calls on that tier or is full (a
 * slot frees in time: loginState `busy`, `at-limit`, `reserved`). Null when it cannot (offline, not ready, quota-held, its login
 * refreshing, no model of the tier), or with no `own`: no pass is queued for a runner that would give it back.
 * `row` null (an item with no row) routes every pass to `own` on the same terms.
 */
export function passRouter(v0: RouteView, task: Task, row: ItemRow | null, own: string | null): (tier: Tier) => PassPlace | null {
  // A restricted review's passes stay on its own restricted Task Runner: none goes to a shared runner, or any other.
  const v = task.restricted && own ? restrictedView(v0, own) : v0;
  const ownTiers = new Set(own ? v.snapshot.runners.filter((r) => lower(r.login) === lower(own) && takesCalls(r) && r.harness === "claude").flatMap((r) => [...tiersOf(r.models, v.accepted)]) : []);
  return (tier) => {
    if (row && !task.restricted) {
      const r = optedInRoute(v, task, row, [tier]) ?? (personsTask(task, row) ? ownRoute(v, task, row, [tier]) : null);
      if (r) return { login: r.login, tier };
    }
    if (!own) return null;
    const on = TIERS_UP.slice(TIERS_UP.indexOf(tier)).find((t) => ownTiers.has(t)) ?? tier;
    const st = loginState(v, own, task.item.repo, [on], "slots", true);
    if (!st.ok && !full(st.why)) return null;
    take(v, own, false);
    return { login: own, tier: on };
  };
}

/**
 * The route view a review's passes are routed over (loadPassRouter): `placed`, the review's pass calls still queued by login,
 * counted as taken, less those its run already holds (each of its calls queued on its own login and elsewhere, which its pass
 * record names), so each queued pass call counts once.
 */
export async function loadPassView(db: Db, task: Task, placed: ReadonlyMap<string, number>, nowMs = Date.now()): Promise<RouteView> {
  return await loadRouteView(db, nowMs, { placed: { taskId: task.id, calls: placed } });
}

/** passRouter with the view (loadPassView) and the item's row read now. `placed`: the review's pass calls still queued, by login. */
export async function loadPassRouter(db: Db, task: Task, own: string | null, placed: ReadonlyMap<string, number> = new Map()): Promise<(tier: Tier) => PassPlace | null> {
  const row = await loadItemRow(db, task.item);
  return passRouter(await loadPassView(db, task, placed), task, row, own);
}

// ---- a bound call whose runner went away ---------------------------------------------------------------------------------------

/** How long a bound runner must stay unable to take its queued call before the call is given back. */
export const GIVE_BACK_AFTER_MS = 2 * 60_000;
/** The turn queue limit: an item session turn's give-back check's `holdMs` and, except for a sibling pass, which sets none, its caller's queue limit. */
export const TURN_QUEUE_WAIT_MS = 30 * 60_000;
const GIVE_BACK_CHECK_MS = 15_000;

/**
 * For a turn queued for `login`'s runners: a check that returns why the call goes back (none of the login's runners can take
 * it: offline, not ready, quota-held, its harness login refreshing, not claiming, or without the turn's model; the readiness the
 * runner reports, also while it cools off, and not-ready for a cooled-off runner that reports ready) once that has
 * held for GIVE_BACK_AFTER_MS, else null. Busy runners keep the call on every lane: a slot frees (the own lane is never full). On
 * the interactive lane a runner that no longer runs one, or a user who set their Interactive slots to 0, gives it back. A
 * runner refreshing its login or holding for its reserve (quota-held) with a known end (heldUntil, from the login's claude runners
 * recent enough for workspaces that offer the turn's tier and did not decline the call; another runner's end does not count) keeps
 * the call instead, with
 * no give-back, while that end comes before the call's time in the queue (`queuedMs`, given to the check) reaches `holdMs`; at
 * that limit a call that was kept goes back at once, and an end that passes without the runner taking calls again starts the
 * GIVE_BACK_AFTER_MS wait (a runner that stops taking calls during the hold starts it from then). A call kept because its runner
 * is full (`full`: busy or at its Max calls at once at every look of the whole wait, the last taken at the limit by `look`; never
 * on the own lane, which uses no slots) goes back when the caller's queue limit is reached (awaitCall's `maxWaitMs`), and that
 * give-back counts toward no cool-off: a full runner is not at fault. The whole wait spans parks: the first look that finds the
 * login able to take the call or not full stamps the watched call's `room_seen_at` (`watch`, given the call's id and its stored
 * stamp on each poll, before any park), so the fresh check of a run resumed after a park starts from what the parked run saw, and
 * a call whose runner had room at any look ends at the limit as a wait limit naming the last state. (The check looks without the runs bound to the login that have no call yet,
 * so it never reads a login as reserved for them.) Given back, the run ends
 * as infra on the runner layer, and the task is bound again at once to whichever runner can take it then (src/task/retry.ts). `gaveBack`, called
 * once the call is withdrawn, counts the give-back as a drop of the credentials at fault (loginState `fault`: offline, not ready,
 * quota-held, not claiming; not a missing model or a login refresh) toward their cool-off (noteDrops), so a runner that keeps
 * giving calls back stops being bound new ones.
 */
export function giveBackCheck(db: Db, login: string, repo: string, tier: Tier, lane: ReturnType<typeof runLane> = "slots", holdMs = 0, restricted = false): GiveBack {
  // `since`: when the runner's inability began that the GIVE_BACK_AFTER_MS wait counts from; `ended`: the end of the last hold the
  // call was kept for, until the runner takes calls again; `kept`: that end while the last check kept the call.
  // `allFull` and `last`: whether every look found the login full (a slot lane's slots all in use or at its Max calls at once), and
  // the last look's state ("ok" or why not; null before any look). The own lane uses no slots: it is never full, and reads "ok".
  // `callId` and `roomSeen`: the watched call, and whether a look of this check or of an earlier run on it (its `room_seen_at`)
  // found the login not full.
  let since: number | null = null, checked = -Infinity, why: RunnerWhy | null = null, fault: CoolRunner[] = [], until: number | null = null, ended: number | null = null, kept: number | null = null;
  let allFull = true, last: RunnerWhy | "ok" | null = null, callId: number | null = null, roomSeen = false, refusedToken: number | null = null;
  const look = async (nowMs: number) => {
    checked = nowMs;
    const [snapshot, accepted, cap] = await db.together(() => Promise.all([loadRunnerSnapshot(db, nowMs), acceptedModels(db), restricted ? setting(db, RESTRICTED_CAP_KEY) : Promise.resolve(undefined)]));
    // A restricted review's turn waits for its starter's restricted Task Runner (restrictedView), the only runner that takes it, under
    // the same cap as the router and the claim read (restricted_runner_max_calls).
    const seen: RouteView = { snapshot, accepted, pending: new Map(), interactivePending: new Map(), now: nowMs, ...(restricted && { restrictedCap: SETTINGS.restrictedRunnerMaxCalls.read(cap) }) };
    const st = loginState(restricted ? restrictedView(seen, login) : seen, login, repo, [tier], lane === "interactive" ? "interactive" : "slots");
    const slotsFull = !st.ok && full(st.why);
    const fullNow = slotsFull && lane !== "own";
    allFull = allFull && fullNow;
    // Stored before the caller can park on the call, so the run that resumes it knows the runner had room.
    if (!fullNow && callId !== null && !roomSeen) {
      // Only a record: a failed write is logged and tried again at the next look, and does not end the turn.
      await noteRoomSeen(db, callId, nowMs).then(() => { roomSeen = true; }, (e: Error) => console.error(`the room seen on remote call ${callId} is not stored: ${e.message}`));
    }
    last = st.ok || (slotsFull && lane === "own") ? "ok" : st.why;
    why = st.ok || full(st.why) ? null : st.why;
    fault = !st.ok && st.fault ? st.fault : [];
    until = why === "login-refresh" || why === "quota-held" ? heldUntil(snapshot, login, nowMs, { tier, accepted, workspace: true, refusedToken }) : null;
    if (why === null) { since = null; ended = null; }
  };
  return Object.assign(async (nowMs: number, queuedMs = 0) => {
    if (nowMs - checked >= GIVE_BACK_CHECK_MS) await look(nowMs);
    const holds = why === "login-refresh" || why === "quota-held";
    const end = holds && until !== null && keepsForHold(until, nowMs, queuedMs, holdMs) ? until : null;
    kept = end;
    if (end !== null) {
      // The wait for its end is no give-back wait: one starts only once the end has passed.
      ended = end;
      since = null;
      return null;
    }
    if (why === null) return null;
    // A runner that stopped taking calls (paused, offline) during a hold is unable from now; one still in a hold whose end passed, from that end.
    since ??= holds && ended !== null && ended < nowMs ? ended : nowMs;
    const reason = `${login}'s Task Runner can no longer take it (${why})`;
    // A call kept for a hold goes back at the limit instead of ending as a wait limit.
    if (holds && ended !== null && holdMs > 0 && queuedMs >= holdMs) return reason;
    return nowMs - since >= GIVE_BACK_AFTER_MS ? reason : null;
  }, {
    login,
    look,
    full: () => checked !== -Infinity && allFull && !roomSeen,
    watch: (id: number, roomSeenAt: number | null, refused: number | null) => {
      roomSeen = (id === callId && roomSeen) || roomSeenAt !== null;
      callId = id;
      if (refused !== refusedToken) { refusedToken = refused; checked = -Infinity; }
    },
    state: () => last,
    holding: () => kept !== null,
    holdEnd: () => kept,
    unable: () => why !== null || checked === -Infinity,
    gaveBack: async (callId: number, nowMs: number) => {
      const words = why ? WHY_WORDS[why] : undefined;
      if (words && fault.length) await noteDrops(db, fault.map((r) => ({ ...r, callId, gaveBack: words })), nowMs);
    },
  });
}

/**
 * Whether a call queued `queuedMs` so far, with a hold limit of `holdMs`, is kept for a runner's hold that ends at `until`
 * (heldUntil; null: no known end) rather than given back: the end is after `nowMs`, the call is still within the limit, and the end
 * comes before its time in the queue reaches the limit. The keep rule of giveBackCheck and of the no-taker sweep. Pure.
 */
export const keepsForHold = (until: number | null, nowMs: number, queuedMs: number, holdMs: number): boolean =>
  until !== null && until > nowMs && queuedMs < holdMs && until - nowMs <= holdMs - queuedMs;

/** The give-back reasons that count toward a cool-off, as its reason names them. */
const WHY_WORDS: Partial<Record<RunnerWhy, string>> = { offline: "offline", "not-ready": "not ready", "quota-held": "holding for its reserve" };

/**
 * giveBackCheck's check, given the time and the call's time in the queue so far; `unable`: the bound runner could not take the
 * call at the last look (or none was made yet), so the wait may end in a give-back; `holding`: the last check kept the call for
 * the known end of its runner's login refresh or usage hold (heldUntil: of the login's claude runners recent enough for workspaces
 * that offer the turn's tier and did not decline the call), so the wait ends in no give-back before that end; `holdEnd`:
 * that end, else null; `look`: looks now, whatever the time since the last look; `watch`: names the call the check watches,
 * its stored `room_seen_at` (QueuedWait.roomSeenAt) and its `refused_token` (QueuedWait.refusedToken), before the poll's looks; `full`: every look of the call's whole wait found
 * the bound runner full (busy or at its Max calls at once; never for the own lane), those of runs that parked on the call
 * included through its `room_seen_at`, so a call still queued at the caller's wait limit goes back without counting toward a
 * cool-off; `state`: the login's state at the last
 * look, "ok" or why it could not take the call (null before any look); `login`: the login the call is bound to;
 * `gaveBack`: records the give-back of the withdrawn call.
 */
export type GiveBack = ((nowMs: number, queuedMs?: number) => Promise<string | null>) & {
  login: string; look: (nowMs: number) => Promise<void>; watch: (callId: number, roomSeenAt: number | null, refusedToken: number | null) => void; full: () => boolean; state: () => RunnerWhy | "ok" | null; unable: () => boolean; holding: () => boolean; holdEnd: () => number | null;
  gaveBack: (callId: number, nowMs: number) => Promise<void>;
};
