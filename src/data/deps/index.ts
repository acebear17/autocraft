// Dependencies between tracked repos and items (src/deps): `repo_deps` (a default branch's pins on tracked repos), `pr_deps`
// (an open PR head's manifests), `item_links` (the mirror found that an item waits on another one) and the live autorepins
// whose task names its upstream (`tasks.trigger.upstream`).
// reads: mirror.repos, mirror.main_ci (through mirror.fragments.mainHeadsOf), for loadConsumers
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { itemDomain } from "../../db/domains.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import type { DepPin } from "../../deps/reader.ts";
import { pinsInherited } from "../../deps/policy.ts";
import { mainHeadsOf } from "../mirror/fragments.ts";

type Key = { repo: string; number: number };
const refOf = (repo: string, number: number): string => `${repo}#${number}`;

const parse = <T>(text: string | null | undefined, fallback: T): T => {
  try { return text ? JSON.parse(text) as T : fallback; } catch { return fallback; }
};

/** A default branch's pins on one tracked repo, as read at `sha`. */
export type RepoDep = { repo: string; upstream: string; sha: string; pins: DepPin[]; readAt: string };

/** The stored default-branch dependencies, filtered by dependent repo or by upstream. 1 statement. */
export async function loadRepoDeps(db: Db, f: { repos?: readonly string[]; upstreams?: readonly string[] } = {}): Promise<RepoDep[]> {
  if (f.repos?.length === 0 || f.upstreams?.length === 0) return [];
  const q = queryDb(db);
  return repoDepsFrom(await q.all(repoDepsQuery(db, f), { label: "deps.loadRepoDeps" }));
}

/** loadRepoDeps' statement. */
export const repoDepsQuery = (db: Db, f: { repos?: readonly string[]; upstreams?: readonly string[] } = {}) => queryDb(db).k.selectFrom("repo_deps").select(kx.cols("repo_deps"))
  .$if(!!f.repos, (b) => b.where(kx.inList(db, "repo", f.repos!)))
  .$if(!!f.upstreams, (b) => b.where(kx.inList(db, "upstream", f.upstreams!)))
  .orderBy("repo").orderBy("upstream");

/** repoDepsQuery's rows, as loadRepoDeps gives them. */
export const repoDepsFrom = (rows: readonly unknown[]): RepoDep[] => (rows as { repo: string; upstream: string; sha: string; pins: string | null; read_at: string }[])
  .map((r) => ({ repo: r.repo, upstream: r.upstream, sha: r.sha, pins: parse<DepPin[]>(r.pins, []), readAt: r.read_at }));

/**
 * A tracked repo whose default branch depends on another tracked repo (its consumer): its visibility and default branch as the
 * mirror has them (null: unknown), its default branch head (the newest main-CI head, else the commit its pins were read at) and
 * its pins on that repo.
 */
export type Consumer = { repo: string; visibility: string | null; defaultBranch: string | null; head: string; pins: DepPin[] };

/** The consumers of `upstream`: the tracked repos whose default branch pins it (repo_deps), by name. 2 statements. */
export async function loadConsumers(db: Db, upstream: string): Promise<Consumer[]> {
  const deps = (await loadRepoDeps(db, { upstreams: [upstream] })).filter((d) => d.repo !== upstream);
  if (!deps.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.tracked_repos as t").leftJoin("main.repos as r", "r.name", "t.name")
    .select((eb) => ["t.name", "r.visibility", "r.default_branch",
      // The head the latest main-CI poll saw: every poll refreshes `updated_at` of the head it reads.
      mainHeadsOf(eb, "t.name").clearSelect().select("mh.head_sha").orderBy("mh.updated_at", "desc").orderBy("mh.first_seen_at", "desc").limit(1).as("head")])
    .where(kx.inList(db, "t.name", deps.map((d) => d.repo))), { label: "deps.loadConsumers" });
  const by = new Map(rows.map((r) => [r.name, r]));
  return deps.flatMap((d) => {
    const r = by.get(d.repo);
    if (!r) return [];
    return [{ repo: d.repo, visibility: r.visibility ?? null, defaultBranch: r.default_branch ?? null, head: (r.head as string | null) ?? d.sha, pins: d.pins }];
  });
}

/** Replaces each repo's default-branch dependencies with what was read at `sha`. 1 transaction. */
export async function saveRepoDeps(db: Db, rows: { repo: string; sha: string; deps: ReadonlyMap<string, DepPin[]> }[], at: string): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    await q.run(q.k.deleteFrom("main.repo_deps").where(kx.inList(db, "repo", rows.map((r) => r.repo))));
    const values = rows.flatMap((r) => [...r.deps].map(([upstream, pins]) => ({ repo: r.repo, upstream, sha: r.sha, pins: JSON.stringify(pins), read_at: at })));
    for (const part of kx.batches(values)) await q.run(q.k.insertInto("main.repo_deps").values(part));
  });
}

/**
 * A PR's manifest reads: `head` the head last read (null: none read yet) with its `ecosystems` and `pins`; `fail` the head
 * whose read failed most recently, how often in a row, since when and when last (null: the last read went through).
 */
export type PrDeps = { head: string | null; ecosystems: string[]; pins: DepPin[]; note: string | null; readAt: string | null; fail: PrDepsFail | null };
export type PrDepsFail = { head: string; count: number; since: string; at: string };

