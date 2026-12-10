// What an item's own text says it depends on (design 2.6, src/deps/links.ts), outside comments, code and quotes: references to PRs
// of other tracked repos right after words such as "depends on" (bodyRefs, a PR's merge waits on them), and the strict lines that
// hold all of an item's work (holdRefs: `Depends on #N`, `Blocked by owner/repo#N`, a `## Depends on` list). Pure.
import type { ItemKey } from "../item/contract.ts";
import { parsePrRef } from "../task/kinds/repin-manifest.ts";
import { trackedDep } from "../owners.ts";

const keyOf = (k: ItemKey): string => `${k.repo}#${k.number}`;

/** Words that say a PR needs another one first; the references right after them are what it waits on. */
const NEEDS_WORDS = String.raw`depends\s+on|depend\s+on|dependent\s+on|needs|requires|blocked\s+by|built\s+on`;
const REF_TEXT = String.raw`(?:https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/\d+|(?:[A-Za-z0-9-]+\/)?[A-Za-z0-9][A-Za-z0-9._-]*#\d+)`;
export const NEEDS = new RegExp(String.raw`\b(?:${NEEDS_WORDS})\b`, "i");
/** Whether a text has a word that says a PR needs another one: only then can it name a dependency (bodyRefs). */
export const namesDependency = (body: string | null): boolean => !!body && NEEDS.test(body);
/** A keyword, then at once one reference, or several joined by commas, `and` or `&`. */
const NEEDS_REFS = new RegExp(String.raw`\b(?:${NEEDS_WORDS})\b:?\s+(${REF_TEXT}(?:\s*(?:,|&|\band\b)\s*${REF_TEXT})*)`, "gi");
const REF = new RegExp(REF_TEXT, "g");

/** The text a person wrote as their own: HTML comments (templates), fenced and inline code, and quoted lines are left out. */
export function ownText(body: string): string {
  return body.replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^\n]*$|(?![\s\S]))/gm, " ")
    .replace(/`[^`\n]*`/g, " ")
    .split("\n").filter((l) => !/^\s*>/.test(l)).join("\n");
}

/** A strict reference: `#N` (the item's own repo) or `owner/repo#N`. */
const HOLD_REF = String.raw`(?:[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99})?#\d{1,9}`;
/**
 * References joined by commas, alone on what is left of a line (an optional list mark before, a full stop after). Lines are read
 * without their trailing whitespace, and no two whitespace quantifiers sit next to each other, so a long run of spaces costs linear time.
 */
const HOLD_LIST = String.raw`(${HOLD_REF}(?:\s*,\s*${HOLD_REF})*)(?:\s*\.)?`;
/** `Depends on #N` or `Blocked by owner/repo#N, #M` on a line of its own. */
const HOLD_LINE = new RegExp(String.raw`^\s*(?:[-*+]\s+)?(?:depends\s+on|blocked\s+by)(?:\s*:)?\s+${HOLD_LIST}$`, "i");
/** A `## Depends on` heading: the list lines under it, up to the next heading, are dependencies. */
const HOLD_HEADING = /^\s{0,3}#{1,6}\s+depends\s+on(?:\s*:)?(?:\s*#+)?$/i;
const HEADING = /^\s{0,3}#{1,6}\s/;
const HOLD_ITEM = new RegExp(String.raw`^\s*(?:[-*+]\s+)?(?:\[[ xX]\]\s+)?${HOLD_LIST}$`);
const ONE_REF = new RegExp(String.raw`(?:([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9][A-Za-z0-9._-]{0,99}))?#(\d{1,9})`, "g");

/**
 * The items an item's text holds its work behind (design 7.1): a line of its own that is only `Depends on` or `Blocked by` and
 * references joined by commas, or the list lines of a `## Depends on` section, up to the next heading. A reference is `#N` (the
 * item's own repo) or `owner/repo#N` of a tracked repo; outside comments, code and quotes. A mention anywhere else, a line with
 * any other word, or the item itself holds nothing. Each line is read without its trailing whitespace. Pure.
 */
export function holdRefs(body: string, self: ItemKey, tracked: readonly string[]): ItemKey[] {
  const out = new Map<string, ItemKey>();
  const take = (list: string): void => {
    for (const r of list.matchAll(ONE_REF)) {
      const number = Number(r[3]);
      if (!(number > 0)) continue;
      const k = r[2] ? trackedDep(tracked, { owner: r[1]!, name: r[2], number }) : { repo: self.repo, number };
      if (k && keyOf(k) !== keyOf(self)) out.set(keyOf(k), k);
    }
  };
  let section = false;
  for (const line of ownText(body).split("\n")) {
    const own = line.trimEnd();
    if (HOLD_HEADING.test(own)) { section = true; continue; }
    if (HEADING.test(line)) { section = false; continue; }
    const m = HOLD_LINE.exec(own) ?? (section ? HOLD_ITEM.exec(own) : null);
    if (m) take(m[1]!);
  }
  return [...out.values()];
}

/** Whether a text may state a dependency holdRefs reads: a cheap test before it is read in full. */
export const statesDependency = (body: string | null): boolean => !!body && /depends\s+on|blocked\s+by/i.test(body);

/**
 * The items of other tracked repos a PR's text says it depends on (`depends on owner/name#12`, `needs name#3`, a PR link):
 * only references right after such words, outside comments, code and quotes. The caller keeps only those that are PRs.
 */
export function bodyRefs(body: string, self: string, tracked: readonly string[]): ItemKey[] {
  const out = new Map<string, ItemKey>();
  for (const m of ownText(body).matchAll(NEEDS_REFS)) {
    for (const r of m[1]!.matchAll(REF)) {
      const ref = parsePrRef(r[0]);
      const k = ref ? trackedDep(tracked, ref) : null;
      if (k && k.repo !== self) out.set(keyOf(k), k);
    }
  }
  return [...out.values()];
}
