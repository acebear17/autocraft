// Whether a fix's parts point into the pull request's own diff (head against its merge base with the default branch). When the
// push check refuses a fix's change to a file that is not in that diff, the parts that sit outside it and name that file are not
// this PR's defect to fix: the fix lists them as follow-ups (src/item/reduce.ts listNotInPr).
import type { Part } from "../item/contract.ts";
import { splitDiff } from "./review/diff.ts";

/**
 * The files of a diff (either name of a renamed file). null when a section's file name cannot be read: the diff is then not
 * judged, as no file can be said to be outside it.
 */
export function prFiles(diffText: string): Set<string> | null {
  const files = new Set<string>();
  for (const f of splitDiff(diffText)) {
    if (f.path === "?" || f.oldPath === "?") return null;
    files.add(f.path);
    files.add(f.oldPath);
  }
  return files;
}

/** A path as a review or a check names it, without a leading `./` or `/`. */
const plainPath = (p: string): string => p.trim().replace(/^(\.\/|\/)+/, "");

/** The targeted parts a fix may judge by place: planned review parts of its scope that name a file. */
function judged(parts: readonly Part[], scope: readonly number[]): Part[] {
  const want = new Set(scope);
  return parts.filter((p) => want.has(p.n) && p.state === "planned" && p.source === "review" && typeof p.file === "string" && plainPath(p.file) !== "");
}

/**
 * The numbers of the targeted parts (`scope`) whose file is not in the PR's own diff (`diffText`). Only planned review parts with
 * a file are judged, and by file alone: a part's line is the reviewed head's and is not mapped to a later one. A diff that cannot
 * be judged (no file section, as a pull request always changes something, or a file name that cannot be read) judges nothing.
 */
export function notInPr(parts: readonly Part[], scope: readonly number[], diffText: string): number[] {
  const files = prFiles(diffText);
  if (!files?.size) return [];
  return judged(parts, scope).filter((p) => !files.has(plainPath(p.file!))).map((p) => p.n);
}

/** Whether `path` is a file of the PR's own diff (either name of a renamed file). A diff that cannot be judged holds every path. */
export function inPrDiff(diffText: string, path: string): boolean {
  const files = prFiles(diffText);
  return !files?.size || files.has(plainPath(path));
}

/** Whether `path` is a file of `diffText`, which must be readable: a diff that cannot be judged holds no path (unlike inPrDiff). */
export function inReadDiff(diffText: string, path: string): boolean {
  return !!prFiles(diffText)?.has(plainPath(path));
}

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether `text` names `path` as a whole path: not as the end of a longer path (`src/mylib.rs` for `lib.rs`) or the start of one. */
function names(text: string, path: string): boolean {
  return new RegExp(`(?<![\\w./-])${escaped(path)}(?![\\w/-]|\\.\\w)`).test(text);
}

/**
 * The numbers of the targeted parts (`scope`) that name one of `paths`: as their file, or as a whole path in their title or
 * detail. Only planned review parts with a file are taken, as notInPr judges.
 */
export function partsNaming(parts: readonly Part[], scope: readonly number[], paths: readonly string[]): number[] {
  const named = paths.map(plainPath).filter((p) => p !== "");
  if (!named.length) return [];
  return judged(parts, scope).filter((p) => named.some((x) => plainPath(p.file!) === x || names(p.title, x) || names(p.detail ?? "", x))).map((p) => p.n);
}