/** The stored PR head reads, by `<repo>#<n>`. 1 statement. */
export async function loadPrDeps(db: Db, keys: readonly Key[]): Promise<Map<string, PrDeps>> {
  const out = new Map<string, PrDeps>();
  if (!keys.length) return out;
  return prDepsFrom(await queryDb(db).all(prDepsQuery(db, keys.map((k) => [k.repo, k.number] as const)), { label: "deps.loadPrDeps" }), out);
}

/** loadPrDeps' statement. */
export const prDepsQuery = (db: Db, pairs: readonly (readonly [string, number])[]) => queryDb(db).k.selectFrom("pr_deps as d").select(kx.cols("pr_deps", "d")).where(kx.refIn(db, "d", pairs));

/** Adds the rows of prDepsQuery to `out`, by ref. */
export function prDepsFrom(rows: readonly { repo: string; number: number; head: string | null; ecosystems: string; pins: string; note: string | null; read_at: string | null; fail_head: string | null; fails: number; failed_since: string | null; failed_at: string | null }[], out = new Map<string, PrDeps>()): Map<string, PrDeps> {
  for (const r of rows) {
    const fail = r.fail_head && r.failed_since && r.failed_at ? { head: r.fail_head, count: Number(r.fails), since: r.failed_since, at: r.failed_at } : null;
    out.set(refOf(r.repo, r.number), { head: r.head, ecosystems: parse<string[]>(r.ecosystems, []), pins: parse<DepPin[]>(r.pins, []), note: r.note, readAt: r.read_at, fail });
  }
  return out;
}

/** Stores a head's read; a failure on record is cleared. */
export async function savePrDeps(db: Db, item: Key, d: { head: string; ecosystems: string[]; pins: DepPin[]; readAt: string }): Promise<void> {
  const q = queryDb(db);
  const row = { repo: item.repo, number: item.number, head: d.head, ecosystems: JSON.stringify(d.ecosystems), pins: JSON.stringify(d.pins), note: null, read_at: d.readAt, fail_head: null, fails: 0, failed_since: null, failed_at: null };
  await db.write(() => q.run(q.k.insertInto("main.pr_deps").values(row)
    .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["head", "ecosystems", "pins", "note", "read_at", "fail_head", "fails", "failed_since", "failed_at"])))));
}

/** savePrDeps for several heads: one upsert per batch of rows. */
export async function savePrDepsMany(db: Db, rows: readonly { item: Key; head: string; ecosystems: string[]; pins: DepPin[]; readAt: string }[]): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  const values = [...new Map(rows.map((d) => [refOf(d.item.repo, d.item.number), d])).values()].map((d) => ({
    repo: d.item.repo, number: d.item.number, head: d.head, ecosystems: JSON.stringify(d.ecosystems), pins: JSON.stringify(d.pins), note: null, read_at: d.readAt, fail_head: null, fails: 0, failed_since: null, failed_at: null,
  }));
  await db.write(async () => {
    for (const part of kx.batches(values)) {
      await q.run(q.k.insertInto("main.pr_deps").values(part)
        .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["head", "ecosystems", "pins", "note", "read_at", "fail_head", "fails", "failed_since", "failed_at"]))));
    }
  });
}

/**
 * failPrDeps for several heads, each from its failure on record (`was`, as loadPrDeps read it): the last good read stays.
 * Returns each failure as stored, by `<repo>#<n>`. One upsert per batch of rows.
 */
export async function failPrDepsMany(db: Db, fails: readonly { item: Key; head: string; note: string; was: PrDepsFail | null }[], at: string): Promise<Map<string, PrDepsFail>> {
  const out = new Map<string, PrDepsFail>();
  if (!fails.length) return out;
  const values = fails.map((f) => {
    const fail: PrDepsFail = f.was?.head === f.head ? { ...f.was, count: f.was.count + 1, at } : { head: f.head, count: 1, since: at, at };
    out.set(refOf(f.item.repo, f.item.number), fail);
    return { repo: f.item.repo, number: f.item.number, head: null, ecosystems: "[]", pins: "[]", note: f.note, read_at: null, fail_head: fail.head, fails: fail.count, failed_since: fail.since, failed_at: fail.at };
  });
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.batches(values)) {
      await q.run(q.k.insertInto("main.pr_deps").values(part)
        .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["note", "fail_head", "fails", "failed_since", "failed_at"]))));
    }
  });
  return out;
}

/** Records a failed read of `head` (`note`: why); the last good read stays. Returns the failure as stored. 1 transaction. */
export async function failPrDeps(db: Db, item: Key, head: string, note: string, at: string): Promise<PrDepsFail> {
  const q = queryDb(db);
  return await db.write(async () => {
    const was = (await loadPrDeps(db, [item])).get(refOf(item.repo, item.number))?.fail ?? null;
    const fail: PrDepsFail = was?.head === head ? { ...was, count: was.count + 1, at } : { head, count: 1, since: at, at };
    const row = { repo: item.repo, number: item.number, head: null, ecosystems: "[]", pins: "[]", note, read_at: null, fail_head: fail.head, fails: fail.count, failed_since: fail.since, failed_at: fail.at };
    await q.run(q.k.insertInto("main.pr_deps").values(row)
      .onConflict((oc) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(["note", "fail_head", "fails", "failed_since", "failed_at"]))));
    return fail;
  });
}

