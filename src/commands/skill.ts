// A structured request for one registry entry (an agent's run_skill, the CLI's `skill`): the commands it applies, in the same
// shapes the parser reads from the equivalent words (commandsOf in request.ts), and the text the item's history records for it.
// Instructions are passed on as given; nothing here reads them for command words.
import { t } from "../i18n/index.ts";
import type { Facts } from "../item/contract.ts";
import { availableEntries, entryNamed, type RegistryEntry, type Take } from "../skills/registry.ts";
import { applicable } from "./apply.ts";
import type { Command } from "./contract.ts";
import { COMMAND_TEXT_MAX, WEIGHT_MAX, WEIGHT_MIN, WEIGHT_WORDS, type WeightWord } from "./parsed.ts";
import { readClose } from "./parse.ts";

export type SkillArgs = { instructions?: string; parts?: readonly number[]; approveMerge?: boolean };

export type SkillCommands = { ok: true; entry: RegistryEntry; commands: Command[]; text: string } | { ok: false; line: string };

/** The entries that take a merge approval on top of what they do: the approval turns them into their `and merge` sequence. */
const MERGEABLE = new Set(["review", "fix-up", "fix", "implement", "review and implement", "investigate and implement", "plan", "review and plan"]);

/** The names run_skill accepts: the runnable entries, in registry order, without `after`, which never runs alone. */
export const runnableSkillNames = (): string[] => availableEntries().filter((e) => e.id !== "after").map((e) => e.name);

