// Calls for work a person started or approved (the item core's rows, src/data/control/started.ts loadStartedWork): every item a
// queued call names holds started work whose starter or approver is the person, or is the implementation PR of an issue that
// they started or approved; or the call names the person as its fallback (NewCall.fallbackLogin: a reading of what they wrote, a
// check of their review's reply). Such a call goes to a shared runner first: one whose user's settings take it as automatic work
// (not Manual only, My repos, tasks and items), ahead of automatic work (calls.ts claimOrder). The person's own runners take it
// at once when they are shared runners for it themselves, when they picked it, or when no shared runner would take it now
// (poolHasRoom: one that would claim it and has room); otherwise they pass it over. A busy pool never delays the work; room a shared
// runner reports but does not use counts for POOL_ROOM_WAIT_MS at most (src/stages/registry.ts). In their own runners started work
// takes a slot that counts toward that runner's own Max calls at once, and a call made for them runs in the own lane where the runner has one,
// whatever their My repos, tasks, items or Manual only. For the taker rule (takers.ts) an owner's
// runner counts ready or not while it holds the work (holdsWork: it reported within OWNER_GONE_MS, or its usage limit or cool-off
// has a known end): the work waits for it rather than being reported as having no taker. An owner's runner silent for longer
// holds nothing: the call goes to any runner its settings allow, or the no-taker withdrawal ends it, until that runner reports again.
import type { ItemRef } from "../../web/src/api/types.ts";
import type { Db } from "../db/index.ts";
import type { Goal } from "../item/contract.ts";
import { roleFits, runnerTakes } from "./rules.ts";
import { taskOfStep } from "./my-tasks.ts";
import type { Tier } from "./protocol.ts";
import type { RunnerRow, RunnerSnapshot } from "../data/runners/index.ts";
import { scaled } from "./time-scale.ts";
import { canWriteOf, freeSlotsOf, freshReady, isActive, loadView, LOGIN_ROOM_SLACK_MS, settingsOf, takersIn, tiersOf, type RemoteView, type Runner } from "./view.ts";
import { releaseSkip, skipsRunner, type Cand } from "./cands.ts";
import { HARNESS_EFFORT, meetsEffort } from "./mode.ts";
import type { HarnessId } from "./protocol.ts";
import { slotsOf, takesEverything } from "./interactive-slots.ts";

/** How long after its last status an owner's Task Runner still holds their started work for the taker rule (holdsWork). */
export const OWNER_GONE_MS = scaled(10 * 60_000);

/**
 * Whether a runner credential still holds its user's started work for the taker rule: it reported within OWNER_GONE_MS (or, never
 * reported, was made within it: its runner is being set up), or its last report was a usage limit or cool-off with an end still ahead
 * (within a day), or it cools off until a known time (within a day).
 */
const holdsWork = (s: RunnerSnapshot, r: RunnerRow, now: number): boolean =>
  (r.reportedAt ?? Date.parse(r.createdAt)) >= now - OWNER_GONE_MS
  || ((r.readiness === "quota-held" || r.readiness === "cooled-off") && r.until !== null && endsAhead(Date.parse(r.until), now))
  || endsAhead(Date.parse(s.cooled.get(r.tokenId)?.until ?? ""), now);

/** A reported end of a hold counts while it is ahead and within HOLD_END_CAP_MS: a later one is read as unknown. */
const HOLD_END_CAP_MS = 24 * 3600_000;
const endsAhead = (until: number, now: number): boolean => until > now && until <= now + HOLD_END_CAP_MS;

/** The My tasks ids (my-tasks.ts) of the steps an item of each goal runs. */
const GOAL_TASKS: Record<Goal, ReadonlySet<string>> = {
  review: new Set(["review"]),
  implement: new Set(["fix", "fixup", "review"]),
  merge: new Set(["review", "fixup", "postmerge"]),
};
/** Item states in which AutoCraft works on the item; in the others it waits for a person or is parked. */
const WORKING = new Set(["working", "waiting"]);

