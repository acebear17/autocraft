// What keeps a reading of a person's text from running: negation, hedges, questions, conditions and later times, and after an entry
// word's colon the clauses about the process rather than the code. The exact match (parse.ts) uses colonEnd on a merge's colon tail and a close's comment;
// the router (read.ts) uses hedged and instructionsInDoubt before a reading runs without asking. Pure; no Node imports.

/** Inline code is the person's words about the code, never about the process. */
const withoutCode = (s: string): string => s.replace(/`[^`\n]*`/g, " ");

/**
 * Words that turn, soften or ask about what they stand beside ("should we merge this" asks, without a question mark). A message holding
 * one never runs a reading, unless the reading is a hold.
 */
export const GUARD = /(?<![\w-])(?:not|never|maybe|perhaps|unless|dont|do not|cannot|cant|wont|shouldnt|should|could we|can we)(?![\w-])|n't(?![\w-])|\?/i;
/** Words that reverse or postpone a command: a reply holding one is never read back as that command. */
export const MEANING_WORDS = /(?<![\w-])(?:don't|dont|do not|not|no|never|wait|hold|stop|pause|later|unless|but|if|instead|n't)(?![\w-])|n't(?![\w-])/i;
/** Words that open a condition on what was said before. */
export const CONDITION = /^(?:if|unless|but|wait|after|when|until|not)$/;
/** Words that put a command off to a later time or carve something out of it, beside CONDITION. */
const LATER = /(?<![\w-])(?:if|after|when|until|once|before|later|tomorrow|except|without|minus|other than|apart from|instead of)(?![\w-])/i;
/** Words that doubt or ask rather than instruct ("maybe", "should we", a question mark). */
export const HEDGE = /(?<![\w-])(?:maybe|perhaps|unless|not sure|unsure|i guess|i think|could we|can we|should we|would it)(?![\w-])|\?/i;

const CI = String.raw`(?:the\s+)?(?:ci(?:\s+checks)?|checks|tests|build)`;
const PASSES = String.raw`(?:is\s+|are\s+|goes\s+|turns\s+|has\s+|have\s+)?(?:green|pass(?:es|ed)?|succeeds?|succeeded|done|finished|finishes)`;
/**
 * Conditions every merge meets anyway: green CI and mergeable (`merge`), and the review (`entry`: only beside a start whose steps
 * hold the review). Beside what they need they doubt nothing.
 */
const ACCEPTED: readonly { re: RegExp; needs: "merge" | "entry" }[] = [
  { re: new RegExp(String.raw`(?<![\w-])(?:only\s+)?(?:once|when|after|as soon as|if)\s+(?:${CI}\s+${PASSES}|(?:it's|it is|it)\s+(?:green|passes|goes green|turns green))(?![\w-])`, "gi"), needs: "merge" },
  { re: new RegExp(String.raw`(?<![\w-])(?:only\s+)?after\s+(?:green\s+)?${CI}(?![\w-])`, "gi"), needs: "merge" },
  { re: /(?<![\w-])(?:only\s+)?on\s+green\s+ci(?![\w-])/gi, needs: "merge" },
  { re: /(?<![\w-])(?:only\s+)?(?:once|when)\s+(?:it's\s+|it is\s+|you're\s+|you are\s+)?ready(?![\w-])/gi, needs: "merge" },
  { re: /(?<![\w-])(?:only\s+)?(?:(?:after|once|when|if)\s+(?:the\s+|a\s+)?review(?:\s+(?:is\s+)?(?:done|passes|finished|clean))?|(?:after|once|when)\s+(?:it's\s+|it is\s+|it has been\s+)?reviewed)(?![\w-])/gi, needs: "entry" },
];

/** An item as a wait names it: `#12`, `repo#12`, `owner/repo#12`, or `issue 12`, `PR 12`, `pull request #12`. */
const WAIT_REF = String.raw`(?:(?:(?:the\s+)?(?:issue|pr|pull\s+request)\s+)?(?:[\w.-]+\/)?[\w.-]*#\d+|(?:the\s+)?(?:issue|pr|pull\s+request)\s+\d+)`;
/**
 * The end of a wait clause: only the sentence's end follows, politeness aside, or the comma or "and" a condition stripped before
 * leaves. Anything more ("on Friday", "and I approve", "is reverted") is more of the condition, which keeps the clause.
 */
const CLAUSE_END = String.raw`(?![\w-])(?=(?:\s*(?:,|&|and(?![\w-])))?(?:\s*(?:please|pls|thanks|thank\s+you|thx)(?![\w-]))*\s*(?:$|[.!;:]+(?:\s|$)))`;
/** A wait for items to land: "after #443", "once lib#12 lands", "only after issue 443 and #450 are merged". */
const AFTER_ITEMS = new RegExp(String.raw`(?<![\w-])(?:only\s+)?(?:after|once|when|as\s+soon\s+as)\s+(${WAIT_REF}(?:\s*(?:,|\band\b|&)\s*${WAIT_REF})*)(?:\s+(?:(?:has|have)\s+(?:landed|been\s+merged|been\s+closed)|(?:is|are)\s+(?:merged|closed|done|in|landed)|lands?|merges?|closes?|(?:gets?|goes|go)\s+(?:merged|closed|in)))?${CLAUSE_END}`, "gi");
/** Going on without an item: "without #450", "without waiting for lib#12". */
const WITHOUT_ITEM = new RegExp(String.raw`(?<![\w-])without\s+(?:waiting\s+(?:for|on)\s+)?(${WAIT_REF})${CLAUSE_END}`, "gi");

/** The items a wait clause names, as repo name ("" when not written) and number. */
const waitRefs = (s: string): { repo: string; number: number }[] =>
  [...s.matchAll(/(?:((?:[\w.-]+\/)?[\w.-]+)?#|(?:issue|pr|pull\s+request)\s+)(\d+)/gi)].map((m) => ({ repo: (m[1] ?? "").split("/").pop()!.toLowerCase(), number: Number(m[2]) }));
/** Whether every item of a wait clause is one of the plan's own (`mine`, as written): the same number and repo, where none written is `repo`. */
const allMine = (clause: string, mine: readonly string[], repo: string): boolean => {
  const own = mine.flatMap(waitRefs);
  const said = waitRefs(clause);
  const here = repo.split("/").pop()!.toLowerCase();
  return said.length > 0 && said.every((r) => own.some((o) => o.number === r.number && (o.repo || here) === (r.repo || here)));
};

/**
 * The text without the conditions the plan meets anyway: green CI beside a merge, the review beside a merge that reviews first, a
 * wait for exactly the items its after waits for (`after`), and going on without the item its ignore names (`ignore`). `repo`: the
 * item's, which a bare #n names.
 */
export function withoutAccepted(text: string, o: { merges: boolean; reviews: boolean; after?: readonly string[]; ignore?: readonly string[]; repo?: string }): string {
  let s = text;
  for (const { re, needs } of ACCEPTED) if (o.merges && (needs === "merge" || o.reviews)) s = s.replace(re, " ");
  // Again until nothing changes: a wait that ends the sentence only once the clause after it is gone ("after #3 without #4").
  for (let before = ""; before !== s;) {
    before = s;
    if (o.after?.length) s = s.replace(AFTER_ITEMS, (m, refs: string) => (allMine(refs, o.after!, o.repo ?? "") ? " " : m));
    if (o.ignore?.length) s = s.replace(WITHOUT_ITEM, (m, ref: string) => (allMine(ref, o.ignore!, o.repo ?? "") ? " " : m));
  }
  return s;
}

/** A text that negates, hedges, asks or sets a condition. Such a text never runs a reading, unless it is a hold. */
export function hedged(text: string): boolean {
  const s = withoutCode(text).replace(/[‘’]/g, "'");
  return GUARD.test(s) || MEANING_WORDS.test(s) || LATER.test(s) || s.toLowerCase().split(/[^\p{L}']+/u).some((w) => CONDITION.test(w));
}

// After a merge or close colon a clause about the code is the person's instructions, whatever words it uses ("merge the two layers",
// "we keep both rows"); only a clause about the process counts: the merge, waiting or holding, keeping the item open, a person looking
// or approving first, or a time. One that clearly puts the merge off ("we'll merge it later", "let me look before it goes in") keeps the
// work from merging; any other ("then merge", "once CI is green", "don't wait for me") leaves the end open. Code words err toward the
// process: a clause about code that reads as a wait only keeps the work from merging, and one that reads as anything else runs nothing.
/** The default branch, as merged into the pull request's branch: "main", "the latest main", "current master", "origin/main", "the base branch". */
const DEFAULT_BRANCH = String.raw`(?:the\s+)?(?:(?:latest|current|new)\s+)?(?:main|master|trunk|upstream|origin\/[\w./-]+|default\s+branch|base\s+branch|target\s+branch)(?![\w-])`;
/** After a merge word: a merge of the default branch into the pull request's branch ("merge main", "merging in current main"). */
const NOT_DEFAULT_BRANCH = String.raw`(?!\s+(?:(?:in|from)\s+)?${DEFAULT_BRANCH})`;
/**
 * A verb of the process rather than the code; "the review" names what it found. A merge conflict, merge marker or merge commit is code,
 * and so is merging the default branch into the pull request's branch ("merge main first", "merge in the latest default branch",
 * "after merging current main").
 */
const PROCESS_WORD = new RegExp(String.raw`(?<![\w-])(?:merg(?:e|es|ed|ing)(?!\s+(?:conflicts?|markers?|commits?|base))${NOT_DEFAULT_BRANCH}|land(?:s|ed)?|ship(?:s|ped)?|push(?:es|ed)?|approv(?:e|es|ed|al)|decid(?:e|es|ed)|ping|tell|wait(?:s|ing)?|hold(?:s|ing)?|leave|(?<!(?:the|a|this|that|its|their|our|latest|last)\s+)review(?:s|ed)?|look(?:s|ed)?|check\s+with|goes\s+in|go\s+in|keep\s+(?:it|this|that)\s+open|rush|hurry)(?![\w-])`, "i");
/** A condition word, which is about the process when the checks follow it ("once CI is green"). */
const PROCESS_CONDITION = /(?<![\w-])(?:as\s+soon\s+as|once|when(?:ever)?|after|before|until|till|if|unless)(?![\w-])(.*)$/i;
const CHECKS = /(?<![\w-])(?:ci|checks?|green|tests?\s+pass(?:es)?|builds?\s+pass(?:es)?|ready)(?![\w-])/i;
/** Words after a merge that make it a merge of code: an object that is not the pull request ("merge the two layers", "merge them into one entry"). */
const CODE_MERGE_AFTER = new RegExp(String.raw`^(?:\s+(?:(?:the|these|those|both|all|any|each|every|two|three|four|duplicate|adjacent|overlapping|matching|identical|equal|similar|its|their)\s+)*(?!(?:the|these|those|both|all|any|each|every|it|this|that|them|pr|prs|pull|requests?|changes?|branch(?:es)?|fix(?:es)?|work|later|now|soon|once|when|after|before|until|till|by|tomorrow|today|tonight|in|into|me|us|then|and|yet|right|first)(?![\w-]))[a-z][\w-]*|\s+(?:it|them|these|those|this|that)\s+(?:into|with)\s+(?!(?:the\s+)?(?:main|master|trunk|default|base|target|release|upstream|develop|dev)(?![\w-])))`, "i");
/** A person, then looking, reviewing, approving or deciding: someone the merge waits for. */
const COLON_GATE = /(?:(?<![\w-])(?:let\s+me|let\s+us|let's|lets|i|we|i'll|we'll|i'd|we'd|i\s+will|we\s+will)|(?<![\w.-])@[\w-]+)\s+(?:(?:will|can|should|must|want\s+to|need\s+to|like\s+to|have\s+to|to|first)\s+)*(?:(?:take|have)\s+a\s+)?(?:look|review|approve|sign\s+off|check|test|try|see|decide)(?![\w-])/i;
/** Words that put the merge off: waiting or holding for the process, keeping the item open, a later time, or before or until a merge, release, review or person. */
const COLON_WAIT = new RegExp([
  String.raw`(?<![\w-])wait(?:s|ing)?(?:\s+(?:for\s+(?:me|us|my|our|@[\w-]+|approval|review|(?:the|a)\s+(?:release|review|approval|merge|go-ahead))|until|till|on\s+(?:me|us|@[\w-]+)|before|to\s+merge)(?![\w-])|\s*$)`,
  String.raw`(?<![\w-])hold(?:s|ing)?(?:\s+(?:off|it|this|that|merging|the\s+(?:merge|pr|pull\s+request|merging)|for\s+now|until|till)(?![\w-])|\s*$)`,
  String.raw`(?<![\w-])(?:keep|leave)\s+(?:it|this|that|the\s+(?:pr|pull\s+request|issue))\s+open(?![\w-])`,
  String.raw`(?<![\w-])(?:later|tomorrow|tonight|eventually|someday|sometime|for\s+now|next\s+(?:week|time|release|sprint))(?![\w-])`,
  String.raw`(?<![\w-])(?:before|until|till|after)\s+(?:.*\s)?(?:merg(?:e|es|ed|ing)${NOT_DEFAULT_BRANCH}|land(?:s|ed|ing)?|(?:goes|go|gets|get)\s+in|releases?|approv(?:e|es|ed|al)|reviews?|reviewed|sign(?:s|ed)?\s+off|i|we|me|us|you|@[\w-]+)(?![\w-])`,
].join("|"), "i");
/** The merge as the process: landing, shipping or going in. */
const COLON_MERGE = /(?<![\w-])(?:land(?:s|ed)?|ship(?:s|ped)?\s+(?:it|this|that)|(?:goes|go|gets|get)\s+in)(?![\w-])/i;
const MERGE_WORD = /(?<![\w-])merg(?:e|es|ed|ing)(?![\w-])/gi;
/** Words that tell someone about the work rather than describe it ("ping me", "let me know"). */
const COLON_TELL = /(?<![\w-])(?:ping|tell\s+(?:me|us|@[\w-]+)|notify\s+(?:me|us|@[\w-]+)|let\s+(?:me|us)\s+know|soon|asap|rush|hurry)(?![\w-])/i;
/** Words that turn a wait round ("don't wait for me", "no need to hold it", "merge without waiting"). */
const COLON_OTHER = /(?<![\w-])(?:not|never|no\s+need|without|dont)(?![\w-])|n't(?![\w-])/i;

/** Whether a clause merges the pull request: a merge word other than a merge of code, the default branch or a conflict, or landing it. */
function mergesItem(clause: string): boolean {
  if (COLON_MERGE.test(clause)) return true;
  for (const m of clause.matchAll(MERGE_WORD)) {
    if (PROCESS_WORD.exec(clause.slice(m.index))?.index !== 0) continue;
    if (!CODE_MERGE_AFTER.test(clause.slice(m.index + m[0].length))) return true;
  }
  return false;
}

/**
 * Whether a text speaks of merging the pull request at all ("leave the merge to me", "I'll land it"), whatever it says of it; a merge
 * conflict, marker or commit, or merging the default branch in, is code.
 */
export function namesTheMerge(text: string): boolean {
  const s = withoutCode(text);
  return COLON_MERGE.test(s) || [...s.matchAll(MERGE_WORD)].some((m) => PROCESS_WORD.exec(s.slice(m.index))?.index === 0);
}

/**
 * What a clause after an entry word's colon is about: the code, a wait for the merge, or the process in some other way. `reports`:
 * the work only comes back with a review or a plan, so telling the person ("tell me which parts change") is what it reports.
 */
function colonClause(clause: string, reports: boolean): "code" | "waits" | "unclear" {
  const waits = COLON_WAIT.test(clause) || COLON_GATE.test(clause);
  const merges = mergesItem(clause);
  const cond = PROCESS_CONDITION.exec(clause);
  const checks = cond !== null && CHECKS.test(cond[1]!);
  if (!reports && COLON_TELL.test(clause)) return "unclear";
  if (!waits && !merges && !checks) return "code";
  if (checks || COLON_OTHER.test(clause) || HEDGE.test(clause)) return "unclear";
  return waits ? "waits" : "unclear";
}

/**
 * How the clauses after an entry word's colon end the work: null when they are all about the code, "waits" when the others clearly
 * put the merge off, else the first clause about the process. `reports`: the work is a review or a plan (colonClause).
 */
export function colonEnd(instruction: string, o: { reports?: boolean } = {}): "waits" | { words: string } | null {
  const clauses = withoutCode(instruction).split(/[,;.!\n]+|\s+(?=(?:but|though|although|and|then|as\s+soon\s+as|once|when|whenever|after|before|until|till)\s)/i).map((c) => c.trim().replace(/^[-*•]\s+/, "")).filter(Boolean);
  let words: string | null = null;
  let waits = false;
  for (const c of clauses) {
    const plain = c.replace(/^(?:but|though|although|and|then)\s+/i, "");
    const about = colonClause(plain, o.reports === true);
    if (about === "unclear") words ??= plain;
    if (about === "waits") waits = true;
  }
  if (words !== null) return { words };
  return waits ? "waits" : null;
}

/** A day, a time or a release: what a condition about the process waits for ("before Friday", "after the 2.4 release"). */
const WHEN_WORD = /(?<![\w-])(?:today|tonight|tomorrow|morning|afternoon|evening|weekend|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday|release|sprint|deadline|demo|\d{1,2}(?::\d\d)?\s*(?:am|pm))(?![\w-])/i;
/** A person the work would wait on: the writer, the reader, or someone named. */
const PERSON = /(?<![\w-])(?:i|we|you|me|us|i'm|we're|you're|i'll|we'll|you'll)(?![\w-])|(?<![\w.-])@[\w-]+/i;
/** A name in a sentence ("when Marta is back"): a capitalised word after the first that is no code (no dot, bracket or underscore around it). */
const NAME = /(?<=\s)[A-Z][a-z]+(?![\w(.])/;
/** Being somewhere or free: a person's state, not the code's. */
const AWAY = /(?<![\w-])(?:back|available|around|online|offline|free|away|returns?|returned)(?![\w-])/i;

/**
 * Whether instructions that open with a condition word describe the code ("when merging the two layers, keep the top blend mode",
 * "when the user closes the last tab the session should stay open") rather than set a condition on the work ("once CI is green",
 * "when you're ready", "after the release", "once Dylan approves"): every clause is about the code (colonEnd), and the opening clause
 * names no check, wait, person, day or step of the process. Five words at least: a short condition is a condition.
 */
export function codeCondition(instructions: string): boolean {
  const s = withoutCode(instructions).replace(/[‘’]/g, "'");
  if (s.trim().split(/\s+/).length < 5 || colonEnd(s) !== null) return false;
  const first = s.split(/[,;.!\n]/)[0]!;
  return !(CHECKS.test(first) || COLON_WAIT.test(first) || COLON_GATE.test(first) || COLON_TELL.test(first) || WHEN_WORD.test(first) || NAME.test(first) || AWAY.test(first) || PERSON.test(first.split(/\s+/).slice(0, 3).join(" ")) || mergesItem(first) || (PROCESS_WORD.test(first) && !/merg/i.test(PROCESS_WORD.exec(first)![0])));
}

/** Words that put work off to a later time. */
const LATER_TIME = /(?<![\w-])(?:later|until|till|tomorrow|tonight|unless|soon|eventually|someday|sometime|next\s+(?:week|time|release|sprint))(?![\w-])/i;

/**
 * Whether a person's text, read as instructions, still doubts or puts off the work: a question mark, a hedge ("maybe", "should we"), a
 * later time, or a clause about the process as colonEnd reads one (the merge, waiting, a person looking first). Its "not", "if" and
 * "when" inside clauses about the code doubt nothing.
 */
export function instructionsInDoubt(text: string): boolean {
  const s = withoutCode(text).replace(/[‘’]/g, "'");
  return HEDGE.test(s) || LATER_TIME.test(s) || colonEnd(s) !== null;
}
