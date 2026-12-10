// Item-to-item relations the mirror finds (design 2.6): a PR whose head pins a tracked repo to a commit or branch of one of
// that repo's PRs (its manifests, read from GitHub once per head by the sync, syncPrDeps), or whose text says it depends on a
// PR of another tracked repo. Links are found again when the mirror sees a PR's text change or a new head read, an upstream PR
// gain a commit an open PR pins, or a linked PR close; each change sends `links-changed` to the items on both ends, so the
// reducer only reads what is stored. A manifest link is made only to an open PR, and kept while the head still pins that
// commit or branch, whatever the other PR's state since: next() repins it once that PR merged, or asks once it closed.
import type { Db } from "../db/index.ts";
import { domainWrite } from "../db/domain-write.ts";
import { itemDomain } from "../db/domains.ts";
import { nextTurn } from "../loop-sections.ts";
import { failPrDepsMany, findCycle, itemsAfter, loadLinks, loadPrDeps, loadRepoDeps, loadWaitGraph, openItemsNaming, openPrsWithGoal, pinKey, prsOnOwnBranches, prsPinning, prsTouching, prsWithCommits, loadRelinkRequests, removeRelinkRequests, replaceLinksMany, savePrDepsMany, type ItemLink, type PinnedPr, type PrDeps, type RelinkRequest, type StoredLink } from "../data/deps/index.ts";
import { freshConfig, loadTrackedRepos, setting, SETTINGS, writeSetting } from "../data/control/index.ts";
import { loadItemRows } from "../data/item/index.ts";
import { loadFiles, loadItems, loadLatestMainHeads } from "../data/mirror/index.ts";
import { itemId, OFF_DEFAULT_RECHECK_MS, type ItemEvent, type ItemKey } from "../item/contract.ts";
import { emit } from "../item/events.ts";
import { depFiles, lockField } from "../build/mirror-sources.ts";
import { perAlias } from "../github/aliased.ts";
import type { Querier } from "../mirror.ts";
import { changedFrom, defaultKey, OFF_DEFAULT_MOVES, pinCheck, pinCommit, readOnDefault, tryDue, type DefaultAsk, type Reading } from "./on-default.ts";
import { DEPS_GIVE_UP_FAILS, depsReadDue, MANIFEST_NAMES, pinsInherited, readsDeps, slugsOf } from "./policy.ts";
import { readDeps, trackedPins, type DepPin, type OnDefault } from "./reader.ts";
import { bodyRefs, holdRefs, namesDependency, NEEDS, statesDependency } from "./text.ts";

export { bodyRefs, holdRefs, namesDependency, ownText } from "./text.ts";

const SHA = /^[0-9a-f]{40}$/;
const keyOf = (k: ItemKey): string => `${k.repo}#${k.number}`;

/** A manifest link: the PR `on` that the commit or branch `pin` names. */
export type PinLink = { on: ItemKey; pin: string };

/**
 * Whether each PR's head manifests are read (readsDeps): its repo's default branch depends on a tracked repo (`depRepos`), or,
 * with goal merge, it changes a manifest (`touching`, prsTouching of the PRs `changingOf` lists). In memory.
 */
function readsHeadsOf(items: readonly { item: ItemKey; goal: string | null }[], depRepos: ReadonlySet<string>, slugs: ReadonlyMap<string, string>, touching: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const x of items) {
    const changes = !depRepos.has(x.item.repo) && x.goal === "merge" && touching.has(keyOf(x.item));
    if (readsDeps(x.item.repo, depRepos.has(x.item.repo), slugs, changes)) out.add(keyOf(x.item));
  }
  return out;
}

/** The PRs of `items` whose manifest changes decide whether their heads are read (readsHeadsOf): goal merge, repo without tracked dependencies. */
const changingOf = (items: readonly { item: ItemKey; goal: string | null }[], depRepos: ReadonlySet<string>): ItemKey[] =>
  items.filter((x) => !depRepos.has(x.item.repo) && x.goal === "merge").map((x) => x.item);

/** pinnedPrs from the PRs the pins name, read for all of them at once (prsWithCommits, prsOnOwnBranches). In memory. */
function pinnedFrom(self: string, byUpstream: ReadonlyMap<string, DepPin[]>, kept: readonly PinLink[], mainHead: (repo: string) => string | null,
  slugs: ReadonlyMap<string, string>, byCommit: ReadonlyMap<string, PinnedPr[]>, byBranch: ReadonlyMap<string, { number: number; state: string; headOid: string | null }[]>): PinLink[] {
  const out = new Map<string, PinLink>();
  for (const [upstream, pins] of byUpstream) {
    if (upstream === self) continue;
    for (const p of pins) {
      let found: { number: number; state: string }[] = [];
      let pin = "";
      if (p.how === "rev") {
        pin = (p.commit ?? p.ref ?? "").toLowerCase();
        if (!SHA.test(pin) || pin === mainHead(upstream)?.toLowerCase()) continue;
        found = byCommit.get(pinKey(upstream, pin)) ?? [];
      } else if (p.how === "branch" && p.ref && p.commit && slugs.has(upstream)) {
        pin = p.ref;
        const locked = p.commit.toLowerCase();
        found = (byBranch.get(pinKey(upstream, p.ref)) ?? []).filter((x) => x.headOid?.toLowerCase() === locked);
      }
      const was = found.find((x) => kept.some((k) => k.on.repo === upstream && k.on.number === x.number && k.pin === pin));
      // A linked PR closed without a merge gives way to another that holds the same pin, open first, then merged.
      const instead = was?.state === "CLOSED" ? found.find((x) => x.state === "OPEN") ?? found.find((x) => x.state === "MERGED") : undefined;
      const pick = instead ?? was ?? found.find((x) => x.state === "OPEN");
      if (pick) out.set(`${upstream}#${pick.number}`, { on: { repo: upstream, number: pick.number }, pin });
    }
  }
  return [...out.values()];
}

