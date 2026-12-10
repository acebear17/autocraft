// Core v2 contract: maintainer requests (design 6.3, 7). Every surface sends the same request() and reads the same view. A
// command sets intent on the item row, queues a task, or both; nothing else. Types only.
import type { ItemKey, Surface, Talk, View } from "../item/contract.ts";

export type CloseReason = { as: "completed" | "not-planned" } | { as: "duplicate"; of: ItemKey };

/**
 * One command as applied (design 7.1). Commands combine ("fix 1, drop 2, then merge"); a command for several items is
 * applied to each separately. `chosen` marks a command a yes took from an open question's recommendation (apply.ts
 * expandAnswer): its instructions are a model's words, not the person's, so they never become the task's instruction, which the
 * gate and the push check read as the person's (TaskTrigger.chose). A person's own command never carries it.
 */
export type Command =
  | { word: "yes" }
  /**
   * Goal review: the work comes back to the person. "don't merge" and "review only" read as this. `investigate` (an issue only): the
   * review is the investigation of a bug (review scope `investigate`), whatever the issue's classification.
   */
  | { word: "review"; investigate?: true }
  /** `merge`: approved, no full review. `review and merge`: approved, a full review first. */
  | { word: "merge"; fullReview: boolean }
  /**
   * An issue: `implement` gives its PR goal review, `implement and merge` goal merge with a full review. `reviewFirst`
   * (`review and implement`): the issue is reviewed first, and implemented when the review recommends it. `instructions`: the
   * person's words for the implementation (`implement: <words>`). `investigate` with `reviewFirst` (`investigate and implement`): the
   * review is the investigation of a bug, and the implementation goes on when it confirms the bug.
   */
  | { word: "implement"; thenMerge: boolean; reviewFirst?: true; investigate?: true; instructions?: string; chosen?: true }
  /**
   * An issue's implementation plan. `reviewFirst` (`review and plan`): the issue is reviewed first, planned when the review
   * recommends implementing it, and comes back with the plan; `thenMerge` (`review and plan and merge`) approves the merge too,
   * so a yes to the plan implements and merges it. Without `reviewFirst`: a new revision of the plan that follows
   * `instructions`, a maintainer's changes to it (their free text on a planned issue, or a chosen option of a plan's question).
   */
  | { word: "plan"; reviewFirst?: true; investigate?: true; thenMerge?: true; instructions?: string; chosen?: true }
  /** `fix <n…>` plans those parts; `fix-up` (parts omitted) plans every listed part, or what the next full review finds. */
  | { word: "fix"; parts: number[] | null }
  /** A part named by number, or by words from its title. */
  | { word: "drop"; part: number | string }
  /** `fix <instructions>`, `do <instructions>` (form push), `ask <question>` or a message that is a question (form read-only). */
  | { word: "do"; instructions: string; form: "push" | "read-only"; chosen?: true }
  /**
   * A person's own words answering the open question a task asked (`answer: <words>`, or the router's reading): that task runs
   * again with the words as their instructions (apply.ts taskAgain).
   */
  | { word: "answer"; instructions: string; chosen?: true }
  | { word: "ask-author"; words?: string }
  | { word: "hold" }
  | { word: "backlog" }
  | { word: "resume" }
  /** `comment`: the person's words (`close: <words>`), posted on the item before it closes. */
  | { word: "close"; reason?: CloseReason; comment?: string }
  | { word: "weight"; weight: number }
  /** `target`: the argument as written (`<pull request> [via <branch>]`, or `off`, which ends the person's autorepins on the item). */
  | { word: "autorepin"; target?: string }
  /** `target`: the pull request as written; the item goes on without its text link to it (src/deps/links.ts). */
  | { word: "ignore"; target: string }
  | { word: "take" }
  /**
   * Merges the default branch into the pull request's branch (a `conflict` task: a clean merge needs no model); the commands
   * after it in the same message wait for it and run on the merged head.
   */
  | { word: "update" }
  /** Clears the goal; the item is idle (design 7.1). */
  | { word: "release" }
  /**
   * `after #N`: the work the same message sets waits until these items have landed (a PR merged, an issue closed as completed);
   * kept as ItemRow.after. Each is resolved to a tracked repo before the event is stored.
   */
  | { word: "after"; on: ItemKey[] };