export type StartedCalls = {
  /**
   * The lowercase logins whose call one with these items is: those that started or approved work on every one of them (none without
   * items), and the call's `fallback` login (NewCall.fallbackLogin), whose own work it is whatever its items.
   */
  owners: (refs: readonly ItemRef[], fallback?: string | null) => ReadonlySet<string>;
  /** The tiers the lowercase login's fresh, ready Task Runners offer while the login is not cooling off (empty: none). */
  tiersOf: (login: string) => ReadonlySet<Tier>;
  /** Whether one of the login's such runners, of a credential other than `refusedToken`, may take a call on `repos` of `prompt_id`. */
  canTake: (login: string, c: { prompt_id: string; repos: readonly string[]; tier?: Tier; refusedToken?: number | null }) => boolean;
  /** The lowercase logins with such a runner. */
  runnerLogins: readonly string[];
  /**
   * The lowercase logins whose started work a call or job is: with `refs`, owners(refs); without (a job asked about before its
   * items are known), the logins with such a runner that have, in every one of `repos`, started work AutoCraft is working
   * on (working or waiting) whose goal's steps include `step`'s task (no step: none); and the call's fallback login either way.
   */
  ownersFor: (c: { repos: readonly string[]; refs?: readonly ItemRef[]; step?: string; tier?: Tier; fallbackLogin?: string | null }) => ReadonlySet<string>;
  /**
   * The lowercase logins whose started work a call or job is (as ownersFor) and who have a runner token that holds the work (holdsWork),
   * ready or not, that may take it once it claims: the role rules, write permission, and its tier among the models the runner last
   * reported (any tier before its first report). The taker rule counts them, so the work waits for their runner.
   */
  waitersFor: (c: { prompt_id: string; repos: readonly string[]; refs?: readonly ItemRef[]; step?: string; tier?: Tier; fallbackLogin?: string | null }) => ReadonlySet<string>;
  /** The part one of a call's people has in its work, to name them to a reader who may not see logins: approver, else starter; none for a call that names no item. */
  roleOf: (login: string, c: { refs: readonly ItemRef[] }) => OwnerRole | undefined;
};

export type OwnerRole = "approver" | "starter";

const NONE: ReadonlySet<never> = new Set();

/** Reads the starters and approvers of started work and the runners that may take their calls. */
export async function readStartedCalls(db: Db, nowMs: number): Promise<StartedCalls> {
  return startedOf(await loadView(db, nowMs));
}

const startedCache = new WeakMap<RemoteView, StartedCalls>();

/** StartedCalls over one reading of the runners (memoised per reading). */
export function startedOf(v: RemoteView): StartedCalls {
  let s = startedCache.get(v);
  if (!s) startedCache.set(v, (s = buildStarted(v)));
  return s;
}

/** The runner credentials whose reported model serves `tier` (an accepted family). */
export const tierTokens = (v: RemoteView, tier: Tier): number[] =>
  v.snapshot.runners.filter((r) => tiersOf(r.models, v.accepted).has(tier)).map((r) => r.tokenId);

