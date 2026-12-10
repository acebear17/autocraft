// The text side of a repin: the pull request a command names, the branch after `via`, and the steps a session follows to set a
// pin (an autorepin's, an implementation's that bumps a pin). Pure.
import { parseBranch } from "../../github/branch-name.ts";

/** A pull request as a command names it: `owner/name#12`, `name#12` (owner null: whichever owner the tracked repo has) or its GitHub URL. */
export type PrRef = { owner: string | null; name: string; number: number };

const NAME = "[A-Za-z0-9][A-Za-z0-9._-]{0,99}";
const OWNER = "[A-Za-z0-9][A-Za-z0-9-]{0,38}";
const REF = new RegExp(`^(?:(?:(${OWNER})/)?(${NAME})#(\\d{1,9})|https://github\\.com/(${OWNER})/(${NAME})/pull/(\\d{1,9})/?)$`);

export function parsePrRef(s: string): PrRef | null {
  const m = REF.exec(s);
  if (!m) return null;
  const number = Number(m[3] ?? m[6]);
  return number > 0 ? { owner: m[1] ?? m[4] ?? null, name: (m[2] ?? m[5])!, number } : null;
}

const PIN = new RegExp(`^(?:(${OWNER})/)?(${NAME})@([0-9a-f]{7,40})$`, "i");

/** A pin as `ignore` names it, `[owner/]<repo>@<commit>` (the commit's first 7 or more characters): the owner (null: whichever owner the tracked repo has), the repo's name and the commit. */
export function parsePinRef(s: string): { owner: string | null; name: string; commit: string } | null {
  const m = PIN.exec(s);
  return m ? { owner: m[1] ?? null, name: m[2]!, commit: m[3]!.toLowerCase() } : null;
}

/** The pull request an autorepin follows, and the branch it pins through. */
export type RepinTarget = { ref: PrRef; via: string | null };

/** The command's argument as written (`<pull request> [via <branch>]`, or `off`); null when it is neither. */
export function repinTarget(text: string | null): RepinTarget | "off" | null {
  const m = /^\s*(\S+)(?:\s+via\s+(\S+))?\s*$/i.exec(text ?? "");
  if (!m) return null;
  if (m[1]!.toLowerCase() === "off") return m[2] === undefined ? "off" : null;
  const ref = parsePrRef(m[1]!);
  const via = m[2] === undefined ? null : parseBranch(m[2]);
  return ref && (m[2] === undefined || via) ? { ref, via } : null;
}

/**
 * The steps that set every rev of `slug`'s git dependencies to `commit` and rebuild Cargo.lock in the pod. `branch`: a pull
 * request's branch in that repo, whose sources get the rev in its place.
 */
export function repinSteps(slug: string, commit: string, branch?: string): string[] {
  return [
    `In every Cargo.toml, set the \`rev\` of each git dependency on https://github.com/${slug} (dependencies of every kind, [workspace.dependencies], [patch]) to ${commit}.`
      + (branch ? ` A source on ${slug} with \`branch = "${branch}"\` (that pull request's branch) gets \`rev = "${commit}"\` in place of the branch.` : "")
      + ` Leave other sources on ${slug} without a \`rev\` (a branch, a tag) as they are.`,
    "Then rebuild Cargo.lock in the pod so it matches: fetch the dependencies, update only the repinned packages, and build to check the workspace still compiles. Cargo.lock may change only those packages and what the new commit brings with them.",
  ];
}
