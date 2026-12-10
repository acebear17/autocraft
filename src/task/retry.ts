// The one retry rule (design 3.5): infra failures 1–3 at a head retry after 1, 5, 15 minutes and do not count as tries; the
// fourth is wait infra, which ends at INFRA_SAME_MAX ends of a task in a row with one error or INFRA_GIVE_UP_MAX since the newest
// outcome, stop that went on, or stop counted as a failed work try, or since the ends of a task that ended at the bound, by
// asking a person `cannot` (infra-repeats), and for a queued or running task a new head or command
// (a new `triesSince`) does not reset that count; an ask past the bound, after the question before it was cleared, is marked
// `retried`, so a layer recovery does not end it again; an end that found no room (NO_ROOM) counts toward neither
// (a call given back by its bound Task Runner, or a report lost with its session after a restart, retries at
// once and counts as neither); a fault of AutoCraft's own (FaultEnd) waits for new code at once and counts as neither. Work
// failures start try 2 at once in a fresh session; two at one head ask failed-twice. A diff that could not be read backs off
// on the infra series and its third failure at one head asks cannot. A session stopped at its progress limits
// goes on once per task from its workspace; the task's next stop is a work failure. A source over its size limit holds the
// task queued with no backoff and counts as nothing: the item's wait ends when the limit covers it or the head moves. So does a
// commit AutoCraft's clone lacks objects of after a repair: the item's wait ends when the head moves. And so does a toolchain
// image that lacks packages the CI gate installs: the item's wait ends when the toolchain's image changes, and a failure on the
// new image holds again rather than entering the infra series. T1.7.
import type { Tries } from "../item/contract.ts";
import { scrub } from "../runner/scrub.ts";
import { DIFF_UNREAD_MAX, GIVEN_BACK, INFRA_BACKOFF_MS, NO_ROOM, REPORT_LOST, INFRA_FAILURES_MAX, INFRA_GIVE_UP_MAX, INFRA_SAME_MAX, infraErrorKey, STOPS_CONTINUED_MAX, WORK_TRIES_MAX, type FailedEnd, type FaultEnd, type InfraEnd, type RetryDecision, type SourceSizeEnd, type CloneIncompleteEnd, type PackagesMissingEnd, type StoppedEnd, type UnreadEnd } from "./contract.ts";

/**
 * The rule for a run that ended without a usable outcome: `end` is the run's end (outcome `failed`, infra, or a progress
 * stop), or `trigger-holds` for a nothing-to-do whose trigger still holds. `tries` are the counts at the head before this run;
 * `stopsWentOn`: the task's earlier progress stops that a later run went on from (StoppedEnd.wentOn). `taskId`: the run's task,
 * which goes on with the same-error streak only when the streak is its own or carried (Tries.sameInfra). Pure.
 */
