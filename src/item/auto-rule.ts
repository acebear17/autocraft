// The automatic merge rule's intake (design 2.4): an idle PR that nobody started and that meets the rule (a small or medium
// bug fix or infra change by a whitelisted contributor, labelled without an unsure referee or a needs-decision flag, no
// duplicate, the repo's switch and the global switch on, and a head that changes none of the content a person looks at first:
// README, brand files, CI and build configuration, third-party links, src/core/sensitive.ts) gets `auto-eligible` while a
// Task Runner that opted in for the repo can review it. The classify step sends it after new verdicts; the sweep sends it again, which covers a runner opting in, a
// switch going on and a tier changing. The event is keyed by the head, so one head is taken up once. Every later head of a PR
// the rule approved is checked again before its merge (PrFacts.sensitive, next()).
import type { Db } from "../db/index.ts";
import { freshConfig, loadTrackedRepos, SETTINGS } from "../data/control/index.ts";
import { itemsInStates, loadItemRows } from "../data/item/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import { classifyRun, loadDupeState, loadSettled, prDuplicates } from "../data/triage/index.ts";
import { tierKey, tiersOf } from "../whitelist.ts";
import { autoEligible, sizeOf } from "../core/rules.ts";
import { sensitiveReader, type SensitiveRead } from "../core/sensitive-read.ts";
import { refereeClosed } from "../classify/settled.ts";
import { isCarryBranch, itemId, type ItemKey } from "./contract.ts";
import { emit } from "./events.ts";
import { loadFactsMany } from "./facts.ts";

/** The idle PRs of `repos` (every tracked repo that is on when absent) that meet the rule's own criteria now. */
export async function autoRuleCandidates(db: Db, o: { repos?: string[] } = {}): Promise<{ item: ItemKey; head: string }[]> {
  if (!(await freshConfig(db, [SETTINGS.pipelineEnabled.name])).pipelineEnabled) return [];
  const tracked = await loadTrackedRepos(db, o.repos);
  const repos = [...tracked.values()].filter((r) => r.on).map((r) => r.name).sort();
  const out: { item: ItemKey; head: string }[] = [];
  const run = await classifyRun(db);
  for (const repo of repos) {
    const idle = await itemsInStates(db, ["idle"], { repo });
    if (!idle.length) continue;
    const rows = await loadItemRows(db, idle);
    const keys = idle.filter((k) => {
      const r = rows.get(itemId(k));
      return r?.kind === "pr" && r.goal === null && r.started === null && r.approved === null && r.parked === null;
    });
    if (!keys.length) continue;
    const prs = await loadItems(db, keys, "pr");
    const open = keys.filter((k) => {
      const p = prs.get(itemId(k));
      // A PR on a carry branch is AutoCraft's own: it takes work only from the PR it carries (ItemEvent `carried`), never from the rule.
      return p?.state === "OPEN" && Number(p.is_draft ?? 0) !== 1 && !!p.head_oid && !!p.author && !isCarryBranch(p.head_ref);
    });
    if (!open.length) continue;
    const [settled, tiers, dupes] = await Promise.all([
      loadSettled(db, open, run),
      tiersOf(db, open.map((k) => ({ login: prs.get(itemId(k))!.author!, id: prs.get(itemId(k))!.author_id ?? null }))),
      loadDupeState(db, { repo }).then(prDuplicates),
    ]);
    for (const k of open) {
      const p = prs.get(itemId(k))!;
      const s = settled.get(itemId(k));
      const ok = autoEligible({
        label: s?.label ?? null, size: sizeOf((p.additions ?? 0) + (p.deletions ?? 0)), tier: tiers.get(tierKey({ login: p.author!, id: p.author_id ?? null })) ?? "not",
        labelUnsure: !!s && s.status === "settled" && !!s.referee && !s.referee.sure && refereeClosed(s.referee),
        needsDecisionFlag: !!s?.flags.includes("needs decision"), duplicates: dupes.get(itemId(k)),
      });
      if (ok) out.push({ item: k, head: p.head_oid! });
    }
  }
  return out;
}

const readSensitive = sensitiveReader();

/**
 * Sends `auto-eligible` for each candidate a ready opted-in Task Runner can review now and whose head has no sensitive-content
 * reason (the reducer takes up nothing else, and a sent key is not sent again). A head whose diff or files could not be read
 * waits for the next sweep. Nothing while the core is off. Returns how many were sent.
 */
export async function emitAutoEligible(db: Db, now: string, o: { repos?: string[]; sensitive?: SensitiveRead } = {}): Promise<number> {
  if (!(await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) return 0;
  const candidates = await autoRuleCandidates(db, o);
  if (!candidates.length) return 0;
  const facts = await loadFactsMany(db, candidates.map((c) => c.item), now);
  const ready = candidates.filter((c) => facts.get(itemId(c.item))?.runner.review?.ready === true);
  const read = o.sensitive ?? readSensitive;
  const clean: typeof ready = [];
  for (const c of ready) {
    const reasons = await read(c.item.repo, c.item.number, c.head);
    if (Array.isArray(reasons) && reasons.length === 0) clean.push(c);
  }
  const events = clean.map((c) => ({ item: c.item, at: now, key: `auto-eligible:${c.head}`, kind: "auto-eligible" as const }));
  if (events.length) await emit(db, ...events);
  return events.length;
}