/** `manifest` and `body`: links the mirror found (item_links); `command`: a person's live autorepin, read from its task. */
export type LinkSource = "manifest" | "body" | "command";
type StoredSource = Exclude<LinkSource, "command">;

/**
 * One relation: `item` waits on `on`. `head`/`pin`: the PR head a manifest link was read at and the commit or branch that
 * names `on`; `taskId`: a command link's autorepin task (queued or running). `hold`: a text link the item's text states on a
 * line of its own (src/deps/text.ts holdRefs), which holds all of the item's work until `on` lands, not only its merge.
 */
export type ItemLink = { item: Key; on: Key; source: LinkSource; head: string | null; pin: string | null; taskId: number | null; at: string; hold?: true };

/** A link as replaceLinks writes it. */
export type StoredLink = { on: Key; source: StoredSource; head: string | null; pin: string | null; hold?: boolean };

/** A live autorepin a person asked for, with the upstream its task names (TaskTrigger.upstream). */
type LiveRepin = { id: number; item: Key; on: Key; at: string };

/** The live autorepins people asked for whose task names an upstream. 1 statement. */
async function liveRepins(db: Db): Promise<LiveRepin[]> {
  return liveRepinsFrom(await queryDb(db).all(liveRepinsQuery(db), { label: "deps.liveRepins" }));
}

/** liveRepins' statement. */
export const liveRepinsQuery = (db: Db) => queryDb(db).k.selectFrom("tasks").select(["id", "repo", "number", "trigger", "created_at"])
  .where("kind", "=", "do").where(kx.inList(db, "state", ["queued", "running"])).where("requested_by", "is not", null)
  .where("trigger", "like", '%"preset":"autorepin"%').orderBy("id");

function liveRepinsFrom(rows: readonly { id: number; repo: string; number: number; trigger: string | null; created_at: string }[]): LiveRepin[] {
  return rows.flatMap((r) => {
    const on = parse<{ upstream?: Key }>(r.trigger, {}).upstream;
    return on && typeof on.repo === "string" && Number.isInteger(on.number) ? [{ id: Number(r.id), item: { repo: r.repo, number: Number(r.number) }, on, at: r.created_at }] : [];
  });
}

/** The links from and to `keys`, by `<repo>#<n>`: what each waits on (`from`) and what waits on it (`to`). 2 statements. */
export async function loadLinks(db: Db, keys: readonly Key[]): Promise<{ from: Map<string, ItemLink[]>; to: Map<string, ItemLink[]> }> {
  const from = new Map<string, ItemLink[]>(), to = new Map<string, ItemLink[]>();
  if (!keys.length) return { from, to };
  const q = queryDb(db);
  const pairs = keys.map((k) => [k.repo, k.number] as const);
  const [rows, repins] = await Promise.all([q.all(linksQuery(db, pairs), { label: "deps.loadLinks" }), q.all(liveRepinsQuery(db), { label: "deps.liveRepins" })]);
  return linksFrom(rows, repins, keys);
}

/** loadLinks' statement for the stored links from and to `pairs`. */
export function linksQuery(db: Db, pairs: readonly (readonly [string, number])[]) {
  const onPairs = kx.tupleIn(db, ["l.on_repo", "l.on_number"], pairs, ["text", "bigint"]);
  return queryDb(db).k.selectFrom("item_links as l").select(["l.repo", "l.number", "l.on_repo", "l.on_number", "l.source", "l.head", "l.pin", "l.at", "l.hold"])
    .where(kx.inList(db, "l.source", ["manifest", "body"])).where((eb) => eb.or([kx.refIn(db, "l", pairs), onPairs]))
    .orderBy("l.repo").orderBy("l.number").orderBy("l.on_repo").orderBy("l.on_number").orderBy("l.source");
}

/** loadLinks from the rows of linksQuery and liveRepinsQuery. */
export function linksFrom(
  rows: readonly { repo: string; number: number; on_repo: string; on_number: number; source: string; head: string | null; pin: string | null; at: string; hold: number | null }[],
  repinRows: readonly { id: number; repo: string; number: number; trigger: string | null; created_at: string }[], keys: readonly Key[],
): { from: Map<string, ItemLink[]>; to: Map<string, ItemLink[]> } {
  const from = new Map<string, ItemLink[]>(), to = new Map<string, ItemLink[]>();
  const repins = liveRepinsFrom(repinRows);
  const want = new Set(keys.map((k) => refOf(k.repo, k.number)));
  const links: ItemLink[] = [
    ...rows.map((r): ItemLink => ({
      item: { repo: r.repo, number: Number(r.number) }, on: { repo: r.on_repo, number: Number(r.on_number) }, source: r.source as StoredSource,
      head: r.head, pin: r.pin, taskId: null, at: r.at, ...(Number(r.hold) === 1 ? { hold: true as const } : {}),
    })),
    ...repins.map((t): ItemLink => ({ item: t.item, on: t.on, source: "command", head: null, pin: null, taskId: t.id, at: t.at })),
  ];
  for (const link of links) {
    const a = refOf(link.item.repo, link.item.number), b = refOf(link.on.repo, link.on.number);
    if (want.has(a)) (from.get(a) ?? from.set(a, []).get(a)!).push(link);
    if (want.has(b)) (to.get(b) ?? to.set(b, []).get(b)!).push(link);
  }
  return { from, to };
}

