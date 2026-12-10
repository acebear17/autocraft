// The item core's `main-ci` event (design 4.4): once per default-branch head that settles red (with its failing tests, as
// main_ci_failures stores them) or green, after the poll stored it. Its re-check opens the repo's red-main PR, or closes it, and
// re-plans the items that wait for the default branch (ci `main:<repo>`). A new head whose CI has not ended sends `main-moved`
// first, which re-plans those items too: a PR red only with an older head's failures goes on without waiting for that CI.
import type { Db } from "../db/index.ts";
import { freshConfig, SETTINGS } from "../data/control/index.ts";
import { failuresFrom, failuresKey, loadMainFailuresOf, type MainFailures } from "../data/merge/index.ts";
import { loadDecidingHeads, loadLatestMainHeads, loadSettledRedFailureRows } from "../data/mirror/index.ts";
import { emitOn } from "../item/events.ts";
import { failuresOf } from "../item/facts.ts";
import { refs, type Event, type FailingTest } from "../item/contract.ts";
import { ghExec, type Gh } from "../github/gh.ts";
import { settledFrom } from "./index.ts";
import { recordMainFailures, UNREAD_BOUND_MS } from "./no-new.ts";

/** The head and colour each repo's event was last sent for in this process; a restart sends each once more (the re-check is idempotent). */
const sent = new Map<string, string>();
/** The head each repo's `main-moved` was last sent for in this process, likewise. */
const moved = new Map<string, string>();
/** When this process first found a red head's logs unread, by `repo@sha`. */
const unreadSince = new Map<string, number>();

/**
 * Sends `main-ci` for each repo whose settled head (or its colour) differs from the one last sent. A red head's failing tests
 * are read first (recordMainFailures); while its logs cannot be read the event waits for the next poll, and past
 * UNREAD_BOUND_MS it goes with no tests named. Sends `main-moved` for each repo whose latest head (the one the item facts
 * compare with) differs from the one last sent and has not settled. Returns how many events were sent.
 *
 * One read of every repo's deciding heads, latest head and the stored failures of its settled red head; the logs of red heads
 * whose failures are not read yet (a GitHub read each, then one read of what they stored); one write that puts every event in
 * the item core's inbox, which applies them after the call returns. `coreOn`: the caller read the core's switch and found it on.
 */
export async function emitMainCi(db: Db, o: { gh?: Gh; nowMs?: number; coreOn?: boolean; log?: (line: string) => void } = {}): Promise<number> {
  if (!o.coreOn && !(await freshConfig(db, [SETTINGS.coreV2.name])).coreV2) return 0;
  const nowMs = o.nowMs ?? Date.now();
  const at = new Date(nowMs).toISOString();
  const gh = o.gh ?? ghExec;
  const [deciding, latest, failureRows] = await db.together(() => Promise.all([loadDecidingHeads(db, []), loadLatestMainHeads(db), loadSettledRedFailureRows(db)]));
  const settled = settledFrom(deciding, nowMs);
  let stored = failuresFrom<MainFailures>(failureRows);
  const events: Event[] = [];
  const marks: (() => void)[] = [];
  for (const [repo, head] of latest) {
    const sha = head.head_sha;
    if (moved.get(repo) === sha) continue;
    marks.push(() => moved.set(repo, sha));
    if (settled.get(repo)?.sha === sha) continue;
    events.push({ kind: "main-moved", repo, head: sha, at, keys: [{ kind: "ci", ref: refs.main(repo) }] });
  }
  // The red heads whose logs are read now: those first sent before all their checks ended (checks that failed since are read
  // into the stored set), and those not sent yet whose failures are not read.
  const fresh: string[] = [];
  for (const [repo, head] of settled) {
    if (!head.red) continue;
    const state = stored.get(failuresKey(repo, head.sha))?.state;
    const again = sent.get(repo) === `${head.sha}:red`;
    if (again ? state !== "read" : state === "read" || state === "gone") continue;
    try {
      await recordMainFailures(db, gh, repo, head.sha, new Date(nowMs));
    } catch (e) {
      // As a log not read yet: the next poll asks again.
      o.log?.(`main-ci: failures of ${repo}@${head.sha.slice(0, 8)}: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      continue;
    }
    if (!again) fresh.push(repo);
  }
  if (fresh.length) {
    const read = await loadMainFailuresOf(db, fresh.map((repo) => [repo, settled.get(repo)!.sha] as const));
    stored = new Map([...stored, ...read]);
  }
  for (const [repo, head] of settled) {
    const mark = `${head.sha}:${head.red ? "red" : "green"}`;
    if (sent.get(repo) === mark) continue;
    let failing: FailingTest[] = [];
    if (head.red) {
      const f = stored.get(failuresKey(repo, head.sha));
      const key = `${repo}@${head.sha}`;
      if (f?.state === "read") failing = failuresOf(f.keys);
      else if (f?.state !== "gone") {
        const since = unreadSince.get(key) ?? unreadSince.set(key, nowMs).get(key)!;
        if (nowMs - since < UNREAD_BOUND_MS) continue;
      }
      unreadSince.delete(key);
    }
    events.push({ kind: "main-ci", repo, head: head.sha, red: head.red, failing, at, keys: [{ kind: "ci", ref: refs.main(repo) }] });
    marks.push(() => sent.set(repo, mark));
  }
  if (events.length) await db.write(() => emitOn(db, events), { pipeline: true, afterCommit: "background" });
  for (const m of marks) m();
  return events.length;
}
