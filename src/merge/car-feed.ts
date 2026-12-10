// What a merge car shows beside its checks: its timeline (oldest first) and the one line saying what it waits on now. Both are worked
// out when read, from the car's row, its stored checks, its ejections and the members' `left-car` events, so neither can go stale the
// way a stored summary can. Pure except `carFeeds`, which reads. Read by the dashboard's queue (src/dash/api/v2/queue.ts), the
// MCP tool list_merge_queue and `merge queue` (src/merge/cli.ts).
import type { Db } from "../db/index.ts";
import { loadCarLeaves, loadEjections } from "../data/merge/index.ts";
import { ciReportBoundMs } from "../item/contract.ts";
import { UNREPORTED_NOTE } from "./train/ci.ts";
import type { Car, CarCheck, Ejection } from "./train/types.ts";

/**
 * What a running car waits on, as data the page words: `building` (built, CI not started; `note` says why when it could not start),
 * `no-report` (no check reported yet; the report bound ends at `until`), `checks` (the checks in `pending` have not ended, required
 * ones first), `unreported` (the repo's required checks `names` never report on cars), `landing` (every check ended; the next pass
 * decides), `culprit` (a job failed and the train finds which PR caused it), `fixing` (a job failed with no PR named in the log, and
 * the model triage of the car, which fixes it where the fix is clear, runs in task `task`), `failed` (a job failed), `green` (it lands next).
 */
export type CarWait =
  | { kind: "building"; note: string | null }
  | { kind: "no-report"; until: string | null }
  | { kind: "checks"; pending: string[] }
  | { kind: "unreported"; names: string[] }
  | { kind: "landing" }
  | { kind: "culprit"; job: string | null }
  | { kind: "fixing"; job: string | null; task: number | null }
  | { kind: "failed"; job: string | null }
  | { kind: "green" };

const done = (c: CarCheck): boolean => c.status === "completed";

/** What the car waits on now. `phase` is the car's phase (queue-view.ts carPhase); `ciMs` the repo's CI time. Pure. */
export function waitOf(car: Pick<Car, "state" | "prAt" | "createdAt" | "summary" | "failedJob" | "fixTask">, phase: "building" | "running" | "green" | "failed" | "culprit" | "fixing", checks: readonly CarCheck[], ciMs: number): CarWait {
  if (phase === "culprit") return { kind: "culprit", job: car.failedJob };
  if (phase === "fixing") return { kind: "fixing", job: car.failedJob, task: car.fixTask };
  if (phase === "failed") return { kind: "failed", job: car.failedJob };
  if (phase === "green") return { kind: "green" };
  if (phase === "building") return { kind: "building", note: car.summary };
  const counted = checks.filter((c) => c.role !== "optional");
  if (!counted.length) {
    const until = new Date(Date.parse(car.prAt ?? car.createdAt) + ciReportBoundMs(ciMs)).toISOString();
    return { kind: "no-report", until };
  }
  const pending = counted.filter((c) => !done(c)).sort((a, b) => Number(b.role === "required") - Number(a.role === "required") || a.name.localeCompare(b.name)).map((c) => c.name);
  if (pending.length) return { kind: "checks", pending };
  if (car.summary?.startsWith(UNREPORTED_NOTE)) return { kind: "unreported", names: car.summary.slice(UNREPORTED_NOTE.length).replace(/^:\s*/, "").split(", ").filter(Boolean) };
  return { kind: "landing" };
}

