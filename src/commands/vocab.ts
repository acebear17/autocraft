// The parser's view of the skills registry (src/skills/registry.ts): the command words with their aliases, Help's text and
// the entry each starts, in the shape the parser and its model readers read. Plain data; the dashboard bundle loads it too.
import { SKILLS, OUTCOMES, type CommandWord, type SkillDef } from "../skills/registry.ts";
import type { Entry } from "./parsed.ts";

export { CONTROLS, ENTRY_LABEL, WEIGHT_HELP, YES_TRAILERS, YES_WORDS, weightWord, type CommandWord, type ControlDef } from "../skills/registry.ts";

export type CommandDef = {
  word: CommandWord;
  /** As Help writes it, with its argument. */
  usage: string;
  /** Other spellings the parser accepts, lower case. */
  aliases: readonly string[];
  /** The entry it starts at on an item nobody started; null for words that start nothing. */
  entry: Entry | null;
  /** Only in an answer to a started item: it names parts of the plan. */
  answer?: boolean;
  /** One line for lists and tool descriptions. */
  short: string;
  /** What it does, for Help. */
  does: string;
  /** When AutoCraft comes back to a person afterwards. */
  back: string;
  /** The example every surface shows. */
  example: string;
  /** Listed under "More commands" in Help. */
  more?: boolean;
};

const commandDef = (s: SkillDef & { word: CommandWord }): CommandDef => ({
  word: s.word, usage: s.usage, aliases: s.aliases, entry: s.entry, ...(s.answer ? { answer: true } : {}),
  short: s.summary, does: s.does, back: s.back, example: s.example, ...(s.more ? { more: true } : {}),
});

/** The command words the parser reads: the runnable skills that have one, in registry order. */
export const COMMANDS: readonly CommandDef[] = SKILLS.filter((s): s is SkillDef & { word: CommandWord } => s.word !== undefined && s.available).map(commandDef);

const ask = OUTCOMES.find((o) => o.id === "ask")!;
/**
 * `ask <question>`: a question about the item, answered in words where it was asked; it runs no command. Not a workflow command, so
 * the parser leaves it to askedQuestion (parse.ts); `ask author` stays that command. Help lists it after the workflow commands.
 */
export const ASK: Omit<CommandDef, "word" | "entry"> & { word: "ask"; entry: null } = {
  word: "ask", usage: ask.usage, aliases: ask.aliases, entry: null, short: ask.summary, does: ask.does, back: ask.back, example: ask.example,
};

const after = SKILLS.find((s) => s.id === "after")!;
/**
 * `after <item>`: the goal work of the same command waits until the items have landed. The parser reads it at the end of goal work
 * (parse.ts afterClause), never as a command word of its own, so it is not in COMMANDS. Help lists it under More commands.
 */
export const AFTER: Omit<CommandDef, "word" | "entry"> & { word: "after"; entry: null } = {
  word: "after", usage: after.usage, aliases: after.aliases, entry: null, short: after.summary, does: after.does, back: after.back, example: after.example, more: true,
};

export type HelpCommand = CommandDef | typeof ASK | typeof AFTER;
/** Every command as Help lists it: the workflow commands, after, then ask. */
export const HELP_COMMANDS: readonly HelpCommand[] = [...COMMANDS, AFTER, ASK];

/** The words that mean a hold, lower case. */
export const HOLD_WORDS: readonly string[] = COMMANDS.filter((c) => c.word === "hold").flatMap((c) => [c.word, ...c.aliases]);

/** The command a word or alias names, or null. `text` is lower case with single spaces. */
export function commandOf(text: string): CommandDef | null {
  return COMMANDS.find((c) => c.word === text || c.aliases.includes(text)) ?? null;
}