export function retryRule(tries: Tries, end: FailedEnd | InfraEnd | StoppedEnd | FaultEnd | UnreadEnd | SourceSizeEnd | CloneIncompleteEnd | PackagesMissingEnd | { end: "trigger-holds" }, now: string, stopsWentOn = 0, taskId?: number): RetryDecision {
  // A source over its size limit is the commit's and the setting's: another try at the same head and limit is refused again.
  if (end.end === "source-size") return { type: "hold" };
  // So is a commit AutoCraft's clone still lacks objects of after a repair: another try at the same head fails the same way.
  if (end.end === "clone-incomplete") return { type: "hold" };
  // And a toolchain image that lacks packages the CI gate installs: build pods cannot install them, so only a new image helps.
  if (end.end === "packages-missing") return { type: "hold" };
  // AutoCraft's own fault: no layer failed and no retry series helps; the task waits for a deploy (queuedHold).
  if (end.end === "fault") return { type: "fault" };
  // A diff neither GitHub nor git gives is this item's, not a layer's: it backs off on the infra series and then asks a person.
  if (end.end === "unread") {
    const n = (tries.unread ?? 0) + 1;
    if (n >= DIFF_UNREAD_MAX) return { type: "cannot", block: { rule: "diff-unread", detail: unreadText(end.head, end.error) } };
    return { type: "backoff", until: new Date(Date.parse(now) + INFRA_BACKOFF_MS[n - 1]!).toISOString(), infraFailures: tries.infra };
  }
  // A call its bound Task Runner gave back (the runner went offline, asleep or not ready) says nothing about the task or a layer:
  // it is bound again at once to a runner that can take it, without a backoff and without counting toward wait infra.
  // So is a report a restart lost whose session no longer holds it: the task tries again at once, from the item as it is.
  if (end.end === "infra" && end.layer === "runner" && (end.error.startsWith(GIVEN_BACK) || end.error.startsWith(REPORT_LOST))) return { type: "backoff", until: now, infraFailures: tries.infra };
  if (end.end === "infra") {
    const n = tries.infra + 1;
    // No room for the call or build is capacity, which a retry later finds: it never ends the task.
    if (!end.error.startsWith(NO_ROOM)) {
      const s = tries.sameInfra;
      const same = s !== undefined && s.key === infraErrorKey(end.error) && (taskId === undefined || s.taskId === taskId || s.carries === true) ? s.n + 1 : 1;
      // The backoff series and the overall count start fresh after a task that ended at the bound (triesAt). The next task's
      // first end reaches the bound only through the carried same-error streak, when that already held INFRA_SAME_MAX - 1.
      const all = (tries.infraBound ?? 0) + 1;
      if (same >= INFRA_SAME_MAX || all >= INFRA_GIVE_UP_MAX) {
        // Past the bound, the streak carried over a question already cleared: this ask is the one after its extra try.
        const retried = same > INFRA_SAME_MAX || all > INFRA_GIVE_UP_MAX;
        return { type: "cannot", block: { rule: "infra-repeats", detail: infraRepeatsText(end, same >= INFRA_SAME_MAX ? same : all, same >= INFRA_SAME_MAX), layer: end.layer, ...(retried && { retried: true as const }) } };
      }
    }
    if (n >= INFRA_FAILURES_MAX) return { type: "infra", layer: end.layer, infraFailures: n };
    return { type: "backoff", until: new Date(Date.parse(now) + INFRA_BACKOFF_MS[n - 1]).toISOString(), infraFailures: n };
  }
  if (end.end === "stopped" && stopsWentOn < STOPS_CONTINUED_MAX) return { type: "continue" };
  const why = end.end === "trigger-holds" ? "nothing to do, but the reason it ran still holds" : end.end === "stopped" ? stoppedWhy(end) : end.why;
  const n = tries.work + 1;
  if (n >= WORK_TRIES_MAX) return { type: "failed-twice", tries: n, why };
  return { type: "retry-now", try: n + 1, note: `Try ${n} failed: ${why}` };
}

/**
 * What an end past the infra bound says in its `cannot` question: how many runs ended so, and the newest one's layer and error.
 * The question is posted where everyone reads it, and an error can quote a path from the commit or a host's own paths, which
 * scrub keeps (it hides credentials and only this process's home directory): absolute paths show as `<path>`.
 */
function infraRepeatsText(end: InfraEnd, n: number, same: boolean): string {
  return `${n} runs of this task ended on the ${end.layer} layer${same ? " with the same error" : ""}, the last with: ${publicError(end.error)}`;
}

/** An infra error as public text: one line, credentials hidden, absolute paths replaced. */
export function publicError(error: string): string {
  return scrub(error.replace(/\s+/g, " ").trim()).replace(/(?<![\w:/.~-])\/[\w.@+-]+(?:\/[\w.@+-]*)*/g, "<path>").slice(0, 300);
}

/** What a diff that could not be read at `head` says, in the item's wait and its `cannot` question. */
export function unreadText(head: string, error: string): string {
  return `The diff at ${head.slice(0, 7)} could not be read: ${error}`;
}

/** Why a progress stop that does not go on failed the try, by whether the run that stopped had gone on from an earlier stop. */
function stoppedWhy(end: StoppedEnd): string {
  const limit = end.limit === "idle" ? "it showed no progress for too long" : "it reached the time limit of a session";
  return end.fromStop
    ? `the session went on from an earlier stop and was stopped again because ${limit}: ${end.error}`
    : `the session was stopped because ${limit}, and this task went on from such a stop once already: ${end.error}`;
}

/** Counts after a new head, a new instruction or an answer at `since`: both reset. */
export function resetTries(head: string | null, since: string | null): Tries {
  return { head, since, work: 0, infra: 0 };
}
