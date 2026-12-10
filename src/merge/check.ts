// The "AutoCraft merge" check run. In a repo whose merge check is on (repo setting `merge_check`), AutoCraft posts it as success
// on the exact commit it lands right before the merge train's fast-forward (a car's tip, or a car of one's PR head), keeps
// it in progress with the item's place in the queue or its current step while the item is approved for merge, and completes it
// neutral with the reason once the item leaves the queue. A ruleset that requires the check from the app lets only AutoCraft
// merge. Every write goes through src/github/write.ts with the app's installation token, which is what a ruleset pins.
import type { Db } from "../db/index.ts";
import { guardRepo, type Guarded, type GuardedRepo } from "../github/guard.ts";
import { ghCheckRun, httpStatus, type Writer } from "../github/write.ts";
import { exec as realExec, type Exec, type ExecResult } from "../github/exec.ts";
import { rateLimited } from "../github/unsent.ts";
import { REPO_SETTINGS, listSettings, loadTrackedRepos, saveSettings, setting, settingKey } from "../data/control/index.ts";
import { anyOpenMergeCheck, clearMergeCheckUnseen, landedCarTips, loadMergeCheck, loadMergeChecks, mergeCheckCandidates, mergeLaneHeld, mergeCheckDueRepos, saveMergeCheck, touchMergeCheck, saveMergeCheckDenied, type MergeCheckCandidate, type MergeCheckRow, type MergeCheckStatus } from "../data/merge/index.ts";
import { recordWithSettle } from "../github/write.ts";
import { enqueue, type OutboxBatch } from "../effects/outbox.ts";
import { pendingEffects } from "../data/effects/index.ts";
import { loadItemRow } from "../data/item/index.ts";
import { loadHeldLeaseKeys } from "../data/jobs/index.ts";
import { queueLease } from "../runner/leases.ts";
import type { Effect, EffectRow } from "../effects/contract.ts";
import { AUTO_RULE, itemId, MERGE_CHECK_NAME, type ItemKey, type View } from "../item/contract.ts";
import { views } from "../item/view.ts";
import { QUEUE_EXACT } from "../prstatus/status.ts";
import { t } from "../i18n/index.ts";
import { envVar } from "../env.ts";
import { itemPath } from "../../web/src/lib/links.ts";
import { openDb } from "../db/open.ts";

export { MERGE_CHECK_NAME };

// Read when called: this module and the settings registry load each other through the merge mechanics.
const def = () => REPO_SETTINGS.mergeCheck;
const ACTOR = "merge-check";
const clip = (s: string, n = 200): string => { const one = s.replace(/\s+/g, " ").trim(); return one.length > n ? `${one.slice(0, n - 1)}…` : one; };

/** Whether the repo's merge check is on. */
export async function mergeCheckOn(db: Db, repo: string): Promise<boolean> {
  return def().read(await setting(db, settingKey(def().name, repo))) as boolean;
}

/** The repos whose merge check is on, read in one query. */
export async function mergeCheckRepos(db: Db): Promise<Set<string>> {
  return (await checkRepos(db)).on;
}

/**
 * The repos whose merge check is on, and the repos whose merge queue runs dry (src/merge/dry-run.ts), from one read of the settings.
 * A dry run writes nothing to GitHub, so the checks of its items are left as they are until it is turned off.
 */
async function checkRepos(db: Db): Promise<{ on: Set<string>; dry: Set<string> }> {
  const rows = await listSettings(db, { scope: "repo" });
  const where = (d: typeof REPO_SETTINGS.mergeCheck | typeof REPO_SETTINGS.mergeDryRun): Set<string> =>
    new Set(rows.filter((r) => r.def === d && r.repo !== null && d.read(r.value ?? undefined)).map((r) => r.repo!));
  return { on: where(def()), dry: where(REPO_SETTINGS.mergeDryRun) };
}

/** Turns the repo's merge check on or off, audited as `merge-check-setting`. Returns false when nothing changed. */
export async function setMergeCheck(db: Db, by: string, repo: string, on: boolean): Promise<boolean> {
  if (!(await loadTrackedRepos(db, [repo])).has(repo)) throw new Error(`${repo} is not tracked`);
  if ((await mergeCheckOn(db, repo)) === on) return false;
  await saveSettings(db, [{ key: def().name, repo, value: on ? "on" : null }], by, { action: "merge-check-setting", target: repo, details: { on } });
  if (!on) await clearMergeCheckUnseen(db, repo);
  return true;
}

