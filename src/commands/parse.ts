// The exact match, the same on every surface: a message that is only commands in the registry's words runs with no model call
// (design 5.2). Everything else comes back `ambiguous` and goes to the chat router (read.ts), which reads it in full; prose is
// never scanned for command words.
//
//   merge / review and merge / hold   a skill name, alias or listed sequence: commands joined by commas, `and` or `then`
//   investigate and implement         (investigate, implement and merge);
//                                     `it` or `this` after a command word is the item (plan it, then implement this)
//   fix 1 and 3, drop 2, then merge   plan parts by number
//   urgent / weight 8                 a weight, alone or beside commands
//   merge urgent / implement weight 3 a weight after a command word or numbered parts (fix 1 urgent, drop 2 low), in the same
//                                     list item (statedWeight finds these for the router)
//   yes / lgtm / go                   runs the open recommendation (alone, or with a weight)
//   yes but drop 3                    a yes, then the commands that change it
//   close as duplicate of #12         a close with its reason: completed, not planned, or duplicate (dupe, dup) of an item
//   ask author [<words>]              the person's words for the author run to the end; after `ask author:` they are taken as
//                                     written and never scanned (a later addressed line of the comment is the router's). In a
//                                     model's recommendation (`titles`) they are trimmed like a person's, kept whatever they say,
//                                     unless a command follows them (`, close`, `, then merge`, a new line)
//   autorepin <pr> [via <branch>], ignore <pr> | [owner/]<repo>@<commit>
//   implement and merge after #443    goal work that waits until the items named after `after` (`#n` or `owner/repo#n`, joined by
//                                     commas or `and`) have landed; only at the end of the commands, beside goal work
//   merge: photocraft#12 #15          a list of items after a colon; a bare number takes the repo before it
//   review photocraft#12 urgent       items written inline: repo#n, owner/repo#n, a GitHub link, or #n after one (or in an item's context)
//   fix-up and merge: <words>         a work word's colon (review, fix-up, implement, plan, update): everything after it is that
//                                     work's instructions, verbatim and never scanned, command words included; commands go
//                                     before the colon and only they decide whether the work merges. After a bare merge, words
//                                     that doubt or take it back anywhere in the tail ("merge: cancel that") are the router's,
//                                     and a tail of only yes or thanks adds nothing
//   close [as <reason>]: <words>      a close's colon: the words are the closing comment, posted before it closes; a reason
//                                     right after the colon (`close: not planned: <words>`) is read first, and only the words
//                                     after it are the comment; words that doubt or take it back, a condition or a clause about
//                                     the process are the router's. After a bare close the words may open with the reason, then
//                                     a colon, comma, full stop or space (close: duplicate of #12, same bug)
//   Fix-up please. <words>            a first sentence that is only entry commands, then their instructions: the colon form
//   please stop / merge, thanks       politeness around the whole message (please, thanks); a leading no and a trailing
//                                     "for now" only beside a hold ("no, wait", "hold for now")
//
// Quoted lines and code blocks are someone else's words and are not read.
import { commentLines } from "../github/comment-lines.ts";
import { parsePinRef, parsePrRef } from "../task/kinds/repin-manifest.ts";
import { parseBranch } from "../github/branch-name.ts";
import { COMMAND_TEXT_MAX, WEIGHT_MAX, WEIGHT_MIN, WEIGHT_WORDS, type CloseReason, type CommandPart, type ItemRef, type Parsed, type WeightWord } from "./parsed.ts";
import { CONDITION, colonEnd, GUARD, HEDGE, MEANING_WORDS } from "./doubt.ts";
import { commandOf, HOLD_WORDS, weightWord, YES_TRAILERS, YES_WORDS } from "./vocab.ts";

export type ParseOptions = {
  /** The app's slug, and its mention name when set: a leading `@<slug>` (or `@<slug>[bot]`) is not part of the command. */
  slug?: string | readonly string[];
  /** The repo of the item the text was written on: a bare number before any `repo#n` in a list, or an inline `#n`, takes it. */
  repo?: string;
  /**
   * The text is a model's own recommendation (review and report tasks), never a person's: `fix <words>` and `drop <words>` name a part
   * by words from its title, which commandsOf matches against the plan.
   */
  titles?: boolean;
};

/** GitHub caps a comment body at 65536 characters. */
const BODY_MAX = 65_536;

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mentionRe = (names: readonly string[]): RegExp => new RegExp(`^@(?:${names.map(escape).join("|")})(?:\\[bot\\])?(?=[\\s,:]|$)[\\s,:]*`, "i");
const isWeightWord = (w: string): w is WeightWord => Object.hasOwn(WEIGHT_WORDS, w);
const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim();

/** A close's reason as a command writes it: `as not planned`, `as duplicate of photocraft#12`. */
const closeText = (r: CloseReason): string =>
  r.as === "duplicate" ? `as duplicate of ${r.of.repo ?? ""}#${r.of.number}` : r.as === "not-planned" ? "as not planned" : "as completed";

const CLOSE_RE = /^close\s+(?:as\s+)?(?:(completed)|(not[-\s]planned)|(?:a\s+)?(?:duplicate|dupe|dup)\s+of\s+(\S+))$/i;
/**
 * A reason at the start of a bare close's colon tail, then a comma, semicolon, full stop or space and the comment
 * (`close: duplicate of #12, same bug`). A full stop ends the reason only before a space or the end, so `a.b#12` stays one ref.
 * `completed` and `not planned` end only at a comma, semicolon or full stop: a space after them starts a sentence (`completed by #99`).
 */
const LEAD_REASON = /^(?:((?:as\s+)?(?:completed|not[-\s]planned))[,.;](?:\s+|$)|((?:as\s+)?(?:a\s+)?(?:duplicate|dupe|dup)\s+of\s+[^\s,;]+?)(?:[,.;](?:\s+|$)|\s+))([\s\S]*)$/i;
/** An item named in words after a duplicate's reason (`#13`, `issue 13`, `photocraft#13`, an issue or pull URL). */
const NAMES_ITEM = /#\d|\b(?:issues?|prs?|pull(?:\s+requests?)?)\s+\d|\/(?:issues|pull)\/\d/i;
/** A tail that opens with a duplicate wording: it never becomes a plain close, as its reason is the duplicate. */
const DUPLICATE_LEAD = /^(?:as\s+)?(?:a\s+)?(?:duplicate|dupe|dup)(?![\w-])/i;

