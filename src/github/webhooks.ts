// GitHub App webhooks. A delivery is verified, reduced to the repo and item number it names, and queued; the
// re-read lane of the periodic process (src/sync/lanes.ts) re-reads those items from GitHub. Every verified delivery also marks the webhooks as working (sync_state.webhook_at), which
// lets the sync poll only as a backstop (src/mirror.ts pollReason). A push or completed check suite on a default branch makes the
// default-branch CI poll due, and a push there wakes the repo's merge pass. A new comment addressed to the app with a command (src/github/commands.ts) also
// queues that command, with the commenter and the comment's id. An installation delivery is checked against the allowed
// owners (src/github/allowed-owners.ts). Nothing else in the payload is stored, and none of it reaches a prompt.
import { createHmac } from "node:crypto";
import { installationEvent } from "./allowed-owners.ts";
import { queueCommand } from "./commands.ts";
import { ONE_QUERY, Transient, backgroundWritesApplied, writeItemNodes, type Querier } from "../mirror.ts";
import { mapLimit } from "../async-seq.ts";
import { isFenced } from "../db/fence.ts";
import { noteUnits } from "../db/path-meter.ts";
import { ensureOwner, knownOwner, ownedBy, ownerOf } from "../owners.ts";
import type { Db } from "../db/index.ts";
import { listItems, loadStoredComment, loadStoredUpdates, nextSyncRequests, queueSyncRequests, removeSyncRequests, saveSyncState, type SyncRequestRow } from "../data/mirror/index.ts";
import { loadTrackedRepos } from "../data/control/index.ts";
import { activeBatchRepos, clearRunDenials, wakeMergeLane } from "../data/merge/index.ts";
import { mergeQueueRepos } from "../data/item/index.ts";
import { enqueueJobs } from "../data/jobs/index.ts";

export const WEBHOOK_PATH = "/webhooks/github";
export const WEBHOOK_BODY_LIMIT = 1024 * 1024;

export function signatureOf(secret: string, raw: Buffer | string): string {
  return `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
}

export type ItemRefOnly = { repo: string; number: number };

const num = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});

/** The tracked repo name for a payload's `owner/name`, or null when AutoCraft does not track it. */
async function trackedName(db: Db, payload: Obj): Promise<string | null> {
  const full = obj(payload.repository).full_name;
  if (typeof full !== "string") return null;
  const i = full.indexOf("/");
  if (i < 1) return null;
  const owner = full.slice(0, i);
  const name = full.slice(i + 1);
  if (!(await loadTrackedRepos(db, [name])).has(name)) return null;
  // A repo another process tracked a moment ago is read again rather than dropped.
  return (await ensureOwner(name))?.toLowerCase() === owner.toLowerCase() ? name : null;
}

/**
 * The item numbers an event names. A completed check suite counts and names the pull requests of its head;
 * GitHub lists none for a fork's pull request, so the head commit is matched to this repository's open pull requests.
 */
export async function itemNumbers(db: Db, repo: string, event: string, payload: Obj): Promise<number[]> {
  const one = (v: unknown): number[] => [num(v)].filter((n): n is number => n !== null);
  switch (event) {
    case "issues":
    case "issue_comment": return one(obj(payload.issue).number);
    case "pull_request":
    case "pull_request_review":
    case "pull_request_review_comment": return one(obj(payload.pull_request).number);
    case "status": {
      // A commit status (CI outside GitHub Actions) names a commit: the open pull requests at it. Pending states change nothing settled.
      const sha = payload.sha;
      if (payload.state === "pending" || typeof sha !== "string" || !sha) return [];
      return (await listItems(db, { repos: [repo], kind: "pr", states: ["OPEN"], headOid: sha }, "ref")).map((r) => r.number);
    }
    case "check_suite": {
      const body = obj(payload.check_suite);
      if (payload.action !== "completed") return [];
      const repoId = obj(payload.repository).id;
      const listed = Array.isArray(body.pull_requests) ? body.pull_requests : [];
      const own = listed.filter((p) => repoId !== undefined && obj(obj(obj(p).base).repo).id === repoId).flatMap((p) => one(obj(p).number));
      if (own.length || listed.length) return own;
      const sha = body.head_sha;
      if (typeof sha !== "string" || !sha) return [];
      return (await listItems(db, { repos: [repo], kind: "pr", states: ["OPEN"], headOid: sha }, "ref")).map((r) => r.number);
    }
    default: return [];
  }
}

/** A push to the default branch, or a completed check suite on it: the default branch's CI state may have changed. */
export function touchesDefaultBranch(event: string, payload: Obj): boolean {
  const branch = obj(payload.repository).default_branch;
  if (typeof branch !== "string" || !branch) return false;
  if (event === "push") return payload.ref === `refs/heads/${branch}`;
  if (event === "check_suite") return payload.action === "completed" && obj(payload.check_suite).head_branch === branch;
  return false;
}

/** Start of this process: a receiver that started after the last poll may have missed deliveries while it was down. */
const RECEIVER_STARTED = new Date();
/** How often one process records that deliveries arrive. */
const NOTE_EVERY_MS = 30_000;
let notedAt: number | null = null;

/**
 * Records that a verified delivery arrived, at most every 30 seconds per process; the first record of a process also names its
 * start. A failed write is logged and never fails the delivery.
 */
export async function noteDelivery(db: Db, now: Date = new Date(), started: Date = RECEIVER_STARTED): Promise<void> {
  if (notedAt !== null && now.getTime() - notedAt < NOTE_EVERY_MS) return;
  const first = notedAt === null;
  notedAt = now.getTime();
  try {
    await saveSyncState(db, { webhook_at: isoS(now), ...(first && { webhook_started_at: isoS(started) }) });
  } catch (e) {
    notedAt = null;
    console.log(`webhook note: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  }
}

