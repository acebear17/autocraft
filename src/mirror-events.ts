// The mirror's events for the item core (design 2.6): what a mirror write changed on an item, as the item events the
// reducer applies. The sync's writer (saveItems) reports each page item's stored row, comments and writer opinions before and
// after the write, and `emitSaved` stores the events of the difference in the same write transaction, so they commit with it
// (src/item/events.ts): inserts only. The core's own rows of the items and the heads AutoCraft pushed (coreView) are read
// before that write, so the write reads only the page's mirror rows and the item core's steps never conflict with it. The cost,
// taken on purpose: a step of the core that commits between that read and the write is not seen by `changes` (`known`, `reopened`
// and `own` below read the core's rows and pushes as they were).
// A hand-made mirror write reads what it changes (`mirrorBefore`) and compares it with what it stored (`emitMirrorChanges`).
// A PR's dependency links are found again when its text changes, it opens, a head or commit it shows may be pinned by an open PR,
// or it closes unmerged, and an issue's when its text changes or it opens (src/deps/links.ts); those send `links-changed`. An
// item whose state or close reason changed sends it to the items that hold their work behind it (tellDependants), here and in
// `emitLocal`. That link work runs once the write committed (relinkAfterMirror), after the write's events are applied: it reads
// every open item and writes items outside the write's own.
// The local writes after a GitHub write and the reconcile's gone items send theirs the same way (`emitLocal`). Nothing is
// sent while core_v2 is off. `mirrorBefore` and `emitLocal` then read only the switch; `coreView`, called for every sync
// write, still reads the core's rows and the pushes in one wave with it. Each event carries a key that names the change, so a
// change seen twice (a webhook and a poll) applies once.
import type { Db } from "./db/index.ts";
import { itemId, type ItemEvent, type ItemKey, type ItemRow } from "./item/contract.ts";
import { emit, emitOn } from "./item/events.ts";
import { freshConfig, loadMadePushes, SETTINGS } from "./data/control/index.ts";
import { loadItemRows } from "./data/item/index.ts";
import { addRelinkRequests } from "./data/deps/index.ts";
import { loadComments, loadGates, loadItems, type Gate, type SavedItems } from "./data/mirror/index.ts";
import { REVIEW_READ_FAILURES, REVIEWS_READ } from "./merge/writer-reviews.ts";
import { namesDependency, statesDependency } from "./deps/text.ts";
import type { LinkChanges } from "./deps/links.ts";

type ItemSeen = { kind: string; state: string; author: string | null; head: string | null; base: string | null; draft: boolean; mergeable: string | null; ci: string | null; closedAt: string | null; mergedBy: string | null; updatedAt: string | null; reviewDecision: string | null; body: string | null; stateReason: string | null };

type CommentSeen = { id: string; author: string | null; at: string | null };
/** A PR's stored writer opinions (review_gates): each writer's latest state by login, and whether failed reads hold its merge. */
type OpinionsSeen = { states: Map<string, string>; unread: boolean };
type Seen = { items: Map<string, ItemSeen>; comments: Map<string, CommentSeen[]>; opinions: Map<string, OpinionsSeen> };
/**
 * What the mirror held before a write: each item's row, for items written with their comments the comments, and each PR's writer
 * opinions.
 */
export type MirrorBefore = Seen & { withComments: ReadonlySet<string> };
/** The core's side of the items a mirror write changes: its rows, and the heads AutoCraft pushed to the PRs among them. */
export type CoreView = { rows: Map<string, ItemRow>; pushes: Map<string, { to: string }[]> };

function seenOf(r: Record<string, unknown>): ItemSeen {
  const s = (c: string) => (typeof r[c] === "string" ? (r[c] as string) : null);
  return {
    kind: String(r.kind), state: String(r.state), author: s("author"), head: s("head_oid"), base: s("base_ref"), draft: Number(r.is_draft ?? 0) === 1,
    mergeable: s("mergeable"), ci: s("ci_state"), closedAt: s("closed_at"), mergedBy: s("merged_by"), updatedAt: s("updated_at"), reviewDecision: s("review_decision"), body: s("body"), stateReason: s("state_reason"),
  };
}

function opinionsOf(g: Pick<Gate, "reviews" | "failures">): OpinionsSeen {
  let reviews: { login: string; state: string }[] = [];
  try { reviews = JSON.parse(g.reviews ?? "[]"); } catch { /* an unreadable row reads as none */ }
  return { states: new Map(reviews.map((r) => [r.login, r.state])), unread: Number(g.failures) >= REVIEW_READ_FAILURES };
}

