// Dependency readers: what a repository's manifests say it depends on in other GitHub repositories. One reader per ecosystem
// (src/deps/cargo.ts); a reader names the files it reads at a commit and turns their text into pins. Pure.
import { cargoReader } from "./cargo.ts";

/**
 * One pin on a GitHub repository (`repo`: `owner/name`, lower case). `how`: what the manifest pins by (`default`: the
 * repository's default branch); `ref`: the rev, branch or tag as written (null for `default`); `commit`: the commit the
 * lockfile resolved it to, when it has one. `crates`: the dependency names that use the pin. `patch`: a [patch] entry
 * (it replaces a source for the whole build). `patched`: the crates a [patch] entry on the pin names, when there are any.
 */
export type DepPin = { repo: string; how: "rev" | "branch" | "tag" | "default"; ref: string | null; commit: string | null; crates: string[]; patch: boolean; patched?: string[]; onDefault?: OnDefault };

/**
 * Whether a tracked repo's pinned commit (src/deps/on-default.ts pinCommit) is on one of that repo's integration branches, as read when its
 * default branch head was `main`; `upstream` is the tracked repo's name. Only on a PR head's pins of tracked repos; absent where nothing was checked.
 * `main` is the head GitHub compared the commit with. `on` null: GitHub gave no answer yet; `main` is then the head GitHub
 * last named for the branch without comparing (or, where it named none, the mirror's head last counted as a move), else "".
 * `seen`: the mirror's head of that branch at the try, which may be behind `main`; the check is made again when the mirror's head
 * is neither. `fails`: tries in a row without an answer, the last at `at`. `moves`: how often the check after a move of the
 * default branch still found it off, plus, while GitHub gave no answer, the tries it was asked at that saw a move: GitHub's
 * head differs from `main`, or, where it named none, the mirror's head differs from both `seen` and `main`.
 * `branch`: the integration branch other than the default branch that holds it (src/deps/on-default.ts integrationBranches);
 * `branches`: while it is off, the upstream's integration branches other than its default branch, as last read; `checkedAt`: the
 * last answer while it is off (OFF_DEFAULT_RECHECK_MS); `merged`: while it is off, the pull request holding it that merged into
 * an integration branch by a squash or rebase (MergedPr).
 */
export type OnDefault = {
  upstream: string; main: string; on: boolean | null; seen?: string; fails?: number; at?: string; moves?: number;
  branch?: string; branches?: string[]; checkedAt?: string; merged?: { number: number; commit: string };
};

export type DepReader = {
  ecosystem: string;
  /** Paths from the repository root, read at one commit. */
  files: readonly string[];
  /** The pins the files name; null when none of the reader's files exist (the repository is not of this ecosystem). */
  read(files: ReadonlyMap<string, string>): DepPin[] | null;
  /**
   * How a pin is moved, for the merge train's repin of a car: `manifest(path)` says whether a file is a manifest `setPin` edits
   * (anywhere in the tree), `setPin` gives its text with every commit pin on `slug` (`owner/name`) set to `commit` (pins by
   * branch or tag stay as they are), and `lockCommand` the command that rebuilds the lockfile for the moved dependencies after
   * it, run in a build pod against the crate mirror. `pins` gives the pins of files read at one commit, by path: the lockfile's
   * and those of every manifest among them, the root's and any other, each with the commit the lockfile resolved it to.
   * Absent: the ecosystem's pins are not moved by the train.
   */
  repin?: {
    lock: string; manifest(path: string): boolean; pins(files: ReadonlyMap<string, string>): DepPin[];
    setPin(text: string, slug: string, commit: string): string; lockCommand(names: readonly string[]): string[];
  };
};

export const READERS: readonly DepReader[] = [cargoReader];

/** Every path a reader reads. */
export const DEP_FILES: readonly string[] = [...new Set(READERS.flatMap((r) => r.files))];

/** What a commit's manifests say: the ecosystems found and their pins, sorted by repository. */
export type DepRead = { ecosystems: string[]; pins: DepPin[] };

export function readDeps(files: ReadonlyMap<string, string>): DepRead {
  const ecosystems: string[] = [];
  const pins: DepPin[] = [];
  for (const r of READERS) {
    const got = r.read(files);
    if (got === null) continue;
    ecosystems.push(r.ecosystem);
    pins.push(...got);
  }
  pins.sort((a, b) => a.repo.localeCompare(b.repo) || a.how.localeCompare(b.how) || (a.ref ?? "").localeCompare(b.ref ?? ""));
  return { ecosystems, pins };
}

/**
 * The pins on tracked repositories, by tracked name. `slugOf`: a tracked name's `owner/name`, or null when its owner is not
 * known.
 */
export function trackedPins(pins: readonly DepPin[], tracked: readonly string[], slugOf: (name: string) => string | null): Map<string, DepPin[]> {
  const byRepo = new Map<string, string>();
  for (const name of tracked) {
    const s = slugOf(name);
    if (s) byRepo.set(s.toLowerCase(), name);
  }
  const out = new Map<string, DepPin[]>();
  for (const p of pins) {
    const name = byRepo.get(p.repo);
    if (name) (out.get(name) ?? out.set(name, []).get(name)!).push(p);
  }
  return out;
}
