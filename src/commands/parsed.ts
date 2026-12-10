// What the exact match reads text into (parse.ts): the command words with their arguments, the items, the weight words and
// the longest command text. Plain types and constants, shared by every surface and by the dashboard bundle.

export const WEIGHT_MIN = 1;
export const WEIGHT_MAX = 10;
export const WEIGHT_NORMAL = 5;
export const WEIGHT_WORDS = { urgent: 10, high: 8, low: 2 } as const;

/**
 * The longest command text any surface takes, and so the longest instructions after fix: 6,000 characters, the most Discord's slash
 * command lets a person type into one option. Every surface uses it, so the same instructions can be sent from any of them.
 */
export const COMMAND_TEXT_MAX = 6000;
export type WeightWord = keyof typeof WEIGHT_WORDS;

export type ItemRef = { repo: string; number: number };

/** Where a person starts an item's work: the entry words of the vocabulary. */
export type Entry = "review" | "fixup" | "implement" | "merge";

/** A registered control: a state change a panel needs that is not one of the command words. */
export type Control = "resume-breaker" | "release-outside" | "set-automatic" | "runner-settings";

/** Why a close command closes the item. `of`: the item it duplicates; a null repo is the closed item's own. */
export type CloseReason = { as: "completed" | "not-planned" } | { as: "duplicate"; of: { repo: string | null; number: number } };

/** One command word with its arguments, as the parser understood it. */
export type CommandPart =
  | { word: "review" | "investigate" | "fix-up" | "implement" | "plan" | "merge" | "backlog" | "hold" | "resume" | "take" | "release" | "autorepin" | "ignore" | "update"; args?: string }
  /** `args`: the person's own words for the author, as written. */
  | { word: "ask-author"; args?: string }
  /** `comment`: the person's words after `close:`, as written, posted as the closing comment. */
  | { word: "close"; reason?: CloseReason; comment?: string }
  | {
    word: "drop" | "fix"; part: number | string; /** A fix's words as written, which the fix-up carries out when they name no part of the plan. */ text?: string;
    /** The words followed an entry word's colon (`merge: X`): that word says how the work starts, not where it ends. */ colon?: true;
  }
  | { word: "weight"; weight: number }
  /** After an entry word's colon, a clause that puts the merge off ("keep it open"): the work comes back to the person instead of merging. */
  | { word: "no-merge" }
  /** `after #N[, owner/repo#M]` beside goal work: it starts once those items have landed. A null repo is the item's own. */
  | { word: "after"; on: { repo: string | null; number: number }[] };

/**
 * `items` is the list after a colon; empty means the item the text was written on. `understood` is the canonical text of what was
 * read (`fix-up, merge, urgent`) and `rest` the words that were not, as written.
 */
export type Parsed =
  | { kind: "yes"; items?: ItemRef[]; weight?: number }
  | { kind: "commands"; items: ItemRef[]; parts: CommandPart[]; /** A yes-word stood beside the commands ("yes, merge"). */ yes?: true }
  | { kind: "ambiguous"; understood: string; rest: string };

