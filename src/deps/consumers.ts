// The downstream consumers of a tracked repo (the tracked repos whose default branch pins it, src/data/deps loadConsumers) and
// where they use its public items: the `consumer_uses` tool of a review, plan, implementation or fix of such a repo
// (src/remote/tools.ts). The uses are found by a whole-word text search of each consumer's default-branch checkout, capped in
// files, bytes, hits and time. A private consumer is shown only to a task on a private repo.
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Db } from "../db/index.ts";
import { loadConsumers, type Consumer } from "../data/deps/index.ts";
import { loadRepos } from "../data/mirror/index.ts";
import { pinCommit } from "./on-default.ts";
import type { DepPin } from "./reader.ts";

/** The most item names one call takes. */
export const NAMES_MAX = 20;
/** The most characters of one item name. */
const NAME_CHARS = 200;
/** The most files one consumer's search reads; the rest of its tree is not searched. */
export const FILES_MAX = 20_000;
/** Files larger than this are skipped (generated or vendored data). */
export const FILE_BYTES_MAX = 1024 * 1024;
/** The most `file:line` hits listed per consumer; the use counts stay whole. */
export const HITS_MAX = 40;
/** The time one call may spend on checkouts and searches; consumers not reached by then are named as not searched. */
export const SEARCH_MS = 40_000;
/** Directories never searched: version control and installed packages. A checkout holds only tracked files, so a directory named `target` is source and is searched. */
const SKIPPED_DIRS = new Set([".git", "node_modules"]);

const IDENT = "[A-Za-z_][A-Za-z0-9_]*";
const NAME = new RegExp(`^(?:${IDENT})(?:(?:::|\\.)${IDENT})*$`);

/**
 * Whether a consumer of the given visibility may be shown on a task of a repo of `itemVisibility`: a public consumer always; a
 * private one (or one whose visibility is unknown) only when the item's repo is known to be private too.
 */
export function consumerVisible(itemVisibility: string | null | undefined, consumerVisibility: string | null | undefined): boolean {
  if (consumerVisibility?.toLowerCase() === "public") return true;
  const item = itemVisibility?.toLowerCase();
  return !!item && item !== "public";
}

/** The consumers a task on a repo of `itemVisibility` may see (consumerVisible). */
export function visibleConsumers<C extends { visibility: string | null }>(itemVisibility: string | null | undefined, consumers: readonly C[]): C[] {
  return consumers.filter((c) => consumerVisible(itemVisibility, c.visibility));
}

/** The consumers of `repo` that a task on it may see. 3 statements. */
export async function visibleConsumersOf(db: Db, repo: string): Promise<Consumer[]> {
  const consumers = await loadConsumers(db, repo);
  if (!consumers.length) return [];
  const item = (await loadRepos(db, { names: [repo] })).get(repo);
  return visibleConsumers(item?.visibility ?? null, consumers);
}

/** One public item asked about: the name as given and the identifier searched for (its last path segment). */
export type ItemName = { name: string; word: string };

/**
 * The public item names of a call: 1 to NAMES_MAX strings, each a Rust path or an identifier (`crate::color::to_hex`, `Color.rgb`,
 * `to_hex`); one entry per searched identifier. A string with the reason when they are not.
 */
export function itemNames(raw: unknown): ItemName[] | string {
  if (!Array.isArray(raw) || !raw.length) return `"items" must be a list of 1 to ${NAMES_MAX} public item names`;
  if (raw.length > NAMES_MAX) return `at most ${NAMES_MAX} item names per call`;
  const out = new Map<string, ItemName>();
  for (const x of raw) {
    const name = typeof x === "string" ? x.trim() : "";
    if (!name || name.length > NAME_CHARS || !NAME.test(name)) return `${JSON.stringify(x)} is not a public item name: give a path (a::b::c) or an identifier`;
    const word = name.split(/::|\./).at(-1)!;
    if (!out.has(word)) out.set(word, { name, word });
  }
  return [...out.values()];
}

