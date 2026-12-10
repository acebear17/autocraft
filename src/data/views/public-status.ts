// reads: mirror.items, mirror.repos, control.tracked_repos, item.item_state, triage.classifications, security.security_findings, security.security_quiet_prs, review.review_posts, merge.merges, merge.merge_batch_prs, merge.merge_batches
// The read models of src/public/status.ts: what the anonymous views (Discord, the PR status comment) learn about items and counts. Every
// statement filters the security cases the public must not see in SQL unless the caller asks for them (`withHidden`).
import type { Eb } from "../../db/kx.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import type { Db } from "../../db/index.ts";
import { quietPrExpr, findingPrExpr } from "../security/fragments.ts";
import { hasSecurityVerdict } from "../triage/fragments.ts";
import { mergedByUs, inMergedBatch } from "../merge/fragments.ts";
import { resolveKeys } from "../keys.ts";
import type { PublicStatsFacts, PublicStatusRow, QueueMember } from "./types.ts";

/** Names of the tracked repos that are public, sorted. */
export async function loadPublicRepoNames(db: Db): Promise<string[]> {
  const q = queryDb(db);
  return (await q.all(q.k.selectFrom("main.tracked_repos as t").innerJoin("main.repos as r", "r.name", "t.name").select("t.name")
    .where((eb) => eb(eb.fn("lower", ["r.visibility"]), "=", "public")).orderBy("t.name"))).map((r) => r.name);
}

/** The security cases an anonymous viewer must not see: a quiet fix PR, any finding's fix PR, an item the classifier flagged or a label marks as security. */
function hidden(db: Db, eb: Eb, repo: string, number: string, labels: string) {
  const array = eb.case().when(kx.jsonValid(db, labels)).then(eb.ref(labels)).else(eb.val("[]")).end();
  const t = kx.schemaEb(eb);
  return eb.or([
    quietPrExpr(eb, repo, number),
    findingPrExpr(eb, repo, number),
    hasSecurityVerdict(db, eb, repo, number),
    eb.exists(t.selectFrom(kx.jsonEach(db, array, "l")).select(eb.lit(1).as("one")).where((e) => kx.like(db, e.fn("lower", ["l.value"]), e.val("%security%")))),
  ]);
}

/** The items of `refs` an anonymous viewer may see: mirrored and not a security case (the rule of `hidden`). One statement per 10,000 refs. */
export async function loadPublicItems(db: Db, refs: { repo: string; number: number }[]): Promise<Set<string>> {
  const out = new Set<string>();
  const q = queryDb(db);
  for (const part of kx.chunks(refs)) {
    const rows = await q.all(q.k.selectFrom("main.items as i").innerJoin(resolveKeys(db, part, "k"), (j) => j.onRef("k.repo", "=", "i.repo").onRef("k.number", "=", "i.number"))
      .select(["i.repo", "i.number"]).where((eb) => eb.not(hidden(db, eb, "i.repo", "i.number", "i.labels"))), { label: "views.loadPublicItems" });
    for (const r of rows) out.add(`${r.repo}#${r.number}`);
  }
  return out;
}

/** The queue's rows of one repo (or of several): open PRs whose merge the item core has queued and that are not asking a person. */
function queuedPrs(db: Db, repos: string[], withHidden: boolean) {
  const q = queryDb(db);
  return q.k.selectFrom("main.item_state as s")
    .innerJoin("main.items as i", (j) => j.onRef("i.repo", "=", "s.repo").onRef("i.number", "=", "s.number"))
    .where(kx.inList(db, "s.repo", repos)).where("s.kind", "=", "pr").where("i.state", "=", "OPEN")
    .where("s.merge_head", "is not", null).where(kx.inList(db, "s.state", ["working", "waiting"]))
    .$if(!withHidden, (b) => b.where((eb) => eb.not(hidden(db, eb, "s.repo", "s.number", "i.labels"))));
}

/**
 * The item core's facts the step mapping reads for `refs`, and the queue members of `repos` (for place and length). The queue
 * is read only when `queue` is true. `withHidden`: the queue counts the security cases too (the PR status comment does).
 */