/** A PR a pin may name, in any state; `head`: the pin is its head commit. */
export type PinnedPr = { number: number; state: string; head: boolean };

/** The key prsWithCommits and prsOnOwnBranches answer by: a repo and a commit or branch. */
export const pinKey = (repo: string, at: string): string => `${repo}\n${at}`;

/**
 * For every `{ repo, sha }`, by pinKey: the PRs of the repo, in any state and not AutoCraft's own merge-batch PRs, whose head is
 * the commit or whose commits at their latest read hold it; head matches first, then by number. 2 statements in one wave.
 */
export async function prsWithCommits(db: Db, pins: readonly { repo: string; sha: string }[]): Promise<Map<string, PinnedPr[]>> {
  const out = new Map<string, PinnedPr[]>();
  if (!pins.length) return out;
  const q = queryDb(db);
  const pairs = [...new Map(pins.map((p) => [pinKey(p.repo, p.sha), [p.repo, p.sha] as const])).values()];
  const notBatch = (eb: any) => eb.not(eb.exists(eb.selectFrom("merge_batches as mb").select(eb.lit(1).as("one")).whereRef("mb.repo", "=", "i.repo").whereRef("mb.pr_number", "=", "i.number")));
  const [heads, held] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("items as i").select(["i.repo", "i.number", "i.state", "i.head_oid as sha"]).where("i.kind", "=", "pr")
      .where(kx.tupleIn(db, ["i.repo", "i.head_oid"], pairs, ["text", "text"])).where(notBatch), { label: "deps.prsWithCommits" }),
    // Only rows of a PR's latest read count: a row with no seen_at predates per-read marks, and a force-push may have dropped it.
    q.all(q.k.selectFrom("pr_commits as c").innerJoin("items as i", (j) => j.onRef("i.repo", "=", "c.repo").onRef("i.number", "=", "c.number"))
      .select(["i.repo", "i.number", "i.state", "c.oid as sha"]).where("i.kind", "=", "pr")
      .where(kx.tupleIn(db, ["c.repo", "c.oid"], pairs, ["text", "text"]))
      .where((eb) => eb("c.seen_at", "=", eb.selectFrom("pr_commits as l").select((e) => e.fn.max("l.seen_at").as("m")).whereRef("l.repo", "=", "c.repo").whereRef("l.number", "=", "c.number")))
      .where(notBatch), { label: "deps.prsWithCommits" }),
  ]));
  for (const [rows, head] of [[heads, true], [held, false]] as const) {
    for (const r of rows) {
      const k = pinKey(r.repo, r.sha as string);
      const list = out.get(k) ?? out.set(k, []).get(k)!;
      if (!list.some((p) => p.number === Number(r.number))) list.push({ number: Number(r.number), state: r.state, head });
    }
  }
  for (const list of out.values()) list.sort((x, y) => Number(y.head) - Number(x.head) || x.number - y.number);
  return out;
}

/**
 * For every `{ repo, branch, slug }`, by pinKey(repo, branch): the PRs of the repo, in any state and not AutoCraft's own
 * merge-batch PRs, whose head is that branch of the repo itself (`slug`: its `owner/name`), not of a fork, newest first, with
 * their head commit. 1 statement.
 */
export async function prsOnOwnBranches(db: Db, pins: readonly { repo: string; branch: string; slug: string }[]): Promise<Map<string, { number: number; state: string; headOid: string | null }[]>> {
  const out = new Map<string, { number: number; state: string; headOid: string | null }[]>();
  if (!pins.length) return out;
  const q = queryDb(db);
  const slugs = new Map(pins.map((p) => [p.repo, p.slug.toLowerCase()]));
  const pairs = [...new Map(pins.map((p) => [pinKey(p.repo, p.branch), [p.repo, p.branch] as const])).values()];
  const rows = await q.all(q.k.selectFrom("items as i").select(["i.repo", "i.number", "i.state", "i.head_oid", "i.head_ref", "i.head_repo"])
    .where("i.kind", "=", "pr").where(kx.tupleIn(db, ["i.repo", "i.head_ref"], pairs, ["text", "text"]))
    .where((eb) => eb.not(eb.exists(eb.selectFrom("merge_batches as mb").select(eb.lit(1).as("one")).whereRef("mb.repo", "=", "i.repo").whereRef("mb.pr_number", "=", "i.number"))))
    .orderBy("i.number", "desc"), { label: "deps.prsOnOwnBranches" });
  for (const r of rows) {
    if ((r.head_repo ?? slugs.get(r.repo) ?? "").toLowerCase() !== slugs.get(r.repo)) continue;
    const k = pinKey(r.repo, r.head_ref as string);
    (out.get(k) ?? out.set(k, []).get(k)!).push({ number: Number(r.number), state: r.state, headOid: r.head_oid });
  }
  return out;
}

/**
 * Replaces the links of several items, from the links read before (`had`, loadLinks' `from`): each item's links of its
 * `sources` become its `links` (each `{ on, source, head, pin }`). Writes only the items whose links changed, in one delete and one insert per batch of rows.
 * Returns, by item, the items whose links to it were added or removed (none listed: nothing changed).
 */
