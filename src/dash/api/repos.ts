// The Repos page, and what waits for the reader: open questions addressed to them and notes to them they have not read
// (GET /api/maintain/repos, /api/maintain/asked).
import type { MaintainRepo } from "../../../web/src/api/types.ts";
import * as control from "../../data/control/index.ts";
import { liveCountsByRepo, openQuestionsFor, unreadNotes } from "../../data/item/index.ts";
import * as mirror from "../../data/mirror/index.ts";
import type { Db } from "../../db/index.ts";
import { mayRunRepo } from "../repo-access.ts";
import type { Req } from "../types.ts";
import { allVisibleRepos } from "./visible.ts";
import { reader, veiled } from "./v2/common.ts";

const WEEK_MS = 7 * 24 * 3600 * 1000;
const FAR = "9999-12-31";

/** What waits for the reader, for the sidebar: open questions addressed to them and unread notes to them on items they see (as Home); `count` is both. */
export async function asked(db: Db, req: Req): Promise<{ count: number; questions: number; notes: number }> {
  const [questions, rows, r] = await Promise.all([openQuestionsFor(db, req.user.login), allVisibleRepos(db, req).then((repos) => unreadNotes(db, req.user.login, repos)), reader(db, req)]);
  const notes = rows.filter((n) => !veiled(r, n.item));
  return { count: questions.length + notes.length, questions: questions.length, notes: notes.length };
}

/** The Repos page, for every role. Counts and switches are the reader's visible tracked repos; only who may act differs. */
export async function repos(db: Db, req: Req): Promise<MaintainRepo[]> {
  const names = await allVisibleRepos(db, req);
  if (!names.length) return [];
  const since = new Date(Date.now() - WEEK_MS).toISOString();
  const [tracked, open, mergedWeek, live, trips] = await db.together(() => Promise.all([
    control.loadTrackedRepos(db, names),
    mirror.countItems(db, { repos: names, states: ["OPEN"] }, "repo"),
    mirror.countItems(db, { repos: names, mergedBetween: [since, FAR] }, "repo"),
    liveCountsByRepo(db, names),
    control.loadTrips(db, { keys: names.map((n) => `merge:${n}`) }),
  ]));
  const out: MaintainRepo[] = [];
  for (const r of [...tracked.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const c = live.get(r.name);
    const key = `merge:${r.name}`;
    const canRun = await mayRunRepo(req.user, r.name);
    const trip = trips.get(key);
    out.push({ name: r.name, on: r.on, canRun, trips: trip ? [{ key, text: trip.reason, canResume: canRun }] : [], open: open.get(r.name) ?? 0, started: c?.started ?? 0, waiting: c?.waiting ?? 0, mergedWeek: mergedWeek.get(r.name) ?? 0 });
  }
  return out;
}