/** The commands `name` runs with `a` on an item of `repo`, or why it cannot run. */
export function skillCommands(name: string, a: SkillArgs, repo: string): SkillCommands {
  const no = (line: string): SkillCommands => ({ ok: false, line });
  const e = entryNamed(name);
  if (!e) return no(t("{name} is not a skill. Skills: {names}. run_skill with only the item (autocraft skill <item>) lists the skills that fit it now.", { name, names: runnableSkillNames().join(", ") }));
  if (!e.available) return no(t("{name} is not available yet.", { name: e.name }));
  const words = a.instructions?.trim() || undefined;
  if (words && words.length > COMMAND_TEXT_MAX) return no(t("The instructions are longer than {n} characters.", { n: COMMAND_TEXT_MAX }));
  const parts = a.parts?.length ? [...new Set(a.parts)] : undefined;
  if (parts?.some((n) => !Number.isSafeInteger(n) || n < 1)) return no(t("Part numbers are whole numbers from 1."));
  if (words && !e.takes.some((x) => x !== "parts")) return no(t("{name} takes no instructions.", { name: e.name }));
  if (parts && !e.takes.includes("parts")) return no(t("{name} takes no part numbers.", { name: e.name }));
  const merge = a.approveMerge === true;
  if (merge && !e.approvesMerge && !MERGEABLE.has(e.name)) return no(t("{name} does not take a merge approval.", { name: e.name }));
  const approved = merge || e.approvesMerge;

  const out: Command[] = [];
  const doWords = (): void => { if (words) out.push({ word: "do", instructions: words, form: "push" }); };
  const mergeAfter = (): void => { if (approved) out.push({ word: "merge", fullReview: false }); };
  switch (e.id) {
    case "review": case "review and merge":
      out.push(approved ? { word: "merge", fullReview: true } : { word: "review" });
      break;
    case "merge":
      out.push({ word: "merge", fullReview: false });
      doWords();
      break;
    case "fix-up": case "fix-up and merge": case "fix":
      if (e.id === "fix" && !parts && !words) out.push({ word: "fix", parts: null });
      else if (e.id !== "fix" || parts) out.push({ word: "fix", parts: parts ?? null });
      mergeAfter();
      doWords();
      break;
    case "implement": case "implement and merge": case "review and implement":
      out.push({ word: "implement", thenMerge: approved, ...(e.id === "review and implement" ? { reviewFirst: true as const } : {}), ...(words ? { instructions: words } : {}) });
      break;
    case "investigate":
      out.push({ word: "review", investigate: true });
      break;
    case "investigate and implement": case "investigate and implement and merge":
      out.push({ word: "implement", thenMerge: approved, reviewFirst: true, investigate: true, ...(words ? { instructions: words } : {}) });
      break;
    case "drop":
      if (!parts) return no(t("drop needs the numbers of the parts to leave out."));
      for (const n of parts) out.push({ word: "drop", part: n });
      break;
    case "ask-author":
      out.push({ word: "ask-author", ...(words ? { words } : {}) });
      break;
    case "close": {
      if (!words) { out.push({ word: "close" }); break; }
      const reason = readClose(`close ${words}`);
      if (!reason) return no(t("A close reason is completed, not planned, or duplicate of <item>."));
      out.push({ word: "close", reason: reason.as === "duplicate" ? { as: "duplicate", of: { repo: reason.of.repo?.split("/").pop() ?? repo, number: reason.of.number } } : { as: reason.as } });
      break;
    }
    case "weight": {
      const w = words?.toLowerCase().replace(/^weight\s+/, "");
      const weight = w && Object.hasOwn(WEIGHT_WORDS, w) ? WEIGHT_WORDS[w as WeightWord] : w && /^\d{1,2}$/.test(w) ? Number(w) : NaN;
      if (!(weight >= WEIGHT_MIN && weight <= WEIGHT_MAX)) return no(t("A weight is urgent, high, low or a number from {min} to {max}.", { min: WEIGHT_MIN, max: WEIGHT_MAX }));
      out.push({ word: "weight", weight });
      break;
    }
    case "autorepin":
      out.push(words ? { word: "autorepin", target: words } : { word: "autorepin" });
      break;
    case "update":
      out.push({ word: "update" });
      doWords();
      break;
    case "ignore":
      if (!words) return no(t("ignore needs the item to stop waiting for."));
      out.push({ word: "ignore", target: words });
      break;
    // `after` only holds the goal work of the same command, so it is never a skill run alone.
    case "after":
      return no(t("after holds the goal work of a command until the items it names have landed: send it at the end of that command, as in implement and merge after #443."));
    case "backlog": case "hold": case "resume": case "take": case "release":
      out.push({ word: e.id });
      break;
    case "ask": case "do":
      if (!words) return no(t("{name} needs your words.", { name: e.name }));
      out.push({ word: "do", instructions: words, form: e.id === "ask" ? "read-only" : "push" });
      break;
    // As planCommands reads the same words: plan's instructions change the issue's current plan, and with none it reviews the
    // issue first; the review-first sequences always review first.
    case "plan": case "review and plan": case "review and plan and merge":
      out.push({
        word: "plan", ...(e.id !== "plan" || !words ? { reviewFirst: true as const } : {}), ...(words ? { instructions: words } : {}), ...(approved ? { thenMerge: true as const } : {}),
      });
      break;
  }
  if (!out.length) return no(t("{name} runs nothing here.", { name: e.name }));
  const text = `${e.name}${merge && !e.approvesMerge ? " and merge" : ""}${parts ? ` ${parts.join(", ")}` : ""}${words ? `: ${words}` : ""}`;
  return { ok: true, entry: e, commands: out, text };
}

/** A skill that fits an item as it is now: its run_skill arguments (required ones marked) and one example of them. */
export type SkillFit = { entry: RegistryEntry; args: string[]; example: SkillArgs };

/** What a run_skill argument holds for each thing an entry takes. */
const TAKE_ARG: Record<Take, () => string> = {
  instructions: () => "instructions",
  parts: () => "parts",
  item: () => t("instructions (the item)"),
  items: () => t("instructions (the items to wait for)"),
  reason: () => t("instructions (the close reason)"),
  words: () => t("instructions (words for the author)"),
  weight: () => t("instructions (the weight)"),
};

/**
 * The runnable skills that fit the item as it is now, in registry order: those of its kind whose commands, with arguments drawn
 * from the item (an open part, a pull request it waits on, words), the item takes (applicable). On a merged or closed item that
 * leaves ask. A skill listed here can still be refused when sent, for example when no Task Runner can take it.
 */