export async function replaceLinksMany(db: Db, plans: readonly { item: Key; sources: readonly StoredSource[]; links: readonly StoredLink[] }[], had: ReadonlyMap<string, readonly ItemLink[]>, at: string): Promise<Map<string, Key[]>> {
  const out = new Map<string, Key[]>();
  const sig = (l: { on: Key; source: string; head: string | null; pin: string | null; hold?: boolean }): string => `${refOf(l.on.repo, l.on.number)}\n${l.source}\n${l.head ?? ""}\n${l.pin ?? ""}\n${l.hold ? 1 : 0}`;
  const changed: typeof plans[number][] = [];
  for (const p of plans) {
    const was = (had.get(refOf(p.item.repo, p.item.number)) ?? []).filter((l) => l.source !== "command" && p.sources.includes(l.source as StoredSource));
    const before = new Set(was.map(sig)), after = new Set(p.links.map(sig));
    if (before.size === after.size && [...after].every((s) => before.has(s))) continue;
    const ons = new Map<string, Key>();
    for (const l of was) if (!after.has(sig(l))) ons.set(refOf(l.on.repo, l.on.number), l.on);
    for (const l of p.links) if (!before.has(sig(l))) ons.set(refOf(l.on.repo, l.on.number), l.on);
    out.set(refOf(p.item.repo, p.item.number), [...ons.values()]);
    changed.push(p);
  }
  if (!changed.length) return out;
  // The links are the items' rows: a mirror write under other items' domains that finds them changed runs under the writer lock.
  db.requireWriter("another item's dependency links", changed.map((p) => itemDomain(p.item)));
  const q = queryDb(db);
  const gone = changed.flatMap((p) => p.sources.map((s) => [p.item.repo, p.item.number, s] as const));
  const values = changed.flatMap((p) => [...new Map(p.links.map((l) => [`${refOf(l.on.repo, l.on.number)}\n${l.source}`, l])).values()].map((l) => ({
    repo: p.item.repo, number: p.item.number, on_repo: l.on.repo, on_number: l.on.number, source: l.source, head: l.head, pin: l.pin, at, hold: l.hold ? 1 : 0,
  })));
  await db.write(async () => {
    await q.run(q.k.deleteFrom("main.item_links").where(kx.tupleIn(db, ["repo", "number", "source"], gone, ["text", "bigint", "text"])));
    for (const part of kx.batches(values)) await q.run(q.k.insertInto("main.item_links").values(part));
  });
  return out;
}

/**
 * The PRs open items pin (a manifest link, or a person's live autorepin) or say they depend on while those are open, whatever
 * their own state: a build of the pinned commit needs its head while anything pins it. Each with its state, its head repo
 * (`owner/name`; null: the repo itself) and the items that pin it. 3 statements.
 */
export async function loadPinnedTargets(db: Db): Promise<{ repo: string; number: number; state: string; headRepo: string | null; dependants: Key[] }[]> {
  const q = queryDb(db);
  const [links, repins] = await Promise.all([
    q.all(q.k.selectFrom("item_links as l")
      .innerJoin("items as d", (j) => j.onRef("d.repo", "=", "l.repo").onRef("d.number", "=", "l.number"))
      .select(["l.repo", "l.number", "l.on_repo", "l.on_number", "l.source"])
      .where("d.state", "=", "OPEN").where("d.kind", "=", "pr").where(kx.inList(db, "l.source", ["manifest", "body"])), { label: "deps.loadPinnedTargets" }),
    liveRepins(db),
  ]);
  // A dependency within one repo (a `Depends on #N` line) needs no build of the other PR's head: only another repo's pins do.
  const all = [
    ...links.filter((l) => l.repo !== l.on_repo).map((l) => ({ item: { repo: l.repo, number: Number(l.number) }, on: { repo: l.on_repo, number: Number(l.on_number) }, body: l.source === "body" })),
    ...repins.map((t) => ({ item: t.item, on: t.on, body: false })),
  ];
  const byTarget = new Map<string, { on: Key; pins: boolean; dependants: Key[] }>();
  for (const l of all) {
    const k = refOf(l.on.repo, l.on.number);
    const e = byTarget.get(k) ?? byTarget.set(k, { on: l.on, pins: false, dependants: [] }).get(k)!;
    if (!l.body) e.pins = true;
    e.dependants.push(l.item);
  }
  if (!byTarget.size) return [];
  const targets = [...byTarget.values()];
  const items = await q.all(q.k.selectFrom("items as i").select(["i.repo", "i.number", "i.state", "i.head_repo"]).where("i.kind", "=", "pr")
    .where(kx.refIn(db, "i", targets.map((t) => [t.on.repo, t.on.number] as const))), { label: "deps.loadPinnedTargets" });
  const out: { repo: string; number: number; state: string; headRepo: string | null; dependants: Key[] }[] = [];
  for (const i of items) {
    const e = byTarget.get(refOf(i.repo, Number(i.number)))!;
    if (!e.pins && i.state !== "OPEN") continue;
    out.push({ repo: i.repo, number: Number(i.number), state: i.state, headRepo: i.head_repo, dependants: e.dependants });
  }
  return out.sort((x, y) => x.repo.localeCompare(y.repo) || x.number - y.number);
}

