// A Guarded value without running the guard, for tests of the write functions themselves.
import type { ActionKind, Guarded, GuardedRepo, Want } from "../src/github/guard.ts";

export const guarded = <K extends ActionKind = "merge">(repo: string, number: number, head: string, action: Want<K> = { kind: "merge" } as Want<K>): Guarded<K> => ({ repo, number, head, action, as: "app" }) as unknown as Guarded<K>;

/** A repo-level grant without running the guard. */
export const G = (repo: string): GuardedRepo => ({ scope: "repo", need: null, repo, as: "app" }) as unknown as GuardedRepo;