/** The reason after `close`, or null for anything else. */
export function readClose(seg: string): CloseReason | null {
  const m = CLOSE_RE.exec(seg);
  if (!m) return null;
  if (m[1]) return { as: "completed" };
  if (m[2]) return { as: "not-planned" };
  const short = /^#(\d+)$/.exec(m[3]!);
  const ref = short ? { repo: null, number: Number(short[1]) } : refOf(m[3]!);
  return ref && Number.isSafeInteger(ref.number) && ref.number > 0 ? { as: "duplicate", of: { repo: ref.repo, number: ref.number } } : null;
}

/** The canonical text of parts and items, as an ambiguous reply quotes what was understood: `fix 1, merge, urgent: photocraft#12`. */
export function describe(parts: readonly CommandPart[], items: readonly ItemRef[] = []): string {
  const words = parts.map((p) => {
    if ("part" in p) return `${p.word} ${"text" in p && p.text ? p.text : p.part}`;
    if ("weight" in p) return weightWord(p.weight) ?? `weight ${p.weight}`;
    if (p.word === "close") return p.reason ? `close ${closeText(p.reason)}` : "close";
    if (p.word === "no-merge") return "don't merge";
    if (p.word === "after") return `after ${p.on.map((k) => `${k.repo ?? ""}#${k.number}`).join(", ")}`;
    return p.args ? `${p.word} ${p.args}` : p.word;
  }).join(", ");
  const refs = items.map((i) => `${i.repo}#${i.number}`).join(" ");
  return items.length ? (words ? `${words}: ${refs}` : refs) : words;
}

const ambiguous = (understood: string, rest: string): Extract<Parsed, { kind: "ambiguous" }> => ({ kind: "ambiguous", understood, rest });

/** The command words whose colon opens instructions. */
const ENTRY = new Set(["review", "fix-up", "implement", "plan", "merge", "update"]);
/** A no that refuses the command it follows ("merge: no"), or a time that puts it off ("merge: later"). */
const REFUSES = /^(?:no|nope|nah|never|later|soon|tomorrow|tonight|eventually|someday|sometime)$/;
/** Words a tail may open with before what decides it ("please wait", "just once CI is green"). */
const TAIL_LEAD = new Set(["please", "pls", "just", "only", "so", "and", "then", "also"]);
/**
 * Words that take back or doubt a merge or close written before the colon ("merge: cancel that", "merge: wrong PR sorry"), beside
 * GUARD and MEANING_WORDS. After such a head they make the message the router's, wherever they stand in the tail.
 */
const TAKES_BACK = /(?<![\w-])(?:cancel(?:led)?|wrong|sorry|oops|actually|hmm+|scratch|never\s*mind|nvm|ignore|undo|mistake|mistaken)(?![\w-])/i;
/**
 * A tail after `merge:` that names a branch to merge from ("merge: main", "merge: the default branch and rework it"): that reads
 * as update as much as approval, so the router reads the message.
 */
const NAMES_BRANCH = /^(?:(?:please|pls|just|then|in|into|from|with)\s+)*(?:the\s+)?(?:main|master|trunk|develop|default\s+branch|origin\/\S+)(?![\w-])/i;

const TRAILER_RE = new RegExp(String.raw`[\s,]*(?:${[...YES_TRAILERS, "pls"].map(escape).join("|")})[\s.!]*$`, "i");
/** Politeness before or after a whole exact match: "please stop", "merge please", "yes, thanks". */
const POLITE_LEAD = /^(?:please|pls)(?![\w-])[\s,]*/i;
/** Around a hold only: "no, wait", "hold for now". */
const HOLD_LEAD = /^(?:no|nope|oh)(?![\w-])[\s,]*/i;
const HOLD_TRAIL = /[\s,]*for\s+now[\s.!]*$/i;

/**
 * The message without politeness around it, and whether what it took off is only said beside a hold; null when there was none.
 * Only the whole message's ends count, so the rest is still an exact match or nothing.
 */
function withoutPoliteness(s: string): { core: string; holdOnly: boolean } | null {
  const start = s.replace(/[\s.!]+$/, "");
  let core = start;
  let holdOnly = false;
  for (let before = ""; before !== core;) {
    before = core;
    core = core.replace(POLITE_LEAD, "").replace(TRAILER_RE, "");
    if (HOLD_LEAD.test(core)) { core = core.replace(HOLD_LEAD, ""); holdOnly = true; }
    if (HOLD_TRAIL.test(core)) { core = core.replace(HOLD_TRAIL, ""); holdOnly = true; }
  }
  return core && core !== start ? { core, holdOnly } : null;
}

/** Work words: after their colon the tail is verbatim instructions. */
const WORK: ReadonlySet<string> = new Set(["review", "fix-up", "implement", "plan", "update"]);

/** A tail that says nothing beyond yes or thanks ("merge: ok", "merge: thanks"): the command before the colon, with no instructions. */
function emptyTail(tail: string): boolean {
  let s = norm(tail.replace(/[,;.!]+/g, " "));
  for (let before = ""; before !== s;) { before = s; s = s.replace(TRAILER_RE, "").trim(); }
  return s === "" || YES_WORDS.includes(s);
}
/** Words that open a condition on the command, whatever follows them ("once dylan approves", "before the release"). */
const LEADING_CONDITION = /^(?:once|when|whenever|after|until|till|before|as\s+soon\s+as|if|unless)(?![\w-])/i;

/**
 * Whether the words after an entry word's colon are instructions: words with letters that are not a refusal, a condition, a hold, a
 * yes, a doubt or a question. Anything else is for the router.
 */