/**
 * The open PRs whose stored head read (pr_deps, at the PR's current head) pins one of `oids` (a `rev`, or the commit the
 * lockfile resolved) on a repo of `upstreams`: when such a commit turns up in another PR, their links are found again. 1
 * statement.
 */
export async function prsPinning(db: Db, upstreams: readonly string[], oids: readonly string[]): Promise<Key[]> {
  if (!upstreams.length || !oids.length) return [];
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("pr_deps as d")
    .innerJoin("items as i", (j) => j.onRef("i.repo", "=", "d.repo").onRef("i.number", "=", "d.number").onRef("i.head_oid", "=", "d.head"))
    .select(["d.repo", "d.number", "d.pins"]).where("i.state", "=", "OPEN").where("d.pins", "<>", "[]"), { label: "deps.prsPinning" });
  const want = new Set(oids.map((o) => o.toLowerCase()));
  const ups = new Set(upstreams.map((u) => u.toLowerCase()));
  return rows.filter((r) => parse<DepPin[]>(r.pins, []).some((p) => {
    const named = p.repo.split("/").pop()?.toLowerCase() ?? "";
    return ups.has(named) && [p.commit, p.ref].some((c) => !!c && want.has(c.toLowerCase()));
  })).map((r) => ({ repo: r.repo, number: Number(r.number) }));
}

/**
 * One edge of the wait graph: an open PR with goal merge, not parked, waits on another open item through a link it did not
 * ignore; or an open item with any goal, not parked, holds its work behind another open item (a text's `Depends on` line, a
 * hold link it did not ignore, or a person's `after`, ItemRow.after). A head that only inherits its pins waits on no manifest
 * link (pinsInherited). The graph of every open link, read at once, so a cycle is followed in memory (findCycle).
 */
export type WaitEdge = { item: Key; on: Key };

/**
 * The wait graph (WaitEdge) of the open items. The manifest links of a PR head that only inherits its pins (pinsInherited: its
 * complete file list touches no manifest) are left out, as that PR waits on none of them. 6 statements at most, in two waves.
 */
export async function loadWaitGraph(db: Db): Promise<WaitEdge[]> {
  const q = queryDb(db);
  return await db.together(async () => {
    const [rows, afterRows, repins] = await Promise.all([
      q.all(q.k.selectFrom("item_links as l")
        .innerJoin("items as d", (j) => j.onRef("d.repo", "=", "l.repo").onRef("d.number", "=", "l.number"))
        .innerJoin("items as o", (j) => j.onRef("o.repo", "=", "l.on_repo").onRef("o.number", "=", "l.on_number"))
        .innerJoin("item_state as s", (j) => j.onRef("s.repo", "=", "l.repo").onRef("s.number", "=", "l.number"))
        .select(["l.repo", "l.number", "l.on_repo", "l.on_number", "l.source", "l.head", "l.hold", "s.ignored", "d.changed_files"])
        .where("d.state", "=", "OPEN").where("o.state", "=", "OPEN").where("s.goal", "is not", null).where("s.parked_kind", "is", null)
        .where((eb) => eb.or([eb("s.goal", "=", "merge"), eb("l.hold", "=", 1)]))
        .where(kx.inList(db, "l.source", ["manifest", "body"])), { label: "deps.loadWaitGraph" }),
      q.all(afterRowsQuery(db), { label: "deps.afterEdges" }),
      liveRepins(db),
    ]);
    // The changed files at the current head of the PRs behind manifest links: a head that only inherits its pins waits on none of them.
    const manifestKeys = [...new Map(rows.filter((r) => r.source === "manifest").map((r) => [refOf(r.repo, Number(r.number)), [r.repo, Number(r.number)] as const])).values()];
    const afterAll = afterRows.flatMap((r) => parse<Key[]>(r.after_items, []).map((on) => ({ item: { repo: r.repo, number: Number(r.number) }, on })));
    const openOf = async (keys: readonly Key[], waiting: boolean): Promise<Set<string>> => keys.length ? new Set((await q.all(q.k.selectFrom("items as i")
      .$if(waiting, (b) => b.innerJoin("item_state as s", (j) => j.onRef("s.repo", "=", "i.repo").onRef("s.number", "=", "i.number")).where("s.goal", "=", "merge").where("s.parked_kind", "is", null))
      .select(["i.repo", "i.number"]).where("i.state", "=", "OPEN")
      .where(kx.refIn(db, "i", keys.map((k) => [k.repo, k.number] as const))), { label: "deps.loadWaitGraph" })).map((r) => refOf(r.repo, Number(r.number)))) : new Set<string>();
    const [fileRows, afterOpen, waiting, onOpen] = await Promise.all([
      manifestKeys.length ? q.all(q.k.selectFrom("pr_files as f")
        .innerJoin("items as i", (j) => j.onRef("i.repo", "=", "f.repo").onRef("i.number", "=", "f.number").onRef("i.head_oid", "=", "f.head"))
        .select(["f.repo", "f.number", "f.path"]).where(kx.refIn(db, "f", manifestKeys)), { label: "deps.loadWaitGraph" }) : Promise.resolve([]),
      openOf(afterAll.map((e) => e.on), false),
      openOf(repins.map((t) => t.item), true),
      openOf(repins.map((t) => t.on), false),
    ]);
    const paths = new Map<string, string[]>();
    for (const f of fileRows) { const k = refOf(f.repo, Number(f.number)); (paths.get(k) ?? paths.set(k, []).get(k)!).push(f.path); }
    const inherited = (r: (typeof rows)[number]): boolean =>
      r.source === "manifest" && pinsInherited(paths.get(refOf(r.repo, Number(r.number))) ?? [], r.changed_files === null ? null : Number(r.changed_files));
    return [
      ...rows.filter((r) => !inherited(r) && !linkIgnored(parse<Ignore[]>(r.ignored, []), { on: { repo: r.on_repo, number: Number(r.on_number) }, source: r.source as StoredSource, head: r.head }))
        .map((r) => ({ item: { repo: r.repo, number: Number(r.number) }, on: { repo: r.on_repo, number: Number(r.on_number) } })),
      ...repins.filter((t) => waiting.has(refOf(t.item.repo, t.item.number)) && onOpen.has(refOf(t.on.repo, t.on.number))).map((t) => ({ item: t.item, on: t.on })),
      ...afterAll.filter((e) => afterOpen.has(refOf(e.on.repo, e.on.number))),
    ];
  });
}