/** The item page the check links to; null when the dashboard's address is not set. */
export function detailsUrl(repo: string, number: number): string | null {
  const base = envVar("BASE_URL")?.replace(/\/+$/, "");
  return base ? `${base}${itemPath(repo, number)}` : null;
}

// ---- the success right before AutoCraft's own merge ---------------------------------------------------------------------

/** Whether the check went up; `denied`: GitHub refused the app (no Checks: write permission, or no installation on the repo). */
export type CheckPosted = { ok: true } | { ok: false; denied: boolean; reason: string };

/** A refusal that only a change of the app's permissions or installation clears: one per instance, not per item. */
export const appDenied = (r: ExecResult): boolean => (httpStatus(r) === 403 && !rateLimited(`${r.stderr} ${r.stdout}`)) || /^app identity:/.test(r.stderr);

/** The wait line of a merge whose check could not be posted because GitHub refused the app. */
export const DENIED_REASON = `the GitHub App needs the Checks: write permission (and an installation on the repository) to post the "${MERGE_CHECK_NAME}" check`;

/**
 * Posts the check as success on `head` of PR `number` (an item, or a batch PR at its tip) under the merge's own grant: right before
 * the merge call, so a ruleset that requires the check lets exactly that commit merge. Never throws: a failure is returned, and the
 * merge waits for the next try.
 */
export async function postMergeSuccess(db: Db, w: Writer, g: Guarded<"merge"> | GuardedRepo, exec: Exec, o: { repo: string; number: number; head: string; text: string; details?: Record<string, unknown> }): Promise<CheckPosted> {
  try {
    const prev = await loadMergeCheck(db, o.repo, o.number);
    const r = await send(db, w, g, exec, "merge-check", prev, { repo: o.repo, number: o.number, head: o.head, status: "success", text: o.text, final: false }, o.details ?? {});
    return r === true ? { ok: true } : r;
  } catch (e) {
    return { ok: false, denied: false, reason: clip(String((e as Error).message ?? e), 300) };
  }
}

/** The line of a check put back in progress after a success whose merge did not go through. */
const reopenText = (): string => t("Not merged yet: AutoCraft tries again");

/**
 * Puts the check back in progress on `head` after a merge call that did not merge, so the success posted for it does not leave
 * the ruleset's gate open on that commit for anyone's merge. Never throws: a failure is only logged, returns false, and the row
 * stays success. The status pass (wantedCheck, whose sweep picks up such a row) and the next train pass (src/merge/train/land.ts
 * landedAlready) put the check back in progress then.
 */
export async function reopenMergeCheck(db: Db, w: Writer, g: Guarded<"merge"> | GuardedRepo, exec: Exec, o: { repo: string; number: number; head: string; details?: Record<string, unknown> }, log: (line: string) => void = console.log): Promise<boolean> {
  try {
    const prev = await loadMergeCheck(db, o.repo, o.number);
    const r = await send(db, w, g, exec, "merge-check-update", prev, { repo: o.repo, number: o.number, head: o.head, status: "in_progress", text: reopenText(), final: false }, o.details ?? {});
    if (r === true) return true;
    log(`  ${o.repo}#${o.number}: the "${MERGE_CHECK_NAME}" check could not be put back in progress: ${r.reason}`);
  } catch (e) {
    log(`  ${o.repo}#${o.number}: the "${MERGE_CHECK_NAME}" check could not be put back in progress: ${clip(String((e as Error).message ?? e))}`);
  }
  return false;
}

/** The check AutoCraft wants on an item now; `final`: no write after it (merged, closed, the repo's check turned off, or a success on a landed commit). */
export type WantedCheck = { head: string; status: MergeCheckStatus; text: string; final: boolean };