function instructionTail(words: string): boolean {
  const plain = words.replace(/`[^`\n]*`/g, " x ").replace(/\s+/g, " ").trim();
  if (!/\p{L}/u.test(plain) || HEDGE.test(plain)) return false;
  const lead = plain.toLowerCase().replace(/[,;.!]+/g, " ").split(/\s+/).filter(Boolean);
  while (lead.length && TAIL_LEAD.has(lead[0]!)) lead.shift();
  // "ok" alone is a yes (emptyTail); before other words ("ok, wait") it is a lead-in.
  if (lead.length > 1 && (lead[0] === "ok" || lead[0] === "okay")) lead.shift();
  const first = lead[0] ?? "";
  const rest = lead.join(" ");
  // "stop the exporter from resetting zoom" describes code; "stop" alone, or "wait for me", holds.
  const holds = HOLD_WORDS.includes(rest) || (HOLD_WORDS.includes(first) && first !== "stop");
  return !(CONDITION.test(first) || GUARD.test(first) || REFUSES.test(first) || holds || YES_WORDS.includes(rest) || LEADING_CONDITION.test(rest));
}

/**
 * Whether any clause of a model's words for the author (split at commas, semicolons, line ends and a following `and` or `then`) is
 * itself a command in the registry's words ("Which version do you run?, close", "then merge").
 */
function followedByCommand(words: string, repo: string | undefined): boolean {
  return words.split(/[,;\n]+|\s+(?=(?:and|then)\s)/i).some((clause) => {
    const c = clause.trim().replace(/^(?:(?:and|then)\s+)+/i, "");
    return c !== "" && list(c, repo === undefined ? {} : { repo }).kind === "commands";
  });
}

/** Reads text written to AutoCraft: commands in the registry's words, or `ambiguous` for the router. */
export function parse(text: string, opts: ParseOptions = {}): Parsed {
  let s = text.trim().replace(/[‘’]/g, "'");
  const names = [opts.slug ?? []].flat().filter(Boolean);
  if (names.length) s = s.replace(mentionRe(names), "");
  // Quoted lines and code blocks are someone else's words.
  s = commentLines(s).filter(Boolean).join("\n").trim();
  if (!s) return ambiguous("", "");
  const author = /^ask\s+(?:the\s+)?author(?![\w-])([\s\S]*)$/i.exec(s);
  if (author) {
    const colonWords = opts.titles ? null : /^\s*:([\s\S]*)$/.exec(author[1]!);
    // A person's `ask author: <words>`: the words after the colon are the author's, verbatim and never scanned.
    const words = colonWords ? colonWords[1]!.trim().slice(0, COMMAND_TEXT_MAX)
      : author[1]!.replace(/^[\s,:]+/, "").replace(/^(?:to|for|that)\s+/i, "").replace(/[\s,;.!]+$/, "").trim();
    // In a person's words without the colon, words that doubt the command, or speak about the process ("then merge when they
    // push"), are for the router. A model's recommendation (`titles`) may carry conditions and questions for the author, but a
    // command after them (`, close`, `, then merge`, a line of a list) is for the router too.
    if (words && !colonWords && (opts.titles
      ? followedByCommand(words, opts.repo)
      : HEDGE.test(words) || /^(?:or|if|unless|probably|possibly)(?![\w-])/i.test(words) || colonEnd(words) !== null)) return ambiguous("ask-author", words);
    return { kind: "commands", items: [], parts: [{ word: "ask-author", ...(words ? { args: words } : {}) }] };
  }
  // "yes but drop 3", "ok but skip 2": a yes, then the commands that change it.
  s = s.replace(YES_BUT, "$1, ");
  const colon = /^([^:\n]*?):(?!\/\/)([\s\S]*)$/.exec(s);
  const read = colon ? colonForm(colon[1]!.trim(), colon[2]!.trim(), s, opts.repo) : list(s, opts);
  return read.kind === "ambiguous" ? (sentenceForm(s, opts.repo) ?? read) : read;
}

const YES_BUT = new RegExp(`^(${YES_WORDS.map(escape).join("|")})\\s*,?\\s+but\\s+(?=\\S)`, "i");

/**
 * A first sentence that is only an entry command, then the instructions ("Fix-up please. The loader should resume ..."): the
 * entry word's colon form, as if a colon stood after the command. null when the first sentence is not one.
 */
function sentenceForm(s: string, repo: string | undefined): Parsed | null {
  const m = /^([^\n.!?:]+)(?:[.!]+\s+|\n+)(\S[\s\S]*)$/.exec(s);
  if (!m) return null;
  const head = withoutPoliteness(m[1]!)?.core ?? m[1]!.trim();
  const r = readList(head, repo);
  if (r.kind !== "read" || r.yes || r.items.length || !r.parts.length || !r.parts.every((p) => ENTRY.has(p.word) || p.word === "after")) return null;
  const read = colonForm(head, m[2]!.trim(), s, repo);
  return read.kind === "ambiguous" ? null : read;
}

/** The whole message as a list of commands, with politeness around it. */
function list(s: string, opts: ParseOptions): Parsed {
  let r = readList(s, opts.repo, opts.titles === true);
  if (r.kind !== "read") {
    // "please stop", "hold for now", "no, wait", "merge please", "lgtm, thanks": politeness around an exact match leaves it one;
    // a leading no or a trailing "for now" only beside a hold.
    const polite = withoutPoliteness(s);
    const q = polite ? readList(polite.core, opts.repo, opts.titles === true) : null;
    const holds = q?.kind === "read" && q.parts.length > 0 && !q.yes && q.parts.every((p) => p.word === "hold");
    if (!q || q.kind !== "read" || (polite!.holdOnly && !holds)) return r.parsed;
    r = q;
  }
  if (!r.parts.length && r.yes) return { kind: "yes", ...(r.items.length ? { items: r.items } : {}), ...(r.weight === null ? {} : { weight: r.weight }) };
  if (!r.parts.length && r.weight === null) return ambiguous("", s);
  return { kind: "commands", items: r.items, parts: withWeight(r.parts, r.weight), ...(r.yes ? { yes: true } : {}) };
}

/** Whether a line sent as a whole message reads as a command, a yes or a weight, politeness around it included. */
const readsAlone = (line: string, repo: string | undefined): boolean => list(line, repo === undefined ? {} : { repo }).kind !== "ambiguous";

const withWeight = (parts: CommandPart[], weight: number | null): CommandPart[] => (weight === null ? parts : [...parts, { word: "weight", weight }]);

/** `<commands>: <items>` (the list form) or `<commands>: <instructions>` after an entry word. */
function colonForm(head: string, tail: string, whole: string, repo: string | undefined): Parsed {
  const r = readList(head, repo);
  if (r.kind !== "read") return ambiguous("", whole);
  const list = readItems(tail, r.last ?? repo);
  if (list.items.length && !list.bad.length) {
    const items = addItems([...r.items], list.items);
    if (!r.parts.length && r.yes) return { kind: "yes", items, ...(r.weight === null ? {} : { weight: r.weight }) };
    return r.parts.length || r.weight !== null ? { kind: "commands", items, parts: withWeight(r.parts, r.weight) } : ambiguous("", whole);
  }
  // A tail that is only a yes or thanks adds no instructions.
  if (r.parts.length && !r.items.length && !r.yes && emptyTail(tail)) return { kind: "commands", items: [], parts: withWeight(r.parts, r.weight) };
  // After a work word's colon the whole tail is that work's instructions, verbatim and never scanned; only the head decides
  // whether the work merges. A bare `fix:` is the instructions alone.
  if (r.parts.some((p) => WORK.has(p.word))) {
    if (r.items.length || r.yes) return ambiguous(describe(withWeight(r.parts, r.weight)), tail);
    const text = tail.slice(0, COMMAND_TEXT_MAX);
    // `fix after #n:` is that bare `fix:` held back.
    const heads = norm(afterClause(head)?.text ?? head) === "fix" ? r.parts.filter((p) => p.word === "after") : r.parts;
    return { kind: "commands", items: [], parts: withWeight([...heads, { word: "fix", part: text, text, colon: true }], r.weight) };
  }
  // A close with no work, items or yes beside it. `close: duplicate of #12` names the reason after the colon, as
  // `close duplicate of #12` does; any words after it are the comment. The reason is read before the doubt check, so the `not`
  // of `close: not planned` doubts nothing.
  const closes = r.parts.some((p) => p.word === "close") && !r.parts.some((p) => ENTRY.has(p.word)) && !r.items.length && !r.yes;
  const bare = closes && r.parts.some((p) => p.word === "close" && !p.reason);
  // A reason may end with a full stop or exclamation mark: `close: not planned.`
  const unended = (s: string) => s.trim().replace(/\s*[.!]+$/, "");
  // `dupe` and `dup` name a duplicate as `duplicate` does; words after the reason, past a second colon, a comma, a semicolon, a
  // full stop or a space, are the comment.
  const asWhole = bare ? readClose(`close ${unended(tail)}`) : null;
  const split = bare && !asWhole ? /^([^:]*?)\s*:\s*([\s\S]+)$/.exec(tail) : null;
  const byColon = split ? readClose(`close ${unended(split[1]!)}`) : null;
  const lead = bare && !asWhole && !byColon ? LEAD_REASON.exec(tail) : null;
  const byLead = lead ? readClose(`close ${lead[1] ?? lead[2]!}`) : null;
  const named = asWhole ?? byColon ?? byLead;
  const rest = byColon ? split![2]! : byLead ? lead![3]! : "";
  const said = asWhole ? "" : named ? (emptyTail(rest) ? "" : rest.trim()) : tail;
  // Beside a merge or close, words that doubt or take it back anywhere in the tail leave the whole message to the router; after a
  // close's reason, only the comment after it is checked.
  const plainTail = tail.replace(/`[^`\n]*`/g, " ");
  const doubted = (named ? said : tail).replace(/`[^`\n]*`/g, " ");
  const final = r.parts.some((p) => p.word === "merge" || p.word === "close");
  if (final && (TAKES_BACK.test(doubted) || GUARD.test(doubted) || MEANING_WORDS.test(doubted))) return ambiguous(describe(withWeight(r.parts, r.weight)), tail);
  if (r.parts.some((p) => p.word === "merge") && NAMES_BRANCH.test(plainTail.trim())) return ambiguous(describe(withWeight(r.parts, r.weight)), tail);
  // The words after the colon, or after the reason there, are the closing comment, unless they read as a condition or a clause
  // about the process. A duplicate wording whose reason cannot be read is the router's, never a plain close.
  const startsOnNewLine = (said: string): boolean => /\n\s*$/.test(whole.slice(0, whole.lastIndexOf(said)));
  if (closes) {
    // A comment after a duplicate's reason that names more items leaves the choice of item to the router.
    if ((byColon ?? byLead)?.as === "duplicate" && NAMES_ITEM.test(rest)) return ambiguous(describe(withWeight(r.parts, r.weight)), tail);
    if (bare && !named && DUPLICATE_LEAD.test(tail)) return ambiguous(describe(withWeight(r.parts, r.weight)), tail);
    if (said ? instructionTail(said) && colonEnd(said) === null : named !== null) {
      // A command on a later line ("merge photocraft#5") is the router's, not part of the closing comment; prose lines stay in it.
      // When the colon ends its line, the first line of the tail is a later line too.
      const lines = said.split("\n");
      const later = (said && startsOnNewLine(said) ? lines : lines.slice(1)).map((line) => line.trim()).filter(Boolean);
      if (later.some((line) => readsAlone(line, repo))) {
        return ambiguous(describe(withWeight(r.parts, r.weight)), tail);
      }
      const comment = said.slice(0, COMMAND_TEXT_MAX);
      const parts = r.parts.map((p): CommandPart => (p.word === "close" ? { ...p, ...(named ? { reason: named } : {}), ...(comment ? { comment } : {}) } : p));
      return { kind: "commands", items: [], parts: withWeight(parts, r.weight) };
    }
  }
  if (r.items.length || r.yes || !r.parts.some((p) => ENTRY.has(p.word)) || !instructionTail(tail)) {
    return ambiguous(r.parts.length ? describe(withWeight(r.parts, r.weight)) : "", tail);
  }
  const heads = r.parts;
  const fix: CommandPart = { word: "fix", part: tail.slice(0, COMMAND_TEXT_MAX), text: tail.slice(0, COMMAND_TEXT_MAX), colon: true };
  const end = colonEnd(tail);
  if (end !== null && end !== "waits") return ambiguous(describe([...heads, fix]), end.words);
  // A merge on the command line and words after the colon that put it off contradict each other: nothing runs.
  if (end === "waits" && heads.some((p) => p.word === "merge")) return ambiguous(describe([...heads, fix]), "merge");
  const parts: CommandPart[] = [...heads, fix, ...(end === "waits" ? [{ word: "no-merge" } as const] : [])];
  return { kind: "commands", items: [], parts: withWeight(parts, r.weight) };
}

