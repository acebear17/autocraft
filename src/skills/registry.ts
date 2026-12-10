// The skills registry: every named workflow a person can start on an item, the listed sequences of them, and the two outcomes
// that need no skill (a question for the model, free-form work). It is the single source of the command words: the parser reads
// them through src/commands/vocab.ts, and Help, the status comment, Discord, the agent's tools, the CLI and the generated
// commands table in docs/pipeline.md list them from here. Text for people is stored as translation keys (tk) and shown
// through t(); `routerHint` is written for the model readers and is not translated. Plain data with no Node imports: the
// dashboard bundle loads it too.
import { tk } from "../i18n/index.ts";
import { WEIGHT_NORMAL, WEIGHT_WORDS, type Control, type Entry, type WeightWord } from "../commands/parsed.ts";

/** The command words the parser reads today (vocab.ts COMMANDS). */
export type CommandWord = "review" | "investigate" | "fix-up" | "implement" | "plan" | "merge" | "drop" | "fix" | "ask-author" | "backlog" | "close" | "hold" | "resume" | "take" | "release" | "autorepin" | "ignore" | "update";

export type SkillId = CommandWord | "plan" | "weight" | "after";
export type SequenceId = "review and merge" | "review and plan" | "review and plan and merge" | "review and implement" | "investigate and implement" | "investigate and implement and merge" | "fix-up and merge" | "implement and merge";
export type OutcomeId = "ask" | "do";

export type ItemKind = "issue" | "pr";

/**
 * Where an entry can run. Every entry needs an open item, except a question (`ask`), which also answers on a merged or closed
 * one. `needs`: listed findings or changes (`parts`), a held item (`held`), or an item the automatic merge rule started.
 */
export type Applies = { kinds: readonly ItemKind[]; needs?: "parts" | "held" | "rule-started" };

/**
 * What an entry accepts besides the item: the person's instructions for the model, part numbers, the item it names (a pull
 * request for autorepin, the issue or pull request ignore stops waiting for), the items it waits for (after), a close reason,
 * the person's own words for the author, or a weight.
 */
export type Take = "instructions" | "parts" | "item" | "items" | "reason" | "words" | "weight";

/** A task of a workflow, as the item's history and the confirmations name it. */
export type Task = "review" | "investigate" | "plan" | "implement" | "fix-up" | "pre-merge check" | "ci" | "merge" | "close" | "post to author" | "wait for author" | "repin" | "answer" | "do" | "update";

/**
 * One task of an entry's workflow. `optional`: runs only when it is needed (a review when nothing was found yet, a fix-up when
 * there is something to fix). `back`: the work comes back to the person after it, unless the merge is approved.
 */
export type Step = { task: Task; optional?: true; back?: true };

/** Sets how sure the router must be before it runs an entry (design 6): low 0.75, medium 0.8, high 0.8 and a clear lead (read-ask.ts READ_BARS). */
export type Risk = "low" | "medium" | "high";

/**
 * Who may run an entry: `maintainer` is a maintainer with write access to the item's repository, `operator` an operator with
 * the same access, `author` the pull request's author (no entry offers it yet).
 */
export type Who = "maintainer" | "operator" | "author";

type Common = {
  /** As confirmations, Help and the status comment write it. */
  name: string;
  /** As Help writes it, with its argument. */
  usage: string;
  /** One line for people: Help lists, tool descriptions, the CLI. */
  summary: string;
  /** What it does, for Help. */
  does: string;
  /** When AutoCraft comes back to a person afterwards. */
  back: string;
  /** The example every surface shows. */
  example: string;
  /** Other spellings people use, lower case. For a command word these are the parser's aliases. */
  aliases: readonly string[];
  /** What the router reads to recognise it: what it does, typical phrasings, what it is not. */
  routerHint: string;
  applies: Applies;
  takes: readonly Take[];
  steps: readonly Step[];
  /** Running it sets the item's merge approval. */
  approvesMerge: boolean;
  risk: Risk;
  who: readonly Who[];
  /** Runnable now. An entry that is not is listed nowhere and refused by every surface. */
  available: boolean;
};

/**
 * A skill: one named workflow. `word`: the parser's command word, for the skills it reads today. `entry`: where it starts an item
 * nobody started; null for skills that start nothing. `answer`: it names parts of a plan, so it is only an answer to a started
 * item. `more`: Help lists it under "More commands".
 */
export type SkillDef = Common & { kind: "skill"; id: SkillId; word?: CommandWord; entry: Entry | null; answer?: true; more?: true };
/** A listed sequence of skills, run in order: the status comment and Help show these as written. */
export type SequenceDef = Common & { kind: "sequence"; id: SequenceId; of: readonly SkillId[] };
/** A run-plan outcome with no skill: a question for the model or free-form work, each from the person's own words. */
export type OutcomeDef = Common & { kind: "outcome"; id: OutcomeId };
export type RegistryEntry = SkillDef | SequenceDef | OutcomeDef;