/** The one line of an item in the queue: its car with the CI minutes left, its place, its batch, or its current step. */
export function queueText(v: Pick<View, "public" | "label"> & { queue: View["queue"] }): string {
  const q = v.queue;
  // The check run is public on GitHub: the state's public form, never its runner or infrastructure detail.
  if (!q) return clip(v.public || v.label);
  if (q.car) {
    const car = t("Car {index} in the landing queue", { index: q.car.index + (q.car.pr ? ` (#${q.car.pr.number})` : "") });
    if (q.car.minutesLeft === null) return t("{car}: CI starts", { car });
    return q.car.minutesLeft > 0 ? t("{car}: about {minutes} minutes of CI left", { car, minutes: q.car.minutesLeft }) : t("{car}: CI ends soon", { car });
  }
  return q.batch !== null ? t("In merge batch {batch}", { batch: q.batch }) : q.place <= QUEUE_EXACT ? t("#{place} in line", { place: q.place }) : t("In the landing queue");
}

/**
 * The check an item should show, or null for none. In progress at the item's head while it is approved for merge and open;
 * completed when it leaves the queue: success once merged, neutral with the reason otherwise. An item with no check posted yet
 * gets one only while it is in the queue of a repo whose check is on. A success left open on an item that is not merged (posted for
 * a merge that did not go through) goes back in progress at the commit it was posted on, never straight to neutral: a later pass
 * goes on from there as from any other open check. It is not taken back while the mirror shows the PR merged (`merged`) and the
 * item has not caught up, nor on a commit the train landed (`landed`): there it stands, and a PR queued at a newer head goes on
 * with a new check at that head.
 */
export function wantedCheck(o: { on: boolean; view: (Pick<View, "state" | "label" | "public" | "goal" | "people"> & { queue: View["queue"] }) | null; head: string; row: MergeCheckRow | null; merged?: boolean; landed?: boolean }): WantedCheck | null {
  const { view: v, row } = o;
  if (!v) return null;
  const open = row && !row.final ? row : null;
  const done = (status: MergeCheckStatus, text: string, final: boolean): WantedCheck | null => (open ? { head: open.head, status, text, final } : null);
  // Success only on the commit that merged: a check open on an earlier head completes neutral there.
  if (v.state === "merged") return open && open.head !== o.head ? done("neutral", t("Merged at a later commit"), true) : done("success", open?.status === "success" ? open.text : t("Merged"), true);
  if (open?.status === "success") {
    if (o.merged) return null;
    // The success would let anyone's merge of that commit through the ruleset.
    if (!o.landed) return { head: open.head, status: "in_progress", text: reopenText(), final: false };
    const newer = wantedCheck({ ...o, row: null });
    return newer && newer.head !== open.head ? newer : { head: open.head, status: "success", text: open.text, final: true };
  }
  if (v.state === "closed") return done("neutral", t("Closed without merging"), true);
  if (!o.on) return done("neutral", t("The {name} check is off for this repository", { name: MERGE_CHECK_NAME }), true);
  if (v.state === "parked") return done("neutral", v.label === "Backlog" ? t("In the backlog") : v.people.heldBy ? t("On hold by {login}", { login: v.people.heldBy }) : t("On hold"), false);
  if (v.goal !== "merge" || !v.people.approvedBy) return done("neutral", t("Not approved for merge"), false);
  return { head: o.head, status: "in_progress", text: queueText(v), final: false };
}

const same = (row: MergeCheckRow | null, want: WantedCheck): boolean => !!row && row.head === want.head && row.status === want.status && row.text === want.text;

/**
 * Writes `want` over `prev`: an update of the run while it is in progress at the same commit, else a new run (a completed run is
 * not reopened). Saves the row; GitHub's refusal of the app marks the instance (health check `merge-check`).
 */