type ListRead = { kind: "read"; parts: CommandPart[]; items: ItemRef[]; yes: boolean; weight: number | null; last: string | null } | { kind: "unread"; parsed: Parsed };

/** A reference `after` takes: `#n` or `owner/repo#n`, nothing else. */
const AFTER_REF = String.raw`(?:[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][\w.-]{0,99})?#\d{1,9}`;
/** The commands, then `after` and its references at the end: `review, implement and merge after #443, #450`. */
const AFTER_CLAUSE = new RegExp(String.raw`^([\s\S]*?\S)\s+after\s+(${AFTER_REF}(?:\s*(?:,|\band\b|&)\s*${AFTER_REF})*)$`, "i");
/** Goal work: the commands `after` may stand beside. */
const AFTER_WORK: ReadonlySet<string> = new Set(["review", "fix", "fix-up", "implement", "plan", "merge"]);

/** The `after` clause at the end of a command list, cut off: the text before it and the items it names; null when there is none. */
function afterClause(text: string): { text: string; on: { repo: string | null; number: number }[] } | null {
  const m = AFTER_CLAUSE.exec(text.replace(/[\s.!]+$/, ""));
  if (!m) return null;
  const on: { repo: string | null; number: number }[] = [];
  for (const r of m[2]!.matchAll(new RegExp(String.raw`(?:([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][\w.-]{0,99}))?#(\d{1,9})`, "g"))) {
    const number = Number(r[2]);
    if (!(number > 0)) return null;
    if (!on.some((k) => k.repo === (r[1] ?? null) && k.number === number)) on.push({ repo: r[1] ?? null, number });
  }
  return on.length ? { text: m[1]!, on } : null;
}