function buildStarted(v: RemoteView): StartedCalls {
  const { snapshot, accepted, now: nowMs } = v;
  const { live, prs } = snapshot.started;
  const byItem = new Map<string, Set<string>>(), approvers = new Map<string, Set<string>>();
  const add = (to: Map<string, Set<string>>, repo: string, number: number, logins: (string | null)[]) => {
    const key = `${repo}#${number}`;
    let s = to.get(key);
    if (!s) to.set(key, (s = new Set()));
    for (const l of logins) if (l) s.add(l.toLowerCase());
  };
  for (const { repo, number, w } of [...live.map((w) => ({ repo: w.repo, number: w.number, w })), ...prs.map((w) => ({ repo: w.repo, number: w.prNumber, w }))]) {
    add(byItem, repo, number, [w.started_by, w.approved_by]);
    add(approvers, repo, number, [w.approved_by]);
  }
  const runnersOf = new Map<string, { role: string; tokens: Map<number, Set<Tier>> }>();
  for (const r of snapshot.runners) {
    if (r.role === null || !freshReady(snapshot, r, nowMs)) continue;
    const login = r.login.toLowerCase();
    const u = runnersOf.get(login) ?? { role: r.role, tokens: new Map<number, Set<Tier>>() };
    u.tokens.set(r.tokenId, tiersOf(r.models, accepted));
    runnersOf.set(login, u);
  }
  const runnerLogins = [...runnersOf.keys()];
  // Every runner token that holds its user's started work, by login: its tiers as last reported, null before its first report.
  const tokensOf = new Map<string, { role: string; tiers: (Set<Tier> | null)[] }>();
  for (const r of snapshot.runners) {
    if (!holdsWork(snapshot, r, nowMs)) continue;
    const login = r.login.toLowerCase();
    const u = tokensOf.get(login) ?? { role: r.role ?? "", tiers: [] };
    u.tiers.push(r.reportedAt === null ? null : tiersOf(r.models, accepted));
    tokensOf.set(login, u);
  }
  const tokenLogins = [...tokensOf.keys()];
  // The room's write rule: only a non-write permission confirmed within the cache's lifetime leaves a login out.
  const canWrite = canWriteOf(snapshot);
  const ofItems = (refs: readonly ItemRef[]): ReadonlySet<string> => {
    if (!refs.length || !byItem.size) return NONE;
    const [first, ...rest] = refs.map((r) => byItem.get(`${r.repo}#${r.number}`));
    if (!first || rest.some((s) => !s)) return NONE;
    return new Set([...first].filter((l) => rest.every((s) => s!.has(l))));
  };
  const withFallback = (logins: ReadonlySet<string>, fallback: string | null | undefined): ReadonlySet<string> =>
    fallback ? new Set([...logins, fallback.toLowerCase()]) : logins;
  const owners = (refs: readonly ItemRef[], fallback?: string | null): ReadonlySet<string> => withFallback(ofItems(refs), fallback);
  /** owners(refs) with `refs`; without, those of `logins` with a working live workflow in every repo whose steps include the step's task; with the fallback login. */
  const startedBy = (logins: readonly string[], c: { repos: readonly string[]; refs?: readonly ItemRef[]; step?: string; fallbackLogin?: string | null }): ReadonlySet<string> => {
    if (c.refs) return owners(c.refs, c.fallbackLogin);
    if (c.step === undefined || !c.repos.length) return withFallback(NONE, c.fallbackLogin);
    const task = taskOfStep(c.step);
    const working = live.filter((w) => WORKING.has(w.state) && GOAL_TASKS[w.goal as Goal]?.has(task));
    return withFallback(new Set(logins.filter((l) => c.repos.every((x) => working.some((w) => w.repo === x && [w.started_by, w.approved_by].some((b) => b?.toLowerCase() === l))))), c.fallbackLogin);
  };
  const deniedOn = (login: string, repos: readonly string[]): boolean => repos.some((x) => !canWrite(login, x));
  return {
    owners, runnerLogins,
    roleOf: (login, c) => {
      const key = login.toLowerCase();
      if (c.refs.some((r) => approvers.get(`${r.repo}#${r.number}`)?.has(key))) return "approver";
      return c.refs.some((r) => byItem.get(`${r.repo}#${r.number}`)?.has(key)) ? "starter" : undefined;
    },
    tiersOf: (login) => new Set([...runnersOf.get(login.toLowerCase())?.tokens.values() ?? []].flatMap((t) => [...t])),
    canTake: (login, c) => {
      const u = runnersOf.get(login.toLowerCase());
      if (!u || !roleFits(u.role, c) || deniedOn(login, c.repos)) return false;
      return [...u.tokens].some(([id, tiers]) => id !== c.refusedToken && (c.tier === undefined ? tiers.size > 0 : tiers.has(c.tier)));
    },
    ownersFor: (c) => startedBy(runnerLogins, c),
    waitersFor: (c) => new Set([...startedBy(tokenLogins, c)].filter((l) => {
      const u = tokensOf.get(l);
      return !!u && roleFits(u.role, c) && !deniedOn(l, c.repos) && u.tiers.some((t) => t === null || (c.tier === undefined ? t.size > 0 : t.has(c.tier)));
    })),
  };
}