async function send(db: Db, w: Writer, g: Guarded<"merge"> | GuardedRepo, exec: Exec, action: string, prev: MergeCheckRow | null, want: WantedCheck & { repo: string; number: number }, details: Record<string, unknown>, withSettle = false): Promise<true | { ok: false; denied: boolean; reason: string }> {
  const update = prev && prev.head === want.head && prev.status === "in_progress" && prev.checkId ? prev.checkId : null;
  const r = await ghCheckRun(w, g, exec, action, {
    repo: want.repo, number: want.number, head: want.head, name: MERGE_CHECK_NAME,
    status: want.status === "in_progress" ? "in_progress" : "completed", ...(want.status === "in_progress" ? {} : { conclusion: want.status }),
    title: want.text, summary: want.text, detailsUrl: detailsUrl(want.repo, want.number), checkRunId: update,
  }, details);
  const at = new Date((w.now ?? Date.now)()).toISOString();
  if (r.code !== 0) {
    const denied = appDenied(r);
    if (denied) await saveMergeCheckDenied(db, at);
    return { ok: false, denied, reason: denied ? DENIED_REASON : clip(r.stderr || r.stdout || `exit code ${r.code}`, 300) };
  }
  const save = (): Promise<void> => saveMergeCheck(db, { repo: want.repo, number: want.number, head: want.head, checkId: r.checkRunId, status: want.status, text: want.text, final: want.final, updatedAt: at });
  if (withSettle) await recordWithSettle(save);
  else await save();
  return true;
}

// ---- in progress while queued, neutral once out ------------------------------------------------------------------------

type MergeCheckEffect = Extract<Effect, { kind: "merge-check" }>;

/**
 * Which items a pass looks at. None given: every candidate. `repos`, `items`: the candidates in those repos, and those items.
 * `changedSince`: with `items`, the candidates in the repos where a PR row changed since then. `sweep`: with `items`, the candidates
 * in the repos where a row changed after its check was written, an approved item has no open check, the repo's check went off, or
 * a check is left as success on an item that is not merged (written more than SUCCESS_GRACE_MS ago).
 */
export type CheckScope = { repos?: readonly string[]; items?: readonly ItemKey[]; changedSince?: string; sweep?: boolean };

/** How long the sweep leaves a success alone after it was written: a landing posts it right before its push. */
export const SUCCESS_GRACE_MS = 5 * 60_000;

type Wanted = { item: ItemKey; changedAt: string; row: MergeCheckRow | null; want: WantedCheck | null; view: View | null };

/** What each candidate (src/data/merge/checks.ts mergeCheckCandidates) should show, with its check as last posted and the view it was read from. */
async function wantedOf(db: Db, at: string, o: CheckScope): Promise<Wanted[]> {
  const { on, dry } = await checkRepos(db);
  const live = [...on].filter((r) => !dry.has(r));
  // Nothing to post and nothing to complete: no repo's check is on and every posted check is final.
  if (!live.length && !(await anyOpenMergeCheck(db))) return [];
  let scope: { repos?: readonly string[]; items?: readonly ItemKey[] } = o;
  if (o.changedSince !== undefined || o.sweep) {
    const before = new Date(Date.parse(at) - SUCCESS_GRACE_MS).toISOString();
    const due = await mergeCheckDueRepos(db, live, o.sweep ? { sweep: true, before } : { since: o.changedSince! });
    scope = { repos: due.filter((r) => !dry.has(r)), items: o.items ?? [] };
  }
  const cands = (await mergeCheckCandidates(db, live, scope)).filter((c) => !dry.has(c.item.repo));
  if (!cands.length) return [];
  // The check's line reads the item's state, step and place in the queue, never its history.
  const shown = await views(db, cands.map((c) => c.item), { now: at, history: false });
  const landed = await landedCarTips(db, cands.flatMap((c) => (c.row && !c.row.final && c.row.status === "success" ? [{ repo: c.item.repo, head: c.row.head }] : [])));
  return cands.map((c) => {
    const view = shown.get(itemId(c.item)) ?? null;
    return { item: c.item, changedAt: c.changedAt, row: c.row, want: wantedCheck({ on: on.has(c.item.repo), view, head: c.head, row: c.row, merged: c.merged, landed: !!c.row && landed.has(`${c.item.repo}@${c.row.head}`) }), view };
  });
}

const byPerson = (login: string | null | undefined): boolean => !!login && login !== AUTO_RULE;

/** Whether a pending effect already holds what the pass would queue. */
const samePending = (e: Effect | undefined, want: MergeCheckEffect): boolean =>
  e?.kind === "merge-check" && e.head === want.head && e.status === want.status && e.text === want.text && e.final === want.final && e.person === want.person && e.seen === want.seen;