/**
 * Commands separated by commas, semicolons, new lines, full stops, `and` or `then`; any segment that is no command leaves it unread.
 * An `after` clause at the end (afterClause) is read beside goal work only, and never in a model's recommendation (`titles`).
 */
function readList(text: string, repo: string | undefined, titles = false): ListRead {
  const after = titles ? null : afterClause(text);
  if (after) {
    const r = readList(after.text, repo, titles);
    if (r.kind !== "read") return r;
    if (!r.parts.some((p) => AFTER_WORK.has(p.word))) return { kind: "unread", parsed: ambiguous(describe(r.parts, r.items), `after ${after.on.map((k) => `${k.repo ?? ""}#${k.number}`).join(", ")}`) };
    // A second `after` earlier in the text ("merge after #3 after #4") joins this one's items: one part names them all.
    const earlier = r.parts.flatMap((p) => (p.word === "after" ? p.on : []));
    const on = [...earlier, ...after.on].filter((k, i, all) => all.findIndex((x) => x.repo === k.repo && x.number === k.number) === i);
    return { ...r, parts: [...r.parts.filter((p) => p.word !== "after"), { word: "after", on }] };
  }
  const inline = pullItems(text, repo);
  const parts: CommandPart[] = [];
  const unknown: string[] = [];
  const weights = new Set<number>();
  let yes = false;
  let firstRead: boolean | null = null;
  const push = (p: CommandPart): void => { if (!parts.some((q) => JSON.stringify(q) === JSON.stringify(p))) parts.push(p); };
  for (const seg of listSegments(inline.text)) {
    const ok = readSegment(seg, parts, push, weights, () => { yes = true; }, titles);
    firstRead ??= ok;
    if (!ok) unknown.push(seg);
  }
  if (weights.size > 1) unknown.push(...[...weights].map((w) => weightWord(w) ?? `weight ${w}`));
  if (unknown.length) return { kind: "unread", parsed: ambiguous(firstRead ? describe(parts, inline.items) : "", unknown.join(", ")) };
  // Work asked for after the merge ("merge it, then review it") is no order the workflow runs: the router's, as its plans are.
  const merge = parts.findIndex((p) => p.word === "merge");
  if (merge >= 0 && parts.slice(merge + 1).some((p) => AFTER_MERGE.has(p.word))) return { kind: "unread", parsed: ambiguous("", text) };
  return { kind: "read", parts, items: inline.items, yes, weight: weights.size ? [...weights][0]! : null, last: inline.last };
}

/** The items of a list: split at commas, semicolons, new lines, full stops, `and` or `then`, each without its joining words. */
function listSegments(text: string): string[] {
  return text.split(/\s*[,;\n]\s*|[.!]+\s+|\s+(?:and\s+then|then|and|&)\s+/i)
    .map((raw) => raw.trim().replace(/^(?:(?:and then|then|and) )+/i, "").replace(/[.!]+$/, "").trim())
    .filter(Boolean);
}

/**
 * The weight a message states in the exact match's own forms, for the router (read.ts), which reads the rest: a list item that is
 * a weight (`low`, `weight 3`), or a command word or numbered plan parts with one after it (`implement low`, `fix 1 urgent`,
 * `drop 2 low`, the `3 urgent` of `fix 1 and 3 urgent`), the items split as a command list splits.
 * Weight words inside prose ("fix the low contrast"), after a colon on their line ("levels: high, low") or on quoted lines never
 * count. null when there is none, or two different ones.
 */
export function statedWeight(text: string, opts: Pick<ParseOptions, "slug" | "repo"> = {}): number | null {
  let s = text.trim().replace(/[‘’]/g, "'");
  const names = [opts.slug ?? []].flat().filter(Boolean);
  if (names.length) s = s.replace(mentionRe(names), "");
  const lines = commentLines(s).map((line) => line.replace(/:(?!\/\/)[\s\S]*$/, ""));
  const weights = new Set<number>();
  // The word of the numbered fix or drop the list item before ends with, which bare numbers continue ("fix 1 and 3 urgent").
  let continues: "fix" | "drop" | null = null;
  for (const seg of listSegments(pullItems(lines.join("\n"), opts.repo).text)) {
    const low = norm(seg.replace(POLITE_LEAD, "").replace(TRAILER_RE, ""));
    const joined = JOINED_WEIGHT.exec(low);
    const numbered: ReturnType<typeof numberedParts> = numberedParts(low, continues) ?? (joined ? numberedParts(joined[1]!, continues) : null);
    const alone = weightOf(low);
    const n = alone ?? (joined && (YES_WORDS.includes(joined[1]!) || bareCommand(joined[1]!) || numbered) ? weightOf(joined[2]!) : null);
    if (n !== null) weights.add(n);
    // A weight or a yes, alone or with its weight ("yes urgent"), names no part, so the numbers after it still continue the fix or
    // drop before it.
    const yes = YES_WORDS.includes(low) || (joined !== null && YES_WORDS.includes(joined[1]!));
    if (alone === null && !yes) continues = numbered?.word ?? null;
  }
  return weights.size === 1 ? [...weights][0]! : null;
}

/** One segment of a command list; false when it is no command. */
function readSegment(seg: string, parts: CommandPart[], push: (p: CommandPart) => void, weights: Set<number>, sayYes: () => void, titles: boolean): boolean {
  const low = norm(seg);
  if (YES_WORDS.includes(low)) { sayYes(); return true; }
  const alone = weightOf(low);
  if (alone !== null) { weights.add(alone); return true; }
  if (/^weight \d+$/.test(low)) return false;
  const reason = readClose(seg);
  if (reason) { push({ word: "close", reason }); return true; }
  // "fix 1 and 2": a bare number continues the numbered fix or drop before it.
  const last = parts[parts.length - 1];
  const continues = last && (last.word === "fix" || last.word === "drop") && typeof last.part === "number" ? last.word : null;
  const numbered = numberedParts(low, continues);
  if (numbered) {
    for (const n of numbered.numbers) push({ word: numbered.word, part: n });
    return true;
  }
  // "fix 1 urgent", "drop 2 low", "3 urgent" after "fix 1": numbered parts with their weight after them.
  const joined = JOINED_WEIGHT.exec(low);
  const weighted = joined ? numberedParts(joined[1]!, continues) : null;
  if (weighted) {
    const n = weightOf(joined![2]!);
    if (n === null) return false;
    for (const p of weighted.numbers) push({ word: weighted.word, part: p });
    weights.add(n);
    return true;
  }
  const named = NAMED_PART.exec(seg);
  if (named && titles && !/^(?:up|all|everything)$/i.test(named[2]!.trim())) {
    const words = named[2]!.trim();
    push(/^fix$/i.test(named[1]!) ? { word: "fix", part: words, text: words } : { word: "drop", part: words });
    return true;
  }
  // Bare numbers with no numbered fix or drop before them.
  if (!named && partNumbers(seg)) return false;
  const repin = /^auto[-\s]?repin(?:\s+(.+))?$/i.exec(seg);
  if (repin) {
    const args = repin[1]?.trim().replace(/\s+/g, " ") ?? "";
    if (!validRepin(args)) return false;
    push({ word: "autorepin", args });
    return true;
  }
  const ignore = /^ignore\s+(\S+)$/i.exec(seg);
  if (ignore) {
    if (!parsePrRef(ignore[1]!) && !parsePinRef(ignore[1]!)) return false;
    push({ word: "ignore", args: ignore[1]! });
    return true;
  }
  // "merge urgent", "implement weight 3": a command word with its weight after it.
  if (joined) {
    const n = weightOf(joined[2]!);
    if (n === null) return false;
    if (YES_WORDS.includes(joined[1]!)) {
      sayYes();
      weights.add(n);
      return true;
    }
    const c = bareCommand(joined[1]!);
    if (!c) return false;
    push(c);
    weights.add(n);
    return true;
  }
  const c = bareCommand(low);
  if (!c) return false;
  push(c);
  return true;
}

/** A fix or drop of plan parts and what it names: `fix 1`, `drop parts 2 3`, `skip finding 4`, `fix the header`. */
const NAMED_PART = /^(fix|drop|skip|leave out)\s+(?:(?:parts?|findings?)\s+)?(.+)$/i;

/**
 * The parts a numbered fix or drop names (`fix 1`, `drop parts 2 3`, `fix 1-3`), or bare part numbers when `continues` is the word
 * of the numbered fix or drop just before them ("fix 1 and 3"); null for anything else.
 */
function numberedParts(text: string, continues: "fix" | "drop" | null): { word: "fix" | "drop"; numbers: number[] } | null {
  const named = NAMED_PART.exec(text);
  const numbers = partNumbers(named ? named[2]! : text);
  if (!numbers) return null;
  if (named) return { word: /^fix$/i.test(named[1]!) ? "fix" : "drop", numbers };
  return continues ? { word: continues, numbers } : null;
}

/** A list item's words before a trailing weight, and the weight as written: `merge urgent`, `implement it weight 3`. */
const JOINED_WEIGHT = new RegExp(`^(.+?) (${Object.keys(WEIGHT_WORDS).join("|")}|weight \\d+)$`);

/** A weight as a list item writes it (`urgent`, `weight 3`), or null: other words, or a number out of range. */
function weightOf(low: string): number | null {
  if (isWeightWord(low)) return WEIGHT_WORDS[low];
  const w = /^weight (\d+)$/.exec(low);
  const n = w ? Number(w[1]) : NaN;
  return n >= WEIGHT_MIN && n <= WEIGHT_MAX ? n : null;
}

/** The command a bare command word names, `it` or `this` after it allowed ("plan it", "implement this"); null for anything else. */
function bareCommand(low: string): CommandPart | null {
  // "plan it", "review it": the item the message is on, as "merge it" is.
  const c = commandOf(low) ?? commandOf(low.replace(OBJECT, ""));
  if (!c || c.word === "drop" || c.word === "autorepin" || c.word === "ignore") return null;
  // "fix this" on an issue means implement it, not the fix-up of a review's findings: it stays free text.
  if (c.word === "fix" && /\s+this$/.test(low)) return null;
  // `fix` with no part is the fix-up: it fixes every finding nobody dropped.
  return { word: c.word === "fix" ? "fix-up" : c.word };
}

/** Work that runs before a merge, never after it. */
const AFTER_MERGE: ReadonlySet<string> = new Set(["review", "investigate", "plan", "implement", "fix-up", "fix"]);

/** The item as a command word's object: "plan it", "implement this" (never "fix this"). */
const OBJECT = /\s+(?:it|this)$/;

/** Part numbers written as digits or `#n`, joined by spaces or written as a range (`1-3`); null for anything else. */
function partNumbers(arg: string): number[] | null {
  const out: number[] = [];
  for (const tok of arg.trim().split(/\s+/)) {
    const range = /^#?(\d+)[-–]#?(\d+)$/.exec(tok);
    if (range) {
      const a = Number(range[1]), b = Number(range[2]);
      if (a < 1 || b <= a || b - a > 20) return null;
      for (let n = a; n <= b; n++) out.push(n);
      continue;
    }
    const d = /^#?(\d+)$/.exec(tok);
    if (!d || Number(d[1]) < 1) return null;
    out.push(Number(d[1]));
  }
  return out.length ? out : null;
}

/**
 * The command in a GitHub comment, or null when no line of it is addressed to the app. A command starts on a line of its own with
 * `@<slug>`; quoted, fenced, indented and HTML-commented lines never count (commentLines). In the list form, the lines after
 * `@<slug> merge:` up to the next blank or hidden line are the items. Several addressed lines are read as one text, so an unclear
 * mix is ambiguous rather than half run. A command whose comment goes on with a condition ("merge", then "after CI is green") is
 * ambiguous too; a hold stands, whatever the comment says about it.
 */
export function parseComment(body: unknown, slug: string | readonly string[], opts: Omit<ParseOptions, "slug"> = {}): Parsed | null {
  const a = addressed(body, slug);
  if (!a) return null;
  const p = parse(a.texts.join("\n"), opts);
  if (p.kind === "commands" && p.parts.every((x) => x.word === "hold")) return p;
  // An `ask author:` line is verbatim words for the author; a later addressed line is a command of its own, not part of them.
  if (a.texts.length > 1 && !opts.titles && /^\s*ask\s+(?:the\s+)?author(?![\w-])\s*:/i.test(a.texts[0]!.trim().replace(/[‘’]/g, "'"))) {
    return ambiguous("ask-author", a.texts.join("\n"));
  }
  if (a.condition === null) return p;
  if (p.kind === "ambiguous") return { ...p, rest: [p.rest, a.condition].filter(Boolean).join(", ") };
  return ambiguous(p.kind === "yes" ? "yes" : describe(p.parts, p.items), a.condition);
}

/** The text without a leading mention of the app (`@<slug>`, `@<slug>[bot]`). */
export const withoutMention = (text: string, slug: string | readonly string[]): string => {
  const names = [slug].flat().filter(Boolean);
  return names.length ? text.trimStart().replace(mentionRe(names), "") : text;
};

const ASK_RE = /^(?:(?:please|pls)\s+)?ask(?![\w-])[\s,:]*/i;
/** `ask author`, `ask the author`: the ask-author command, never a question. */
const AUTHOR_NEXT = /^(?:the\s+)?author(?![\w-])/i;

/**
 * The question of an `ask <question>` message ("ask why does the export drop alpha?"), as written after `ask`; null for any other text,
 * `ask author` and its forms included. A mention of the app in front is dropped. Nothing else of the text is read: the question is the
 * person's own words, with no question mark needed.
 */
export function askedQuestion(text: string, opts: Pick<ParseOptions, "slug"> = {}): string | null {
  let s = text.trim().replace(/[‘’]/g, "'");
  const names = [opts.slug ?? []].flat().filter(Boolean);
  if (names.length) s = s.replace(mentionRe(names), "");
  const m = ASK_RE.exec(s);
  if (!m) return null;
  const q = s.slice(m[0].length).trim();
  return /[\p{L}\p{N}]/u.test(q) && !AUTHOR_NEXT.test(q) ? q.slice(0, COMMAND_TEXT_MAX) : null;
}

/** The addressed texts of a comment and the first condition after them; null when no line is addressed to the app. */
function addressed(body: unknown, slug: string | readonly string[]): { texts: string[]; condition: string | null } | null {
  const names = [slug].flat().filter(Boolean);
  if (typeof body !== "string" || !names.length) return null;
  const lines = commentLines(body.slice(0, BODY_MAX));
  const mention = mentionRe(names);
  const texts: string[] = [];
  let condition: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!mention.test(line)) continue;
    let text = line.replace(mention, "");
    if (/^[^:]+:(?!\/\/)/.test(text)) {
      while (i + 1 < lines.length && lines[i + 1] && !mention.test(lines[i + 1]!)) text += `\n${lines[++i]}`;
    }
    texts.push(text);
    condition ??= conditionIn(lines.slice(i + 1), mention);
  }
  return texts.length ? { texts, condition } : null;
}