/** The commits and branches `byUpstream` pins, as prsWithCommits and prsOnOwnBranches take them. */
function pinAsks(self: string, byUpstream: ReadonlyMap<string, DepPin[]>, slugs: ReadonlyMap<string, string>): { commits: { repo: string; sha: string }[]; branches: { repo: string; branch: string; slug: string }[] } {
  const commits: { repo: string; sha: string }[] = [], branches: { repo: string; branch: string; slug: string }[] = [];
  for (const [upstream, pins] of byUpstream) {
    if (upstream === self) continue;
    for (const p of pins) {
      if (p.how === "rev") {
        const sha = (p.commit ?? p.ref ?? "").toLowerCase();
        if (SHA.test(sha)) commits.push({ repo: upstream, sha });
      } else if (p.how === "branch" && p.ref && p.commit && slugs.has(upstream)) branches.push({ repo: upstream, branch: p.ref, slug: slugs.get(upstream)! });
    }
  }
  return { commits, branches };
}

/** A PR head read to find links from in place of the stored one: the deps chore's reads, stored in the same write. */
type HeadReads = ReadonlyMap<string, { head: string; pins: DepPin[] }>;
type StoredSource = StoredLink["source"];
/** The links an item gets: its links of `sources` become `links`. */
type LinkPlan = { item: ItemKey; sources: StoredSource[]; links: StoredLink[] };

/**
 * The links of `items` found again from what is stored (computeLinks), with the links each has now (`had`): two read waves
 * for any number of items, then each item in memory. An item that is not open, or a PR without a head, gets no plan.
 * `reads`: head reads to use in place of the stored ones.
 */
async function planLinks(db: Db, items: readonly ItemKey[], reads: HeadReads = new Map()): Promise<{ plans: LinkPlan[]; had: Map<string, ItemLink[]> }> {
  const keys = [...new Map(items.map((k) => [keyOf(k), k])).values()];
  if (!keys.length) return { plans: [], had: new Map() };
  const repos = [...new Set(keys.map((k) => k.repo))];
  const [texts, stored, rows, links, trackedRows, repoDeps] = await db.together(() => Promise.all([
    loadItems(db, keys, "text"), loadPrDeps(db, keys), loadItemRows(db, keys), loadLinks(db, keys), loadTrackedRepos(db), loadRepoDeps(db, { repos }),
  ]));
  const tracked = [...trackedRows.keys()];
  const depRepos = new Set(repoDeps.map((d) => d.repo));
  const slugs = await slugsOf([...repos, ...tracked]);
  type Open = { item: ItemKey; body: string; pr: boolean; head: string; goal: string | null; current: DepPin[]; atHead: boolean; tracked: string[]; byUpstream: Map<string, DepPin[]> };
  const open: Open[] = [];
  for (const item of keys) {
    const it = texts.get(keyOf(item));
    if (!it || it.state !== "OPEN") continue;
    const body = it.body ?? "";
    if (it.kind !== "pr") {
      open.push({ item, body, pr: false, head: "", goal: null, current: [], atHead: false, tracked, byUpstream: new Map() });
      continue;
    }
    if (!it.head_oid) continue;
    const read = reads.get(keyOf(item)) ?? stored.get(keyOf(item));
    const atHead = read?.head === it.head_oid;
    const current = atHead ? read!.pins : [];
    // Most PRs pin nothing and name nothing: the tracked repos count only for one that does.
    const named = current.length || NEEDS.test(body) ? tracked : [];
    open.push({ item, body, pr: true, head: it.head_oid, goal: rows.get(keyOf(item))?.goal ?? null, current, atHead, tracked: named, byUpstream: trackedPins(current, named, (n) => slugs.get(n) ?? null) });
  }
  const prs = open.filter((x) => x.pr);
  const asks = prs.map((x) => pinAsks(x.item.repo, x.byUpstream, slugs));
  const upstreams = [...new Set(prs.flatMap((x) => [...x.byUpstream.keys()]))];
  // The items each text names or states a dependency on: links are made only to items the mirror has.
  const refsOf = (x: Open) => ({
    named: x.pr ? bodyRefs(x.body, x.item.repo, x.tracked) : [],
    held: statesDependency(x.body) ? holdRefs(x.body, x.item, x.tracked) : [],
  });
  const refs = open.map(refsOf);
  const allRefs = [...new Map(refs.flatMap((r) => [...r.named, ...r.held]).map((k) => [keyOf(k), k])).values()];
  const [touching, mains, byCommit, byBranch, known] = await db.together(() => Promise.all([
    prsTouching(db, changingOf(prs, depRepos), MANIFEST_NAMES),
    upstreams.length ? loadLatestMainHeads(db, upstreams) : Promise.resolve(new Map<string, { head_sha: string }>()),
    prsWithCommits(db, asks.flatMap((a) => a.commits)),
    prsOnOwnBranches(db, asks.flatMap((a) => a.branches)),
    allRefs.length ? loadItems(db, allRefs, "ref") : Promise.resolve(new Map<string, { kind: string }>()),
  ]));
  const readsHeads = readsHeadsOf(prs, depRepos, slugs, touching);
  const plans: LinkPlan[] = open.map((x, i) => {
    const { named, held } = refs[i]!;
    const holds = held.filter((k) => known.has(keyOf(k)));
    if (!x.pr) return { item: x.item, sources: ["body"], links: holds.map((on) => ({ on, source: "body", head: null, pin: null, hold: true })) };
    const kept = (links.from.get(keyOf(x.item)) ?? []).flatMap((l) => (l.source === "manifest" && l.pin ? [{ on: l.on, pin: l.pin }] : []));
    const pinned = pinnedFrom(x.item.repo, x.byUpstream, kept, (r) => mains.get(r)?.head_sha ?? null, slugs, byCommit, byBranch);
    const holdKeys = new Set(holds.map(keyOf));
    // Only PRs: an issue or an unknown item it names is not something a merge can wait on.
    const textLinks = new Map<string, ItemKey>([...named.filter((k) => known.get(keyOf(k))?.kind === "pr"), ...holds].map((k) => [keyOf(k), k]));
    const all: StoredLink[] = [
      ...pinned.map((p) => ({ on: p.on, source: "manifest" as const, head: x.head, pin: p.pin })),
      ...[...textLinks.values()].map((on) => ({ on, source: "body" as const, head: null, pin: null, ...(holdKeys.has(keyOf(on)) ? { hold: true } : {}) })),
    ];
    // A manifest link of an older head stays until this head is read: the pins it found may still hold.
    const sources: StoredSource[] = x.atHead || !readsHeads.has(keyOf(x.item)) ? ["manifest", "body"] : ["body"];
    return { item: x.item, sources, links: all.filter((l) => sources.includes(l.source)) };
  });
  return { plans, had: links.from };
}

