// Which tracked repos the pipeline works, and which build tasks it runs: one rule per kind of work. Pure.

/**
 * What a repo is in scope for. The repo's switch gates AutoCraft's automatic work only: what a person started, approved or asked for
 * runs whatever it says.
 * - `work`: the steps on items, the merge steps among them; its switch is on, or a workflow is live in it;
 * - `cards`: what people asked for one by one, closes and the action cards of conversations; as `work`, or a close is due in it;
 * - `cleanup`: taking back what the pipeline left in it, and the last word on what it did; every tracked repo;
 * - `builds`: build tasks and merge batches of items nobody started or asked for work on; the switch.
 */
export type ScopeFor = "work" | "cards" | "cleanup" | "builds";

/** A tracked repo: its switch, whether a workflow is live in it and whether a close a person asked for is due. */
export type RepoScope = { on: boolean; live: boolean; close: boolean };

/** `r` undefined: the repo is not tracked. */
export function repoInScope(r: RepoScope | undefined, what: ScopeFor): boolean {
  if (!r) return false;
  switch (what) {
    case "builds": return r.on;
    case "work": return r.on || r.live;
    case "cards": return r.on || r.live || r.close;
    case "cleanup": return true;
  }
}

/**
 * Whether a build task for `refs` (its PR, or the members of its batch) runs: in a repo that is on, or when every item it is for is
 * a person's work (`started`: loadStartedRefs with `asked`, started items and items with a live task a person asked for).
 */
export const taskInScope = (r: Pick<RepoScope, "on"> | undefined, refs: readonly string[], started: ReadonlySet<string>): boolean =>
  !!r?.on || (refs.length > 0 && refs.every((ref) => started.has(ref)));

/** Why AutoCraft does no automatic work in a repo whose switch is off, as a person reads it. */
export const repoOffText = (repo: string): string => `Automatic work is off for ${repo}`;