const STAFF: readonly Who[] = ["maintainer", "operator"];
const ANY: readonly ItemKind[] = ["issue", "pr"];
const PR: readonly ItemKind[] = ["pr"];
const ISSUE: readonly ItemKind[] = ["issue"];
const MERGE_STEPS: readonly Step[] = [{ task: "pre-merge check" }, { task: "fix-up", optional: true }, { task: "ci" }, { task: "merge" }];
const PR_REVIEWED: readonly Step[] = [{ task: "implement" }, { task: "review" }, { task: "fix-up", optional: true }];
const IMPLEMENT_STEPS: readonly Step[] = [{ task: "implement" }, { task: "review" }, { task: "fix-up", optional: true, back: true }];

export const SKILLS: readonly SkillDef[] = [
  {
    kind: "skill", id: "review", word: "review", name: "review", usage: "review", aliases: ["review again", "take a look", "take a look at", "have a look", "have a look at"], entry: "review",
    summary: tk("Start at Review."),
    does: tk("Reviews the pull request. On an issue, reviews the issue against the code and recommends implement, close, ask the reporter or backlog; an issue classified as a bug is investigated instead, as investigate does. On a started item, reviews it again and withdraws its merge approval; review and merge keeps the approval."),
    back: tk("When the review is done, with one recommendation. If the merge is approved: only at a blocker."),
    example: "review",
    routerHint: "Runs a full review of the pull request, or of the issue against the code, and comes back with one recommendation. People say: review this, take a look, have a look, what do you think of it, check it over. It changes no code and approves no merge. Not a question about one detail (that is ask), not a request to fix something (fix-up), and not review and merge.",
    applies: { kinds: ANY }, takes: [], steps: [{ task: "review", back: true }], approvesMerge: false, risk: "low", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "investigate", word: "investigate", name: "investigate", usage: "investigate", aliases: [], entry: "review",
    summary: tk("Investigate a bug: reproduce it, find the root cause and write a test that fails."),
    does: tk("Issues only. Reproduces the bug on the default branch, finds where the code goes wrong (file and line) and writes the smallest test that fails there, then comes back with one recommendation: implement when the bug is reproduced, ask the reporter with the steps tried when it is not, close as completed when the default branch already fixes it, or close as not planned when the behaviour is intended. review does the same on an issue classified as a bug. investigate and implement goes on to implement it without stopping when the bug is reproduced: the plan starts from the root cause, and the implementation adds the failing test and makes it pass."),
    back: tk("When the investigation is done, with one recommendation. With investigate and implement: when the pull request's review is done, or when the bug was not reproduced."),
    example: "investigate",
    routerHint: "Investigates a bug report on an issue: reproduces it on the default branch, finds the root cause with file and line, and writes a test that fails, then comes back with one recommendation. People say: investigate this, reproduce it, find the root cause, can you reproduce this bug, dig into this crash. It changes no code. Issues only; not a review of a pull request, and not implement.",
    applies: { kinds: ISSUE }, takes: [], steps: [{ task: "investigate", back: true }], approvesMerge: false, risk: "low", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "plan", word: "plan", name: "plan", usage: "plan", aliases: [], entry: "review",
    summary: tk("Review an issue, plan its implementation and come back with the plan."),
    does: tk("Issues only. Reviews the issue against the code, and when the review recommends implementing it, writes the implementation plan: the approach, the files to change, the tests, the risks and the size. Reply yes or implement to build it as planned, implement and merge to also approve the merge, or reply with changes to the plan in your own words: the plan is written again and comes back. review and plan and merge also approves the merge: the plan still comes back, and a yes implements and merges it. implement follows the issue's plan, or writes one first and goes on without stopping."),
    back: tk("With the plan. If the review recommends something other than implementing, with that recommendation."),
    example: "plan",
    routerHint: "Writes an implementation plan for an issue (reviewing it first if it has no review) and comes back with the plan; it writes no code. People say: plan this, how would you do it, write up an approach, sketch the change. Not implement (which writes the code), and not for pull requests.",
    applies: { kinds: ISSUE }, takes: ["instructions"], steps: [{ task: "review", optional: true }, { task: "plan", back: true }], approvesMerge: false, risk: "low", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "fix-up", word: "fix-up", name: "fix-up", usage: "fix-up", aliases: ["fixup", "fix up"], entry: "fixup",
    summary: tk("Start at Fix-up: fix what the review found."),
    does: tk("With findings listed, plans every one nobody dropped and fixes them. With nothing found yet, a full review runs first. Without a merge approval, AutoCraft fixes what it finds, apart from code that belongs upstream, and comes back with one recommendation. With merge, it makes the blocking and recommended fixes, the other findings become follow-ups, and it merges on green CI. fix alone means the same."),
    back: tk("When the work is done, with one recommendation. If the merge is approved: only at a blocker."),
    example: "fix-up and merge",
    routerHint: "Fixes what the review of a pull request found, or the numbered parts the person names, then comes back to them. People say: fix it, fix what the review found, fix 1 and 3, address the comments. Instructions are passed to the model as written, and the fix-up makes them beside the findings (fix-up: keep the old name too). A message that only describes a change of its own, with no word of the fix-up or the findings (rename the flag, add a test, rebase), is a request, not a fix-up. Without a merge approval it comes back before any merge; fix-up and merge goes on to merge.",
    applies: { kinds: PR }, takes: ["instructions", "parts"], steps: [{ task: "review", optional: true }, { task: "fix-up", back: true }], approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "implement", word: "implement", name: "implement", usage: "implement", aliases: [], entry: "implement",
    summary: tk("Start at Implement (issues)."),
    does: tk("Issues only. Follows the issue's plan, or writes the plan first, then writes the change and its tests in a new pull request, and reviews and fixes it. Words after a colon are the implementation's instructions: implement: store it per document. review and implement reviews the issue first, plans it and implements it without stopping when the review recommends that; any other recommendation comes back to you."),
    back: tk("When the pull request's review is done, with one recommendation. If the merge is approved: only at a blocker. With review and implement, also when the issue review recommends something other than implementing."),
    example: "implement",
    routerHint: "Writes the change an issue asks for, with tests, in a new pull request, then reviews and fixes that pull request and comes back with one recommendation. People say: implement this, build it, go ahead and do it, write the fix, make a PR. Their instructions about how to do it are passed as written. Issues only; not a plan (plan) and not a merge approval unless they also say merge.",
    applies: { kinds: ISSUE }, takes: ["instructions"], steps: IMPLEMENT_STEPS, approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "merge", word: "merge", name: "merge", usage: "merge", aliases: ["merge queue", "merge-queue", "mergequeue", "land", "ship", "merge it", "land it", "ship it"], entry: "merge",
    summary: tk("Approve the merge once the fixes are done; on a pull request nobody started, the merge queue."),
    does: tk("Approves the merge once any outstanding fixes or implementation are done, with no full review; review and merge approves it if the full review finds no blocker, once its recommended fixes are done. AutoCraft makes the fixes and merges on green CI. On a started item the steps stay the same and end in a merge; on an open recommendation, it runs the recommendation, then merges. A pull request nobody started goes straight to the merge queue, with no full review: a final check of the code runs while CI runs."),
    back: tk("Only at a blocker."),
    example: "merge",
    routerHint: "Approves the pull request for merge, as pressing the merge button would: AutoCraft makes any fixes the merge needs, waits for green CI and merges, coming back only at a blocker. People say: merge it, land it, ship it, go ahead and merge, merge once CI is green. A merge of the default branch into the pull request (merge main first, rebase) is not this: that is an instruction for fix-up. Don't merge, not yet, or merge after a date AutoCraft cannot check are not merge.",
    applies: { kinds: ANY }, takes: ["instructions"], steps: MERGE_STEPS, approvesMerge: true, risk: "high", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "drop", word: "drop", name: "drop", usage: "drop <part>", aliases: ["skip", "leave out"], entry: null, answer: true,
    summary: tk("Remove a finding or change from the plan."),
    does: tk("Leaves one finding or change out, named by its number or by words from its title. Words that match no part or several parts run nothing."),
    back: tk("As the plan said before."),
    example: "drop 2",
    routerHint: "Leaves one or more numbered findings or changes out of the item's plan. People say: drop 2, skip the export change, leave 3 out, all but 1. Only on an item with listed parts; it starts no new work by itself.",
    applies: { kinds: ANY, needs: "parts" }, takes: ["parts"], steps: [], approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "fix", word: "fix", name: "fix", usage: "fix <part or instructions>", aliases: [], entry: null, answer: true,
    summary: tk("Fix the named findings, or do what your words after fix say and merge."),
    does: tk("Fixes the named findings or changes, by number or by words from the title. Words that match no part are your instructions: a model does what they say in the pull request's workspace, in any file but the protected ones and with no limit on changed lines, and its push passes the same checks as every push. On an item approved for merge, AutoCraft then merges on green CI. Instructions can also follow review, fix-up, implement or merge after a colon; after implement they are the implementation's instructions: implement: store it per document. Add don't merge or review only to have the work come back to you with one recommendation. With no part and no instructions, fix is fix-up."),
    back: tk("With instructions: a reply when the work is done; on an item approved for merge, only at a blocker. With parts: as the plan said before."),
    example: "fix the export normals and add a test for empty meshes",
    routerHint: "Fixes the named numbered parts of the item's plan, or does what the person's own words describe in the pull request. People say: fix 1 and 2, fix the export normals, also add a test. Part of fix-up; the router writes it as fix-up with parts or instructions.",
    applies: { kinds: ANY }, takes: ["parts", "instructions"], steps: [{ task: "fix-up", back: true }], approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "ask-author", word: "ask-author", name: "ask author", usage: "ask author [<your words for the author>]", aliases: ["ask the author"], entry: null,
    summary: tk("Ask the pull request's author to finish or fix it, and wait for their push."),
    does: tk("Posts one comment to the author with what the review found and the fixes it lists, and your own words when you add them. AutoCraft runs nothing on the pull request until the author pushes; it then reviews the new commits. A comment by the author without a push keeps it waiting. Any command replaces the wait."),
    back: tk("When the review of the author's new commits is done, with one recommendation. If the merge is approved: only at a blocker."),
    example: "ask author to wire the group editor into the tab bar",
    routerHint: "Hands the pull request back to its author: AutoCraft posts the review's findings and the person's words to the author and waits for their push. People say: ask the author to finish it, let the author fix this, tell them to add tests, wait for the author. Not a hold (which stops all work without asking anyone) and not a question for the model.",
    applies: { kinds: PR }, takes: ["words"], steps: [{ task: "post to author" }, { task: "wait for author" }, { task: "review", back: true }], approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "backlog", word: "backlog", name: "backlog", usage: "backlog", aliases: ["park"], entry: null,
    summary: tk("Keep it open, with no work planned."),
    does: tk("The item stays open with nothing planned and leaves the active lists."),
    back: tk("Never; send any command to start it again."),
    example: "backlog",
    routerHint: "Keeps the item open but plans no work on it: it is wanted later, not now. People say: backlog it, park it, later, not a priority now. Not hold (a stop on work in progress) and not close.",
    applies: { kinds: ANY }, takes: [], steps: [], approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "close", word: "close", name: "close", usage: "close [as completed | as not planned | as duplicate of <item>]", aliases: [], entry: null,
    summary: tk("Close the item."),
    does: tk("Closes the issue or pull request on GitHub as you, with a short comment. The reason is optional: completed, not planned, or the item it duplicates. The words after close: become the closing comment, under your name. Nothing more runs."),
    back: tk("Never."),
    example: "close as duplicate of #12",
    routerHint: "Closes the issue or pull request on GitHub, optionally as completed, as not planned, or as a duplicate of a named item. People say: close it, close as dupe of #12, we won't do this, this is done. Not backlog (which keeps it open) and not hold.",
    applies: { kinds: ANY }, takes: ["reason"], steps: [{ task: "close" }], approvesMerge: false, risk: "high", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "hold", word: "hold", name: "hold", usage: "hold", aliases: ["stop", "pause", "wait", "halt", "hold on", "hold off", "on hold", "not yet", "not now", "don't merge yet", "dont merge yet", "do not merge yet"], entry: null,
    summary: tk("End all work on the item, and keep off it until someone resumes it."),
    does: tk("Ends every step at once and takes the item out of its batch. AutoCraft keeps off it, whether anyone started it or not, and shows who holds it. stop, pause, wait and not yet mean the same."),
    back: tk("Never; resume or yes goes on, and any other command starts again."),
    example: "hold",
    routerHint: "Stops all of AutoCraft's work on the item at once and keeps it off until someone resumes it. People say: stop, hold, pause, wait, not yet, don't merge yet, hang on. Any message that only asks to stop is a hold; stopping is never the risky reading.",
    applies: { kinds: ANY }, takes: [], steps: [], approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "resume", word: "resume", name: "resume", usage: "resume", aliases: ["carry on", "unpause"], entry: null,
    summary: tk("Go on with a held item."),
    does: tk("Goes on with a held item where it was, with its merge approval, now in your name. yes and continue do the same. If the author pushed commits meanwhile, AutoCraft reviews them first. An item nobody started goes back to how it was."),
    back: tk("As the plan said before the hold."),
    example: "resume",
    routerHint: "Ends a hold and goes on where the item was, with its merge approval. People say: resume, carry on, unpause, go on, you can continue. Only on a held item.",
    applies: { kinds: ANY, needs: "held" }, takes: [], steps: [], approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "weight", name: "weight", usage: "urgent | high | low | weight <1-10>", aliases: ["urgent", "high", "low"], entry: null,
    summary: tk("Set the item's weight: heavier items go first."),
    does: tk("Sets the weight that orders tasks and the merge queue: urgent is 10, high 8, low 2, and weight <1-10> an exact value; a person's start is 5 and work the automatic merge rule starts is 2, until a person starts or commands it. Alone it re-weights a started item; beside a command it weights the work the command starts."),
    back: tk("As the plan said before."),
    example: "urgent",
    routerHint: "Sets the item's priority: urgent (10), high (8), low (2) or an exact weight from 1 to 10; a person's start is 5 and automatic work is 2. People say: urgent, this is high priority, low priority, weight 7, do this first. It starts no work by itself.",
    applies: { kinds: ANY }, takes: ["weight"], steps: [], approvesMerge: false, risk: "low", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "take", word: "take", name: "take", usage: "take", aliases: ["run on my task runner", "take on my task runner"], entry: null, more: true,
    summary: tk("Make an item the automatic rule started yours."),
    does: tk("On an item the automatic merge rule started, you become the person who started it, and a merge approval the rule gave becomes yours: its questions reach you and no repository switch pauses its work. Items a person started refuse it."),
    back: tk("As the plan said before."),
    example: "take",
    routerHint: "Makes the sender the starter of an item the automatic merge rule started, so its questions and runner work go to them. People say: take it, I'll take this one, run it on my Task Runner. Only on items the automatic rule started.",
    applies: { kinds: ANY, needs: "rule-started" }, takes: [], steps: [], approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "release", word: "release", name: "release", usage: "release", aliases: ["release my task runner"], entry: null, more: true,
    summary: tk("Clear what was started on the item."),
    does: tk("Clears the item's start, merge approval, hold and queued work, and ends the work that runs: the item is Not started again."),
    back: tk("Never; send any command to start it again."),
    example: "release",
    routerHint: "Clears everything started on the item (its goal, merge approval, hold and queued work) so it is not started again. People say: release it, reset this, forget what was started. Not close and not hold.",
    applies: { kinds: ANY }, takes: [], steps: [], approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "update", word: "update", name: "update", usage: "update [: <instructions>]", aliases: ["update branch", "update the branch", "merge main", "merge master", "merge in main", "merge main in", "merge the default branch"], entry: null, more: true,
    summary: tk("Merge the default branch into the pull request, then do what your words after the colon say."),
    does: tk("Merges the default branch into the pull request's branch with a merge commit, so the author's commits stay as they are. A clean merge needs no model; a model resolves conflicts in the pull request's workspace. Your instructions after a colon run on the merged head, as fix does: update: move the builds into workspaces. When the branch cannot take the merge from AutoCraft (a fork that allows no edits by maintainers, or a merge that brings CI workflow changes to a fork), a pull request someone started or approved is carried to a pull request of AutoCraft's own that keeps the author's commits, and the update and your instructions run there. Otherwise your instructions run only on a head that holds the merge: when the merge does not reach the branch (it fails, the branch cannot take it, or someone else pushes first), they are dropped and the reply says why."),
    back: tk("With instructions: a reply when the work is done. Without: never, unless the merge fails twice."),
    example: "update: move the builds into workspaces",
    routerHint: "Merges the default branch (main or master) into the pull request's branch, keeping the author's commits, with conflicts resolved by a model; then carries out the person's further instructions, if any, on the merged head. People say: merge main first, update the branch, bring it up to date with main, sync with master, merge main in and then rework the builds. Put the work asked for after the merge in its instructions. Not merge (which lands the pull request in the default branch).",
    applies: { kinds: PR }, takes: ["instructions"], steps: [{ task: "update" }, { task: "do", optional: true, back: true }], approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "autorepin", word: "autorepin", name: "autorepin", usage: "autorepin <pull request> [via <branch>]", aliases: ["auto-repin", "auto repin"], entry: null, more: true,
    summary: tk("Repin this pull request's Cargo dependencies on another pull request once that one merges."),
    does: tk("Waits for the named pull request of a tracked repository to merge, then repins this pull request's Cargo dependencies on it to the merge commit, or with via, to the first commit of that branch that holds it, and rebuilds the lockfile. autorepin off ends the autorepins people asked for on this pull request, waiting or running. AutoCraft does the same by itself for a merged pull request the head pins."),
    back: tk("Never."),
    example: "autorepin photocraft#812",
    routerHint: "Waits for a named pull request of another tracked repository to merge, then repins this pull request's Cargo dependencies on it and rebuilds the lockfile. People say: autorepin lib#12, repin on lib#12 once it lands, autorepin off. Not a merge of this pull request.",
    applies: { kinds: PR }, takes: ["item"], steps: [{ task: "repin" }], approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "ignore", word: "ignore", name: "ignore", usage: "ignore <item> | [owner/]<repo>@<commit>", aliases: [], entry: null, more: true,
    summary: tk("Go on without waiting for an item the issue or pull request waits on, or for a pinned commit to reach its default branch."),
    does: tk("The issue or pull request stops waiting for the named item: for good when its text says it depends on it (a Depends on line) or an after named it, and while the head stays as it is when Cargo.toml pins it. With <repo>@<commit>, a pull request stops waiting for that pinned commit to reach the repository's default branch, while the head stays as it is. A new push that still pins it waits again."),
    back: tk("As the plan said before."),
    example: "ignore lib#212",
    routerHint: "Lets this issue or pull request go on without waiting for an issue or pull request it waits on (one its text says it depends on, or one an after named), or, on a pull request, for a commit it pins to reach that repository's default branch. People say: ignore lib#212, don't wait for lib#212, go on without #12 (after a dependency closed without landing), ignore lib@1a2b3c4, keep the branch pin. The target is the item as written (#12, repo#12); only for an item or pin this one waits on.",
    applies: { kinds: ANY }, takes: ["item"], steps: [], approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
  {
    kind: "skill", id: "after", name: "after", usage: "after <item>[, <item> …]", aliases: [], entry: null, more: true,
    summary: tk("Hold the work a command starts until the named issues or pull requests have landed."),
    does: tk("Written at the end of goal work (review, plan, implement, fix-up, fix or merge), never alone: the work the same message starts waits until each named issue or pull request has landed (a pull request merged, an issue closed as completed), then runs. Items are #n for this repository, or owner/repo#n. A later command with goal or pushing work and no after ends the wait; ignore <item> stops waiting for one of them."),
    back: tk("As the work it holds says, once the items have landed."),
    example: "review, implement and merge after #443",
    routerHint: "Holds the goal work asked for in the same message until the named issues or pull requests have landed. People say: implement and merge after issue 443, merge once lib#12 lands, review it after #20 and #21 are merged. Only beside review, plan, implement, fix-up, fix or merge, never alone. Not hold (which stops all work until someone resumes it), and not a wait for a time, for CI or for a person.",
    applies: { kinds: ANY }, takes: ["items"], steps: [], approvesMerge: false, risk: "low", who: STAFF, available: true,
  },
];

export const SEQUENCES: readonly SequenceDef[] = [
  {
    kind: "sequence", id: "review and merge", of: ["review", "merge"], name: "review and merge", usage: "review and merge", aliases: [],
    summary: tk("A full review first; the merge is approved if it finds no blocker."),
    does: tk("Runs a full review, makes the fixes it recommends, and merges on green CI unless the review finds a blocker."),
    back: tk("Only at a blocker."),
    example: "review and merge",
    routerHint: "Reviews the pull request in full and, unless the review finds a blocker, makes its recommended fixes and merges on green CI. People say: review and merge, merge if the review is clean, have a look and land it if it's fine. Not merge alone (which skips the full review).",
    applies: { kinds: PR }, takes: [], steps: [{ task: "review" }, ...MERGE_STEPS], approvesMerge: true, risk: "high", who: STAFF, available: true,
  },
  {
    kind: "sequence", id: "review and plan", of: ["review", "plan"], name: "review and plan", usage: "review and plan", aliases: [],
    summary: tk("Review the issue, then write a plan and come back with it."),
    does: tk("Reviews the issue against the code, then writes a plan for the change and comes back with it. Nothing is implemented until someone says so."),
    back: tk("With the plan."),
    example: "review and plan",
    routerHint: "Reviews an issue against the code, then writes an implementation plan and comes back with it; no code is written. People say: review and plan, look into it and tell me how you'd do it. Not implement.",
    applies: { kinds: ISSUE }, takes: ["instructions"], steps: [{ task: "review" }, { task: "plan", back: true }], approvesMerge: false, risk: "low", who: STAFF, available: true,
  },  {
    kind: "sequence", id: "review and plan and merge", of: ["review", "plan", "merge"], name: "review and plan and merge", usage: "review and plan and merge", aliases: [],
    summary: tk("Review an issue, plan it, and approve the merge of the change the plan leads to."),
    does: tk("As review and plan, and the merge is approved: the plan still comes back to you, and a yes implements it and merges it on green CI unless the review of its pull request finds a blocker."),
    back: tk("With the plan."),
    example: "review and plan and merge",
    routerHint: "Reviews an issue, writes the implementation plan and comes back with it, with the merge already approved so that a yes to the plan implements and merges it. People say: plan it and merge when it is built, plan it and land it after. Not review and plan, which approves no merge.",
    applies: { kinds: ISSUE }, takes: ["instructions"], steps: [{ task: "review" }, { task: "plan", back: true }, { task: "implement" }, { task: "review" }, { task: "fix-up", optional: true }, { task: "pre-merge check" }, { task: "ci" }, { task: "merge" }], approvesMerge: true, risk: "high", who: STAFF, available: true,
  },

  {
    kind: "sequence", id: "review and implement", of: ["review", "implement"], name: "review and implement", usage: "review and implement", aliases: [],
    summary: tk("Review the issue, and implement it when the review recommends that."),
    does: tk("Reviews the issue against the code and implements it in a new pull request when the review recommends implementing; any other recommendation comes back to you. An issue classified as a bug is investigated, as investigate and implement does."),
    back: tk("When the pull request's review is done, or when the issue review recommends something other than implementing."),
    example: "review and implement",
    routerHint: "Reviews an issue first and implements it in a new pull request only when the review recommends implementing; otherwise it comes back with the review's recommendation. People say: review and implement, check it and build it if it makes sense.",
    applies: { kinds: ISSUE }, takes: ["instructions"], steps: [{ task: "review" }, ...IMPLEMENT_STEPS], approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
  {
    kind: "sequence", id: "investigate and implement", of: ["investigate", "implement"], name: "investigate and implement", usage: "investigate and implement", aliases: [],
    summary: tk("Investigate the bug, and implement the fix when it is reproduced."),
    does: tk("Reproduces the bug, finds its root cause and writes a failing test; when the bug is reproduced, plans and implements the fix in a new pull request that adds the test and makes it pass. Any other outcome comes back to you with its recommendation."),
    back: tk("When the pull request's review is done, or when the bug was not reproduced."),
    example: "investigate and implement",
    routerHint: "Investigates a bug report on an issue and, only when the bug is reproduced, implements the fix in a new pull request with the failing test; otherwise it comes back with the investigation's recommendation. People say: investigate and fix it, reproduce it and fix it, find the root cause and implement the fix.",
    applies: { kinds: ISSUE }, takes: ["instructions"], steps: [{ task: "investigate" }, ...IMPLEMENT_STEPS], approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
  {
    kind: "sequence", id: "investigate and implement and merge", of: ["investigate", "implement", "merge"], name: "investigate and implement and merge", usage: "investigate and implement and merge", aliases: ["investigate, implement and merge"],
    summary: tk("Investigate the bug, implement the fix when it is reproduced, and merge it."),
    does: tk("As investigate and implement, and the merge is approved: the fix merges on green CI unless the review of its pull request finds a blocker. When the bug is not reproduced, it comes back to you with the investigation's recommendation."),
    back: tk("Only at a blocker, or when the bug was not reproduced."),
    example: "investigate, implement and merge",
    routerHint: "Investigates a bug report on an issue and, when the bug is reproduced, implements the fix with its failing test and merges it on green CI, coming back only at a blocker or when the bug was not reproduced. People say: investigate, fix and merge it, reproduce it, fix it and land it.",
    applies: { kinds: ISSUE }, takes: ["instructions"], steps: [{ task: "investigate" }, ...PR_REVIEWED, ...MERGE_STEPS.filter((s) => s.task !== "fix-up")], approvesMerge: true, risk: "high", who: STAFF, available: true,
  },
  {
    kind: "sequence", id: "fix-up and merge", of: ["fix-up", "merge"], name: "fix-up and merge", usage: "fix-up and merge", aliases: ["fix and merge"],
    summary: tk("Fix what the review found, then merge on green CI."),
    does: tk("Makes the blocking and recommended fixes, files the other findings as follow-ups, and merges on green CI."),
    back: tk("Only at a blocker."),
    example: "fix-up and merge",
    routerHint: "Fixes the pull request (the review's findings, named parts or the person's instructions) and then merges on green CI, coming back only at a blocker. People say: fix and merge, fix it up and land it, address the findings then merge.",
    applies: { kinds: PR }, takes: ["instructions", "parts"], steps: [{ task: "review", optional: true }, { task: "fix-up" }, ...MERGE_STEPS.filter((s) => s.task !== "fix-up")], approvesMerge: true, risk: "high", who: STAFF, available: true,
  },
  {
    kind: "sequence", id: "implement and merge", of: ["implement", "merge"], name: "implement and merge", usage: "implement and merge", aliases: [],
    summary: tk("Implement the issue, review the pull request and merge it."),
    does: tk("Writes the change and its tests in a new pull request, reviews it in full, makes the fixes the review recommends and merges on green CI unless the review finds a blocker."),
    back: tk("Only at a blocker."),
    example: "implement and merge",
    routerHint: "Implements an issue in a new pull request and carries it through review, fixes and green CI to merge, coming back only at a blocker. People say: implement and merge, build it and land it, do it and merge when ready.",
    applies: { kinds: ISSUE }, takes: ["instructions"], steps: [...PR_REVIEWED, ...MERGE_STEPS.filter((s) => s.task !== "fix-up")], approvesMerge: true, risk: "high", who: STAFF, available: true,
  },
];

export const OUTCOMES: readonly OutcomeDef[] = [
  {
    kind: "outcome", id: "ask", name: "ask", usage: "ask <question>", aliases: [],
    summary: tk("Ask the model about the item; it answers where you asked and changes nothing."),
    does: tk("A model reads the item, its discussion and its code, and answers in the same place: a reply on GitHub or Discord, or the item's chat. Everyone who can see the item can read the answer. It changes nothing; it may recommend a command, which runs only when someone sends it. It runs on your own Task Runner, else on a free Interactive slot of a maintainer who opted in."),
    back: tk("With the answer."),
    example: "ask why does the preview lose the alpha channel?",
    routerHint: "A question for the item's model, answered in words where it was asked; nothing changes. People ask: why does this touch the exporter?, is this safe?, what does part 2 mean?. Not ask author (which writes to the pull request's author).",
    applies: { kinds: ANY }, takes: ["instructions"], steps: [{ task: "answer", back: true }], approvesMerge: false, risk: "low", who: STAFF, available: true,
  },
  {
    kind: "outcome", id: "do", name: "do", usage: "do <instructions>", aliases: [],
    summary: tk("Have the model do what your words say on the item."),
    does: tk("A model carries out your words, as written, in the item's workspace and pushes the result; its push passes the same checks as every push. Use it for a change no other command covers."),
    back: tk("With a reply when the work is done; on an item approved for merge, only at a blocker."),
    example: "do rename the flag to --strict and update the docs",
    routerHint: "A change no skill covers, carried out by the model with the person's whole message as its instructions. People write: rename the flag to --strict and update the docs, split this function, add a changelog entry. Use it only when no skill fits.",
    applies: { kinds: ANY }, takes: ["instructions"], steps: [{ task: "do", back: true }], approvesMerge: false, risk: "medium", who: STAFF, available: true,
  },
];

/** Every entry: the skills, the listed sequences, then the outcomes. */
export const REGISTRY: readonly RegistryEntry[] = [...SKILLS, ...SEQUENCES, ...OUTCOMES];

/** The entries that run now, in registry order. */
export const availableEntries = (): RegistryEntry[] => REGISTRY.filter((e) => e.available);

/** The entry a name, command word or alias names (lower case, single spaces), runnable or not; null for none. */
export function entryNamed(text: string): RegistryEntry | null {
  const s = text.trim().toLowerCase().replace(/\s+/g, " ");
  return REGISTRY.find((e) => e.name === s || e.id === s || ("word" in e && e.word === s)) ?? REGISTRY.find((e) => e.aliases.includes(s)) ?? null;
}

/** Answers that run the open recommendation as it stands, lower case and without punctuation; the plain 👍 counts as one. */
export const YES_WORDS: readonly string[] = [
  "yes", "y", "yep", "yeah", "yup", "ok", "okay", "approve", "approved", "lgtm", "looks good", "looks good to me", "looks great", "go", "go ahead", "go for it", "sounds good", "do it", "proceed", "continue", "sure", "great", "👍", "sure thing",
];
/** Words a yes may carry after it without changing it: "yes please", "lgtm, thanks", "lgtm 👍". */
export const YES_TRAILERS: readonly string[] = ["please", "thanks", "thank you", "thx", "👍"];

export const WEIGHT_HELP: readonly { word: string; weight: string }[] = [
  { word: "urgent", weight: tk("10, first in every queue") },
  { word: "high", weight: "8" },
  { word: tk("(none)"), weight: tk("5, a person's start; automatic work starts at 2") },
  { word: "low", weight: "2" },
  { word: "weight <1-10>", weight: tk("an exact value") },
];

/** The word a weight shows as; the normal weight shows nothing. */
export function weightWord(w: number | null | undefined): string | null {
  if (w == null || w === WEIGHT_NORMAL) return null;
  const word = (Object.keys(WEIGHT_WORDS) as WeightWord[]).find((k) => WEIGHT_WORDS[k] === w);
  return word ?? `weight ${w}`;
}

export type ControlDef = { control: Control; name: string; short: string };

/** State changes panels need beyond the skills; each is a registered command, so the agent can do it too. */
export const CONTROLS: readonly ControlDef[] = [
  { control: "resume-breaker", name: tk("Resume"), short: tk("Resume a step its circuit breaker paused.") },
  { control: "release-outside", name: tk("Release"), short: tk("Release an outside author's held items.") },
  { control: "set-automatic", name: tk("Automatic"), short: tk("Turn automatic work on a repository on or off.") },
  { control: "runner-settings", name: tk("Task Runner settings"), short: tk("Choose what your Task Runner takes.") },
];

export const ENTRY_LABEL: Record<Entry, string> = {
  review: tk("Review"),
  fixup: tk("Fix-up"),
  implement: tk("Implement"),
  merge: tk("Merge queue"),
};

/** What of an item's view decides which entries the status comment offers; the item core's View has every field. */
export type ItemSnapshot = {
  kind: ItemKind;
  state: string;
  label: string;
  goal: unknown;
  people: { approvedBy: string | null };
  parts: readonly { state: string }[];
  /** A full review ran at the current head (no open parts and reviewed means reviewed clean). */
  reviewed?: boolean;
};

/**
 * The entries the status comment offers for an item's view, by name, runnable ones only: hold while AutoCraft works or waits on
 * it, resume when it is on hold, and on an item nobody started or approved what fits its review so far (nothing for merged,
 * closed, backlog or author-waiting items, or while a question is open, whose reply already says how to answer).
 */
export function skillsForView(v: ItemSnapshot): string[] {
  const offered = ((): string[] => {
    if (v.state === "working" || (v.state === "waiting" && v.label === "Waiting")) return ["hold"];
    if (v.state === "parked") return v.label === "On hold" ? ["resume"] : [];
    if (v.state !== "idle" || v.goal !== null || v.people.approvedBy) return [];
    if (v.kind === "issue") return ["review and plan", "review and implement"];
    if (!v.parts.length) return v.reviewed ? ["merge"] : ["review", "review and merge", "merge"];
    return v.parts.some((p) => p.state === "planned" || p.state === "listed") ? ["fix-up", "fix-up and merge", "merge"] : ["merge"];
  })();
  return offered.filter((n) => {
    const e = entryNamed(n);
    return e !== null && e.available && e.applies.kinds.includes(v.kind);
  });
}