/**
 * Finds an open item's links again from what is stored: a PR's head pins (the stored read of the current head) and its text's
 * references, and the dependencies an issue's or a PR's text states on lines of their own (hold links, holdRefs), on any
 * item the mirror has. A reference both readers find is one link that holds. A manifest link of an older head stays until this
 * head is read: the pins it found may still hold. A person's `ignore` is not applied here; readers leave out what the item row
 * ignores (linkIgnored). Returns the items whose links to it were added or removed. No GitHub read. computeLinksAll for one item.
 */
export async function computeLinks(db: Db, item: ItemKey, at: string): Promise<ItemKey[]> {
  return (await computeLinksAll(db, [item], at)).get(keyOf(item)) ?? [];
}

/**
 * computeLinks for several items at once: their reads in two waves, their writes in one (only the items whose links changed).
 * Returns, by `<repo>#<n>`, the items whose links to each item changed; an item whose links stayed is not listed.
 */
export async function computeLinksAll(db: Db, items: readonly ItemKey[], at: string, reads?: HeadReads): Promise<Map<string, ItemKey[]>> {
  const { plans, had } = await planLinks(db, items, reads);
  return await replaceLinksMany(db, plans, had, at);
}

/**
 * Sends `links-changed` from `from` to itself and to `others` (the items whose links to it changed), and, when its links
 * changed, to every item of a cycle of waits through it, so the one the cycle asks on hears it. `why` makes the event's key.
 */
export async function tellLinks(db: Db, from: ItemKey, others: readonly ItemKey[], at: string, why: string): Promise<void> {
  await tellLinksAll(db, [{ from, others, why }], at);
}

/** tellLinks for several items: the wait graph is read once, when any of them changed links. */
export async function tellLinksAll(db: Db, tells: readonly { from: ItemKey; others: readonly ItemKey[]; why: string }[], at: string): Promise<void> {
  if (!tells.length) return;
  const graph = tells.some((t) => t.others.length) ? await loadWaitGraph(db) : [];
  const events: ItemEvent[] = [];
  for (const { from, others, why } of tells) {
    const to = new Map<string, ItemKey>([[keyOf(from), from], ...others.map((k) => [keyOf(k), k] as const)]);
    if (others.length) for (const k of findCycle(graph, from) ?? []) to.set(keyOf(k), k);
    events.push(...[...to.values()].map((item): ItemEvent => ({ item, at, key: `links:${itemId(from)}:${why}`, kind: "links-changed", from })));
  }
  if (events.length) await emit(db, ...events);
}

/**
 * Finds the links of `wants` again and tells the items they changed for (computeLinksAll, tellLinksAll), in the caller's write;
 * an item listed twice counts once, with its first `why`. `always`: told even when its links stayed. `reads`: as planLinks'.
 */
async function relinkIn(db: Db, wants: readonly { item: ItemKey; why: string; always?: boolean }[], at: string, reads?: HeadReads): Promise<void> {
  const first = new Map<string, { item: ItemKey; why: string; always?: boolean }>();
  for (const w of wants) if (!first.has(keyOf(w.item))) first.set(keyOf(w.item), w);
  const changed = await computeLinksAll(db, [...first.values()].map((w) => w.item), at, reads);
  await tellLinksAll(db, [...first.values()].flatMap((w) => {
    const others = changed.get(keyOf(w.item)) ?? [];
    return others.length || w.always ? [{ from: w.item, others, why: w.why }] : [];
  }), at);
}

/** Items one relink write holds the domains of at most: a larger round (findTextLinksOnce on a fresh install) takes several writes. */
const RELINK_PER_WRITE = 200;

/**
 * relinkIn in writes of their own under the items' domains, RELINK_PER_WRITE items each, so it never reaches another item's
 * rows (tellLinks only sends events); `inside` runs last in the last one, and `also` names the other items whose rows it
 * writes. With `background` the item core applies the writes' events after the call returns. Nothing is written when there
 * is nothing to find again.
 */
async function relinkWrite(db: Db, wants: readonly { item: ItemKey; why: string; always?: boolean }[], at: string, o: { reads?: HeadReads; inside?: () => Promise<void>; also?: readonly ItemKey[]; background?: boolean } = {}): Promise<void> {
  if (!wants.length && !o.inside) return;
  // An item listed twice counts once, with its first `why`, also across writes.
  const byItem = new Map<string, (typeof wants)[number]>();
  for (const w of wants) if (!byItem.has(keyOf(w.item))) byItem.set(keyOf(w.item), w);
  const first = [...byItem.values()];
  const opts = { pipeline: true, ...(o.background ? { afterCommit: "background" as const } : {}) };
  for (let i = 0; i < Math.max(first.length, 1); i += RELINK_PER_WRITE) {
    const part = first.slice(i, i + RELINK_PER_WRITE);
    const last = i + RELINK_PER_WRITE >= first.length;
    const domains = [...new Set([...part.map((w) => w.item), ...(last ? o.also ?? [] : [])].map(itemDomain))];
    const run = async () => {
      await relinkIn(db, part, at, o.reads);
      if (last) await o.inside?.();
    };
    if (domains.length) await domainWrite(db, domains, "another item's dependency links", run, opts);
    else await db.write(run, opts);
  }
}

/** Finds the links of `items` again and tells the items they changed for (computeLinks, tellLinks), in one write. */
export async function relink(db: Db, items: readonly ItemKey[], at: string, why: string): Promise<void> {
  await relinkWrite(db, items.map((item) => ({ item, why })), at);
}

