// Home on the new core: the caller's inbox, delayed waits, per-repo counts and the runs in flight. GET /api/v2/home
import { loadInboxItems, loadLabelCounts, loadLiveTasks, loadRepoCounts, loadWaitingItems, loadCards, loadLatestRuns } from "../../../data/views/core-items.ts";
import { views } from "../../../item/view.ts";
import { unreadNotes } from "../../../data/item/index.ts";
import { countFreshRunners } from "../../../data/runners/index.ts";
import type { Req } from "../../types.ts";
import { visibleRepos } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { questionShape, reader, refOf, veilEntry, veiled } from "./common.ts";
import type { HomeResponse } from "./shapes.ts";

const LIST = 20;
const WAITING_SCAN = 200;
const RUNNING = 100;

export async function get(db: Db, req: Req): Promise<HomeResponse> {
  const repos = await visibleRepos(db, req);
  const r = await reader(db, req);
  const [inboxKeys, waitingKeys, counts, perRepo, live, noteRows, connected] = await Promise.all([
    loadInboxItems(db, repos, req.user.login, LIST), loadWaitingItems(db, repos, WAITING_SCAN), loadLabelCounts(db, repos), loadRepoCounts(db, repos), loadLiveTasks(db, repos, RUNNING),
    unreadNotes(db, req.user.login, repos), countFreshRunners(db, Date.now()),
  ]);
  const notesShown = noteRows.filter((n) => !veiled(r, n.item)).slice(0, LIST);
  const keys = [...inboxKeys, ...waitingKeys, ...notesShown.map((n) => n.item)];
  const [vs, cards, runs] = await Promise.all([views(db, keys), loadCards(db, keys), loadLatestRuns(db, live.filter((t) => t.state === "running").map((t) => t.id))]);
  const entry = (k: { repo: string; number: number }) => veilEntry(r, vs.get(refOf(k))!, cards.get(refOf(k)));
  const inbox: HomeResponse["inbox"] = [];
  for (const k of inboxKeys) {
    const v = vs.get(refOf(k));
    if (v?.question && !veiled(r, k)) inbox.push({ item: k, ...entry(k), question: questionShape(v.question) });
  }
  const notes: HomeResponse["notes"] = [];
  for (const n of notesShown) if (vs.get(refOf(n.item))) notes.push({ item: n.item, ...entry(n.item), note: { from: n.from, text: n.text, at: n.at } });
  const delayed: HomeResponse["delayed"] = [];
  for (const k of waitingKeys) {
    if (vs.get(refOf(k))?.delayed && delayed.length < LIST) delayed.push({ item: k, ...entry(k) });
  }
  const byRepo = new Map<string, HomeResponse["repos"][number]>(repos.map((repo) => [repo, { repo, queued: 0, working: 0, asking: 0, waiting: 0 }]));
  for (const c of perRepo) {
    const row = byRepo.get(c.repo);
    if (!row) continue;
    if (c.state === "working") row.working += c.n;
    else if (c.state === "asking") row.asking += c.n;
    else row.waiting += c.n;
  }
  for (const t of live) if (t.state === "queued") {
    const row = byRepo.get(t.item.repo);
    if (row) row.queued += 1;
  }
  const running: HomeResponse["running"] = [];
  let onRunners = 0;
  const perRunner = new Map<string, number>();
  for (const t of live) {
    if (t.state !== "running") continue;
    const runner = runs.get(t.id)?.runner?.login ?? null;
    running.push({ taskId: t.id, item: t.item, kind: t.kind, runner: r.staff ? runner : null, since: runs.get(t.id)?.claimedAt ?? t.createdAt });
    if (runner !== null) onRunners++;
    if (runner !== null && r.staff) perRunner.set(runner, (perRunner.get(runner) ?? 0) + 1);
  }
  return { counts, inbox, notes, delayed, repos: [...byRepo.values()], running,
    runners: [...perRunner].map(([login, n]) => ({ login, runs: n })), runnerCount: r.staff ? { connected, runs: onRunners } : { connected: 0, runs: 0 } };
}