async function read(db: Db, keys: ItemKey[], withComments: ReadonlySet<string>): Promise<Seen> {
  const rows = await loadItems(db, keys, "full");
  const items = new Map<string, ItemSeen>();
  for (const k of keys) {
    const r = rows.get(itemId(k)) as Record<string, unknown> | undefined;
    if (r) items.set(itemId(k), seenOf(r));
  }
  const full = keys.filter((k) => withComments.has(itemId(k)));
  const comments = new Map<string, CommentSeen[]>(full.map((k) => [itemId(k), []]));
  if (full.length) for (const [ref, list] of await loadComments(db, full)) comments.set(ref, list.map((c) => ({ id: c.id, author: c.author ?? null, at: c.created_at ?? null })));
  const opinions = new Map<string, OpinionsSeen>();
  if (full.length) for (const [ref, g] of await loadGates(db, full)) opinions.set(ref, opinionsOf(g));
  return { items, comments, opinions };
}

/** Reads what a write of `keys` changes, before the write; null while the core is off. `withComments`: items written with their comments. */
export async function mirrorBefore(db: Db, keys: ItemKey[], withComments: ItemKey[] = []): Promise<MirrorBefore | null> {
  if (!keys.length || !(await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) return null;
  const w = new Set(withComments.map(itemId));
  return { ...(await read(db, keys, w)), withComments: w };
}

/**
 * The core's side of a sync write of `items` (CoreView), read before the write; null while the core is off. `prs`: the PRs among
 * them.
 */
export async function coreView(db: Db, items: ItemKey[], prs: ItemKey[]): Promise<CoreView | null> {
  if (!items.length) return null;
  // One wave: the rows are read whether the core is on or not.
  const [config, rows, pushes] = await db.together(() => Promise.all([freshConfig(db, [SETTINGS.coreV2.name]), loadItemRows(db, items),
    prs.length ? loadMadePushes(db, prs) : Promise.resolve(new Map<string, { to: string }[]>())]));
  return config.coreV2 ? { rows, pushes } : null;
}

/** A hand-made mirror write, after it: the item events for what changed since `before`, handed to the reducer. */
export async function emitMirrorChanges(db: Db, keys: ItemKey[], before: MirrorBefore | null): Promise<void> {
  if (!before || !keys.length) return;
  const after = await read(db, keys, before.withComments);
  const prs = keys.filter((k) => after.items.get(itemId(k))?.kind === "pr");
  const [pushes, rows] = await Promise.all([prs.length ? loadMadePushes(db, prs) : Promise.resolve(new Map()), loadItemRows(db, keys)]);
  await hand(db, changes(keys, before, after, { rows, pushes }), (events) => emit(db, ...events));
}

/**
 * In a sync write, after saveItems: the item events of what it changed (`saved`), stored with the write, and the links it moves,
 * found again once it committed. `core`: coreView, read before the write.
 */
export async function emitSaved(db: Db, keys: ItemKey[], saved: SavedItems, core: CoreView): Promise<void> {
  const side = (pick: "before" | "after"): Seen => {
    const items = new Map<string, ItemSeen>([...saved[pick]].map(([ref, r]) => [ref, seenOf(r)]));
    const comments = new Map<string, CommentSeen[]>([...saved.comments].map(([ref, c]) => [ref, pick === "before" ? c.before.map((id) => ({ id, author: null, at: null })) : c.after.map((x) => ({ id: x.id, author: x.author, at: x.created_at }))]));
    const opinions = new Map<string, OpinionsSeen>();
    for (const [ref, g] of saved.gates) if (g[pick]) opinions.set(ref, opinionsOf(g[pick]!));
    return { items, comments, opinions };
  };
  await hand(db, changes(keys, { ...side("before"), withComments: new Set(saved.comments.keys()) }, side("after"), core), (events) => emitOn(db, events));
}

/**
 * Sends the events, and stores the links they moved as relink requests, which are found again once the write committed, after
 * the events were applied; a request a stopped process left is found by the relinks chore (drainRelinkRequests).
 */
async function hand(db: Db, c: { events: ItemEvent[]; links: LinkChanges; at: string }, send: (events: ItemEvent[]) => Promise<void>): Promise<void> {
  if (c.events.length) await send(c.events);
  const links = await import("./deps/links.ts");
  if (links.noLinkChanges(c.links)) return;
  const ids = await addRelinkRequests(db, links.relinkRows(c.links, c.at));
  // In a pipelined write the ids are filled at the commit, before this runs.
  db.afterCommit(() => links.relinkRequested(db, c.links, c.at, ids));
}

/** The item events, and the link changes, of what changed on `keys` from `before` to `after`. */
function changes(keys: ItemKey[], before: MirrorBefore, after: Seen, core: CoreView): { events: ItemEvent[]; links: LinkChanges; at: string } {
  const at = new Date().toISOString();
  const events: ItemEvent[] = [];
  // The dependency links to find again (src/deps/links.ts): items whose text changed or that opened, heads an open PR may pin,
  // PRs closed without a merge, and the items whose text names an item seen for the first time; and the items whose state or
  // close reason changed, whose dependants hear it.
  const links: LinkChanges = { relinked: [], heads: [], unmerged: [], firstSeen: [], moved: [] };
  for (const item of keys) {
    const id = itemId(item);
    const now = after.items.get(id);
    if (!now) continue;
    const was = before.items.get(id);
    const names = now.kind === "pr" ? namesDependency : statesDependency;
    if (now.state === "OPEN" && (!was || was.state !== "OPEN" || was.body !== now.body) && (names(now.body) || names(was?.body ?? null))) links.relinked.push(item);
    if (now.kind === "pr" && now.head && was?.head !== now.head) links.heads.push({ item, oid: now.head });
    if (now.kind === "pr" && now.state === "CLOSED" && was && was.state !== "CLOSED") links.unmerged.push(item);
    if (!was) links.firstSeen.push(item);
    if (was && (was.state !== now.state || was.stateReason !== now.stateReason)) links.moved.push({ item, why: `state:${now.state}:${now.stateReason ?? ""}:${now.closedAt ?? now.updatedAt ?? at}` });
    const add = (e: ItemEvent) => events.push(e);
    // An item seen for the first time opens only while it is open: a repo's history (first tracked, a backfill) makes no rows.
    if (!was && now.state === "OPEN") add({ item, at, kind: "opened", itemKind: now.kind === "pr" ? "pr" : "issue" });
    // An item that ends as it is first seen ends in the core only when the core holds it already.
    const known = !!was || core.rows.has(id);
    // An item the core holds as closed that GitHub shows open again.
    const reopened = now.state === "OPEN" && ((was && was.state !== "OPEN") || core.rows.get(id)?.state === "closed");
    if (reopened) add({ item, at, key: `reopened:${now.updatedAt ?? at}`, kind: "reopened" });
    if (now.kind === "pr" && now.head && was?.head !== now.head && was) {
      const own = (core.pushes.get(id) ?? []).some((p) => p.to === now.head);
      // The mirror does not say who pushed: someone other than AutoCraft is taken to be the author.
      add({ item, at, kind: "head-moved", head: now.head, own, pusher: own ? null : now.author });
    }
    if (was && now.kind === "pr" && now.head) {
      if (now.base && was.base !== now.base) add({ item, at, key: `base:${now.base}:${now.head}`, kind: "base-changed", base: now.base });
      if (was.draft !== now.draft) add({ item, at, key: `draft:${now.draft}:${now.head}`, kind: "draft-changed", draft: now.draft });
      if (was.mergeable !== now.mergeable) add({ item, at, key: `mergeable:${now.mergeable}:${now.head}`, kind: "mergeable-changed", mergeable: mergeableOf(now.mergeable) });
      if (was.ci !== now.ci) add({ item, at, key: `ci:${now.head}:${now.ci}`, kind: "checks-changed", head: now.head });
      // GitHub's review decision, which a review changes: an approval clears a merge refusal that only a review clears.
      // The mirror keeps the decision, not each review, so the reviewer is not named.
      if (was.reviewDecision !== now.reviewDecision && now.reviewDecision) {
        add({ item, at, key: `review:${now.reviewDecision}:${now.head}`, kind: "review-submitted", reviewer: "a reviewer", state: now.reviewDecision });
      }
    }
    const seen = new Set((before.comments.get(id) ?? []).map((c) => c.id));
    if (was && before.comments.has(id)) for (const c of after.comments.get(id) ?? []) if (!seen.has(c.id)) add({ item, at: c.at ?? at, kind: "comment", author: c.author ?? "", commentId: c.id });
    // A writer's opinion that changed (a review, a dismissal, lost write access), or failed review reads a read ended: a
    // changes-requested hold may begin or end (src/merge/changes-requested.ts).
    const op0 = before.opinions.get(id), op1 = after.opinions.get(id);
    // With no stored reading before (the first sync after the gate began, a new PR) the reading is the baseline: nothing changed.
    if (op1 && op0) {
      for (const login of new Set([...op0.states.keys(), ...op1.states.keys()])) {
        const state = op1.states.get(login) ?? "DISMISSED";
        if ((op0.states.get(login) ?? "DISMISSED") !== state) add({ item, at, key: `opinion:${login}:${state}:${at}`, kind: "review-submitted", reviewer: login, state });
      }
      if (op0.unread && !op1.unread) add({ item, at, key: `opinion-read:${at}`, kind: "review-submitted", reviewer: "GitHub", state: REVIEWS_READ });
    }
    if (known && now.state === "MERGED" && was?.state !== "MERGED") add({ item, at, kind: "merged", by: now.mergedBy, sha: null });
    if (known && now.state === "CLOSED" && was?.state !== "CLOSED") add({ item, at: now.closedAt ?? at, kind: "closed", by: null });
  }
  return { events, links, at };
}

/**
 * The events of local mirror writes (src/data/mirror/local.ts): items a GitHub write or the reconcile closed or merged, and
 * PRs whose base AutoCraft changed. Only items the core holds: a row the core never had gets none. Call inside the write.
 */
export async function emitLocal(db: Db, o: { ended?: { item: ItemKey; state: "CLOSED" | "MERGED"; by?: string | null }[]; based?: { item: ItemKey; base: string; head: string }[] }): Promise<void> {
  const ended = o.ended ?? [], based = o.based ?? [];
  if ((!ended.length && !based.length) || !(await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) return;
  const core = await loadItemRows(db, [...ended, ...based].map((x) => x.item));
  const at = new Date().toISOString();
  const events: ItemEvent[] = [];
  for (const e of ended) {
    if (!core.has(itemId(e.item))) continue;
    events.push(e.state === "MERGED" ? { item: e.item, at, kind: "merged", by: e.by ?? null, sha: null } : { item: e.item, at, kind: "closed", by: e.by ?? null });
  }
  for (const b of based) if (core.has(itemId(b.item))) events.push({ item: b.item, at, key: `base:${b.base}:${b.head}`, kind: "base-changed", base: b.base });
  if (events.length) await emit(db, ...events);
  // The items that hold their work behind an item a `state` patch found merged (a live read of the label sync) hear it now, not at
  // the mirror's next read. AutoCraft's own merges are written as `merged` patches, which do not come here: the items that wait on
  // them wake through the merged PR's own `item-moved` event. A close is told when the mirror reads it with GitHub's close reason
  // (an issue closed as completed lands; any other close asks).
  const landed = ended.filter((e) => e.state === "MERGED");
  if (landed.length) await (await import("./deps/links.ts")).tellDependants(db, landed.map((e) => ({ item: e.item, why: `state:MERGED:` })), at);
}

/** The states whose next() reads a PR's stored files: started work. */
const FILES_READ_BY: readonly string[] = ["working", "waiting", "asking"];

/**
 * After the activity read stored PR files (src/data/mirror/activity.ts, inside its write): `files-read` for each PR the core
 * works on, at the head it read, so a fact built on them is not left at "none read" until the sweep.
 */
export async function emitFilesRead(db: Db, reads: { item: ItemKey; head: string }[]): Promise<void> {
  if (!reads.length || !(await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) return;
  const core = await loadItemRows(db, reads.map((r) => r.item));
  const at = new Date().toISOString();
  const events = reads.filter((r) => FILES_READ_BY.includes(core.get(itemId(r.item))?.state ?? "")).map((r): ItemEvent => ({ item: r.item, at, kind: "files-read", head: r.head }));
  if (events.length) await emit(db, ...events);
}

const mergeableOf = (m: string | null): "mergeable" | "conflicting" | "unknown" => (m === "MERGEABLE" ? "mergeable" : m === "CONFLICTING" ? "conflicting" : "unknown");

/**
 * The CI of pull requests as the checks reader stored it (src/github/pr-checks.ts saveChecks, which sends only readings that changed
 * what it stored): one `checks-changed` per reading, keyed by the head, the checks, GitHub's mergeable state (a PR turning
 * CONFLICTING when another lands changes only that) and the time of the read, so a reading that repeats an earlier one after
 * another came between (red, a rerun pending, red again) is a new event.
 */
export async function emitChecks(db: Db, rows: { repo: string; number: number; head_oid: string; overall: string; checks: string; mergeable?: string | null; merge_state?: string | null; read_at: string }[]): Promise<void> {
  if (!rows.length || !(await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) return;
  const at = new Date().toISOString();
  await emit(db, ...rows.map((r): ItemEvent => ({ item: { repo: r.repo, number: r.number }, at, key: `checks:${r.head_oid}:${r.overall}:${hash(r.checks)}:${r.mergeable ?? ""}:${r.merge_state ?? ""}:${r.read_at}`, kind: "checks-changed", head: r.head_oid })));
}

function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16);
}
