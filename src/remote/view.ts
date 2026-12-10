// One reading of the Task Runners for the claim, the room, the taker rule and the picks: the runners module's snapshot (runner
// credentials with their status and lease counts, their users' settings, cool-offs, cached non-write permissions and started
// work) with the accepted model families. Every rule over it is pure; the snapshot is cached 2 s per process by the module.
import type { Db } from "../db/index.ts";
import { IDLE_FRESH_MS, LIVE_LEASE_MS, loadRunnerSnapshot, type RunnerRow, type RunnerSnapshot, type UserSettings } from "../data/runners/index.ts";
import { STATUS_FRESH_MS } from "./helpers.ts";
import { acceptedAndFloors, familyOf, isTier } from "./mode.ts";
import type { Effort, Tier } from "./protocol.ts";
import { claimReposOf } from "./my-repos.ts";
import { skipsIn } from "./my-tasks.ts";
import { itemFilterOf, type ItemFilter } from "./task-items.ts";

/**
 * A claim names the room left on its harness login before the login's refresh (Claim.maxTimeoutSeconds). Calls carry worst-case
 * timeouts far above their usual run time, so with at least this much room a longer call is leased anyway, with the lease's time
 * limit cut to the room; one that runs into the cut goes back to the queue without using an attempt (src/remote/calls.ts submitCall)
 * and runs again after the refresh. With less room a longer call is left for the refresh, and the runner shows when its login
 * renews (calls.ts noteLoginRoom), whether or not such a call is queued: no core task is routed to it until then (src/runner/core-route.ts).
 */
export const LOGIN_CUT_MIN_MS = 20 * 60_000;
/**
 * What a Task Runner keeps back from the login room it claims with, beyond the call's timeout (the helper's LOGIN_CALL_SLACK_S and
 * LOGIN_PREPARE_S): the login renews this long after the room ends.
 */
export const LOGIN_ROOM_SLACK_MS = 120_000;

/** `floors`: the lowest effort each tier accepts (mode.ts minEfforts); absent where it was not read, as none. */
export type RemoteView = { now: number; snapshot: RunnerSnapshot; accepted: Record<Tier, string[]>; floors?: Partial<Record<Tier, Effort>> };

/** The snapshot, the accepted model families and the effort floors, in one wave. */
export async function loadView(db: Db, now: number = Date.now()): Promise<RemoteView> {
  const [snapshot, models] = await db.together(() => Promise.all([loadRunnerSnapshot(db, now), acceptedAndFloors(db)]));
  return { now, snapshot, ...models };
}

const DEFAULTS: UserSettings = { reserve: { fiveHour: 20, weekly: 20 }, repos: [], interactiveSlots: null, manualOnly: false, skipTasks: [], taskItems: "all", runnerPrivate: false, fixRedMain: false, fixRedMainRepos: [] };

/** A runner user's settings (the defaults for a login the snapshot does not hold). */
export const settingsOf = (s: RunnerSnapshot, login: string): UserSettings => s.settings.get(login.toLowerCase()) ?? DEFAULTS;

/**
 * The room's write rule: a login counts as able to write to a repo unless a non-write permission confirmed within the
 * permission cache's lifetime is cached (the snapshot's denials). The claim checks the permission itself.
 */
export const canWriteOf = (s: RunnerSnapshot) => (login: string, repo: string): boolean => !s.denied.has(`${login.toLowerCase()}\n${repo}`);

/** The tiers a runner's reported models offer: those whose model is of an accepted family. */
export const tiersOf = (models: RunnerRow["models"], accepted: Record<Tier, string[]>): Set<Tier> =>
  new Set(Object.entries(models).flatMap(([t, m]) => (isTier(t) && typeof m === "string" && familyOf(m, accepted[t]) !== null ? [t] : [])));

/** A runner whose last status is fresh and ready, not cooling off. */
export const freshReady = (s: RunnerSnapshot, r: RunnerRow, now: number): boolean =>
  r.readiness === "ready" && r.reportedAt !== null && r.reportedAt >= now - STATUS_FRESH_MS && !s.cooled.has(r.tokenId);

/** The roles whose Task Runners take calls (rules.ts roleFits): maintainers and operators. */
export const takesCalls = (r: RunnerRow): boolean => r.role === "maintainer" || r.role === "operator";

/**
 * When `login`'s runners are back from a hold whose end they reported: the earliest future time among its runners that take
 * calls and reported lately of a login refresh's or a usage hold's `until`, or a ready runner's harness login renewal
 * (RunnerRow.loginRenewsAt). With `o`, only the runners that would take a call of `o.tier` count: those whose models offer that tier
 * (tiersOf with `o.accepted`), other than a credential that declined the call (`o.refusedToken`), and for a workspace session's call
 * (`o.workspace`) only those of the claude harness whose helper is not too old for workspace calls (tooOldForWorkspaces); another
 * runner's end does not keep the call, so a turn's hold with no known end on the counted runners leaves the 2-minute give-back in
 * force (src/runner/core-route.ts giveBackCheck). Null when none of them names one. Pure.
 */