/** Forgets this process's last record, as a new process would (tests). */
export function resetDeliveryNote(): void {
  notedAt = null;
}

const isoS = (d: Date): string => d.toISOString().replace(/\.\d+Z$/, "Z");

/** Who the item core's jobs are requested by (src/runner/core-schedule.ts CORE_USER). */
const CORE_USER = "core";

/**
 * A push to the default branch of a repo with a merge queue or cars in flight, or a check suite that completed in a repo with cars
 * in flight (`carsOnly`): the repo's merge lane is due now and a `merge` job is queued, so its merge pass sees the new head (an
 * outside push rebuilds the train on it, the train's own landing is confirmed) or the car's CI without waiting for the queue poll.
 * A job already queued takes it. A failure is logged; the queue poll is the backstop.
 */
async function wakeMergePass(db: Db, repo: string, o: { carsOnly?: boolean } = {}): Promise<void> {
  try {
    const [queued, cars] = await Promise.all([o.carsOnly ? Promise.resolve<string[]>([]) : mergeQueueRepos(db), activeBatchRepos(db)]);
    if (!queued.includes(repo) && !cars.includes(repo)) return;
    await wakeMergeLane(db, repo, new Date().toISOString());
    await enqueueJobs(db, [{ step: "merge", params: {}, repo: null, by: CORE_USER }]);
  } catch (e) {
    console.log(`webhook push in ${repo}: merge pass not woken: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  }
}

/** The `issues` and `pull_request` actions of AutoCraft's own writes that the mirror takes from the write's answer. */
const OWN_ITEM_ACTIONS: readonly unknown[] = ["labeled", "unlabeled", "assigned", "unassigned"];

/**
 * Whether a delivery reports a change AutoCraft's app made itself that the mirror already holds, sent by the app, with the mirror
 * storing the item at exactly the update time the payload gives (our write recorded it): a `labeled` or `unlabeled` event of an
 * issue or pull request (src/labels/github.ts), an `assigned` or `unassigned` one (src/github/claim.ts), or an `issue_comment`
 * `created` or `edited` whose comment the mirror stores with the same body (a status comment, src/prstatus/write.ts). Other events
 * and actions of the app (a comment deleted, a review) are read as any delivery. One read.
 */
async function holdsOwnChange(db: Db, repo: string, number: number, event: string, p: Obj, appSlug?: string | null): Promise<boolean> {
  if (!appSlug || obj(p.sender).login !== `${appSlug}[bot]`) return false;
  const at = (v: unknown): string | null => (typeof v === "string" ? v.replace(/\.\d+Z$/, "Z") : null);
  if (event === "issue_comment") {
    const c = obj(p.comment), updated = at(obj(p.issue).updated_at);
    if ((p.action !== "created" && p.action !== "edited") || typeof c.node_id !== "string" || typeof c.body !== "string" || updated === null) return false;
    const s = await loadStoredComment(db, { repo, number }, c.node_id);
    return !!s && s.updatedAt === updated && s.body === c.body;
  }
  if ((event !== "issues" && event !== "pull_request") || !OWN_ITEM_ACTIONS.includes(p.action)) return false;
  const updated = at(obj(p.pull_request).updated_at ?? obj(p.issue).updated_at);
  if (updated === null) return false;
  const s = (await loadStoredUpdates(db, [{ repo, number }])).get(`${repo}#${number}`);
  return !!s?.mirrored && s.updatedAt !== null && s.updatedAt === updated;
}

/** Queues the items one delivery names, one row per item, and a command to the app (`appSlug`) in a new comment. Returns how many items were queued. */
export async function queueDelivery(db: Db, event: string, payload: unknown, now: Date = new Date(), appSlug?: string | null): Promise<number> {
  const p = obj(payload);
  const repo = await trackedName(db, p);
  if (!repo) return 0;
  // A command that cannot be stored never keeps the delivery's re-read from being queued.
  try {
    await queueCommand(db, repo, event, p, appSlug, now);
  } catch (e) {
    console.log(`webhook command in ${repo}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  }
  if (touchesDefaultBranch(event, p)) await saveSyncState(db, { main_ci_polled_at: null });
  if (event === "push" && touchesDefaultBranch(event, p)) await wakeMergePass(db, repo);
  else if (event === "check_suite" && p.action === "completed") await wakeMergePass(db, repo, { carsOnly: true });
  let numbers = await itemNumbers(db, repo, event, p);
  if (numbers.length === 1 && await holdsOwnChange(db, repo, numbers[0]!, event, p, appSlug)) numbers = [];
  if (!numbers.length) return 0;
  const at = isoS(now);
  await queueSyncRequests(db, numbers.map((n) => ({ repo, number: n, event, requestedAt: at })), { replace: true });
  return numbers.length;
}

export type Verdict = { status: number; queued?: number };

/** One delivery: verifies the signature over the raw body, then queues. `appSlug` is the app's slug, which comments address commands to. Never throws on bad input. */
export async function handleDelivery(db: Db, secret: string | null, headers: { signature?: string; event?: string }, raw: Buffer, safeEqual: (a: string, b: string) => boolean, appSlug?: string | null): Promise<Verdict> {
  if (!secret) return { status: 401 };
  if (!headers.signature || !safeEqual(headers.signature, signatureOf(secret, raw))) return { status: 401 };
  const event = headers.event ?? "";
  await noteDelivery(db);
  if (event === "ping") return { status: 200 };
  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    return { status: 400 };
  }
  // An installation on an account that is not an allowed owner is removed right after the answer; the sweep is the backup.
  if (event === "installation" || event === "installation_repositories") {
    void installationEvent(db, event, payload).catch((e: unknown) => console.log(`webhook ${event}: ${String((e as Error)?.message ?? e).slice(0, 200)}`));
    void permissionsChanged(db, event, payload).catch((e: unknown) => console.log(`webhook ${event}: CI run approvals: ${String((e as Error)?.message ?? e).slice(0, 200)}`));
    return { status: 202, queued: 0 };
  }
  return { status: 202, queued: await queueDelivery(db, event, payload, new Date(), appSlug) };
}

/**
 * An `installation` delivery (created, new permissions accepted, unsuspend) or `installation_repositories` (added): the permissions the app has on
 * the account's repos may have changed, so the CI run approvals GitHub refused there (RUNS_DENIED), the items waiting on GitHub and
 * the pushes it refused for the identity's permissions are tried again. Returns how many PRs had CI runs refused.
 */
export async function permissionsChanged(db: Db, event: string, payload: unknown): Promise<number> {
  const p = (payload ?? {}) as { action?: unknown; installation?: { account?: { login?: unknown } } };
  const acts = event === "installation" ? ["created", "new_permissions_accepted", "unsuspend"] : event === "installation_repositories" ? ["added"] : [];
  const owner = p.installation?.account?.login;
  if (!acts.includes(String(p.action)) || typeof owner !== "string" || !owner) return 0;
  const mine = (repo: string) => ownedBy(repo, owner);
  const cleared = await clearRunDenials(db, mine);
  // The item core: what GitHub refused there for the identity's permissions is tried again (src/item/permissions.ts).
  const repos = [...(await loadTrackedRepos(db)).keys()].filter(mine);
  const { onPermissionsChanged } = await import("../item/permissions.ts");
  await onPermissionsChanged(db, owner, repos, new Date().toISOString());
  return cleared;
}

/** Requests older than this are dropped: the poll has read the item since. */
const ABANDON_MS = 6 * 3600_000;

/** Requests one drain batch takes: their reads go out together, READS_AT_ONCE at a time, and their items are written in one transaction. */
export const DRAIN_BATCH = 20;
const READS_AT_ONCE = 8;

/**
 * Re-reads the queued items from GitHub with the writer the sync uses, a batch at a time: items the mirror does not have yet first,
 * then requests someone waits for (an item opened or changed, a comment, a review, a read a person asked for) before CI events,
 * each oldest first by when the item was first queued (loadSyncRequests); a CI event waits behind them only until CI_WAIT_CAP_MS
 * after the item was first queued for CI, then is read in time order with them. The next batch is picked after each batch is
 * written, so one queued during the drain waits for the batch in progress, then goes before the CI rows not yet taken that are
 * still inside CI_WAIT_CAP_MS. Reads until `limit` rows, `budgetMs` or an empty queue; with `only: "person"` every CI row is left
 * for a later drain. A failed read or write drops its request (the regular poll covers it); a transient failure leaves the request
 * for the next drain and ends this one after its batch. Never waits out a rate limit: the reserve is checked before every read,
 * and below it the drain stops, leaving the reads not sent queued. Returns the items written.
 */
export async function drainSyncRequests(db: Db, client: Querier, opts: DrainOptions = {}): Promise<number> {
  return (await drainSyncRequestsCounted(db, client, opts)).done;
}

export type DrainOptions = { limit?: number; budgetMs?: number; only?: "person"; reserve?: number; now?: Date; log?: (l: string) => void };

/**
 * drainSyncRequests with what the caller needs to go on: `done` the items written, `taken` the rows taken from the queue
 * (abandoned, dropped and unwritten ones too), and `full` whether the drain took all its `limit` rows without stopping early (a
 * rate reserve or a transient failure), so a backlog may remain.
 */
export async function drainSyncRequestsCounted(db: Db, client: Querier, opts: DrainOptions = {}): Promise<{ done: number; taken: number; full: boolean }> {
  const limit = opts.limit ?? 20;
  const until = opts.budgetMs === undefined ? Infinity : Date.now() + opts.budgetMs;
  // Each request is handled once a drain: one still queued at the same time after its turn is not picked again.
  const handled = new Set<string>();
  const key = (r: SyncRequestRow): string => `${r.repo}#${r.number}@${r.requested_at}`;
  let done = 0;
  let taken = 0;
  let stopped = false;
  // The requests of the last batch, removed with the next batch's claim (nextSyncRequests), or alone once the drain ends.
  let finished: { repo: string; number: number; requestedAt: string }[] = [];
  while (taken < limit && Date.now() < until) {
    const now = opts.now ?? new Date();
    const claimed = await nextSyncRequests(db, finished, Math.min(DRAIN_BATCH, limit - taken), { ...(opts.only ? { only: opts.only } : {}), now });
    finished = [];
    const rows = claimed.filter((r) => !handled.has(key(r)));
    if (!rows.length) break;
    for (const r of rows) handled.add(key(r));
    taken += rows.length;
    // Read and dropped, or dropped unread: removed after the batch, unless queued again meanwhile (removeSyncRequests).
    const gone = rows.filter((r) => now.getTime() - Date.parse(r.requested_at) > ABANDON_MS);
    const due = rows.filter((r) => !gone.includes(r));
    let low = false;
    let transient = false;
    // Reads sent and not answered yet: each may still take a point off what `remaining` shows.
    let unanswered = 0;
    const readOne = async (r: SyncRequestRow) => {
      // Before every read: a client asked below its reserve sleeps until the limit resets. A read not sent stays queued.
      low ||= client.remaining !== null && client.remaining - unanswered < (opts.reserve ?? 1000);
      if (low) return null;
      const readAt = new Date();
      unanswered++;
      try {
        const data = await client.query(ONE_QUERY, { owner: ownerOf(r.repo), name: r.repo, number: r.number });
        return { r, repo: r.repo, n: data.repository?.issueOrPullRequest, readAt };
      } catch (e) {
        opts.log?.(`webhook re-read ${r.repo}#${r.number}: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
        // A read that fails for another reason would stay first in line and starve the rest; the poll covers it.
        if (e instanceof Transient) transient = true;
        else gone.push(r);
        return null;
      } finally {
        unanswered--;
      }
    };
    // The client keeps one set of rate figures, switched by the owner a read is for: reads of different owners do not overlap.
    const owners = new Map<string | null, SyncRequestRow[]>();
    for (const r of due) { const o = knownOwner(r.repo); owners.set(o, [...(owners.get(o) ?? []), r]); }
    const read: NonNullable<Awaited<ReturnType<typeof readOne>>>[] = [];
    for (const group of owners.values()) read.push(...(await mapLimit(group, READS_AT_ONCE, readOne)).filter((x) => x !== null));
    gone.push(...read.map((x) => x.r));
    try {
      done += (await writeItemNodes(db, read, { background: true })).length;
    } catch (e) {
      if (isFenced(e)) throw e;
      // writeEach stored every item it could; the rest are left to the poll.
      opts.log?.(`webhook re-reads: not all stored: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
    }
    // The batch's events (an `opened` creates the item's core row) are applied in the background: its requests go only once they
    // are, so a command in another process (the runner's, src/github/commands.ts) that waits while its new item's read is queued
    // finds the item's core row when it goes on.
    await backgroundWritesApplied(db);
    finished = gone.map((r) => ({ repo: r.repo, number: r.number, requestedAt: r.requested_at }));
    // The `rereads` round (src/sync/lanes.ts, the re-read lane): the items read, aged from their request; the oldest left queued.
    const ageOf = (r: SyncRequestRow): number => now.getTime() - Date.parse(r.requested_at);
    const left = due.filter((r) => !gone.includes(r));
    noteUnits(read.length, { ages: read.map((x) => ageOf(x.r)), oldest: left.length ? Math.max(...left.map(ageOf)) : null });
    if (low || transient) { stopped = true; break; }
  }
  await removeSyncRequests(db, finished);
  return { done, taken, full: !stopped && taken >= limit };
}