/**
 * The mirror saw these commits in PRs of these repos (a new head, an activity read of a PR's commits): the open PRs whose head
 * pins one of them find their links again, since a commit that named no open PR may name one now.
 */
export async function relinkPinners(db: Db, commits: readonly { repo: string; oid: string }[], at: string): Promise<void> {
  if (!commits.length) return;
  const pinners = await prsPinning(db, [...new Set(commits.map((c) => c.repo))], [...new Set(commits.map((c) => c.oid))]);
  await relink(db, pinners, at, `commits:${at}`);
}

/**
 * The mirror sees these items for the first time: the open PRs whose text names one of them (as `name#n`, `owner/name#n` or its
 * link), and the open items whose text states a dependency on one (holdRefs, `#n` included), find their links again, since a
 * text link is made only to an item the mirror has.
 */
async function namersOf(db: Db, seen: readonly ItemKey[]): Promise<ItemKey[]> {
  if (!seen.length) return [];
  const repos = new Map<string, string[]>();
  for (const k of seen) repos.set(String(k.number), [...(repos.get(String(k.number)) ?? []), k.repo.toLowerCase()]);
  const seenKeys = new Set(seen.map(keyOf));
  // The open items' text runs to tens of megabytes: the read leaves out the texts without a seen number, and each text left is
  // scanned once, in chunks that let the event loop turn.
  const open = await openItemsNaming(db, seen.length <= NAMERS_NUMBERS_MAX ? seen.map((k) => k.number) : undefined), namers: ItemKey[] = [];
  let tracked: string[] | null = null;
  for (let i = 0; i < open.length; i++) {
    if (i > 0 && i % NAMERS_PER_TURN === 0) await nextTurn();
    const x = open[i]!;
    if (x.kind === "pr" && namesDependency(x.body) && namesSeen(x.body.toLowerCase(), repos)) { namers.push(x.item); continue; }
    if (!statesDependency(x.body)) continue;
    tracked ??= [...(await loadTrackedRepos(db)).keys()];
    if (holdRefs(x.body, x.item, tracked).some((k) => seenKeys.has(keyOf(k)))) namers.push(x.item);
  }
  return namers;
}

/** What a mirror write changed that moves dependency links (src/mirror-events.ts). */
export type LinkChanges = {
  /** Open items whose text changed or that opened, with text that states or names a dependency. */
  relinked: ItemKey[];
  /** Items seen for the first time: the items whose text names them find their links again (namersOf). */
  firstSeen: ItemKey[];
  /** PRs' new heads: the open PRs that pin one find their links again. */
  heads: { item: ItemKey; oid: string }[];
  /** PRs closed without a merge: the items with a manifest link to one find theirs again. */
  unmerged: ItemKey[];
  /** Items whose state or close reason changed, with the change for the event key: their dependants hear it (tellDependants). */
  moved: { item: ItemKey; why: string }[];
};

export const noLinkChanges = (c: LinkChanges): boolean => !c.relinked.length && !c.firstSeen.length && !c.heads.length && !c.unmerged.length && !c.moved.length;

/**
 * After a mirror write committed: the links it moved found again and the dependants of items whose state changed told, in one
 * write under the relinked items' domains, so it never reaches another item's rows (tellLinks only sends events); `inside` runs
 * last in it. The reads that find the items to relink run outside any write, all in one wave. Not in the mirror's own write:
 * these reads span every open item, and the writes reach items outside its page.
 */
export async function relinkAfterMirror(db: Db, c: LinkChanges, at: string, inside?: () => Promise<void>): Promise<void> {
  const [named, pinners, unmerged, told] = await db.together(() => Promise.all([
    namersOf(db, c.firstSeen),
    c.heads.length ? prsPinning(db, [...new Set(c.heads.map((h) => h.item.repo))], [...new Set(c.heads.map((h) => h.oid))]) : Promise.resolve([]),
    c.unmerged.length ? loadLinks(db, c.unmerged) : Promise.resolve(null),
    dependantEvents(db, c.moved, at),
  ]));
  const wants = [
    ...c.relinked.map((item) => ({ item, why: `mirror:${at}` })),
    ...named.map((item) => ({ item, why: `named:${at}` })),
    ...pinners.map((item) => ({ item, why: `commits:${at}` })),
    ...[...(unmerged?.to.values() ?? [])].flat().filter((l) => l.source === "manifest").map((l) => ({ item: l.item, why: `closed:${at}` })),
  ];
  if (!wants.length && !told.length && !inside) return;
  await relinkWrite(db, wants, at, {
    inside: async () => {
      if (told.length) await emit(db, ...told);
      await inside?.();
    },
  });
}

/** The relink_requests rows of `c`, made at `at`: one per item, naming the parts of `c` it is in. */
export function relinkRows(c: LinkChanges, at: string): Omit<RelinkRequest, "id">[] {
  const rows = new Map<string, Omit<RelinkRequest, "id"> & { parts: Set<string> }>();
  const add = (item: ItemKey, part: string, set: { head?: string; why?: string } = {}) => {
    const k = keyOf(item);
    if (!rows.has(k)) rows.set(k, { repo: item.repo, number: item.number, kinds: "", head: null, why: null, at, parts: new Set() });
    const r = rows.get(k)!;
    r.parts.add(part);
    if (set.head) r.head = set.head;
    if (set.why) r.why = set.why;
  };
  for (const k of c.relinked) add(k, "relinked");
  for (const k of c.firstSeen) add(k, "first-seen");
  for (const h of c.heads) add(h.item, "head", { head: h.oid });
  for (const k of c.unmerged) add(k, "unmerged");
  for (const m of c.moved) add(m.item, "moved", { why: m.why });
  return [...rows.values()].map(({ parts, ...r }) => ({ ...r, kinds: [...parts].join(",") }));
}

