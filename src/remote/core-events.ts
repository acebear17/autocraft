// The item core's re-checks for Task Runner changes (design 5.1, wait `runner`): a runner that comes online or goes
// offline, and a user's opt-in settings. Items waiting on that login's runner, or on any runner for a repo, are re-run, so
// their wait names the runner as it is now. Claims themselves are made by the task step (src/runner/core-steps.ts).
import type { Db } from "../db/index.ts";
import { refs, type RecheckKey } from "../item/contract.ts";
import { emit } from "../item/events.ts";
import { loadTrackedRepos, readConfig, SETTINGS } from "../data/control/index.ts";
import { runnersGoneStale } from "../data/runners/index.ts";

/** A login's runners or settings changed: re-run the items waiting on that login's runner and on any runner of a tracked repo. */
export async function runnerChanged(db: Db, login: string): Promise<void> {
  try {
    const repos = [...(await loadTrackedRepos(db)).keys()];
    const keys: RecheckKey[] = [{ kind: "runner", ref: refs.login(login) }, ...repos.map((r): RecheckKey => ({ kind: "runner", ref: refs.repo(r) }))];
    await emit(db, { kind: "runner-changed", login, at: new Date().toISOString(), keys });
  } catch (e) {
    // The sweep re-runs every waiting item: a lost re-check is a delay.
    console.error(`core: runner re-check for ${login} not sent: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * A runner that stops reporting sends nothing, so the runner maintenance calls this each pass: every login with a runner whose
 * last status went stale since the pass before (`from`, `to`] is re-checked, and its waiting items read offline. A login seen by
 * two passes, or by two dashboards, is re-checked twice, which changes nothing.
 */
export async function staleRunnersChanged(db: Db, from: number, to: number): Promise<void> {
  if (to <= from || !(await readConfig(db, [SETTINGS.coreV2.name])).coreV2) return;
  const logins = new Map((await runnersGoneStale(db, from, to)).map((l) => [l.toLowerCase(), l]));
  for (const login of logins.values()) await runnerChanged(db, login);
}
