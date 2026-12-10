import type { Api } from "../client";
import type { RepoSwitch, User } from "../types";
import { NOW } from "./fixtures";

/** Tracked repos that start switched on; every other tracked repo starts off. */
const ON = new Set(["photocraft", "designcraft", "filmcraft", "pdfcraft", "craft-libs"]);

// One store across role switches, so the repo list, the repo page, the settings and the item pages agree.
const store = new Map<string, { on: boolean; by: string | null; at: string | null }>();
const entry = (repo: string) => {
  let e = store.get(repo);
  if (!e) store.set(repo, (e = ON.has(repo) ? { on: true, by: "ochre-fox", at: new Date(NOW - 3 * 86400_000).toISOString() } : { on: false, by: null, at: null }));
  return e;
};

/** Whether a tracked repo's switch is on. */
export const repoOnMock = (repo: string): boolean => entry(repo).on;

export const mayFlipMock = (me: User, repo: string): boolean => me.role === "operator" || me.runRepos.includes(repo);

export function createRepoSwitchMock(me: User, changed: () => void): Pick<Api, "repoSwitch"> {
  const view = (repo: string): RepoSwitch => ({ repo, ...entry(repo), mayFlip: mayFlipMock(me, repo) });
  const later = <T>(v: T) => new Promise<T>((r) => setTimeout(() => r(v), 120));
  return {
    repoSwitch: {
      get: (repo) => later(view(repo)),
      async set(repo, on) {
        if (!mayFlipMock(me, repo)) throw new Error(`${me.login} has no write access to ${repo}.`);
        const e = entry(repo);
        if (e.on !== on) Object.assign(e, { on, by: me.login, at: new Date().toISOString() });
        changed();
        return later(view(repo));
      },
    },
  };
}