/** The LinkChanges of stored requests (relinkRows' inverse). */
function changesOf(rows: readonly RelinkRequest[]): LinkChanges {
  const c: LinkChanges = { relinked: [], firstSeen: [], heads: [], unmerged: [], moved: [] };
  for (const r of rows) {
    const item = { repo: r.repo, number: r.number };
    const kinds = new Set(r.kinds.split(","));
    if (kinds.has("relinked")) c.relinked.push(item);
    if (kinds.has("first-seen")) c.firstSeen.push(item);
    if (kinds.has("head") && r.head) c.heads.push({ item, oid: r.head });
    if (kinds.has("unmerged")) c.unmerged.push(item);
    if (kinds.has("moved") && r.why) c.moved.push({ item, why: r.why });
  }
  return c;
}

/** After a mirror write committed: its links found again (relinkAfterMirror), and its requests (stored with it) deleted in the same write. */
export async function relinkRequested(db: Db, c: LinkChanges, at: string, ids: readonly number[]): Promise<void> {
  await relinkAfterMirror(db, c, at, () => removeRelinkRequests(db, ids));
}

/** Age past which a relink request counts as left by a process that stopped between a mirror write's commit and its relink. */
export const RELINK_LEFT_MS = 2 * 60_000;
/** Age past which a relink request whose relink still fails is dropped, so one that always fails does not keep filling the drain's window. */
export const RELINK_GIVE_UP_MS = 24 * 3_600_000;

/**
 * The relink requests older than RELINK_LEFT_MS (a process stopped between a mirror write's commit and its relink): their links
 * found again, write by write, and the requests deleted. A write whose relink fails keeps its requests for the next pass, until
 * they are older than RELINK_GIVE_UP_MS: then they are deleted, as the next recompute of the item's links covers them. Returns
 * the requests done. The relinks chore runs it each sync pass.
 */
export async function drainRelinkRequests(db: Db, now: number = Date.now(), limit = 500): Promise<number> {
  const rows = await loadRelinkRequests(db, new Date(now - RELINK_LEFT_MS).toISOString(), limit);
  const byWrite = new Map<string, RelinkRequest[]>();
  for (const r of rows) (byWrite.get(r.at) ?? byWrite.set(r.at, []).get(r.at)!).push(r);
  let done = 0;
  for (const [at, part] of byWrite) {
    try {
      await relinkRequested(db, changesOf(part), at, part.map((r) => r.id));
      done += part.length;
    } catch (e) {
      const giveUp = now - Date.parse(at) > RELINK_GIVE_UP_MS;
      console.warn(`relinks: the links of the mirror write at ${at} not found again${giveUp ? ", given up" : ""}: ${(e as Error)?.message ?? e}`);
      if (giveUp) await removeRelinkRequests(db, part.map((r) => r.id));
    }
  }
  return done;
}

/** Open PR texts read between two turns of the event loop. */
const NAMERS_PER_TURN = 500;
/** Up to this many seen PRs, the read asks only for the texts that have one of their numbers. */
const NAMERS_NUMBERS_MAX = 100;

/**
 * Whether `body` (lower case) names one of the seen PRs as `repo#n` or `/repo/pull/n` with no digit after `n`; `repos` lists
 * each number's repos (lower case). One pass over each `#` and `/pull/` of the text, whatever the number of seen PRs.
 */
function namesSeen(body: string, repos: ReadonlyMap<string, readonly string[]>): boolean {
  for (const [mark, lead] of [["#", ""], ["/pull/", "/"]] as const) {
    for (let p = body.indexOf(mark); p >= 0; p = body.indexOf(mark, p + 1)) {
      const from = p + mark.length;
      let end = from;
      while (end < body.length && body.charCodeAt(end) >= 48 && body.charCodeAt(end) <= 57) end++;
      if (end === from) continue;
      for (const r of repos.get(body.slice(from, end)) ?? []) {
        const start = p - r.length - lead.length;
        if (start >= 0 && body.startsWith(lead + r, start)) return true;
      }
    }
  }
  return false;
}

/**
 * The open PR heads with a goal whose manifests are read now (readsDeps): not read yet, and no failed read's backoff runs.
 * DEPS_PER_PASS at most, by repo and number.
 */
export async function headsDue(db: Db, nowMs: number): Promise<{ item: ItemKey; head: string }[]> {
  return (await dueHeads(db, nowMs)).due;
}

/** headsDue, with the stored reads of the open PRs with a goal (their failures on record). 4 statements in two waves. */
async function dueHeads(db: Db, nowMs: number): Promise<{ due: { item: ItemKey; head: string }[]; stored: Map<string, PrDeps> }> {
  const [open, repoDeps] = await db.together(() => Promise.all([openPrsWithGoal(db), loadRepoDeps(db)]));
  const depRepos = new Set(repoDeps.map((d) => d.repo));
  const slugs = await slugsOf(open.map((x) => x.item.repo));
  const [touching, stored] = await db.together(() => Promise.all([prsTouching(db, changingOf(open, depRepos), MANIFEST_NAMES), loadPrDeps(db, open.map((x) => x.item))]));
  const reads = readsHeadsOf(open, depRepos, slugs, touching);
  const due = open.filter((x) => reads.has(keyOf(x.item)) && depsReadDue(stored.get(keyOf(x.item)), x.head, nowMs)).slice(0, DEPS_PER_PASS).map((x) => ({ item: x.item, head: x.head }));
  return { due, stored };
}

/** Set once the open PRs' text links were found by the mirror (findTextLinksOnce). */
const TEXT_LINKS_FOUND = "text_links_found";
/** Set once the open items' hold links (`Depends on #N` lines, holdRefs) were found by the mirror (findTextLinksOnce). */
const HOLD_LINKS_FOUND = "hold_links_found";

/**
 * Once per database: the links of every open PR whose text says it depends on something, and of every open issue whose text
 * states a dependency on a line of its own, found from what is stored. Until the mirror found them, only PRs with a goal had
 * text links and no item had hold links; from here on an item's text links follow its text as the mirror sees it.
 */
async function findTextLinksOnce(db: Db, at: string): Promise<void> {
  const [prs, holds] = await Promise.all([setting(db, TEXT_LINKS_FOUND), setting(db, HOLD_LINKS_FOUND)]);
  if (prs && holds) return;
  const open = await openItemsNaming(db);
  const due = open.filter((x) => (x.kind === "pr" ? NEEDS.test(x.body) && (!prs || statesDependency(x.body)) : statesDependency(x.body)));
  await relink(db, due.map((x) => x.item), at, `text:${at}`);
  if (!prs) await writeSetting(db, TEXT_LINKS_FOUND, at);
  await writeSetting(db, HOLD_LINKS_FOUND, at);
}