/** A queued call as the room reads it. */
type PoolCall = Pick<Cand, "prompt_id" | "repos" | "step" | "refs" | "tier" | "refusedToken" | "timeoutMs" | "releasedBy" | "releasedToken" | "releasedAt" | "releaseWaitMs" | "workspace">;

/**
 * Whether runner `r` would claim the call now as a shared runner, its free room apart: the same checks as its claim
 * (src/remote/calls.ts claimOrder, mayTake, leaseOne). Its user's settings take the call as automatic work (not Manual only; role
 * rules, write permission, My repos, tasks and items); it offers the call's tier at the effort floor; its harness runs the call (a
 * workspace session only claude); its last empty claim covered the tier; it is claiming; the call's give-back wait
 * does not keep it away and its model did not decline the call; and its harness login has room for the call before its refresh.
 */
function claimsShared(v: RemoteView, r: Runner, c: PoolCall, canWrite: (login: string, repo: string) => boolean): boolean {
  const row = r.row, harness = row.harness as HarnessId | null;
  if (r.manual || !r.tiers.has(c.tier) || r.tokenId === c.refusedToken || harness === null) return false;
  if (c.workspace && harness !== "claude") return false;
  if (!meetsEffort(HARNESS_EFFORT[harness], v.floors?.[c.tier], harness)) return false;
  if (!row.idleTiers?.includes(c.tier)) return false;
  if (skipsRunner(releaseSkip(c, v.now), r)) return false;
  const renews = row.loginRenewsAt ?? null;
  if (renews !== null && renews > v.now && c.timeoutMs > renews - LOGIN_ROOM_SLACK_MS - v.now) return false;
  return isActive(row, v.now) && runnerTakes(r, c, canWrite);
}

/**
 * Whether a shared runner has room for a call now: a fresh, ready runner, not cooling off, that would claim it (claimsShared) and
 * has a free slot under its own Max calls at once; never `exceptToken` (the claiming runner). A call `picker` picked (a pick
 * that counts) goes to that user's runners alone, so only theirs are room for it. The same rule core tasks bind by
 * (src/runner/core-route.ts routeTasks).
 */
export function poolHasRoom(v: RemoteView, c: PoolCall, o: { exceptToken?: number | null; picker?: string | null } = {}): boolean {
  const canWrite = canWriteOf(v.snapshot);
  return takersIn(v).some((r) => r.tokenId !== o.exceptToken && (!o.picker || r.login.toLowerCase() === o.picker)
    && claimsShared(v, r, c, canWrite) && freeSlotsOf(r.row) > 0);
}

/**
 * Whether another user's Interactive slot has room for an interactive call now: a fresh, ready runner of a user other than
 * `exceptLogin` (the call's fallback login, or the claiming user) that runs an interactive lane (HelperStatus.interactiveLane) and
 * would claim the call (claimsShared), while the user's Interactive slots exceed their interactive leases. A call `picker` picked
 * goes to that user alone. With `shared`, only runners whose user's settings take everything (takesEverything) count.
 */
export function interactivePoolHasRoom(v: RemoteView, c: PoolCall, exceptLogin: string, picker: string | null = null, o: { shared?: boolean } = {}): boolean {
  const canWrite = canWriteOf(v.snapshot), self = exceptLogin.toLowerCase();
  const room = (login: string, role: string): number =>
    slotsOf(settingsOf(v.snapshot, login), role) - (v.snapshot.leasedByLogin.get(login.toLowerCase())?.interactive ?? 0);
  return takersIn(v).some((r) => r.login.toLowerCase() !== self && (!picker || r.login.toLowerCase() === picker) && r.row.interactiveLane === true
    && (!o.shared || takesEverything(settingsOf(v.snapshot, r.login))) && claimsShared(v, r, c, canWrite) && room(r.login, r.role) > 0);
}
