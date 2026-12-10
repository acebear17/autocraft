// Task kind `fix` (design 3.3): make the planned parts. The session starts at the PR's head; the push check holds it to
// "Fixes parts n… and nothing else."; a push marks the trigger's parts fixed, and so does a nothing-to-do (the session found
// them made at this head, design 3.4): the next review or the final check covers them.
// A part that changes only the PR's title or description is no file change: the report gives that change (`description`) beside
// the push or the nothing-to-do, and the reducer edits AutoCraft's own PR with it or shows it on a contributor's.
import { SCOPE_SENTENCES, type KindModule } from "../contract.ts";
import { fixText, listOf } from "./prompt-text.ts";
import { descriptionOf, pushingEnd } from "./report.ts";

export const fixKind: KindModule = {
  kind: "fix",
  seed: () => ({ at: "head", ref: null }),
  prompt: (input) => fixText(input),
  scopeSentence: (task) => SCOPE_SENTENCES.fix!.replace("{parts}", listOf(task.trigger.parts ?? [])),
  // The parts the push fixed are the ones the task was given: the gate's push check held the change to them.
  // A reply in words did not do the work, so only a nothing-to-do marks the parts.
  end: (task, report) => {
    const parts = [...(task.trigger.parts ?? [])];
    const description = descriptionOf(report, parts);
    const also = description ? { description } : {};
    return pushingEnd(report, task.item.repo, { fixedParts: parts, ...also }, report.outcome === "nothing-to-do" ? { fixedParts: parts, ...also } : {});
  },
};
