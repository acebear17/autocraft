// The merge queue on the new core: each repo's merge order from queueOf() with the item's view, its train's cars, what the PRs in no
// car wait for, the PRs ejected in the last day and the last landed cars. GET /api/v2/queue?repo=
import { loadCards } from "../../../data/views/core-items.ts";
import { loadItemRows } from "../../../data/item/index.ts";
import { itemId, WEIGHT_DEFAULT, type ItemKey } from "../../../item/contract.ts";
import { views } from "../../../item/view.ts";
import { queueOf } from "../../../merge/adapter.ts";
import { loadEjections, loadLandedCars, loadTrain } from "../../../data/merge/index.ts";
import { carFeeds, checksSummary, waitText } from "../../../merge/car-feed.ts";
import { carLinesWithCi, closeWaitNow } from "../../../merge/queue-view.ts";
import { loadLandingHistory, planLandings } from "../../../merge/landing.ts";
import type { CarCheck } from "../../../merge/train/types.ts";
import type { Req } from "../../types.ts";
import { visibleRepos } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { reader, refOf, veilEntry, veiled } from "./common.ts";
import type { QueueCheckShape, QueueEntryShape, QueueResponse, QueueWaitShape } from "./shapes.ts";

const LANDED_SHOWN = 3;
const EJECTED_FOR_MS = 24 * 3600_000;

const PASSED = new Set(["success"]);
const SKIPPED = new Set(["skipped", "neutral"]);
/** A stored check as the page shows it: a cancelled or timed-out one counts as failed; one waiting for approval as pending. */
function checkState(c: CarCheck): QueueCheckShape["state"] {
  if (c.status !== "completed") return c.status === "in_progress" ? "running" : "pending";
  if (PASSED.has(c.conclusion ?? "")) return "passed";
  if (SKIPPED.has(c.conclusion ?? "")) return "skipped";
  return c.conclusion === "action_required" ? "pending" : "failed";
}

export async function get(db: Db, req: Req): Promise<QueueResponse> {
  const all = await visibleRepos(db, req);
  const only = req.query.get("repo");
  const repos = only ? all.filter((r) => r === only) : all;
  const r = await reader(db, req);
  const now = new Date();
  const out: QueueResponse["repos"] = [];
  for (const repo of repos) {
    const queue = await queueOf(db, repo);
    // Car members stay queued until they land, so a repo with an empty queue has no car to show.
    if (!queue.entries.length) {
      out.push({ repo, entries: [], cars: [], wait: null, next: null, ejected: [], landed: [] });
      continue;
    }
    const keys = queue.entries.map((e) => e.item);
    const [vs, cards, rows, train, ejections, landedCars] = await Promise.all([
      views(db, keys), loadCards(db, keys), loadItemRows(db, keys), loadTrain(db, repo),
      loadEjections(db, repo, { since: new Date(now.getTime() - EJECTED_FOR_MS).toISOString() }), loadLandedCars(db, repo, LANDED_SHOWN),
    ]);
    const entries: QueueEntryShape[] = [];
    queue.entries.forEach((e, i) => {
      const v = vs.get(refOf(e.item));
      if (!v) return;
      const row = rows.get(itemId(e.item));
      const quiet = veiled(r, e.item);
      const { title, author, url, githubState, draft, createdAt, updatedAt, line, label, delayed } = veilEntry(r, v, cards.get(refOf(e.item)));
      // A veiled entry keeps only its place: who approved it, its weight, head and car stay blank.
      entries.push({
        title, author, url, githubState, draft, createdAt, updatedAt, item: e.item, place: i + 1, line, label, delayed,
        ...(quiet
          ? { approver: null, weight: WEIGHT_DEFAULT, head: "", batch: null, redMain: false, alone: [] }
          : { approver: e.approver, weight: e.rank.weight, head: e.head, batch: v.queue?.batch ?? null, redMain: e.rank.redMain, alone: (e.alone ?? []).map((a) => a.text) }),
        refused: r.staff && !quiet ? row?.mergeRefused?.reason ?? null : null,
      });
    });
    // As in its entry, a veiled PR's car is not shown: it is left out of the cars' members, and out of the ejected and landed lists.
    const quiet = new Set(queue.entries.filter((e) => veiled(r, e.item)).map((e) => e.item.number));
    const [{ lines, ciMs }, closeWait, history] = await Promise.all([carLinesWithCi(db, train, now, true), closeWaitNow(db, queue, train, now), loadLandingHistory(db, repo)]);
    const plan = planLandings({ now, ciMs, landed: history, cars: lines, wait: closeWait });
    const cars = lines.map((c) => ({
      id: c.id, index: c.index, of: c.of, state: c.state, phase: c.phase, pr: c.pr, prUrl: c.prUrl, members: c.members.filter((n) => !quiet.has(n)),
      minutesLeft: c.minutesLeft, ciEndsAt: c.ciEndsAt, failedJob: c.failedJob, openedAt: c.openedAt, ciStartedAt: c.ciStartedAt,
      checks: c.checks.map((k): QueueCheckShape => ({ name: k.name, role: k.role, state: checkState(k), startedAt: k.startedAt, completedAt: k.completedAt, url: k.url })),
      wait: c.wait, waitText: `${waitText(c.wait)}; checks: ${checksSummary(c.checks)}`, feed: c.feed.filter((f) => f.number === null || !quiet.has(f.number)),
      lands: plan.cars.get(c.id) ?? null, alone: c.members.some((n) => quiet.has(n)) ? null : c.alone,
    }));
    const wait: QueueWaitShape | null = closeWait === null ? null
      : closeWait.close ? { kind: "now", until: null }
      : closeWait.wait ? { kind: closeWait.wait.kind, until: closeWait.wait.until ?? null } : null;
    // Ejected and landed PRs have left the queue: their titles come from the mirror's cards.
    const gone: ItemKey[] = [...ejections.map((x) => ({ repo, number: x.number })), ...landedCars.flatMap((c) => c.members.map((m) => ({ repo, number: m.number })))]
      .filter((k) => !veiled(r, k));
    const goneCards = await loadCards(db, gone);
    const titleOf = (number: number): string => goneCards.get(refOf({ repo, number }))?.title ?? "";
    // The newest ejection of a PR is the one shown; one that did not remove the failure (`wrong`) sent the PR back to the queue.
    const ejectedBy = new Map(ejections.filter((x) => x.outcome !== "wrong" && !veiled(r, { repo, number: x.number })).map((x) => [x.number, x] as const));
    const ejected = [...ejectedBy.values()].sort((a, b) => b.at.localeCompare(a.at)).map((x) => ({ item: { repo, number: x.number }, title: titleOf(x.number), at: x.at, reason: x.reason }));
    const landedFeeds = await carFeeds(db, repo, landedCars);
    const landed = landedCars.map((c) => ({
      id: c.id, pr: c.pr?.number ?? null, prUrl: c.pr?.url ?? null, at: c.updatedAt,
      feed: (landedFeeds.get(c.id) ?? []).filter((f) => f.number === null || !veiled(r, { repo, number: f.number })),
      members: c.members.filter((m) => !veiled(r, { repo, number: m.number })).map((m) => ({ item: { repo, number: m.number }, title: titleOf(m.number) })),
    }));
    out.push({ repo, entries, cars, wait, next: plan.next, ejected, landed });
  }
  return { repos: out };
}
