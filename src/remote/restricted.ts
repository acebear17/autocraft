// Restricted Task Runners: a Discord member whom an operator allows (an allowed channel and role, src/discord/runner-connect.ts)
// connects their own Task Runner from Discord, and it reviews their own pull requests and issues, which they started from a review
// channel (src/discord/review-channel.ts), and nothing else. Its credential is a runner credential with `restricted = 1` and no agent,
// answering or command scope, one per verified login, bound to the keyed hash of the Discord user who connected it; while that
// Discord account stays linked to the login, the credential reaches the Task Runner's claim and status routes and its own leases
// (a RestrictedCaller, src/dash/mcp/tokens.ts): the dashboard API, MCP and the command routes refuse it. It ends, with its posting
// authorization, when its member removes it (removeRestricted), when the account's link goes or is replaced by another login's
// (removeUnlinked), and when its server stops allowing it: no runner channel of the server left, or none of the roles the member held
// when connecting still allowed (removeUnqualified, after every change of the allowed channels and roles and Discord's deletes). The
// member's roles are read from Discord again every 15 minutes (src/discord/runner-connect.ts sweepRunnerMembers, with the user id
// sealed on the credential): a member who left the server or lost every allowed role loses the runner then; a member Discord could
// not be asked about keeps it until the next check.
//
// What it leases (claimRestricted): only calls marked restricted (`remote_calls.restricted`: the turns of a restricted review's run,
// src/task/session.ts) that are bound to its login (forLogin), and their follow-ups in its own sessions, and only while the call's one
// item is still the owner's (restrictedReview): a public repo's item by the owner, whose goal is review, started by the owner from a
// review channel (the item's mark, `review_channel_items`, at or after the start) and owned by them as started work (calls.ts
// ownsStarted), with no approval. Never another user's work, pipeline calls, Interactive or Discord calls, or work on a private repo.
// It holds at most `restricted_runner_max_calls` calls at once (default 4), whatever Max calls at once it reports.
//
// Where a review goes (src/runner/core-route.ts restrictedRoute): a review whose start is a review channel's goes to its starter's
// restricted Task Runner while it is fresh, ready, claiming and has room; otherwise to shared runners as before, never to the
// starter's own other runners, and only within the poster's daily limit of reviews on shared runners, toward which it then counts
// (core-route.ts sharedCount). A maintainer's start takes the item over (src/commands/apply.ts) and cancels the restricted review. The review then runs restricted (tasks.restricted) and its result is used for no decision: the
// reducer ends the poster's review goal, records no finding, recommendation or question, and posts the review, labelled as run on
// the author's own Task Runner, as the user (their GitHub App user authorization, kept in user_tokens; src/effects/writers.ts
// ownReview); a reply that failed the review's checks is never posted. A later start or approval by a maintainer reviews the item
// again on a trusted runner, as no review of it counts (src/item/facts.ts readCode).
import type { Db } from "../db/index.ts";
import * as runners from "../data/runners/index.ts";
import type { RunnerRow, RunnerSnapshot } from "../data/runners/index.ts";
import { setting, SETTINGS } from "../data/control/index.ts";
import { loadItemRow } from "../data/item/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import { loadAccess } from "../data/access/index.ts";
import * as access from "../data/access/index.ts";
import { publicRepoNames } from "../public/status.ts";
import { HttpError } from "../dash/server/util.ts";
import { AUTO_RULE, type ItemKey, type ItemRow } from "../item/contract.ts";
import type { Task } from "../task/contract.ts";
import { CLAIM_RETRY_S, leaseRestricted, ownsStarted, REQUIRED_HELPER } from "./calls.ts";
import { orderedOf, type Cand } from "./cands.ts";
import { familyOf, meetsEffort, modelsOf, REMOTE_MODELS_KEY } from "./mode.ts";
import { ROUTES, type Claim, type ClaimReply, type Tier } from "./protocol.ts";
import { CALLER_STALE_MS } from "./room.ts";
import { sameLogin } from "./rules.ts";
import { startedOf } from "./started.ts";
import { freshReady, isActive, LOGIN_CUT_MIN_MS, olderVersion, settingsOf, tiersOf, tooOldForWorkspaces } from "./view.ts";
import type { RestrictedCaller } from "../dash/mcp/tokens.ts";
import { dropUserTokens } from "../dash/server/user-tokens.ts";
import { DEFAULT_MAX_CALLS } from "../data/runners/index.ts";

