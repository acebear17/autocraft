// The GitHub App's own record of its webhook deliveries (`GET /app/hook/deliveries`, newest first), read by the runner on a loop
// of its own (every few seconds while a delivery failed recently, src/runner/runner.ts deliveryTick) and by each sync run as a
// backstop. A delivery this server did not take (any answer but a 2xx: the receiver was restarting, the gateway or the edge in
// front of it failed or refused it, a timeout) is asked for again, up to three attempts in all, so a missed change and a missed
// command in a comment both arrive late instead of never. Any delivery that did not succeed also makes the next sync run poll
// GitHub (src/mirror.ts pollReason, through sync_state.deliveries_failed_at), because what it named is not in the mirror.
//
// Comment commands arrive only by webhook, so a failed delivery the check skips is a command lost for good. The checkpoint
// (sync_state.deliveries_checked_at) therefore moves only up to the oldest failed delivery a check left for later (past the
// per-check cap, or a redelivery request that failed), and the next check reads the list back to it.
import type { AppSecrets } from "../dash/server/config.ts";
import { loadRedeliveries, loadSyncState, noteRedelivery, saveSyncState } from "../data/mirror/index.ts";
import type { Db } from "../db/index.ts";
import { appJwt, callPage, GITHUB_API } from "./app.ts";
import { redeliverWebhook } from "./write.ts";
import { metered, noteCount, noteUnits, WEBHOOK_FAILED_PREFIX } from "../db/path-meter.ts";

/** `id` is the exact decimal text: GitHub delivery ids exceed 2^53, which a JS number rounds. */
export type Delivery = { id: string; guid: string; delivered_at: string; status_code: number; event: string };
/** Parses a deliveries list body, keeping each delivery's `id` as its exact source text. */
export function parseDeliveries(text: string): unknown {
  // The lib typings lack the reviver's third argument (Node 24: `context.source`, the number's literal text).
  const reviver = (key: string, value: unknown, context?: { source?: string }): unknown =>
    key === "id" && typeof value === "number" && context?.source ? context.source : value;
  return JSON.parse(text, reviver as (key: string, value: unknown) => unknown);
}
/** One page of the list; `next` is the next page's cursor, null on the last page. */
export type DeliveryPage = { deliveries: Delivery[]; next: string | null };

/**
 * Deliveries newer than this may still be in flight; the next check looks at them. GitHub gives up on a delivery after 10 seconds,
 * and the list shows its result a moment later.
 */
const SETTLE_MS = 12_000;
/** How far back the first check looks. */
const FIRST_LOOK_MS = 3600_000;
/** Attempts of one delivery, the first included, after which it is left alone. */
const MAX_ATTEMPTS = 3;
/** Redeliveries one check asks for at most, oldest first; the rest wait for the next check. */
const MAX_REDELIVER = 20;
/** A redelivery GitHub accepted whose new attempt is not in the list by then is given up. */
const ARRIVE_MS = 10 * 60_000;
/** GitHub keeps deliveries three days; the record of a redelivery is kept as long. */
const KEPT_MS = 3 * 86_400_000;
const PAGE = 100;
/** Pages one check reads at most; deliveries older than the last of them are not checked. */
const MAX_PAGES = 50;

const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
/** The second before `t`: a checkpoint there keeps a delivery at `t` in the next check's span, which starts after it. */
const before = (t: string): string => iso(Date.parse(t) - 1000);
const ok = (d: Delivery): boolean => d.status_code >= 200 && d.status_code < 300;
/** A delivery's status as the log shows it. */
const statusText = (code: number): string => (code ? String(code) : "no answer");

export type DeliveryCheck = {
  /** Deliveries in the checked span that never succeeded. */
  failed: number;
  redelivered: number;
  /** False when the pages read did not reach back to the last check: deliveries may have failed unseen. */
  covered: boolean;
};

export type DeliveryDeps = {
  list?: (cursor: string | null) => Promise<DeliveryPage>;
  redeliver?: (d: Delivery) => Promise<void>;
  log?: (line: string) => void;
};

/**
 * Checks the deliveries since the last check and asks for the failed ones again: one `delivery-check` round (src/db/path-meter.ts),
 * which also counts the failed deliveries it found by status (`webhook-failed:<status>`) for the health check.
 */
export async function checkDeliveries(db: Db, app: AppSecrets, now = Date.now(), deps: DeliveryDeps = {}): Promise<DeliveryCheck> {
  return await metered(db, "delivery-check", async () => {
    noteUnits(1);
    return await check(db, app, now, deps);
  });
}