/** Words a condition may start with before its own ("please only merge it when ..."). */
const LEAD_IN = new Set(["and", "so", "then", "only", "just", "please", "pls", "also", "though", "maybe", "perhaps", "thanks", "ok", "okay", "yes", "no", "let", "us", "lets", "let's", "i", "i'd", "we", "we'd", "would", "should", "do", "go", "land", "merge", "it", "this", "that", "the"]);

/**
 * The sentence with a condition in what follows an addressed line, up to the end of the next paragraph, or null. A condition opens its line or
 * clause ("but wait for CI", "only merge it when CI is green"); the same word inside another sentence ("it crashed when a file was empty") is a reason.
 * `don't` counts as `do not`; unless and until count anywhere.
 */
function conditionIn(after: readonly string[], mention: RegExp): string | null {
  let gaps = 0, text = false;
  for (const line of after) {
    if (mention.test(line)) return null;
    if (!line) { gaps += text || gaps === 0 ? 1 : 0; text = false; if (gaps > 2) return null; continue; }
    text = true;
    if (gaps > 1) return null;
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      for (const clause of sentence.toLowerCase().replace(/’/g, "'").replace(/\bdon'?t\b/g, "do not").split(/[,;:()]|\s[-–—]\s/)) {
        const words = clause.replace(/[^\p{L}\p{N}' -]+/gu, " ").replace(/^[\s-]+/, "").split(/\s+/).filter(Boolean);
        if (CONDITION.test(words.find((w) => !LEAD_IN.has(w)) ?? "") || words.some((w) => w === "unless" || w === "until")) return sentence.replace(/[.!]+$/, "").slice(0, 200);
      }
    }
  }
  return null;
}

/** `<pull request> [via <branch>]` or `off`, as the existing autorepin command takes them. */
function validRepin(args: string): boolean {
  const m = /^(\S+)(?:\s+via\s+(\S+))?$/i.exec(args);
  if (!m) return false;
  if (m[1]!.toLowerCase() === "off") return m[2] === undefined;
  return !!parsePrRef(m[1]!) && (m[2] === undefined || !!parseBranch(m[2]));
}

const URL_RE = /^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/(\d+)(?:[/?#]\S*)?$/i;
const FULL_RE = /^((?:[\w.-]+\/)?[\w.-]+)#(\d+)$/;

/** The item a token names: a GitHub link or `[owner/]repo#n`; null for anything else. */
function refOf(tok: string): ItemRef | null {
  const url = URL_RE.exec(tok);
  const full = FULL_RE.exec(tok);
  const ref = url ? { repo: `${url[1]}/${url[2]}`, number: Number(url[3]) } : full ? { repo: full[1]!, number: Number(full[2]) } : null;
  return ref && Number.isSafeInteger(ref.number) && ref.number > 0 ? ref : null;
}

const addItems = (into: ItemRef[], more: readonly ItemRef[]): ItemRef[] => {
  for (const r of more) if (!into.some((i) => i.repo === r.repo && i.number === r.number)) into.push(r);
  return into;
};

/** Text that ends where a plan part's number follows (`fix `, `drop 1 and `): a number after it is a part, not an item. */
export const PART_BEFORE = /\b(?:drop|fix)(?:\s+(?:parts?|findings?|changes?))?(?:(?:\s*[,;]\s*|\s+and\s+|\s+)#?\d+)*(?:\s*[,;]\s*|\s+and\s+|\s+)$/i;

/**
 * Items written inline, taken out of the text: `[owner/]repo#n` and GitHub links anywhere, and `#n` when a repo is known (the last
 * one written before it, else `repo`). A `#n` after `drop` or `fix` stays a plan part, and the arguments of autorepin, of ignore and of a close
 * as a duplicate stay their own.
 */
function pullItems(text: string, repo: string | undefined): { text: string; items: ItemRef[]; last: string | null } {
  const items: ItemRef[] = [];
  let last = repo ?? null;
  const out = text.replace(/(^|[\s,;(])(https?:\/\/[^\s,;]+|(?:[\w.-]+\/)?[\w.-]*#\d+)(?=$|[\s,;)!?]|\.(?:\s|$))/g, (m, pre: string, raw: string, at: number) => {
    const before = text.slice(0, at + pre.length);
    if (/auto[-\s]?repin\s*$/i.test(before) || /\bignore\s*$/i.test(before) || /\b(?:duplicate|dupe|dup)\s+of\s*$/i.test(before)) return m;
    const tok = raw.replace(/[.)!?]+$/, "");
    let ref = refOf(tok);
    if (!ref && /^#\d+$/.test(tok)) {
      if (!last || PART_BEFORE.test(before)) return m;
      ref = { repo: last, number: Number(tok.slice(1)) };
      if (!Number.isSafeInteger(ref.number) || ref.number < 1) return m;
    }
    if (!ref) return m;
    last = ref.repo;
    addItems(items, [ref]);
    return `${pre} `;
  });
  return { text: out, items, last };
}

/** Items in a list: `owner/name#12`, `name#12`, a GitHub URL, or a bare `#12`/`12` taking the repo before it. */
function readItems(text: string, repo: string | undefined): { items: ItemRef[]; bad: string[] } {
  const items: ItemRef[] = [];
  const bad: string[] = [];
  let last = repo ?? null;
  for (const raw of text.split(/[\s,;]+/)) {
    const tok = raw.replace(/[.)]+$/, "");
    if (!tok || /^(?:and|&)$/i.test(tok)) continue;
    const short = /^#?(\d+)$/.exec(tok);
    const ref = refOf(tok) ?? (short && last ? { repo: last, number: Number(short[1]) } : null);
    if (!ref || !Number.isSafeInteger(ref.number) || ref.number < 1) { bad.push(tok); continue; }
    last = ref.repo;
    if (!items.some((i) => i.repo === ref.repo && i.number === ref.number)) items.push(ref);
  }
  return { items, bad };
}