/** The open items with a goal, not parked, whose `after` (ItemRow.after) names items: the `after` edges' first statement. */
const afterRowsQuery = (db: Db) => queryDb(db).k.selectFrom("item_state as s").innerJoin("items as d", (j) => j.onRef("d.repo", "=", "s.repo").onRef("d.number", "=", "s.number"))
  .select(["s.repo", "s.number", "s.after_items"]).where("s.after_items", "<>", "[]").where("d.state", "=", "OPEN")
  .where("s.goal", "is not", null).where("s.parked_kind", "is", null);

/** The open items whose `after` (ItemRow.after) names one of `keys`: they hear when one of those lands or closes. 1 statement. */
export async function itemsAfter(db: Db, keys: readonly Key[]): Promise<Key[]> {
  if (!keys.length) return [];
  const q = queryDb(db);
  // The column holds JSON: a LIKE on each number narrows the read, and the parsed list decides.
  const rows = await q.all(q.k.selectFrom("item_state as s").select(["s.repo", "s.number", "s.after_items"]).where("s.after_items", "<>", "[]")
    .where(kx.inList(db, "s.state", ["idle", "working", "waiting", "asking", "parked"]))
    .where((eb) => eb.or([...new Set(keys.map((k) => k.number))].map((n) => eb("s.after_items", "like", `%"number":${n}}%`)))), { label: "deps.itemsAfter" });
  const want = new Set(keys.map((k) => refOf(k.repo, k.number)));
  return rows.filter((r) => parse<Key[]>(r.after_items, []).some((k) => want.has(refOf(k.repo, k.number)))).map((r) => ({ repo: r.repo, number: Number(r.number) }));
}

/** A person's `ignore` as the item row stores it (ItemRow.ignored). */
type Ignore = { item?: Key; head: string | null };

/**
 * Whether a person's `ignore` drops a link: a text link to that item for good, a manifest link while it was read at the head
 * the person said it at.
 */
export function linkIgnored(ignored: readonly Ignore[], l: { on: Key; source: LinkSource; head: string | null }): boolean {
  if (l.source === "command") return false;
  return ignored.some((x) => !!x.item && x.item.repo === l.on.repo && x.item.number === l.on.number && (l.source === "body" || x.head === l.head));
}

/**
 * The chain of waits from `start` that comes back to it along `edges`, `maxDepth` steps at most: `start` first, then each item
 * it waits on in turn, ending with the item that waits on `start`. Null when there is none. In memory.
 */
export function findCycle(edges: readonly WaitEdge[], start: Key, maxDepth = 8): Key[] | null {
  const out = new Map<string, Key[]>();
  for (const e of edges) (out.get(refOf(e.item.repo, e.item.number)) ?? out.set(refOf(e.item.repo, e.item.number), []).get(refOf(e.item.repo, e.item.number))!).push(e.on);
  const startKey = refOf(start.repo, start.number);
  const prev = new Map<string, string | null>([[startKey, null]]);
  const keyed = new Map<string, Key>([[startKey, start]]);
  let frontier: string[] = [startKey];
  for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
    const next: string[] = [];
    for (const by of frontier) {
      for (const on of out.get(by) ?? []) {
        const k = refOf(on.repo, on.number);
        if (k === startKey) {
          const chain: Key[] = [];
          for (let at: string | null = by; at !== null; at = prev.get(at) ?? null) chain.unshift(keyed.get(at)!);
          return chain;
        }
        if (prev.has(k)) continue;
        prev.set(k, by);
        keyed.set(k, on);
        next.push(k);
      }
    }
    frontier = next;
  }
  return null;
}