/**
 * These items' state changed (opened, closed, merged, or an issue's close reason): the open items that hold their work behind
 * one of them (a hold link, holdRefs, or a person's `after`, ItemRow.after) hear it with `links-changed`, so a wait on several
 * dependencies is checked again at each one's end, not only the first one waited on. `why` names the change in the event key,
 * so a change seen twice is applied once.
 */
export async function tellDependants(db: Db, changed: readonly { item: ItemKey; why: string }[], at: string): Promise<void> {
  const events = await dependantEvents(db, changed, at);
  if (events.length) await emit(db, ...events);
}

/** The events tellDependants sends: 3 statements at most, in two waves. */
async function dependantEvents(db: Db, changed: readonly { item: ItemKey; why: string }[], at: string): Promise<ItemEvent[]> {
  if (!changed.length) return [];
  const keys = changed.map((c) => c.item);
  const [{ to }, after] = await db.together(() => Promise.all([loadLinks(db, keys), itemsAfter(db, keys)]));
  const afterRows = after.length ? await loadItemRows(db, after) : new Map();
  const events: ItemEvent[] = [];
  for (const c of changed) {
    const dependants = new Map<string, ItemKey>();
    for (const l of to.get(keyOf(c.item)) ?? []) if (l.hold) dependants.set(keyOf(l.item), l.item);
    for (const k of after) if ((afterRows.get(keyOf(k))?.after ?? []).some((x: ItemKey) => keyOf(x) === keyOf(c.item))) dependants.set(keyOf(k), k);
    for (const item of dependants.values()) events.push({ item, at, key: `links:${itemId(c.item)}:${c.why}`, kind: "links-changed", from: c.item });
  }
  return events;
}

/** Heads read per sync pass; a backlog drains over several passes. */
export const DEPS_PER_PASS = 50;
/** Heads per query: each answer holds a Cargo.lock, which can be several hundred KB. */
const HEADS_PER_QUERY = 10;

const limited = (e: unknown): boolean => /rate limit/i.test(String((e as Error)?.message ?? e));

/** The tracked repos, their `owner/name` and default branch heads in the mirror, to check pinned commits against. */
type Upstreams = { slugs: Map<string, string>; names: Map<string, string>; mains: Map<string, string> };

async function upstreamsOf(db: Db): Promise<Upstreams> {
  const [trackedRows, allMains] = await db.together(() => Promise.all([loadTrackedRepos(db), loadLatestMainHeads(db)]));
  const tracked = [...trackedRows.keys()];
  const slugs = await slugsOf(tracked);
  const mains = new Map<string, string>();
  for (const name of tracked) { const m = allMains.get(name); if (m) mains.set(name, m.head_sha.toLowerCase()); }
  return { slugs, names: new Map([...slugs].map(([n, s]) => [s.toLowerCase(), n])), mains };
}

/** The commits of `pins` on tracked repos other than `self` to check, with the upstream's default branch head in the mirror. */
function asksOf(pins: readonly DepPin[], self: string, u: Upstreams): DefaultAsk[] {
  return pins.flatMap((p) => {
    const name = u.names.get(p.repo);
    const commit = pinCommit(p);
    return name && name !== self && commit ? [{ slug: p.repo, commit, main: u.mains.get(name) ?? null }] : [];
  });
}

/** A pin's reading as stored (OnDefault): what holds it, or, while it is off, when it was checked and what else may end that. */
function readingOf(upstream: string, r: Reading, seen: string | undefined, at: string, moves = 0): OnDefault {
  const off = r.on ? {} : { checkedAt: at, ...(r.branches?.length ? { branches: r.branches } : {}), ...(r.merged ? { merged: r.merged } : {}) };
  return { upstream, main: r.main, ...(seen ? { seen } : {}), on: r.on, ...(moves ? { moves } : {}), ...(r.branch ? { branch: r.branch } : {}), ...off };
}

/**
 * A pin's first reading: GitHub's answer `r`, or without one a failed try (`on` null) that remembers `main`, GitHub's default
 * branch head when it named one.
 */
function firstReading(upstream: string, r: Reading | undefined, seen: string | undefined, main: string | undefined, at: string): OnDefault {
  return r ? readingOf(upstream, r, seen, at) : { upstream, main: main ?? "", ...(seen ? { seen } : {}), on: null, fails: 1, at };
}

/**
 * `pins` with each checked commit's reading (OnDefault). `main` is the default branch head GitHub compared the commit with, and
 * `seen` the mirror's head when it has one, since the check is made again when the mirror's head moves past both. A commit GitHub gave no answer for is stored as one failed try (`on` null), which
 * recheckOffDefault makes again on the infra retry series, counting the moves of the default branch from the `seen` and the
 * `main` (GitHub's head in `heard`) stored here; the other pins keep their readings. A pin of a head read before readings
 * existed gets its first one from recheckOffDefault.
 */
function withOnDefault(pins: readonly DepPin[], self: string, u: Upstreams, got: ReadonlyMap<string, Reading>, heard: ReadonlyMap<string, string>, at: string): DepPin[] {
  return pins.map((p) => {
    const name = u.names.get(p.repo);
    const commit = pinCommit(p);
    if (!name || name === self || !commit) return p;
    const key = defaultKey(p.repo, commit);
    return { ...p, onDefault: firstReading(name, got.get(key), u.mains.get(name), heard.get(key), at) };
  });
}

/**
 * Reads the dependency manifests of the open PRs with a goal whose head is not read yet (readsDeps), and of those whose last
 * read failed once the infra retry series says so, and whether each commit they pin a tracked repo to is on its default branch;
 * stores each read or failure, finds the PR's links again and sends `links-changed`: a read lets the PR's merge go on with its
 * pins known, and a failure that ends the series lets it go on without them. Only manifests GitHub did not return fail a read: a
 * commit it could not compare is stored without an answer. Then checks again the pins not known to be on their default branch
 * (recheckOffDefault). Returns how many heads it read. Nothing while the core is off.
 */