/** The wait in words, for the CLI and MCP (the dashboard words it through its own translations). */
export function waitText(w: CarWait): string {
  switch (w.kind) {
    case "building": return w.note ?? "building the car";
    case "no-report": return `no check has reported yet${w.until ? `; the report bound ends at ${w.until.slice(11, 16)} UTC` : ""}`;
    case "checks": return `waiting for ${w.pending.slice(0, 3).join(", ")}${w.pending.length > 3 ? ` and ${w.pending.length - 3} more` : ""}`;
    case "unreported": return `a required check never reports on cars: ${w.names.join(", ")}`;
    case "landing": return "every check ended; the next pass lands it";
    case "culprit": return `${w.job ?? "a job"} failed; finding which PR caused it`;
    case "fixing": return `${w.job ?? "a job"} failed with no PR named in the log; ${w.task !== null ? `a model triages it in task #${w.task}` : "a model triage is asked"}`;
    case "failed": return `${w.job ?? "a job"} failed`;
    case "green": return "green; it lands next";
  }
}

/** The checks as one phrase: `3 of 5 passed, 1 running, 1 failed`. */
export function checksSummary(checks: readonly CarCheck[]): string {
  if (!checks.length) return "no check reported";
  const ok = new Set(["success", "skipped", "neutral"]);
  const passed = checks.filter((c) => done(c) && ok.has(c.conclusion ?? "")).length;
  const failed = checks.filter((c) => done(c) && !ok.has(c.conclusion ?? "")).length;
  const running = checks.length - passed - failed;
  return [`${passed} of ${checks.length} passed`, ...(running ? [`${running} running`] : []), ...(failed ? [`${failed} failed`] : [])].join(", ");
}

/**
 * One line of a car's timeline. `number`: the PR it is about; `text`: a public-safe reason or job name; `from`: the car a rebuilt or
 * split car came from.
 */
export type CarFeedEntry = {
  at: string;
  kind: "opened" | "ci-started" | "rerun" | "failed" | "left" | "ejected" | "rebuilt" | "split" | "landed" | "superseded" | "ended";
  number: number | null; text: string | null; from: number | null;
};

/** A car's timeline, oldest first. `ejections` and `leaves` are the car's own. Pure. */
export function feedOf(car: Car, ejections: readonly Ejection[], leaves: readonly { number: number; at: string; reason: string }[]): CarFeedEntry[] {
  const e = (at: string, kind: CarFeedEntry["kind"], x: Partial<Omit<CarFeedEntry, "at" | "kind">> = {}): CarFeedEntry => ({ at, kind, number: null, text: null, from: null, ...x });
  const out: CarFeedEntry[] = [e(car.createdAt, car.parentId !== null ? "rebuilt" : car.splitOf !== null ? "split" : "opened", { from: car.parentId ?? car.splitOf })];
  if (car.prAt) out.push(e(car.prAt, "ci-started"));
  if (car.firstFailedAt) out.push(e(car.firstFailedAt, "failed", { text: car.failedJob }));
  if (car.ciReruns > 0 && car.ciRerunAt) out.push(e(car.ciRerunAt, "rerun"));
  for (const x of ejections) out.push(e(x.at, "ejected", { number: x.number, text: x.reason }));
  for (const l of leaves) out.push(e(l.at, "left", { number: l.number, text: l.reason }));
  if (car.state === "merged") out.push(e(car.updatedAt, "landed"));
  else if (car.state === "superseded") out.push(e(car.updatedAt, "superseded", { text: car.summary }));
  else if (car.state === "failed" || car.state === "split") out.push(e(car.updatedAt, "ended", { text: car.summary }));
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** The timelines of `cars` (one repo's), by car id. 2 statements. */
export async function carFeeds(db: Db, repo: string, cars: readonly Car[]): Promise<Map<number, CarFeedEntry[]>> {
  if (!cars.length) return new Map();
  const since = cars.reduce((a, c) => (c.createdAt < a ? c.createdAt : a), cars[0]!.createdAt);
  const ids = cars.map((c) => c.id);
  const [ejections, leaves] = await Promise.all([loadEjections(db, repo, { since }), loadCarLeaves(db, repo, since, ids)]);
  return new Map(cars.map((c) => [c.id, feedOf(c, ejections.filter((x) => x.car === c.id), leaves.get(c.id) ?? [])] as const));
}