async function check(db: Db, app: AppSecrets, now: number, deps: DeliveryDeps): Promise<DeliveryCheck> {
  const log = deps.log ?? console.log;
  const list = deps.list ?? (async (cursor: string | null): Promise<DeliveryPage> => {
    const r = await callPage(GITHUB_API, cursor ?? `/app/hook/deliveries?per_page=${PAGE}`, appJwt(app), parseDeliveries);
    return { deliveries: Array.isArray(r.body) ? (r.body as Delivery[]) : [], next: r.next };
  });
  const redeliver = deps.redeliver ?? ((d: Delivery) => redeliverWebhook({ db, login: "webhook-check" }, { app, id: d.id, guid: d.guid, event: d.event }));
  let since = (await loadSyncState(db)).deliveries_checked_at ?? iso(now - FIRST_LOOK_MS);
  const until = iso(now - SETTLE_MS);

  const seen: Delivery[] = [];
  let covered = false;
  let cursor: string | null = null;
  for (let pages = 0; pages < MAX_PAGES && !covered; pages++) {
    const page = await list(cursor);
    const valid = page.deliveries.filter((d) => typeof d?.guid === "string" && typeof d.delivered_at === "string");
    seen.push(...valid);
    covered = !page.next || valid.some((d) => d.delivered_at <= since);
    cursor = page.next;
  }
  // A span left unread leaves no trace in the checkpoint, which moves past it: the sync's next check would see it covered.
  const gap = !covered && seen.length > 0;
  if (gap) {
    const oldest = seen.reduce((a, d) => (d.delivered_at < a ? d.delivered_at : a), seen[0]!.delivered_at);
    log(`webhook deliveries: more than ${MAX_PAGES} pages since ${since}; those before ${oldest} are not checked`);
    if (before(oldest) > since) since = before(oldest);
  }

  const attempts = new Map<string, Delivery[]>();
  for (const d of seen) attempts.set(d.guid, [...(attempts.get(d.guid) ?? []), d]);
  // The deliveries whose latest attempt falls in the span, oldest first: a redelivery shows up again as a new attempt with a later time.
  const failedInSpan = [...attempts.values()]
    .map((all) => all.sort((a, b) => b.delivered_at.localeCompare(a.delivered_at)))
    .filter((all) => all[0]!.delivered_at > since && all[0]!.delivered_at <= until && !all.some(ok))
    .sort((a, b) => a[0]!.delivered_at.localeCompare(b[0]!.delivered_at));
  const asked = await loadRedeliveries(db, failedInSpan.map((all) => all[0]!.guid));

  // Where the next check starts: the end of the span, or just before the oldest delivery this check left for later.
  let checkpoint = until;
  const holdAt = (t: string): void => {
    if (t < checkpoint) checkpoint = t;
  };
  const nowIso = iso(now);
  let failed = 0;
  let redelivered = 0;
  /** The latest status of each failed delivery, by status: the log line names them, so a pattern (an edge refusing, timeouts) shows. */
  const statuses = new Map<string, number>();
  /** The same, for the failure counts (src/db/path-meter.ts): a delivery counts once, at its first failed attempt, and not on a check that leaves it for the next. */
  const counted = new Map<string, number>();
  for (const all of failedInSpan) {
    const latest = all[0]!;
    const row = asked.get(latest.guid);
    if (row?.asked_at && row.asked_at > latest.delivered_at) {
      // Asked for again and accepted, the new attempt not listed yet: the next check looks for it, for a while.
      if (Date.parse(row.asked_at) > now - ARRIVE_MS) holdAt(before(row.asked_at));
      else log(`webhook delivery ${latest.guid} (${latest.event}): its redelivery never showed up; not sent again`);
      continue;
    }
    failed++;
    const status = statusText(latest.status_code);
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
    // Every answer but a 2xx is sent again, a 4xx too: an edge in front of the receiver may refuse a delivery the receiver would take.
    const tries = Math.max(all.length, 1 + (row?.asked ?? 0));
    const count = (): void => {
      if (tries === 1) counted.set(status, (counted.get(status) ?? 0) + 1);
    };
    if (tries >= MAX_ATTEMPTS) {
      log(`webhook delivery ${latest.guid} (${latest.event}) failed with ${status}; not sent again`);
      continue;
    }
    if (redelivered >= MAX_REDELIVER) {
      // Left for the next check, which counts it.
      holdAt(before(latest.delivered_at));
      continue;
    }
    // A refused redelivery is noted too (noteRedelivery), so the next check sees the delivery as tried again and does not count it.
    count();
    let accepted = false;
    try {
      await redeliver(latest);
      accepted = true;
      redelivered++;
    } catch (e) {
      log(`webhook redelivery ${latest.guid}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      holdAt(before(latest.delivered_at));
    }
    await noteRedelivery(db, latest.guid, accepted, nowIso, iso(now - KEPT_MS));
  }
  await saveSyncState(db, { deliveries_checked_at: checkpoint > since ? checkpoint : since, ...(failed || gap ? { deliveries_failed_at: nowIso } : {}) });
  for (const [status, n] of counted) noteCount(`${WEBHOOK_FAILED_PREFIX}${status}`, n);
  if (failed) {
    const codes = [...statuses].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([code, n]) => `${n}× ${code}`).join(", ");
    log(`webhook deliveries: ${failed} failed (${codes}), ${redelivered} asked for again`);
  }
  return { failed, redelivered, covered };
}