export async function loadPublicStatusRows(db: Db, refs: readonly { repo: string; number: number }[], repos: string[], o: { withHidden: boolean; queue?: boolean }): Promise<{ rows: PublicStatusRow[]; queue: QueueMember[] }> {
  const q = queryDb(db);
  const wantQueue = o.queue ?? true;
  if (!refs.length && !wantQueue) return { rows: [], queue: [] };
  const [rows, members] = await db.together(() => Promise.all([
    refs.length ? q.all(q.k.selectFrom("main.items as i").innerJoin(resolveKeys(db, [...refs], "kk"), (j) => j.onRef("kk.repo", "=", "i.repo").onRef("kk.number", "=", "i.number"))
      .leftJoin("main.item_state as s", (j) => j.onRef("s.repo", "=", "i.repo").onRef("s.number", "=", "i.number"))
      .select((eb) => ["i.repo", "i.number", "i.kind", "i.title", "i.url", "i.state", "s.state as core", "s.wait_kind", "s.merge_head",
        hidden(db, eb, "i.repo", "i.number", "i.labels").as("hidden")])) : Promise.resolve([]),
    wantQueue ? q.all(queuedPrs(db, repos, o.withHidden).select(["s.repo", "s.number", "s.merge_queued_at", "s.red_main", "s.weight", "s.started_at"])) : Promise.resolve([]),
  ]));
  return {
    rows: rows.map((r) => ({
      repo: r.repo, number: r.number, kind: r.kind === "pr" ? "pr" : "issue", title: r.title ?? "", url: r.url, state: r.state, core: r.core, waitKind: r.wait_kind,
      queued: r.merge_head !== null, hidden: !!r.hidden,
    })),
    queue: members.map((m) => ({ repo: m.repo, number: m.number, rank: { redMain: m.red_main !== null, weight: Number(m.weight), startedAt: m.started_at ?? m.merge_queued_at ?? "" } })),
  };
}

/** Counts of the public repos `repos`: open items by kind, PRs merged since `since30`, reviews posted since `since7` and queue lengths, security cases left out. */
export async function loadPublicStats(db: Db, repos: string[], o: { since7: string; since30: string }): Promise<PublicStatsFacts> {
  if (!repos.length) return { open: [], merged: [], reviews: [], queues: [] };
  const q = queryDb(db);
  const [open, merged, reviews, queues] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("main.items as i").select((eb) => ["i.repo", "i.kind", eb.fn.countAll<number>().as("n")])
      .where(kx.inList(db, "i.repo", repos)).where("i.state", "=", "OPEN").where("i.kind", "in", ["issue", "pr"])
      .where((eb) => eb.not(hidden(db, eb, "i.repo", "i.number", "i.labels"))).groupBy(["i.repo", "i.kind"])),
    q.all(q.k.selectFrom("main.items as i")
      .select((eb) => ["i.repo", "i.number", "i.created_at", "i.merged_at", eb.or([mergedByUs(eb, "i.repo", "i.number"), inMergedBatch(eb, "i.repo", "i.number")]).as("ours")])
      .where(kx.inList(db, "i.repo", repos)).where("i.state", "=", "MERGED").where("i.kind", "=", "pr").where("i.merged_at", ">=", o.since30)
      .where((eb) => eb.not(hidden(db, eb, "i.repo", "i.number", "i.labels")))
      .$narrowType<{ merged_at: string }>()),
    q.all(q.k.selectFrom("main.review_posts as rp")
      .innerJoin("main.items as i", (j) => j.onRef("i.repo", "=", "rp.repo").onRef("i.number", "=", "rp.number"))
      .select((eb) => ["rp.repo", eb.fn.countAll<number>().as("n")])
      .where(kx.inList(db, "rp.repo", repos)).where("rp.posted_at", ">=", o.since7)
      .where((eb) => eb.not(hidden(db, eb, "i.repo", "i.number", "i.labels"))).groupBy("rp.repo")),
    q.all(queuedPrs(db, repos, false).select((eb) => ["s.repo", eb.fn.countAll<number>().as("n")]).groupBy("s.repo")),
  ]));
  return {
    open: open.map((r) => ({ repo: r.repo, kind: r.kind === "pr" ? "pr" : "issue", n: Number(r.n) })),
    merged: merged.map((r) => ({ repo: r.repo, number: r.number, ours: !!r.ours, mergedAt: r.merged_at, openedAt: r.created_at })),
    reviews: reviews.map((r) => ({ repo: r.repo, n: Number(r.n) })),
    queues: queues.map((r) => ({ repo: r.repo, n: Number(r.n) })),
  };
}