/** The review scopes a restricted Task Runner runs: the owner's own review of their pull request or issue, never a merge-path review. */
const RESTRICTED_SCOPES: ReadonlySet<string> = new Set(["full", "delta", "issue", "investigate"]);

const lower = (s: string): string => s.toLowerCase();

/** The review-channel mark of an item: who started its review there, and when (data/discord reviewChannelMarks). */
export type ReviewMark = { login: string; at: string };

/**
 * The login whose restricted Task Runner may run `task` on `row`: a review of the owner's own goal review (not a merge-path, post-merge
 * or fix-check review), started by a person whose start is the item's review-channel mark (the mark is theirs and at or after the
 * start), with no approval. Null otherwise. Pure; the routing reads it, and the claim checks it again with the item (restrictedReview).
 */
export function restrictedStarter(task: Pick<Task, "kind" | "scope">, row: Pick<ItemRow, "goal" | "started" | "approved"> | null, mark: ReviewMark | undefined): string | null {
  if (task.kind !== "review" || !task.scope || !RESTRICTED_SCOPES.has(task.scope)) return null;
  if (!row || row.goal !== "review" || row.approved !== null || !row.started || row.started.login === AUTO_RULE) return null;
  if (!mark || lower(mark.login) !== lower(row.started.login) || mark.at < row.started.at) return null;
  return row.started.login;
}

/** What restrictedReview reads of one item beside its row and mark. */
export type ItemFacts = { item: ItemKey; author: string | null; public: boolean; row: Pick<ItemRow, "goal" | "started" | "approved"> | null; mark: ReviewMark | undefined };

/**
 * Whether `login`'s restricted Task Runner may run a review of the item now: one public item by `login` whose start is `login`'s from a
 * review channel (restrictedStarter, with a full review's scope: the call's own scope is not read here). Pure.
 */
export function restrictedReview(f: ItemFacts, login: string): boolean {
  if (!f.public || !f.author || lower(f.author) !== lower(login)) return false;
  const starter = restrictedStarter({ kind: "review", scope: "full" }, f.row, f.mark);
  return starter !== null && lower(starter) === lower(login);
}

/** The calls a restricted Task Runner holds at once: its reported Max calls at once, at most `cap` (restricted_runner_max_calls). */
export const restrictedCapOf = (r: Pick<RunnerRow, "maxCalls"> | undefined, cap: number): number => Math.max(1, Math.min(r?.maxCalls ?? DEFAULT_MAX_CALLS, cap));

/**
 * How many more calls `login`'s restricted Task Runner takes now: the free calls under `cap` of one that is fresh, ready and claiming
 * and offers `tier` (any, without one); 0 when there is none. Pure.
 */
export function restrictedRoomOf(s: RunnerSnapshot, login: string, now: number, cap: number, o: { accepted?: Record<Tier, string[]>; tier?: Tier; pending?: number } = {}): number {
  return Math.max(0, ...(s.restricted ?? []).filter((r) => lower(r.login) === lower(login) && freshReady(s, r, now) && isActive(r, now) && r.harness === "claude" && !tooOldForWorkspaces(r)
    && (o.tier === undefined || !o.accepted || tiersOf(r.models, o.accepted).has(o.tier)))
    .map((r) => restrictedCapOf(r, cap) - r.leased - (o.pending ?? 0)));
}

/** How many reviews `login`'s restricted Task Runner would take now (restrictedRoomOf with the setting's cap), read now. */
export async function restrictedRunnerRoom(db: Db, login: string, nowMs: number = Date.now()): Promise<number> {
  const [snapshot, cap] = await Promise.all([runners.loadRunnerSnapshot(db, nowMs), setting(db, SETTINGS.restrictedRunnerMaxCalls.name)]);
  return restrictedRoomOf(snapshot, login, nowMs, SETTINGS.restrictedRunnerMaxCalls.read(cap));
}

