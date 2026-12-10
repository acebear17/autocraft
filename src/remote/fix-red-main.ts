// Each user's "Fix red main" opt-in for their Task Runners (runners user settings, `fix_red_main` and `fix_red_main_repos`): the runners
// take the CI fix of a red-main PR (src/item/red-main-pr.ts) on the chosen repos, or on every repo when none is chosen, also under
// Manual only and whatever their My repos and tasks, and nothing else through it (src/runner/core-route.ts). A repo still needs Fix red
// main approved (src/data/control/mainfix-approval.ts), and the user write permission there. No row means off.
import { runnerChanged } from "./core-events.ts";
import type { Db } from "../db/index.ts";
import { loadUserSettings, saveUserSettings, type UserSettings } from "../data/runners/index.ts";

/** The opt-in as the settings reply shows it: `repos` empty means every repo. */
export type FixRedMain = { on: boolean; repos: string[] };

const of = (s: UserSettings): FixRedMain => ({ on: s.fixRedMain, repos: s.fixRedMainRepos });

export async function userFixRedMain(db: Db, login: string): Promise<FixRedMain> {
  return of((await loadUserSettings(db, [login])).get(login.toLowerCase())!);
}

/** Whether the settings' opt-in covers every one of `repos` (at least one). Pure. */
export const fixRedMainCovers = (s: Pick<UserSettings, "fixRedMain" | "fixRedMainRepos">, repos: readonly string[]): boolean =>
  s.fixRedMain && repos.length > 0 && (!s.fixRedMainRepos.length || repos.every((r) => s.fixRedMainRepos.includes(r)));

/** A value from a request body, checked: a boolean; throws with the reason otherwise. */
export function parseFixRedMain(raw: unknown): boolean {
  if (typeof raw !== "boolean") throw new Error("fixRedMain must be true or false");
  return raw;
}

/** Stores the user's switch and repos (checked with parseRepos); a change is audited. */
export async function setUserFixRedMain(db: Db, login: string, patch: { on?: boolean; repos?: string[] }): Promise<FixRedMain> {
  const saved = await saveUserSettings(db, login, { fixRedMain: patch.on, fixRedMainRepos: patch.repos }, login);
  await runnerChanged(db, login);
  return of(saved);
}