export type CommandWord = Command["word"];

/**
 * Who reads text the parser cannot (design 6.3): the parser, then Jev, then Haiku for what Jev is unsure of. `skill`: a structured
 * request (Request.commands) that nobody read.
 */
export type Reader = "parser" | "jev" | "haiku" | "skill";

/**
 * Free text read into commands. Ambiguous text runs nothing; AutoCraft replies with what it understood. `proposal`: the router's
 * validated reading (its commands, as typed), which becomes the item's open question; `reply` then says a yes runs it.
 */
export type Reading =
  | { kind: "commands"; commands: Command[]; items: ItemKey[]; reader: Reader; score?: number; read?: ReadRecord }
  /** `yes`: the router's best reading was a yes to the open question, too unsure to run: it keeps a proposal open. */
  | { kind: "ambiguous"; understood: string; rest: string; reply: string; proposal?: { commands: Command[]; command: string; reply: string }; yes?: true; read?: ReadRecord };

/**
 * How a message was read, kept on its item event (command, answer, proposal, note) for audits; never in a reply. A model reading
 * adds the plan it read (`candidate`, as a person would type it), the score it was checked with (Jev's, or Haiku's own confidence
 * when Jev gave none), the bar of the plan's risk, and Haiku's confidence when Haiku wrote the plan.
 */
export type ReadRecord = { reader: Reader; candidate?: string; score?: number; bar?: number; haikuConfidence?: number };

/** The person who sent a request, as the surface identified them. */
export type Actor = { login: string; githubId: number | null };

export type Request = {
  actor: Actor;
  /** The item the text was written on (a GitHub comment's item, the dashboard's open item); null on a list or a bare slash command. */
  on: ItemKey | null;
  /** Selected rows of a list, or items named in the text; empty means `on`. */
  items: ItemKey[];
  text: string;
  /**
   * A structured request (an agent's run_skill): the commands it applies, which no reader reads from `text`; `text` is only
   * recorded, as the request's words on the item.
   */
  commands?: Command[];
  via: Surface;
  /** Where a reply goes back on the surface (a Discord interaction, a comment id). */
  replyTo?: string;
  /** The sender's keyed hash on the reply surface (Discord): a late reply's thread follow records it, for a deletion request. */
  replyAuthor?: string;
  /** The question the text answers, when the surface knows it. */
  questionId?: number;
  /** The pull request's head the person saw: the head the comment was written at, or the head of the dashboard's view. */
  head?: string;
  /**
   * When the person sent the text (a comment's created_at, a Discord interaction): the time of their By, which a changes-requested
   * review is compared with (src/merge/changes-requested.ts). Else the wall clock. The facts are read and the events stamped now.
   */
  at?: string;
};

export type RefusedCode = "not-signed-in" | "no-write-access" | "not-tracked" | "not-found" | "already-answered" | "not-applicable" | "core-off" | "no-runner";

/** One item's result. `line` is the same one-line confirmation (or refusal) on every surface. */
export type ItemResult =
  | { item: ItemKey; ok: true; commands: Command[]; line: string; view: View }
  | { item: ItemKey; ok: false; code: RefusedCode; line: string };

/**
 * `said`: the event key of what the person said on the item (`item_events.event_key` of the command, answer, message or note),
 * which the item's log shows as their `said` entry.
 */
export type RequestResult =
  | { kind: "applied"; said: string; reading: Extract<Reading, { kind: "commands" }>; items: ItemResult[] }
  | { kind: "ambiguous"; reading: Extract<Reading, { kind: "ambiguous" }>; line: string }
  | { kind: "refused"; code: RefusedCode; line: string }
  /**
   * The text needs a model reading, which runs after the request returned (a surface with `replyLater`): the message is on each
   * item at once (item event `message` under `said`), and the reading's result follows on the item's live topic as a `reply`
   * event to `said`.
   */
  | { kind: "waiting"; said: string; talk: Talk; line: string }
  /** A note (`@login …`): shown on the item and sent to the people it names; nothing runs. */
  | { kind: "noted"; said: string; to: string[]; line: string };
