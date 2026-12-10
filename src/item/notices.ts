// Overdue notices (design 2.6, 5.1): a wait past its bound that a person can end tells that person. A runner wait tells the
// approver (else the person whose own runner it waits for) at most once a day; an access wait tells the person who must
// sign in once per stretch of waiting. One notice per holder lists all of their items. Other waits have no person who can
// end them: the row reads Delayed and health counts it. The sweep emits these (src/runner/core-steps.ts sweepStep).
import { itemId, runsAs, type ItemKey, type ItemRow } from "./contract.ts";
import { delayed } from "./line.ts";
import type { Effect } from "../effects/contract.ts";
import { t } from "../i18n/index.ts";

/** Items named in one notice; the rest are counted. */
const LISTED = 10;

type Held = { item: ItemKey; since: string };

/** The notify effects for the waiting rows at `now`. Each effect's key makes it the one notice of its holder for the day (runner) or the stretch (access). Pure. */
export function overdueNotices(rows: ItemRow[], now: string): Effect[] {
  const runner = new Map<string, Held[]>();
  const access = new Map<string, Held[]>();
  for (const row of rows) {
    const w = row.wait;
    if (row.state !== "waiting" || !w || !delayed(w, now, null)) continue;
    const held: Held = { item: row.item, since: w.since };
    if (w.kind === "runner") {
      const login = runsAs(row) ?? w.detail.login;
      if (login) runner.set(login, [...(runner.get(login) ?? []), held]);
    } else if (w.kind === "access") {
      access.set(w.detail.login, [...(access.get(w.detail.login) ?? []), held]);
    }
  }
  const out: Effect[] = [];
  const day = now.slice(0, 10);
  for (const [login, held] of [...runner].sort(([a], [b]) => a.localeCompare(b))) {
    const xs = ordered(held);
    out.push({
      item: xs[0]!.item, as: null, key: `notify:runner:${login}:${day}`, kind: "notify", login,
      text: t("{items} wait for a Task Runner that may take their work, the longest since {since}. Connect your Task Runner, or let it take these repos.", { items: listOf(xs), since: xs[0]!.since.slice(0, 16).replace("T", " ") }),
    });
  }
  for (const [login, held] of [...access].sort(([a], [b]) => a.localeCompare(b))) {
    const xs = ordered(held);
    out.push({
      item: xs[0]!.item, as: null, key: `notify:access:${login}:${xs[0]!.since}`, kind: "notify", login,
      text: t("{items} wait for you to sign in to AutoCraft, so that their writes run as you.", { items: listOf(xs) }),
    });
  }
  return out;
}

const ordered = (xs: Held[]): Held[] => [...xs].sort((a, b) => a.since.localeCompare(b.since) || itemId(a.item).localeCompare(itemId(b.item)));

function listOf(xs: Held[]): string {
  const named = xs.slice(0, LISTED).map((x) => itemId(x.item)).join(", ");
  return xs.length > LISTED ? t("{named} and {n} more", { named, n: xs.length - LISTED }) : named;
}