export function heldUntil(s: RunnerSnapshot, login: string, nowMs: number, o?: { tier: Tier; accepted: Record<Tier, string[]>; workspace: boolean; refusedToken: number | null }): number | null {
  const key = login.toLowerCase();
  const takes = (r: RunnerRow): boolean =>
    !o || ((!o.workspace || (r.harness === "claude" && !tooOldForWorkspaces(r))) && r.tokenId !== o.refusedToken && tiersOf(r.models, o.accepted).has(o.tier));
  const ends = s.runners.filter((r) => r.login.toLowerCase() === key && takesCalls(r) && r.reportedAt !== null && r.reportedAt >= nowMs - STATUS_FRESH_MS && takes(r)).flatMap((r) => {
    if ((r.readiness === "login-refresh" || r.readiness === "quota-held") && r.until !== null) return [Date.parse(r.until)];
    if (r.readiness === "ready" && r.loginRenewsAt != null) return [r.loginRenewsAt];
    return [];
  }).filter((at) => Number.isFinite(at) && at > nowMs);
  return ends.length ? Math.min(...ends) : null;
}

/**
 * A runner that is claiming: a lease of it heartbeat within LIVE_LEASE_MS, or its last claim that found nothing is within
 * IDLE_FRESH_MS. A runner that reports its status but claims nothing is not.
 */
export const isActive = (r: RunnerRow, now: number): boolean =>
  (r.beatAt ?? -Infinity) >= now - LIVE_LEASE_MS || (r.idleClaimAt ?? -Infinity) >= now - IDLE_FRESH_MS;

/**
 * A runner's slots that are free now: its slots less the fast lane (with two or more slots), at most its Max calls at once, less
 * its leases outside the own lane. `past`: for a person's core task, less only the leases that are not background calls
 * (RunnerRow.yielding): the task's bound call takes the next slot that frees, ahead of the background queue. `max: false`: its slots
 * alone, without its Max calls at once.
 */
export const freeSlotsOf = (r: RunnerRow, o: { past?: boolean; max?: boolean } = {}): number =>
  Math.max(0, slotsLimitOf(r, o.max ?? true) - r.leased + (o.past ? r.yielding : 0));

/** The oldest helper that may run a workspace call: earlier ones run the session with no tools, and bill it, when the MCP server fails to load (worker `claudeMcpProblem`). */
export const WORKSPACE_HELPER = "1.3.7";

/** Whether dotted version `v` is older than `min` (numeric parts compared in order; a part that is not a number counts as 0). */
export function olderVersion(v: string, min: string): boolean {
  const a = v.split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0), b = min.split(".").map((x) => Number(x));
  for (let i = 0; i < b.length; i++) if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) < b[i]!;
  return false;
}

/** A runner whose helper is too old to run a workspace call (WORKSPACE_HELPER), as it last reported; an unreported version is not. */
export const tooOldForWorkspaces = (r: Pick<RunnerRow, "helperVersion">): boolean => r.helperVersion !== null && olderVersion(r.helperVersion, WORKSPACE_HELPER);

/** The calls a runner runs at once in its slots: the slots it reported (the fast lane not counted) up to its Max calls at once (`max`). */
export const slotsLimitOf = (r: Pick<RunnerRow, "slots" | "maxCalls">, max = true): number => {
  const all = r.slots ?? 1, slots = all - (all >= 2 ? 1 : 0);
  return max ? Math.min(slots, r.maxCalls) : slots;
};

/**
 * Whether a Task Runner credential of `login`, connected or not, offers one of `tiers` as it last reported (any tier before its first
 * report); with no tiers, whether the login has a Task Runner credential at all.
 */
export const runnerOffers = (v: RemoteView, login: string, tiers: readonly Tier[]): boolean =>
  v.snapshot.runners.some((r) => r.login.toLowerCase() === login.toLowerCase() && (!tiers.length || r.reportedAt === null || tiers.some((t) => tiersOf(r.models, v.accepted).has(t))));

/**
 * A runner as the taker rule reads it: its user's repos (My repos narrowed by its own last list), skipped tasks, item filter and offered
 * tiers; `manual`: its user's Manual only switch (manual-only.ts), under which it takes no automatic work.
 */
export type Runner = { tokenId: number; login: string; role: string; repos: ReadonlySet<string> | null; skip: ReadonlySet<string>; items: ItemFilter; tiers: ReadonlySet<Tier>; manual: boolean; row: RunnerRow };

/** The user's ItemFilter over the snapshot's started work. */
export const itemFilterIn = (s: RunnerSnapshot, login: string): ItemFilter => itemFilterOf(s.started, login, settingsOf(s, login).taskItems);

/** A runner row as the taker rule reads it. */
export function runnerOf(v: RemoteView, r: RunnerRow): Runner {
  const set = settingsOf(v.snapshot, r.login);
  return {
    tokenId: r.tokenId, login: r.login, role: r.role ?? "", repos: claimReposOf(set.repos), skip: skipsIn(set.skipTasks),
    items: itemFilterIn(v.snapshot, r.login), tiers: tiersOf(r.models, v.accepted), manual: set.manualOnly, row: r,
  };
}

const takerCache = new WeakMap<RemoteView, Runner[]>();
/** The takers: fresh, ready runners of users with a role and not cooling off. */
export function takersIn(v: RemoteView): Runner[] {
  let t = takerCache.get(v);
  if (!t) takerCache.set(v, (t = v.snapshot.runners.filter((r) => r.role !== null && freshReady(v.snapshot, r, v.now)).map((r) => runnerOf(v, r))));
  return t;
}
