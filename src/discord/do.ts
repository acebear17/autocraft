// A command written in Discord, as `/autocraft do` and an @-command (src/discord/at-commands.ts) read it before it goes to request()
// (request-v2.ts): the text, the items it names and the items it is about without naming them. `/autocraft do` has no items of its
// own, so the text must name them; an @-command may have context items (the replied-to message's, or its thread's), which a command
// naming none acts on.
import { parse } from "../commands/parse.ts";
import type { ItemRef, Parsed } from "../commands/parsed.ts";
import { refsIn } from "../commands/read.ts";

/** "all", "both", "all of them" at the end: every context item, which is what a command naming no item acts on anyway. */
const ALL_TAIL = /[\s,]+(?:all(?:\s+of\s+(?:them|these|those))?|them\s+all|both(?:\s+of\s+them)?|everything)\s*[.!]*\s*$/i;

export type DoText = {
  /** The text as the person wrote it: what the item's chat shows. */
  written: string;
  /** The text the parser read: `written` without a trailing "all". */
  text: string;
  parsed: Parsed;
  /** Items the text names. */
  named: ItemRef[];
  /** Items the message is about without naming them. */
  context: ItemRef[];
  /** The repo a bare `#n` takes: the context items' one repo. */
  repo?: string;
  /** The text ends in "all" or "both": every context item. */
  all?: true;
  /** The items were picked out of the conversation (context.ts), so the reply names each one. */
  picked?: true;
};

/** Parses the text against its context items. `review all` with context items reads as `review`. */
export function prepareDo(raw: string, context: readonly ItemRef[] = []): DoText {
  const repos = new Set(context.map((i) => i.repo));
  const repo = repos.size === 1 ? [...repos][0] : undefined;
  const opts = repo ? { repo } : {};
  let text = raw.trim();
  let parsed = parse(text, opts);
  const named = refsIn(text, repo);
  const all = ALL_TAIL.test(text);
  if (parsed.kind === "ambiguous" && context.length && !named.length) {
    const cut = text.replace(ALL_TAIL, "");
    const p = cut !== text ? parse(cut, opts) : null;
    if (p && p.kind !== "ambiguous") { text = cut; parsed = p; }
  }
  return { written: raw.trim(), text, parsed, named, context: [...context], ...(repo ? { repo } : {}), ...(all ? { all: true as const } : {}) };
}