/** What the restricted claim reads of the items of its candidate calls, each once. */
async function itemFacts(db: Db, items: readonly ItemKey[], marks: ReadonlyMap<string, ReviewMark> | undefined): Promise<Map<string, ItemFacts>> {
  const keys = [...new Map(items.map((i) => [`${i.repo}#${i.number}`, i] as const)).values()];
  const out = new Map<string, ItemFacts>();
  if (!keys.length) return out;
  const [cards, open, rows] = await Promise.all([loadItems(db, keys, "card"), publicRepoNames(db), Promise.all(keys.map((k) => loadItemRow(db, k)))]);
  const isPublic = new Set(open);
  for (const [i, item] of keys.entries()) {
    const key = `${item.repo}#${item.number}`;
    out.set(key, { item, author: cards.get(key)?.author ?? null, public: isPublic.has(item.repo), row: rows[i] ?? null, mark: marks?.get(key) });
  }
  return out;
}

/** A reply that takes nothing, with a reason when there is one. */
const none = (reserve: ClaimReply["reserve"], maxCalls: number, reason?: string): ClaimReply => ({ lease: null, retryAfter: CLAIM_RETRY_S, reserve, maxCalls, ...(reason && { reason }) });

/**
 * A restricted Task Runner's claim (see the module comment): follow-ups of its own sessions first, then the calls bound to its login,
 * oldest first, each only when it is a restricted review's call (the lease statement checks the mark and the binding again) whose item
 * restrictedReview accepts and which its owner owns as started work (ownsStarted); at most the restricted cap at once, one past it for a
 * follow-up so a session can finish. A call longer than the room its harness login has before its refresh (Claim.maxTimeoutSeconds) is
 * leased cut to the room, or left when the room is short, as the ordinary claim does. A fast-lane, own-lane or interactive-lane claim takes nothing. Never waits.
 */
export async function claimRestricted(db: Db, caller: RestrictedCaller, claim: Claim, nowMs: number = Date.now()): Promise<ClaimReply> {
  if (olderVersion(claim.helperVersion, REQUIRED_HELPER)) throw new HttpError(409, `helper ${claim.helperVersion} is older than ${REQUIRED_HELPER}, the oldest this server accepts; download the current helper from ${ROUTES.helper}`);
  await runners.expireLeases(db, { now: nowMs });
  const [snapshot, queue, models, capSetting] = await db.together(() => Promise.all([
    runners.loadRunnerSnapshot(db, nowMs), runners.loadQueue(db, nowMs), setting(db, REMOTE_MODELS_KEY), setting(db, SETTINGS.restrictedRunnerMaxCalls.name),
  ]));
  const login = caller.login;
  const reserve = settingsOf(snapshot, login).reserve;
  const row = snapshot.restricted?.find((r) => r.tokenId === caller.tokenId);
  const cap = restrictedCapOf(row, SETTINGS.restrictedRunnerMaxCalls.read(capSetting));
  if (claim.fastLane || claim.ownLane || claim.interactiveLane) return none(reserve, cap, "a restricted Task Runner runs its owner's reviews in its slots only");
  const { accepted, floors } = modelsOf(models ?? undefined);
  const tiers = new Set((Object.keys(claim.tiers) as Tier[]).filter((t) => familyOf(claim.tiers[t]!, accepted[t]) !== null && meetsEffort(claim.efforts?.[t], floors[t], claim.harness)));
  const leased = row?.leased ?? 0;
  const q = orderedOf(queue, nowMs);
  const live = (r: Cand): boolean => r.seen_at >= nowMs - CALLER_STALE_MS && r.restricted === true && tiers.has(r.tier);
  const sessions = new Set(claim.sessions ?? []);
  const cands = [
    ...q.followUps.filter((r) => live(r) && sessions.has(r.parent_id!) && sameLogin(r.sticky_login, login) && sameLogin(r.forLogin, login)),
    ...q.ordered.filter((r) => live(r) && sameLogin(r.forLogin, login)),
  ];
  if (!cands.length) {
    await runners.markHelperIdle(db, { tokenId: caller.tokenId, login, role: "viewer" }, { now: nowMs, tiers: [...tiers] });
    return none(reserve, cap);
  }
  const started = startedOf({ now: nowMs, snapshot, accepted, floors });
  let tooLong = 0;
  const facts = await itemFacts(db, cands.flatMap((r) => r.refs.slice(0, 1)), snapshot.reviewMarks);
  for (const r of cands) {
    if (r.refs.length !== 1) continue;
    const f = facts.get(`${r.refs[0]!.repo}#${r.refs[0]!.number}`);
    if (!f || !restrictedReview(f, login) || !ownsStarted(started, r, login)) continue;
    if (r.parent_id === null && leased >= cap) return none(reserve, cap, `this Task Runner runs ${cap} calls at once, the most a restricted Task Runner runs`);
    // A call that outlasts the room its harness login has before its refresh is cut to it, or left when the room is short (as the ordinary claim).
    const room = claim.maxTimeoutSeconds === undefined ? null : claim.maxTimeoutSeconds * 1000;
    const cut = room !== null && r.timeoutMs > room;
    if (cut && room < LOGIN_CUT_MIN_MS) { tooLong++; continue; }
    const got = await leaseRestricted(db, caller, claim, r, r.parent_id !== null ? cap + 1 : cap, cut ? Math.floor(room / 1000) * 1000 : null);
    if (got === "limit") return none(reserve, cap, `this Task Runner runs ${cap} calls at once, the most a restricted Task Runner runs`);
    if (got === "old") return none(reserve, cap, "a queued review needs a newer Task Runner: update it");
    if (got && got !== "gone") return { lease: got, reserve, maxCalls: cap };
  }
  return none(reserve, cap, tooLong ? `${tooLong} queued call${tooLong === 1 ? " needs" : "s need"} more time than this Task Runner's harness login has before its refresh` : undefined);
}