/** The open PRs with a goal, at their mirrored head, with GitHub's count of their changed files: those whose head manifests the mirror may read. 1 statement. */
export async function openPrsWithGoal(db: Db): Promise<{ item: Key; head: string; goal: string; changedFiles: number | null }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("items as i").innerJoin("item_state as s", (j) => j.onRef("s.repo", "=", "i.repo").onRef("s.number", "=", "i.number"))
    .select(["i.repo", "i.number", "i.head_oid", "s.goal", "i.changed_files"]).where("i.kind", "=", "pr").where("i.state", "=", "OPEN")
    .where("i.head_oid", "is not", null).where("s.goal", "is not", null).orderBy("i.repo").orderBy("i.number"), { label: "deps.openPrsWithGoal" });
  return rows.map((r) => ({ item: { repo: r.repo, number: Number(r.number) }, head: r.head_oid as string, goal: r.goal as string,
    changedFiles: r.changed_files === null || r.changed_files === undefined ? null : Number(r.changed_files) }));
}

/**
 * The open items of tracked repos whose text names an item (`#` or a pull link) beside a word that may say it depends on it
 * (`depend`, `needs`, `requires`, `blocked`, `built`, any case), with their text: the items whose text links the caller reads
 * (src/deps/text.ts), PRs and issues. With `numbers`, only those whose text also has `#n` or `/pull/n` (any case) for one of them: every text
 * that names such an item in lower case has it, since lower case makes no `#`, digit or slash, and `pull` only from ASCII letters. 1 statement.
 */
export async function openItemsNaming(db: Db, numbers?: readonly number[]): Promise<{ item: Key; kind: string; body: string }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("items as i").innerJoin("tracked_repos as t", "t.name", "i.repo")
    .select(["i.repo", "i.number", "i.kind", "i.body"]).where("i.state", "=", "OPEN")
    .where((eb) => eb.or([eb("i.body", "like", "%#%"), eb("i.body", "like", "%/pull/%")]))
    .$if(numbers !== undefined, (q) => q.where((eb) => eb.or([...new Set(numbers)].flatMap((n) => [eb("i.body", "like", `%#${n}%`), eb(eb.fn("lower", ["i.body"]), "like", `%/pull/${n}%`)]))))
    .where((eb) => eb.or(["%depend%", "%needs%", "%requires%", "%blocked%", "%built%"].map((w) => eb(eb.fn("lower", ["i.body"]), "like", w)))), { label: "deps.openPrsNaming" });
  return rows.map((r) => ({ item: { repo: r.repo, number: Number(r.number) }, kind: r.kind, body: r.body ?? "" }));
}

/**
 * Of `keys`, the PRs whose files at their current head include a file named one of `names` (at any depth): only the manifest
 * names are read, not the PRs' file lists. 1 statement.
 */
export async function prsTouching(db: Db, keys: readonly Key[], names: readonly string[]): Promise<Set<string>> {
  if (!keys.length || !names.length) return new Set();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("pr_files as f")
    .innerJoin("items as i", (j) => j.onRef("i.repo", "=", "f.repo").onRef("i.number", "=", "f.number").onRef("i.head_oid", "=", "f.head"))
    .select(["f.repo", "f.number"]).distinct()
    .where(kx.refIn(db, "f", keys.map((k) => [k.repo, k.number] as const)))
    .where((eb) => eb.or(names.flatMap((n) => [eb("f.path", "=", n), eb("f.path", "like", `%/${n}`)]))), { label: "deps.prsTouching" });
  return new Set(rows.map((r) => refOf(r.repo, Number(r.number))));
}

/** A stored request to find an item's links again after a mirror write (relink_requests). */
export type RelinkRequest = { id: number; repo: string; number: number; kinds: string; head: string | null; why: string | null; at: string };

/**
 * Stores relink requests; returns their ids in order. Call inside the mirror write. Inside a pipelined write the insert is deferred
 * and the ids are filled once it was sent (read them in afterCommit).
 */
export async function addRelinkRequests(db: Db, rows: readonly Omit<RelinkRequest, "id">[]): Promise<number[]> {
  if (!rows.length) return [];
  const q = queryDb(db);
  const ids: number[] = [];
  const insert = (part: readonly Omit<RelinkRequest, "id">[]) => q.k.insertInto("main.relink_requests").values(part.map((r) => ({ ...r }))).returning("id");
  for (const part of kx.batches(rows)) {
    if (q.defers()) await q.defer(q.k.with("ins", () => insert(part)).selectFrom("ins").select("ins.id"), { onRows: (got) => { ids.push(...got.map((r) => Number(r.id)).sort((a, b) => a - b)); } });
    else ids.push(...(await q.all(insert(part))).map((r) => Number(r.id)).sort((a, b) => a - b));
  }
  return ids;
}

/** The requests stored before `before`, oldest first, at most `limit`. */
export async function loadRelinkRequests(db: Db, before: string, limit: number): Promise<RelinkRequest[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.relink_requests").selectAll().where("at", "<", before).orderBy("id").limit(limit), { label: "deps.loadRelinkRequests" });
  return rows.map((r) => ({ ...r, id: Number(r.id), number: Number(r.number) }));
}

/** Deletes requests whose links were found: bookkeeping rows named by id, a row write. */
export async function removeRelinkRequests(db: Db, ids: readonly number[]): Promise<void> {
  if (!ids.length) return;
  const q = queryDb(db);
  const parts = kx.batches(ids);
  await retryRows(db, () => atomically(db, parts.length, async () => {
    for (const part of parts) await q.run(q.k.deleteFrom("main.relink_requests").where(kx.inList(db, "id", [...part], "bigint")));
  }));
}