/**
 * Right after a success was taken back: the check now blocks at that commit, but the item may have more to show (why it left the
 * queue, or a check at its newer head). Such a row is marked as not looked at since any change, so the next sweep writes it.
 */
export async function noteTakenBack(db: Db, at: string, item: ItemKey): Promise<void> {
  const [now] = await wantedOf(db, at, { items: [item] });
  if (now?.row && now.want && (now.want.head !== now.row.head || now.want.status !== now.row.status)) await touchMergeCheck(db, item.repo, item.number, { final: false, updatedAt: "" });
}

/**
 * Queues a `merge-check` effect for each item whose check should change (wantedCheck), with all its writer needs: the check,
 * whether it is final, whether a person started or approved the item, and when the check it saw was written. A check that only becomes final is marked so without a
 * write, and one that stays as it is takes the row's change as seen (so a sweep does not look at it again). An item whose pending
 * effect holds something else gets the new one, which settles the older one as superseded (src/data/effects/index.ts
 * insertEffects), so a queued write is never stale for long; one that holds the same is left as it is. A new one takes the
 * tries and wait of the write it replaces; one claimed by a run is not settled, and the new one is sent after it. The effect has no key, so the
 * same state can be queued again (after a failed or skipped write, or on a return to an earlier state). Returns how many were queued.
 */
export async function queueMergeCheckEffects(db: Db, at: string, o: CheckScope = {}): Promise<number> {
  const effects: Effect[] = [];
  const wanted = await wantedOf(db, at, o);
  const pending = wanted.length ? await pendingEffects(db, "merge-check", wanted.filter((w) => w.want).map((w) => w.item)) : new Map<string, Effect>();
  for (const { item, changedAt, row, want, view } of wanted) {
    if (!want) continue;
    let seen = row?.updatedAt ?? null;
    const waiting = pending.get(itemId(item));
    const effect: MergeCheckEffect = {
      item, as: null, key: null, kind: "merge-check", head: want.head, status: want.status, text: want.text,
      final: want.final, person: byPerson(view?.people.startedBy) || byPerson(view?.people.approvedBy), seen,
    };
    if (same(row, want)) {
      if (row!.final !== want.final || row!.updatedAt < changedAt) {
        seen = at > changedAt ? at : changedAt;
        await touchMergeCheck(db, item.repo, item.number, { final: want.final, updatedAt: seen });
        effect.seen = seen;
      }
      // A write still pending would put back what the check no longer should show: this one supersedes it, and its writer finds nothing to change.
      if (!waiting || samePending(waiting, effect)) continue;
    } else if (samePending(waiting, effect)) continue;
    effects.push(effect);
  }
  // One write for all of them: on Postgres the writer lock is taken once, not once per effect.
  return effects.length ? (await db.write(() => enqueue(db, effects, at))).length : 0;
}

/** The effect's flags; a row queued before the queue pass stored them reads them from the item's row. An in-progress write is never final. */
async function flagsOf(db: Db, e: MergeCheckEffect): Promise<{ final: boolean; person: boolean }> {
  if (e.final !== undefined && e.person !== undefined) return { final: e.final, person: e.person };
  const it = await loadItemRow(db, e.item);
  return {
    final: e.final ?? (e.status !== "in_progress" && (it?.state === "merged" || it?.state === "closed")),
    person: e.person ?? (byPerson(it?.started?.login) || byPerson(it?.approved?.login)),
  };
}

/**
 * What the outbox round's merge-check writes read alike (OutboxBatch.memo), once for the round: each item's candidate row and its
 * check as posted, in one statement. Only for an item the round sends one check of; an item with more than one reads its own
 * before each, as each write sees the check the one before it stored. Null outside a round. The round is short (a page of due
 * rows), and a write it sends over a row that moved meanwhile is corrected by the next queue pass, as one sent over a row that
 * moved during the write. An in-progress write reads the check as posted afresh (writeMergeCheck): one sent over a landing's
 * success could make the landing's push refused, which no later pass corrects.
 */