export function skillsFor(f: Facts): SkillFit[] {
  const row = f.row;
  const open = row.parts.filter((p) => p.state === "planned" || p.state === "listed").map((p) => p.n);
  const linked = (f.links?.waitsOn ?? []).map((l) => ({ item: l.item, head: l.head }));
  const offDefault = f.links?.offDefault ?? [];
  const pin = offDefault[0];
  const waited = linked[0] ? `${linked[0].item.repo}#${linked[0].item.number}` : pin ? `${pin.upstream}@${pin.commit.slice(0, 12)}` : null;
  const branches = f.kind === "pr" ? { base: f.github.base, defaultBranch: f.github.defaultBranch } : null;
  const repo = f.item.repo;
  const out: SkillFit[] = [];
  for (const e of availableEntries()) {
    if (!e.applies.kinds.includes(f.kind)) continue;
    if (e.applies.needs === "parts" && !open.length) continue;
    const sample: SkillArgs = e.name === "drop" ? { parts: [open[0]!] }
      : e.name === "ignore" ? (waited ? { instructions: waited } : {})
      : e.name === "weight" ? { instructions: "high" }
      : e.name === "ask" || e.name === "do" ? { instructions: t("<your words>") }
      : {};
    const got = skillCommands(e.name, sample, repo);
    if (!got.ok || !applicable(row, got.commands, linked, branches, offDefault).ok) continue;
    const required = !skillCommands(e.name, {}, repo).ok;
    const args = e.takes.map((k, i) => `${TAKE_ARG[k]()}${required && i === 0 ? ` ${t("(required)")}` : ""}`);
    if (MERGEABLE.has(e.name) && !e.approvesMerge) args.push("approveMerge");
    out.push({ entry: e, args: [...new Set(args)], example: exampleOf(e, sample, open, repo) });
  }
  return out;
}

/**
 * One example of an entry's arguments: the sample, with the registry example's words when it has them and they are valid. An entry
 * that takes an item or a close reason gets no registry words: they name an item (#12, photocraft#812) that is unrelated to this one.
 */
function exampleOf(e: RegistryEntry, sample: SkillArgs, open: readonly number[], repo: string): SkillArgs {
  const withParts: SkillArgs = e.takes.includes("parts") && open.length && !sample.parts ? { ...sample, parts: [open[0]!] } : sample;
  if (!e.takes.some((k) => k !== "parts") || e.takes.includes("item") || e.takes.includes("reason")) return withParts;
  const ex = e.example.trim();
  const rest = ex.toLowerCase().startsWith(e.name) ? ex.slice(e.name.length).replace(/^[:\s]+/, "") : "";
  if (!rest || /^and\b/i.test(rest)) return withParts;
  const words = { ...withParts, instructions: rest };
  return skillCommands(e.name, words, repo).ok ? words : withParts;
}

/** The registry entry a command runs as, for naming its steps; null for a yes or an answer, which run the open question. */
export function entryOfCommand(c: Command): RegistryEntry | null {
  switch (c.word) {
    case "yes": case "answer": return null;
    case "merge": return entryNamed(c.fullReview ? "review and merge" : "merge");
    case "review": return entryNamed(c.investigate ? "investigate" : "review");
    case "implement":
      if (c.investigate) return entryNamed(c.thenMerge ? "investigate and implement and merge" : "investigate and implement");
      return entryNamed(c.reviewFirst ? "review and implement" : c.thenMerge ? "implement and merge" : "implement");
    case "plan": return entryNamed(c.thenMerge ? "review and plan and merge" : c.reviewFirst ? "review and plan" : "plan");
    case "fix": return entryNamed(c.parts ? "fix" : "fix-up");
    case "do": return entryNamed(c.form === "push" ? "do" : "ask");
    default: return entryNamed(c.word);
  }
}

/**
 * An entry's tasks in order, as the confirmations name them: optional tasks marked, and the task after which the work comes back
 * to the person, unless the merge is approved (`merging`). An entry with no task only changes the item's state.
 */
export function stepsText(e: RegistryEntry, merging: boolean): string {
  if (!e.steps.length) return t("no task: it changes the item's state");
  return e.steps.map((s) => `${s.task}${s.optional ? ` ${t("(if needed)")}` : ""}${s.back && !merging ? ` ${t("(comes back to you here)")}` : ""}`).join(", ");
}