export async function syncPrDeps(db: Db, client: Querier, now: Date = new Date()): Promise<number> {
  if (!(await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) return 0;
  const at = now.toISOString();
  await findTextLinksOnce(db, at);
  const { due, stored } = await dueHeads(db, now.getTime());
  const slugs = await slugsOf(due.map((x) => x.item.repo));
  const upstreams = due.length ? await upstreamsOf(db) : null;
  const field = (x: { item: ItemKey; head: string }) => { const [o, n] = slugs.get(x.item.repo)!.split("/") as [string, string]; return lockField(o, n, x.head); };
  let read = 0;
  const results: { item: ItemKey; head: string; read: ReturnType<typeof readDeps> | null; pins: DepPin[] }[] = [];
  for (let i = 0; i < due.length; i += HEADS_PER_QUERY) {
    const chunk = due.slice(i, i + HEADS_PER_QUERY);
    let files: (Map<string, string> | null)[] = [];
    try {
      files = (await perAlias(client, chunk.map(field))).map(depFiles);
    } catch (e) {
      // The rate limit applies to every read: the next pass starts again. Any other failure is tried head by head, so one
      // head GitHub cannot answer does not count against the others.
      if (limited(e)) break;
      let stop = false;
      for (const x of chunk) {
        try { files.push(depFiles((await perAlias(client, [field(x)]))[0]!)); } catch (one) {
          if (limited(one)) { stop = true; break; }
          files.push(null);
        }
      }
      if (stop) break;
    }
    const reads = chunk.map((_, j) => { const f = files[j]; return f ? readDeps(f) : null; });
    let onDefault: Map<string, Reading>;
    const heard = new Map<string, string>();
    try {
      onDefault = await readOnDefault(client, reads.flatMap((r, j) => (r ? asksOf(r.pins, chunk[j]!.item.repo, upstreams!) : [])), now.getTime(), heard);
    } catch (e) {
      if (limited(e)) break;
      onDefault = new Map();
    }
    for (const [j, x] of chunk.entries()) {
      read++;
      const r = reads[j];
      const pins = r ? withOnDefault(r.pins, x.item.repo, upstreams!, onDefault, heard, at) : [];
      results.push({ item: x.item, head: x.head, read: r, pins });
    }
  }
  await storeReads(db, results, stored, at);
  await recheckOffDefault(db, client, at);
  return read;
}

/**
 * The deps chore's reads of a round, in one write under their PRs' domains: each read stored, the links it finds and the events
 * that tell the items (the events go through the inbox; the item core applies them after the chore goes on), and each failure recorded from the one on record (`stored`); a failure
 * that ends the retry series lets the PR go on without its pins.
 */
async function storeReads(db: Db, results: readonly { item: ItemKey; head: string; read: ReturnType<typeof readDeps> | null; pins: DepPin[] }[], stored: ReadonlyMap<string, PrDeps>, at: string): Promise<void> {
  if (!results.length) return;
  const ok = results.filter((x) => x.read), failed = results.filter((x) => !x.read);
  const reads: HeadReads = new Map(ok.map((x) => [keyOf(x.item), { head: x.head, pins: x.pins }]));
  await relinkWrite(db, ok.map((x) => ({ item: x.item, why: `read:${x.head}`, always: true })), at, {
    reads, also: failed.map((x) => x.item), background: true,
    inside: async () => {
      await savePrDepsMany(db, ok.map((x) => ({ item: x.item, head: x.head, ecosystems: x.read!.ecosystems, pins: x.pins, readAt: at })));
      const fails = await failPrDepsMany(db, failed.map((x) => ({ item: x.item, head: x.head, note: "GitHub did not return the dependency manifests", was: stored.get(keyOf(x.item))?.fail ?? null })), at);
      await tellLinksAll(db, failed.filter((x) => fails.get(keyOf(x.item))?.count === DEPS_GIVE_UP_FAILS).map((x) => ({ from: x.item, others: [], why: `gave-up:${x.head}` })), at);
    },
  });
}

/**
 * The pins of open PR heads with a goal that the head changes (changedFrom), unless the head's complete file list touches no
 * manifest (pinsInherited: its pins come from its base), and whose commit is not known to be on one of its
 * upstream's integration branches, checked again: one found off them once the default branch's head in the mirror moved past
 * the one it was read at (a merge there can bring the commit), or OFF_DEFAULT_RECHECK_MS after its last check (the commit can
 * reach another integration branch, or a pull request holding it merge, with no event the mirror sees), and one with no answer
 * yet on the infra retry series. A failed try is recorded
 * with its count, so it waits out its backoff like a first try. For a pin with no answer yet that GitHub was asked about, in
 * a pass where it answered at least one commit without an error, the try also records the heads and counts a move of the
 * default branch since the last try in `moves` (OnDefault), so a commit GitHub never compares still reaches the
 * maintainers' question. A change the merge sees (the commit got there, an answer came,
 * the retry series ran out, or the branch moved OFF_DEFAULT_MOVES times without it) sends `links-changed` to its PR, which
 * decides again, as does a squash-merged pull request found holding it (OnDefault.merged). A pin the manifests were read with
 * before readings existed (no OnDefault) that a read would check now (asksOf) is checked here once and gets its first reading,
 * as a read gives it (withOnDefault), even when its head only inherits it or its base has it too; that tells its PR too. DEPS_PER_PASS heads at most. Rate limits end the pass. Returns how many PRs it told.
 */
export async function recheckOffDefault(db: Db, client: Querier, at: string): Promise<number> {
  const nowMs = Date.parse(at);
  const [open, u, repoDeps] = await db.together(() => Promise.all([openPrsWithGoal(db), upstreamsOf(db), loadRepoDeps(db)]));
  const stored = await loadPrDeps(db, open.map((x) => x.item));
  // Only a pin with a reading that is not on, or one with no reading and a commit (which may be unread), can be due.
  const current = open.flatMap((x) => {
    const d = stored.get(keyOf(x.item));
    return d?.head === x.head && d.pins.some((p) => (p.onDefault ? p.onDefault.on !== true : !!pinCommit(p))) ? [{ ...x, pins: d.pins, ecosystems: d.ecosystems, readAt: d.readAt ?? at }] : [];
  });
  if (!current.length) return 0;
  // A pin with no reading yet that a read would check (asksOf): its head was read before readings existed. It gets its first
  // reading whatever its base, as a read gives every such pin one, so it does not stay a candidate on every pass.
  const unread = (self: string, p: DepPin): boolean => {
    if (p.onDefault) return false;
    const name = u.names.get(p.repo);
    return !!name && name !== self && !!pinCommit(p);
  };
  const heads = current.filter((x) => x.pins.some((p) => (p.onDefault && p.onDefault.on !== true) || unread(x.item.repo, p)));
  if (!heads.length) return 0;
  // A head whose complete file list touches no manifest only inherits its pins (pinsInherited): none with a reading is checked again.
  const files = await loadFiles(db, heads.map((x) => x.item));
  const inherited = new Set(heads.filter((x) => pinsInherited((files.get(keyOf(x.item)) ?? []).map((f) => f.path), x.changedFiles)).map((x) => keyOf(x.item)));
  const base = new Map<string, DepPin[]>();
  for (const r of repoDeps) base.set(r.repo, [...(base.get(r.repo) ?? []), ...r.pins]);
  const dueIn = (x: { item: ItemKey }) => (p: DepPin): boolean => {
    const d = p.onDefault;
    const repo = x.item.repo;
    if (!d) return unread(repo, p);
    if (inherited.has(keyOf(x.item)) || !pinCommit(p) || !changedFrom(base.get(repo) ?? [], p)) return false;
    if (d.on === true || !tryDue(d, nowMs)) return false;
    if (d.on === null) return true;
    if (!d.checkedAt || nowMs - Date.parse(d.checkedAt) >= OFF_DEFAULT_RECHECK_MS) return true;
    const main = u.mains.get(d.upstream);
    return !!main && main !== d.main && main !== d.seen;
  };
  const due = heads.filter((x) => x.pins.some(dueIn(x))).slice(0, DEPS_PER_PASS);
  if (!due.length) return 0;
  let got: Map<string, Reading>;
  const asks = due.flatMap((x) => asksOf(x.pins.filter(dueIn(x)), x.item.repo, u));
  const asked = new Set(asks.map((a) => defaultKey(a.slug, a.commit)));
  const heard = new Map<string, string>();
  // Whether GitHub answered any commit without an error: only then is one without a reading a commit it could not compare,
  // not a lost query (when every field errors, as in an outage, the read still returns).
  let answered = false;
  try {
    got = await readOnDefault(client, asks, nowMs, heard);
    answered = heard.size > 0;
  } catch (e) {
    if (limited(e)) return 0;
    got = new Map();
  }
  const view = (d: OnDefault | undefined): string => (d ? `${pinCheck(d)}:${(d.moves ?? 0) >= OFF_DEFAULT_MOVES}:${d.branches?.join(",") ?? ""}:${d.merged?.number ?? ""}` : "");
  const saves: { item: ItemKey; head: string; ecosystems: string[]; pins: DepPin[]; readAt: string }[] = [];
  const tells: { from: ItemKey; others: ItemKey[]; why: string }[] = [];
  for (const x of due) {
    const isDue = dueIn(x);
    let changed = false;
    const pins = x.pins.map((p): DepPin => {
      if (!isDue(p)) return p;
      const key = defaultKey(p.repo, pinCommit(p)!);
      const r = got.get(key);
      const d = p.onDefault;
      if (!d) {
        const name = u.names.get(p.repo)!;
        changed = true;
        return { ...p, onDefault: firstReading(name, r, u.mains.get(name), heard.get(key), at) };
      }
      // A pin still off after a move of its branch counts the move, when the head GitHub compared now is not the one it compared
      // before (the mirror may only have caught up with it); an answer to a try that had none counts nothing yet.
      const moves = r && !r.on ? (d.moves ?? 0) + (d.on === false && r.main !== d.main ? 1 : 0) : 0;
      const seen = u.mains.get(d.upstream);
      const failed: OnDefault = { ...d, fails: (d.fails ?? 0) + 1, at, ...(d.on === false ? { checkedAt: at } : {}) };
      // A commit GitHub never compared counts the moves of the default branch, so it still reaches the maintainers' question
      // (OFF_DEFAULT_MOVES). GitHub's head tells a move when the answer names one, so a mirror that only catches up counts
      // nothing; else the mirror's head does. A pin already off keeps `main` and `seen`: its next answer counts the move.
      const counts = d.on === null && answered && asked.has(key);
      const head = heard.get(key);
      const mirrorMoved = !!seen && !!d.seen && seen !== d.seen && seen !== d.main;
      const moved = head ? !!d.main && head !== d.main : mirrorMoved;
      // The head the next try compares with: GitHub's, else the mirror's once its move counted.
      const main = head || (mirrorMoved ? seen : d.main);
      const next: OnDefault = r ? readingOf(d.upstream, r, seen, at, moves)
        : counts ? { ...failed, main, ...(seen ? { seen } : {}), ...(moved ? { moves: (d.moves ?? 0) + 1 } : {}) } : failed;
      if (view(next) !== view(d)) changed = true;
      return { ...p, onDefault: next };
    });
    saves.push({ item: x.item, head: x.head, ecosystems: x.ecosystems, pins, readAt: x.readAt });
    if (changed) tells.push({ from: x.item, others: [], why: `default:${x.head}:${at}` });
  }
  // Every reading stored, and the PRs whose readings changed told, in one write under their domains.
  await domainWrite(db, due.map((x) => itemDomain(x.item)), "another item's dependency links", async () => {
    await savePrDepsMany(db, saves);
    await tellLinksAll(db, tells, at);
  }, { pipeline: true, afterCommit: "background" });
  return tells.length;
}