/** One use found: the file (relative to the checkout), its line from 1, and the identifier on it. */
export type Hit = { file: string; line: number; word: string };
/**
 * A search's result: the whole-word uses per identifier, the first `hits` (at most HITS_MAX), and whether the hits were cut, the
 * file cap or the time limit stopped the walk (`filesCut`, `timeCut`). `unreadable` counts the directories and files that could
 * not be read and so are not in the counts; `rootUnreadable`: the checkout's own directory could not be read.
 */
export type Uses = { counts: Map<string, number>; hits: Hit[]; hitsCut: boolean; filesCut: boolean; timeCut: boolean; unreadable: number; rootUnreadable: boolean };

/** `deadline` is a time of `now` (default Date.now); `signal` stops the walk when aborted (reported as the time limit). */
export type SearchCaps = { files?: number; fileBytes?: number; hits?: number; deadline?: number; now?: () => number; signal?: AbortSignal };

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The whole-word uses of `words` in the checkout at `dir`: no identifier character on either side of a match. Skips .git and
 * node_modules, symlinks, files over the byte cap and binary files (a NUL byte), and stops after the file cap or the deadline.
 */
export async function searchUses(dir: string, words: readonly string[], caps: SearchCaps = {}): Promise<Uses> {
  const filesMax = caps.files ?? FILES_MAX, bytesMax = caps.fileBytes ?? FILE_BYTES_MAX, hitsMax = caps.hits ?? HITS_MAX;
  const counts = new Map(words.map((w) => [w, 0]));
  const out: Uses = { counts, hits: [], hitsCut: false, filesCut: false, timeCut: false, unreadable: 0, rootUnreadable: false };
  const now = caps.now ?? Date.now;
  if (!words.length) return out;
  const re = new RegExp(`(?<![A-Za-z0-9_])(?:${[...words].sort((a, b) => b.length - a.length).map(escape).join("|")})(?![A-Za-z0-9_])`, "g");
  let files = 0;
  const stack = [dir];
  while (stack.length) {
    const at = stack.pop()!;
    let entries;
    try {
      entries = await readdir(at, { withFileTypes: true });
    } catch {
      out.unreadable++;
      if (at === dir) out.rootUnreadable = true;
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    for (const e of entries) {
      const path = join(at, e.name);
      if (e.isDirectory()) {
        if (!SKIPPED_DIRS.has(e.name)) stack.push(path);
        continue;
      }
      if (!e.isFile()) continue;
      if (files >= filesMax) { out.filesCut = true; return out; }
      if (caps.signal?.aborted || (caps.deadline !== undefined && now() > caps.deadline)) { out.timeCut = true; return out; }
      files++;
      let text: string;
      try {
        if ((await stat(path)).size > bytesMax) continue;
        const buf = await readFile(path);
        if (buf.subarray(0, 8192).includes(0)) continue;
        text = buf.toString("utf8");
      } catch {
        out.unreadable++;
        continue;
      }
      if (!words.some((w) => text.includes(w))) continue;
      const file = relative(dir, path);
      text.split("\n").forEach((line, i) => {
        for (const m of line.matchAll(re)) {
          counts.set(m[0], (counts.get(m[0]) ?? 0) + 1);
          if (out.hits.length < hitsMax) out.hits.push({ file, line: i + 1, word: m[0] });
          else out.hitsCut = true;
        }
      });
    }
  }
  return out;
}

/** How a consumer pins the repo: the commits its pins build (pinCommit), else the refs as written. */
export function pinnedOf(pins: readonly DepPin[]): string[] {
  const commits = [...new Set(pins.map(pinCommit).filter((c): c is string => c !== null))];
  if (commits.length) return commits;
  return [...new Set(pins.map((p) => (p.how === "default" ? "its default branch" : `${p.how} ${p.ref ?? ""}`.trim())))];
}

/** A checkout of a consumer's default branch at `head`, or null when it cannot be made. */
export type ConsumerDeps = { checkout(repo: string, branch: string, head: string): Promise<string | null>; now?: () => number; signal?: AbortSignal };

/**
 * `work`'s result, or LATE once `ms` have passed or `signal` is aborted. The work itself is not stopped (a checkout cannot be
 * aborted); it goes on in the background, and a finished checkout stays cached for the next call.
 */
const LATE = Symbol("late");
function within<T>(work: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | typeof LATE> {
  return new Promise<T | typeof LATE>((resolve, reject) => {
    const done = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", stop); };
    const stop = (): void => { done(); resolve(LATE); };
    const timer = setTimeout(stop, Math.max(0, ms));
    if (signal?.aborted) return stop();
    signal?.addEventListener("abort", stop, { once: true });
    void work.then((v) => { done(); resolve(v); }, (e: unknown) => { done(); reject(e); });
  });
}

/** What the tool says of one consumer. */
function consumerText(c: Consumer, names: readonly ItemName[], uses: Uses | null, why: string | null): string {
  const pinned = pinnedOf(c.pins);
  const headLine = `- ${c.repo}: pins ${pinned.join(", ") || "(no pin read)"}; default branch ${c.defaultBranch ?? "(unknown)"} at ${c.head}.`;
  if (!uses) return `${headLine}\n  Not searched: ${why}.`;
  const total = [...uses.counts.values()].reduce((n, x) => n + x, 0);
  const per = names.map((n) => `${n.name}: ${uses.counts.get(n.word) ?? 0}`).join(", ");
  const lines = [headLine, `  Uses: ${total} (${per}).`];
  if (uses.hits.length) lines.push(...uses.hits.map((h) => `  ${h.file}:${h.line} (${h.word})`));
  if (uses.hitsCut) lines.push(`  [only the first ${uses.hits.length} uses are listed; the counts are whole]`);
  if (uses.filesCut) lines.push("  [the search stopped at its file limit; the counts cover only the files read]");
  if (uses.timeCut) lines.push("  [the search stopped at its time limit; the counts cover only the files read]");
  if (uses.unreadable) lines.push(`  [${uses.unreadable} ${uses.unreadable === 1 ? "directory or file" : "directories and files"} could not be read; the counts leave them out]`);
  return lines.join("\n");
}

/** The note every answer ends with: what a match is. */
export const MATCH_NOTE = "Matching is by text: a use is the identifier (the last segment of each name) as a whole word anywhere in the consumer's default branch, comments and other items of the same name included; aliased imports, glob imports and re-exports under another name are missed. Read the hits before you call a use a break.";

/**
 * The tool's answer for the public items `names` of `repo`: per consumer the task may see, its pinned commits, its default-branch
 * head, the use count and the first hits. A consumer whose checkout fails, or that the time limit leaves, is named as not searched.
 */
export async function consumerUses(db: Db, repo: string, names: readonly ItemName[], deps: ConsumerDeps): Promise<string> {
  const now = deps.now ?? Date.now;
  const consumers = await visibleConsumersOf(db, repo);
  if (!consumers.length) return `No tracked repository you may see depends on ${repo}.`;
  const deadline = now() + SEARCH_MS;
  const words = names.map((n) => n.word);
  const parts: string[] = [];
  for (const c of consumers) {
    let uses: Uses | null = null, why: string | null = null;
    const late = "the call's time limit was reached first; ask again for fewer items";
    if (now() > deadline || deps.signal?.aborted) why = late;
    else if (!c.defaultBranch) why = "its default branch is not known";
    else {
      // The checkout counts against the call's time too: a fetch that outlasts the deadline is left behind, not waited for.
      const dir = await within(deps.checkout(c.repo, c.defaultBranch, c.head).catch(() => null), deadline - now(), deps.signal);
      if (dir === LATE) why = late;
      else if (!dir) why = `no checkout of ${c.head} could be made`;
      else {
        uses = await searchUses(dir, words, { deadline, now, signal: deps.signal });
        if (uses.rootUnreadable) { uses = null; why = `its checkout of ${c.head} could not be read`; }
      }
    }
    parts.push(consumerText(c, names, uses, why));
  }
  return [`Consumers of ${repo} (tracked repositories whose default branch depends on it):`, ...parts, MATCH_NOTE].join("\n\n");
}