/**
 * Removes a login's stored GitHub App user authorization (user_tokens) that its restricted Task Runner posted with, unless the login is
 * on the access list (a dashboard user's authorization serves their own sign-in and person actions too) or has a live restricted Task
 * Runner again whose Discord account is still linked to it. Returns whether one went (its revocation at GitHub is queued).
 */
export async function dropPostingAuthorization(db: Db, login: string): Promise<boolean> {
  if ((await loadAccess(db, [login])).size) return false;
  // A runner connected again since keeps the authorization it posts with.
  if (await access.loadRestrictedOf(db, login)) return false;
  return await dropUserTokens(db, login);
}

/** Ends the restricted Task Runner credentials a revoke deleted: their helper rows and their logins' posting authorization. */
async function ended(db: Db, rows: readonly { id: number; login: string }[]): Promise<string[]> {
  if (!rows.length) return [];
  await runners.removeHelpers(db, rows.map((r) => r.id));
  const logins = [...new Set(rows.map((r) => r.login))];
  for (const l of logins) await dropPostingAuthorization(db, l);
  return logins;
}

/**
 * Ends the restricted Task Runner the Discord user (keyed hash) connected, with its helper row and the posting authorization of its
 * login (dropPostingAuthorization), in one write. Returns the logins whose runner went.
 */
export async function removeRestricted(db: Db, discordUser: string): Promise<string[]> {
  return await db.write(async () => await ended(db, await access.revokeRestrictedOf(db, discordUser)));
}

/**
 * removeRestricted for a runner whose Discord account is no longer linked to its login: after a link of the account went or was
 * replaced by another login's. Nothing goes while the link still names the runner's login. One statement when nothing goes.
 */
export async function removeUnlinked(db: Db, discordUser: string): Promise<string[]> {
  return await db.write(async () => await ended(db, await access.revokeRestrictedUnlinked(db, discordUser)));
}

/**
 * removeRestricted for every runner whose Discord server no longer allows its member to connect one (revokeRestrictedUnqualified):
 * after an operator turns off a server's last runner channel or takes away the roles the member held, or Discord deletes them. One
 * statement when nothing goes.
 */
export async function removeUnqualified(db: Db): Promise<string[]> {
  return await db.write(async () => await ended(db, await access.revokeRestrictedUnqualified(db)));
}