function roundReads(db: Db, batch: OutboxBatch | undefined, item: ItemKey): Promise<{ cands: Map<string, MergeCheckCandidate>; rows: Map<string, MergeCheckRow> }> | null {
  if (!batch) return null;
  const counts = new Map<string, number>();
  for (const r of batch.rows) if (r.effect.kind === "merge-check") counts.set(itemId(r.effect.item), (counts.get(itemId(r.effect.item)) ?? 0) + 1);
  if (counts.get(itemId(item)) !== 1) return null;
  return batch.memo("merge-check:rows", async () => {
    const items = [...new Map(batch.rows.filter((r) => r.effect.kind === "merge-check" && counts.get(itemId(r.effect.item)) === 1).map((r) => [itemId(r.effect.item), r.effect.item])).values()];
    const [cands, rows] = await db.together(() => Promise.all([mergeCheckCandidates(db, [...new Set(items.map((i) => i.repo))], { items }), loadMergeChecks(db, items)]));
    return { cands: new Map(cands.map((c) => [itemId(c.item), c])), rows };
  });
}

/** Why a queued write is not sent over the check as posted, or null to send it. */
function staleBy(prev: MergeCheckRow | null, e: MergeCheckEffect, queuedAt: string): string | null {
  const want = { head: e.head, status: e.status, text: e.text, final: false };
  if (same(prev, want)) return "nothing to change";
  // A completion closes the run it was queued for: one at another head now is the next queue pass's to complete.
  if (e.status !== "in_progress" && (!prev || prev.head !== e.head)) return "the check moved to another head";
  // Written after the queue pass read the check (`seen`; a row queued before it was stored: after the effect was queued): the check shows a
  // newer state than the one queued, and the next queue pass writes what is current. A check as the pass saw it is written over: a
  // reopened item, or a merge that was refused, gets its run.
  const newer = !!prev && (e.seen !== undefined ? e.seen === null || Date.parse(prev.updatedAt) > Date.parse(e.seen) : !!queuedAt && Date.parse(prev.updatedAt) >= Date.parse(queuedAt));
  if (newer && prev!.final) return "the check is final";
  if (newer && prev!.status === "success" && prev!.head === e.head) return "the check shows success at this head";
  return null;
}

/**
 * The sender of the `merge-check` effect (install it with installEffectWriters). It sends the check the queue pass stored in the
 * effect, after a read of the repo's settings and of the check as posted. It writes nothing in a repo whose merge queue runs dry,
 * and no in-progress check in a repo whose check is off or for an item that is no longer in the queue or has another head now (the
 * queue pass completes an open check). It skips the write when the check already shows it, when it completes a run at a head the
 * check no longer has, or when the check was written since the queue pass read it and is final or shows success at the effect's head
 * (a merge's success: a stale in-progress write must not take it back). The next queue pass writes what is current.
 * An in-progress write over a success at its commit takes that success back: it goes also where the check went off since and for an
 * item that left the queue or moved to another head, under a grant no switch holds, unless the mirror shows the PR merged or the
 * commit is the tip of a car recorded landed.
 */
export async function writeMergeCheck(db: Db, e: MergeCheckEffect, row: EffectRow, o: { exec?: Exec; mint?: Writer["mint"]; now?: () => Date; batch?: OutboxBatch } = {}): Promise<{ posted: boolean; skipped?: string }> {
  const { repo, number } = e.item;
  const { on, dry } = await (o.batch ? o.batch.memo("merge-check:repos", () => checkRepos(db)) : checkRepos(db));
  if (dry.has(repo)) return { posted: false, skipped: "the merge queue of this repository runs dry" };
  const shared = roundReads(db, o.batch, e.item);
  let prev: MergeCheckRow | null;
  let takesBack = false;
  if (e.status === "in_progress") {
    // The candidate is an item still approved and in the queue, or with an open check: with neither, the item left before the first write.
    const [now] = shared ? [(await shared).cands.get(itemId(e.item))] : await mergeCheckCandidates(db, [repo], { items: [e.item] });
    // The check as posted is read afresh, not from the round's read: a landing may have posted its success since, which an
    // in_progress run written over it would take back while the landing's push needs it.
    prev = shared ? await loadMergeCheck(db, repo, number) : now?.row ?? null;
    takesBack = !!prev && !prev.final && prev.status === "success" && prev.head === e.head;
    if (!takesBack) {
      if (!on.has(repo)) return { posted: false, skipped: "the check is off for this repository" };
      if (!now) return { posted: false, skipped: "the item is not in the queue" };
      if (now.head !== e.head) return { posted: false, skipped: "the item moved to another head" };
    } else if (now?.merged || (await landedCarTips(db, [{ repo, head: e.head }])).size) {
      // It may have landed since the write was queued: the success stands then.
      return { posted: false, skipped: "the commit of this success landed" };
    }
  } else prev = shared ? (await shared).rows.get(itemId(e.item)) ?? null : await loadMergeCheck(db, repo, number);
  const skipped = staleBy(prev, e, row.createdAt);
  if (skipped) return { posted: false, skipped };
  // The success a landing posted on the item's head stays while a merge pass holds the repo's queue (its merge lane, or the work
  // lease of a pass run outside the lanes): the landing puts the check back
  // in progress itself (reopenMergeCheck) when its push does not go through, and an in_progress run written here could make a
  // ruleset that requires the check refuse that push.
  if (prev && !prev.final && prev.status === "success" && prev.head === e.head && e.status === "in_progress" && (await mergePassHolds(db, repo))) {
    return { posted: false, skipped: "a merge pass is landing in this repository" };
  }
  const { final, person } = await flagsOf(db, e);
  // An item a person started or approved needs no switch for its check: their approval is the merge's. The automatic rule is not a person.
  // A status write, like the status comment: a refusal is thrown, so the outbox retries it instead of dropping the write.
  // Taking back AutoCraft's own success is cleanup instead, which no switch holds.
  const g = takesBack
    ? await guardRepo(db, repo, "close-own", "pipeline", undefined, { ...(o.batch?.reads && { reads: o.batch.reads }) })
    : await guardRepo(db, repo, "status", "pipeline", undefined, { members: [{ ok: person }], ...(o.batch?.reads && { reads: o.batch.reads }) });
  if ("refused" in g) throw new Error(g.refused);
  const w: Writer = { db, login: ACTOR, ...(o.mint ? { mint: o.mint } : {}), ...(o.now ? { now: () => o.now!().getTime() } : {}) };
  // The check as posted is stored with the effect's settle (recordWithSettle); a success taken back is stored at once, as
  // noteTakenBack reads it.
  const r = await send(db, w, g, o.exec ?? realExec, "merge-check-update", prev, { head: e.head, status: e.status, text: e.text, final, repo, number }, { run: `effect:${row.id}` }, !takesBack);
  if (r !== true) throw new Error(r.reason);
  if (takesBack) await noteTakenBack(db, (o.now?.() ?? new Date()).toISOString(), e.item);
  return { posted: true };
}

// ---- command line --------------------------------------------------------------------------------------------------------

const USAGE = "usage: merge-check [--repo R] | merge-check R on|off";

export const commands = {
  "merge-check": {
    summary: `merge-check [--repo R] | R on|off: show the repos where AutoCraft posts its "${MERGE_CHECK_NAME}" check run, or turn it on or off for R (off by default)`,
    async run(args: string[]): Promise<void> {
      const db = await openDb();
      const [a, b] = args;
      if (a && a !== "--repo" && (b === "on" || b === "off") && args.length === 2) {
        const changed = await setMergeCheck(db, "cli", a, b === "on");
        console.log(`${a}: merge check ${b}${changed ? "" : " (unchanged)"}`);
        return;
      }
      if (args.length && !(a === "--repo" && b && args.length === 2)) throw new Error(USAGE);
      const on = await mergeCheckRepos(db);
      const repos = b ? [b] : [...(await loadTrackedRepos(db)).keys()].sort();
      for (const r of repos) console.log(`${r}: merge check ${on.has(r) ? "on" : "off"}`);
    },
  },
};

/** Whether a merge pass holds `repo`'s queue now: its merge lane is held, or a pass outside the lanes holds the repo's work lease. */
async function mergePassHolds(db: Db, repo: string): Promise<boolean> {
  const [lane, keys] = await db.together(() => Promise.all([mergeLaneHeld(db, repo, new Date().toISOString()), loadHeldLeaseKeys(db)]));
  return lane || keys.has(queueLease(repo));
}
