// The run plan: what the chat router (read.ts) reads a message into, over the skills registry (src/skills/registry.ts). Skills to
// run in order with the person's instructions and plan parts, a question for the item's model, free-form work, a yes to the open
// recommendation, or unclear. A plan is validated against the items before anything runs (validatePlan), its risk sets the bar
// the reading must clear (planRisk), and planCommands turns it into the commands apply.ts runs. `after` is a step too: the goal work
// beside it waits until the items it names have landed, as the typed `implement and merge after #443` does. Pure; no Node imports.
import { wholeReplyJson } from "../core/reply-json.ts";
import { REGISTRY, SKILLS, entryNamed, type Risk, type SkillDef, type SkillId } from "../skills/registry.ts";
import type { TaskKind } from "../task/contract.ts";
import type { Command } from "./contract.ts";
import { WEIGHT_MAX, WEIGHT_MIN, WEIGHT_WORDS, type CloseReason, type ItemRef } from "./parsed.ts";

/**
 * One skill of a plan. `instructions`: the person's own words for it, a span of the message. `target`: autorepin's pull request or the
 * item ignore stops waiting for. `targets`: the items `after` waits for, as written (`#443`, `repo#12`, `owner/repo#12`).
 */
export type PlanStep = { skill: SkillId; instructions?: string | null; parts?: number[] | null; reason?: CloseReason; target?: string; targets?: string[] };

export type RunPlan =
  | { kind: "skills"; skills: PlanStep[]; weight: number | null; /** The plan answers the item's open question. */ answersQuestion?: boolean }
  | { kind: "question"; text: string }
  | { kind: "request"; text: string }
  | { kind: "answer-yes"; weight?: number | null }
  /** The message answers the open question a task asked, in its own words: that task runs again with them (`text`). */
  | { kind: "answer"; text: string }
  | { kind: "unclear" };

/** An item of the message as a plan is checked against it. `rec`: the open question's recommendation; `parts`: its planned parts. */
export type PlanItem = {
  kind: "issue" | "pr";
  live: boolean;
  held: boolean;
  approved: boolean;
  /**
   * `again`: the kind of the task that asked the question, which runs again with an answer in words (apply.ts taskAgain). `empty`:
   * such a question's recommendation runs nothing, so a yes is no answer to it.
   */
  rec: { text: string | null; merges: boolean; again?: TaskKind; empty?: true } | null;
  /** An issue with a current plan and no implementation yet: words that are no command change the plan. */
  planned?: boolean;
  parts: { n: number; title: string }[];
};

const skillDef = (id: SkillId): SkillDef | undefined => SKILLS.find((s) => s.id === id);

/** Whether the plan sets the merge approval: a skill that approves it (merge) runs. */
export const approvesMerge = (p: RunPlan): boolean => p.kind === "skills" && p.skills.some((s) => skillDef(s.skill)?.approvesMerge);

/** The skill a name, id or alias names (`ask author`, `fixup`), or null. */
export function skillNamed(name: string): SkillId | null {
  const e = entryNamed(name);
  return e?.kind === "skill" ? e.id : null;
}

const RISK_ORDER: readonly Risk[] = ["low", "medium", "high"];
/** Skills whose work goes on to the merge on an item approved for merge. */
const MERGES_AFTER_APPROVAL: ReadonlySet<SkillId> = new Set<SkillId>(["fix-up", "fix", "implement", "resume"]);
const riskiest = (rs: readonly Risk[]): Risk => rs.reduce<Risk>((a, b) => (RISK_ORDER.indexOf(b) > RISK_ORDER.indexOf(a) ? b : a), "low");

/**
 * How sure the router must be before the plan runs (design 6): the riskiest skill's risk in the registry; a question is low, free-form
 * work medium, and a yes high when the recommendation merges or closes, else medium. A plan that only holds is low: stopping is never
 * the risky direction. On an item approved for merge (`approved`), work that carries the approval on (free-form work, a fix-up, a
 * fix, an implementation, a resume) ends in a merge, so it is high; so are drops alone on a recommendation that merges or closes,
 * which they answer.
 */
export function planRisk(p: RunPlan, rec: PlanItem["rec"] = null, approved = false): Risk {
  switch (p.kind) {
    case "skills":
      if (onlyHolds(p)) return "low";
      if (approved && p.skills.some((s) => MERGES_AFTER_APPROVAL.has(s.skill))) return "high";
      // Drops alone answer the open question with the rest of its recommendation, so they carry its merge or close.
      if (rec && p.skills.every((s) => s.skill === "drop" || s.skill === "weight") && p.skills.some((s) => s.skill === "drop") && recEnds(rec)) return "high";
      return riskiest(p.skills.map((s) => skillDef(s.skill)?.risk ?? "high"));
    case "question": return "low";
    case "request": return approved ? "high" : "medium";
    // The asking task's work goes through its own gate; an approval it carries was given before the question.
    case "answer": return "medium";
    case "answer-yes": return rec === null || recEnds(rec) ? "high" : "medium";
    case "unclear": return "high";
  }
}

/** A recommendation that merges or closes the item. */
const recEnds = (rec: NonNullable<PlanItem["rec"]>): boolean => rec.merges || /(?<![\w-])close(?![\w-])/i.test(rec.text ?? "");

/** A plan that only stops work: hold, with nothing else but a weight. Stopping is never the risky direction (design 6). */
export const onlyHolds = (p: RunPlan): boolean => p.kind === "skills" && p.skills.length > 0 && p.skills.every((s) => s.skill === "hold");

/** A plan that merges or closes, or a yes, which may run a recommendation that does. */
export const mergesOrCloses = (p: RunPlan): boolean =>
  p.kind === "answer-yes" || (p.kind === "skills" && p.skills.some((s) => s.skill === "merge" || s.skill === "close"));

const squash = (s: string): string => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, "\"").replace(/\s+/g, " ").trim();
/** Whether `span` is the person's own words: a piece of the message as written, whitespace and case aside. */
export const spanOf = (span: string, message: string): boolean => {
  const s = squash(span).replace(/^[\s,;:.]+|[\s,;:.!]+$/g, "");
  return s.length > 0 && squash(message).includes(s);
};

const lower = (s: string): string => s.toLowerCase();
const sameRef = (a: ItemRef, b: ItemRef): boolean => a.number === b.number && lower(a.repo.split("/").pop()!) === lower(b.repo.split("/").pop()!);

/** What validatePlan checks a plan against: the message as written, its items, and the items the message or the chat names. */
export type PlanCheck = { message: string; items: readonly PlanItem[]; named: readonly ItemRef[]; repo: string };

/** A message this long holds words of its own beyond the commands in it. */
const LONG_MESSAGE = 160;

/**
 * Whether a plan of work that takes instructions (a fix-up, a fix, an implementation) carries none of a long message's words: it
 * would run the bare command and drop the rest silently. Such a plan is proposed, never run.
 */
export function dropsWords(p: RunPlan, message: string): boolean {
  if (p.kind !== "skills" || squash(message).length < LONG_MESSAGE) return false;
  const takes = p.skills.filter((s) => skillDef(s.skill)?.takes.some((x) => x === "instructions" || x === "words"));
  return takes.length > 0 && !p.skills.some((s) => s.instructions || s.parts?.length || s.reason);
}

/**
 * Why a plan cannot run on these items, or null when it can (design 7): every skill is runnable and applies to every item in its
 * state, part numbers exist, instructions are a span of the message, and no item outside the message is named. An `after` names its
 * items and stands beside goal work (AFTER_WORK). A plan that fails counts as unclear at its tier.
 */
export function validatePlan(p: RunPlan, c: PlanCheck): string | null {
  const one = c.items.length === 1 ? c.items[0]! : null;
  if (p.kind === "unclear") return "unclear";
  if (p.kind === "answer-yes") return c.items.length && c.items.every((i) => i.rec && !i.rec.empty) ? null : "no open question";
  if (p.kind === "answer") return !one?.rec?.again ? "no question a task asked" : p.text.trim() ? null : "no text";
  if (p.kind === "question" || p.kind === "request") return p.text.trim() ? null : "no text";
  if (!p.skills.length) return "no skill";
  if (dropsWords(p, c.message)) return "instructions are left out";
  if (p.weight !== null && !(Number.isInteger(p.weight) && p.weight >= WEIGHT_MIN && p.weight <= WEIGHT_MAX)) return "weight out of range";
  if (p.answersQuestion && !(one?.rec)) return "no open question";
  const seen = new Set<SkillId>();
  const order = sequenceProblem(p.skills);
  if (order) return order;
  if (p.skills.some((s) => s.skill === "after") && !p.skills.some((s) => AFTER_WORK.has(s.skill))) return "after needs goal work beside it";
  for (const s of p.skills) {
    const def = skillDef(s.skill);
    if (!def || !def.available) return `${s.skill} is not available`;
    if (seen.has(s.skill)) return `${s.skill} twice`;
    seen.add(s.skill);
    if (!c.items.every((i) => def.applies.kinds.includes(i.kind)) && !implementsFix(p.skills, s)) return `${def.name} does not apply to this item`;
    if (def.applies.needs === "held" && !c.items.every((i) => i.held)) return `${def.name}: not held`;
    if (s.skill === "hold" && c.items.every((i) => i.held)) return "already held";
    if (s.skill === "implement" && !c.items.every((i) => !i.live || i.planned)) return "already started";
    if (s.parts?.length) {
      if (!def.takes.includes("parts") || !one) return `${def.name} takes no parts here`;
      if (!s.parts.every((n) => one.parts.some((x) => x.n === n))) return "no such part";
    } else if (def.applies.needs === "parts") return `${def.name} needs a part`;
    if (s.instructions) {
      if (!def.takes.includes("instructions") && !def.takes.includes("words")) return `${def.name} takes no instructions`;
      if (!spanOf(s.instructions, c.message)) return "instructions are not the message's words";
    }
    // An ignore's item may also be named as an after's is ("issue 450").
    const target = s.target && !(s.skill === "ignore" && itemNamed(s.target, c)) ? s.target : null;
    const named = [...(s.reason?.as === "duplicate" ? [{ repo: s.reason.of.repo ?? c.repo, number: s.reason.of.number }] : []), ...(target ? refsOf(target, c.repo) : [])];
    if (!named.every((r) => c.named.some((n) => sameRef(n, r)))) return "names an item the message does not";
    if (s.skill === "after") {
      if (!s.targets?.length) return "after needs the items it waits for";
      if (!s.targets.every((x) => itemNamed(x, c))) return "names an item the message does not";
    }
  }
  return null;
}

/**
 * Where a step stands in the workflow: review, plan, implement, the fix-up of a pull request, the merge. A review may also follow a
 * fix-up ("fix it, then review again"), before any merge. Steps with no place (hold, drop, weight, ask author and the rest) may stand
 * anywhere.
 */
const STAGE: Partial<Record<SkillId, number>> = { review: 0, investigate: 0, plan: 1, implement: 2, "fix-up": 3, fix: 3, merge: 5 };
/** Goal work, the steps `after` may stand beside: as the exact match reads `after` (parse.ts AFTER_WORK). */
const AFTER_WORK: ReadonlySet<SkillId> = new Set<SkillId>(["review", "plan", "implement", "fix-up", "fix", "merge"]);

/** An item `after` waits for, as written: `#n` (the item's own repo), `repo#n` or `owner/repo#n`. */
const AFTER_TARGET = /^(?:((?:[A-Za-z0-9][A-Za-z0-9-]{0,38}\/)?[A-Za-z0-9][\w.-]{0,99}))?#(\d{1,9})$/;
/** An `after` target as an item reference; `repo` is "" for a bare #n. Null when it is no such reference. */
export function afterRef(target: string): { repo: string; number: number } | null {
  const m = AFTER_TARGET.exec(target.trim());
  const number = m ? Number(m[2]) : 0;
  return m && number > 0 ? { repo: m[1] ?? "", number } : null;
}

/**
 * Whether the message names an `after` or `ignore` target: an item the message or chat names (a bare #n under the item's repo), or
 * for an item of that repo the number written as `#N` (no repo before it), `issue N`, `PR N` or `pull request N`.
 */
function itemNamed(target: string, c: PlanCheck): boolean {
  const r = afterRef(target);
  if (!r) return false;
  const item = { repo: r.repo || c.repo, number: r.number };
  if (c.named.some((n) => sameRef(n, item))) return true;
  return sameRef(item, { repo: c.repo, number: r.number }) && new RegExp(String.raw`(?:(?<![\w./-])#|(?<![\w-])(?:issue|pr|pull\s+request)\s+#?)${r.number}(?!\d)`, "i").test(c.message);
}

/** A bare fix-up after an implementation: the review and fix-up the implementation's pull request gets anyway. */
const implementsFix = (steps: readonly PlanStep[], s: PlanStep): boolean =>
  s.skill === "fix-up" && !s.instructions && !s.parts?.length && steps.findIndex((x) => x.skill === "implement") >= 0 && steps.indexOf(s) > steps.findIndex((x) => x.skill === "implement");

/**
 * Why the steps are no sequence the workflow has a meaning for, or null. Steps run in workflow order (STAGE), so a plan that asks
 * for them in another order ("merge it, then review") or closes the item beside other work is not run: it would change what the
 * person asked for.
 */
function sequenceProblem(steps: readonly PlanStep[]): string | null {
  let at = -1;
  for (const s of steps) {
    const stage = s.skill === "review" && at >= 3 ? 4 : STAGE[s.skill];
    if (stage === undefined) continue;
    if (stage < at) return "steps out of order";
    at = stage;
  }
  if (steps.some((s) => s.skill === "close") && steps.some((s) => STAGE[s.skill] !== undefined)) return "close beside other work";
  return null;
}

/** Items in a written target (`photocraft#12`, a link, or `#12` in `repo`). */
function refsOf(s: string, repo: string): ItemRef[] {
  const out: ItemRef[] = [];
  for (const m of s.matchAll(/github\.com\/[\w.-]+\/([\w.-]+)\/(?:issues|pull)\/(\d+)/gi)) out.push({ repo: m[1]!, number: Number(m[2]) });
  for (const m of s.matchAll(/((?:[\w.-]+\/)?[\w.-]+)#(\d+)/g)) out.push({ repo: m[1]!, number: Number(m[2]) });
  for (const m of s.matchAll(/(?<![\w./-])#(\d+)/g)) out.push({ repo, number: Number(m[1]) });
  return out;
}

/**
 * The commands apply.ts runs for a plan. A sequence runs as the combined command it equals: `review` beside `merge` is review and
 * merge, `implement` beside it implement and merge, and review before implement review and implement; plan is review and plan, and
 * beside merge it carries the approval; plan before implement is implement, which plans first. Review before a fix-up is the
 * fix-up, which has a full review find what to fix when nothing is listed, and a bare fix-up after an implementation is the review
 * and fix-up of its pull request. A fix-up's instructions are free-form work beside the fix-up; a fix's (or a merge's) are free-form
 * work alone; an implementation's are its instructions. `after` waits for its items, with a bare #n left to the item's repo.
 * `repo`: the item's, for a duplicate or an ignore written as a bare #n.
 */
export function planCommands(p: RunPlan, o: { repo: string } = { repo: "" }): Command[] {
  if (p.kind === "answer-yes") return [{ word: "yes" }, ...(p.weight == null ? [] : [{ word: "weight", weight: p.weight } as const])];
  if (p.kind === "question") return [{ word: "do", instructions: p.text, form: "read-only" }];
  if (p.kind === "request") return [{ word: "do", instructions: p.text, form: "push" }];
  if (p.kind === "answer") return [{ word: "answer", instructions: p.text }];
  if (p.kind === "unclear") return [];
  const has = (id: SkillId): boolean => p.skills.some((s) => s.skill === id);
  const order = p.skills.map((s) => s.skill);
  const out: Command[] = [];
  const doWork = (text: string | null | undefined): void => { if (text) out.push({ word: "do", instructions: text, form: "push" }); };
  for (const s of p.skills) {
    switch (s.skill) {
      case "review": if (!has("investigate") && !has("merge") && !has("implement") && !has("plan") && !(has("fix-up") && order.indexOf("review") < order.indexOf("fix-up"))) out.push({ word: "review" }); break;
      // An investigation is the review of implement or plan beside it; beside a merge alone it is investigate, implement and merge.
      case "investigate":
        if (has("implement") || has("plan")) break;
        out.push(has("merge") ? { word: "implement", thenMerge: true, reviewFirst: true, investigate: true } : { word: "review", investigate: true });
        break;
      case "merge": if (!has("implement") && !has("plan") && !has("investigate")) out.push({ word: "merge", fullReview: has("review") }); doWork(s.instructions); break;
      // Plan words are the changes to the issue's current plan; a plan without them reviews the issue first.
      case "plan":
        if (has("implement")) break;
        out.push({ word: "plan", ...(s.instructions ? { instructions: s.instructions } : { reviewFirst: true as const }), ...(has("investigate") ? { reviewFirst: true as const, investigate: true as const } : {}), ...(has("merge") ? { thenMerge: true as const } : {}) });
        break;
      case "implement":
        out.push({
          word: "implement", thenMerge: has("merge"), ...(has("investigate") ? { reviewFirst: true as const, investigate: true as const } : has("review") && order.indexOf("review") < order.indexOf("implement") ? { reviewFirst: true as const } : {}),
          ...(s.instructions ? { instructions: s.instructions } : {}),
        });
        break;
      case "fix-up": case "fix":
        if (implementsFix(p.skills, s)) break;
        if (s.parts?.length) out.push({ word: "fix", parts: [...s.parts] });
        else if (s.skill === "fix-up" || !s.instructions) out.push({ word: "fix", parts: null });
        doWork(s.instructions);
        break;
      case "drop": for (const n of s.parts ?? []) out.push({ word: "drop", part: n }); break;
      case "ask-author": out.push({ word: "ask-author", ...(s.instructions ? { words: s.instructions } : {}) }); break;
      case "close": out.push(s.reason ? { word: "close", reason: s.reason.as === "duplicate" ? { as: "duplicate", of: { repo: s.reason.of.repo?.split("/").pop() ?? o.repo, number: s.reason.of.number } } : s.reason } : { word: "close" }); break;
      case "autorepin": out.push(s.target ? { word: "autorepin", target: s.target } : { word: "autorepin" }); break;
      case "update": out.push({ word: "update" }); doWork(s.instructions); break;
      case "ignore": if (s.target) out.push({ word: "ignore", target: ignoreTarget(s.target, o.repo) }); break;
      // A bare #n keeps an empty repo, which resolveAfter (request.ts) makes the item's own.
      case "after": {
        const on = (s.targets ?? []).flatMap((x) => { const r = afterRef(x); return r ? [r] : []; });
        if (on.length) out.push({ word: "after", on });
        break;
      }
      case "hold": case "resume": case "backlog": case "take": case "release": out.push({ word: s.skill }); break;
      case "weight": break;
    }
  }
  if (p.weight !== null) out.push({ word: "weight", weight: p.weight });
  return out;
}

/** A bare #n is the item's own repo: ignore finds the link by the repo's name, and the exact match reads none without it. */
const ignoreTarget = (target: string, repo: string): string => (/^#\d+$/.test(target.trim()) ? `${repo}${target.trim()}` : target);

const WORD_OF: Record<number, string> = Object.fromEntries(Object.entries(WEIGHT_WORDS).map(([w, n]) => [n, w]));
const closeText = (r: CloseReason): string => (r.as === "duplicate" ? `close as duplicate of ${r.of.repo ? `${r.of.repo}#` : "#"}${r.of.number}` : `close as ${r.as === "not-planned" ? "not planned" : "completed"}`);

/**
 * The plan as a person would type it, which the exact match reads back as the same plan: commands joined by commas, an `after`
 * and its items at the end of them, and the instructions after a colon ("implement and merge after #443: <words>"). Instructions
 * longer than `max` are shown as their usage. `o.repo`: the item's, for an ignore written as a bare #n; `o.slug`: `owner/name` of
 * a repo's name, for an `after` that writes the name alone, which the exact match does not read.
 */
export function describePlan(p: RunPlan, max = 200, o: { repo?: string; slug?: (name: string) => string | null } = {}): string {
  const cut = (s: string): string => (s.replace(/\s+/g, " ").trim().length <= max ? s.replace(/\s+/g, " ").trim() : "<instructions>");
  if (p.kind === "answer-yes") return p.weight == null ? "yes" : `yes, ${WORD_OF[p.weight] ?? `weight ${p.weight}`}`;
  if (p.kind === "question") return `ask ${cut(p.text)}`;
  if (p.kind === "request") return `do ${cut(p.text)}`;
  if (p.kind === "answer") return `answer: ${cut(p.text)}`;
  if (p.kind === "unclear") return "";
  const heads: string[] = [];
  let words: string | null = null;
  const owned = (target: string): string => {
    const r = afterRef(target);
    const slug = r?.repo && !r.repo.includes("/") ? o.slug?.(r.repo) : null;
    return slug ? `${slug}#${r!.number}` : target;
  };
  const after = p.skills.flatMap((s) => (s.skill === "after" ? (s.targets ?? []).map(owned) : []));
  for (const s of p.skills) {
    const def = skillDef(s.skill)!;
    if (s.skill === "weight" || s.skill === "after") continue;
    if (s.skill === "close") heads.push(s.reason ? closeText(s.reason) : "close");
    else if (s.parts?.length) heads.push(`${s.skill === "drop" ? "drop" : "fix"} ${s.parts.join(", ")}`);
    else if ((s.skill === "autorepin" || s.skill === "ignore") && s.target) heads.push(`${def.name} ${s.skill === "ignore" && o.repo ? ignoreTarget(s.target, o.repo) : s.target}`);
    else if (s.skill === "ask-author" && s.instructions) heads.push(`ask author ${cut(s.instructions)}`);
    else heads.push(def.name);
    if (s.instructions && s.skill !== "ask-author") words ??= s.instructions;
  }
  if (p.weight !== null) heads.push(WORD_OF[p.weight] ?? `weight ${p.weight}`);
  const head = `${heads.join(words !== null ? " and " : ", ")}${after.length ? ` after ${after.join(", ")}` : ""}`;
  return words !== null ? `${head}: ${cut(words)}` : head;
}

/** Haiku's run plan (the command.read reply): one JSON object with the plan's fields and `confidence`; null when it is not one. */
export function planFromReply(text: string): { plan: RunPlan; confidence: number } | null {
  const v = wholeReplyJson(text) as Record<string, unknown> | null;
  if (!v || typeof v !== "object") return null;
  const confidence = v.confidence;
  if (typeof confidence !== "number" || !(confidence >= 0 && confidence <= 1)) return null;
  const plan = planOf(v);
  return plan ? { plan, confidence } : null;
}

const str = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const ints = (v: unknown): v is number[] => Array.isArray(v) && v.length > 0 && v.every((n) => Number.isInteger(n) && n > 0);

/** A run plan from its JSON shape (design 7), or null when a field is missing or names no skill. */
export function planOf(v: Record<string, unknown>): RunPlan | null {
  switch (v.kind) {
    case "unclear": return { kind: "unclear" };
    case "question": return str(v.text) ? { kind: "question", text: v.text } : null;
    case "request": return str(v.text) ? { kind: "request", text: v.text } : null;
    case "answer": return str(v.text) ? { kind: "answer", text: v.text } : null;
    case "answer-yes": return { kind: "answer-yes", weight: typeof v.weight === "number" ? v.weight : null };
    case "skills": {
      if (!Array.isArray(v.skills)) return null;
      const skills: PlanStep[] = [];
      let weight = typeof v.weight === "number" ? v.weight : null;
      for (const raw of v.skills as unknown[]) {
        const s = raw as Record<string, unknown> | null;
        const id = s && str(s.skill) ? skillNamed(s.skill) : null;
        if (!s || !id) return null;
        if (id === "weight") { if (typeof s.weight === "number") weight = s.weight; continue; }
        const step: PlanStep = { skill: id };
        if (str(s.instructions)) step.instructions = s.instructions.trim();
        if (ints(s.parts)) step.parts = [...new Set(s.parts)].sort((a, b) => a - b);
        if (id === "close" && str(s.reason)) {
          const r = closeReasonOf(s.reason);
          if (!r) return null;
          step.reason = r;
        }
        if ((id === "autorepin" || id === "ignore") && str(s.target)) step.target = s.target.trim();
        if (id === "after") {
          // Each item as written, once; a plan whose after names none, or something that is no item, is no plan.
          if (!Array.isArray(s.targets) || !s.targets.length || !s.targets.every((x) => str(x) && afterRef(x) !== null)) return null;
          step.targets = [...new Set((s.targets as string[]).map((x) => x.trim()))];
        }
        skills.push(step);
      }
      if (!skills.length) return weight === null ? null : { kind: "skills", skills: [{ skill: "weight" }], weight };
      return { kind: "skills", skills, weight, ...(v.answersQuestion === true ? { answersQuestion: true } : {}) };
    }
    default: return null;
  }
}

/** `completed`, `not planned`, `duplicate of #12` (with or without `as`), or null. */
export function closeReasonOf(s: string): CloseReason | null {
  const m = /^(?:as\s+)?(?:(completed)|(not[-\s]planned)|(?:a\s+)?duplicate\s+of\s+(?:((?:[\w.-]+\/)?[\w.-]+)?#(\d+)))$/i.exec(s.trim());
  if (!m) return null;
  if (m[1]) return { as: "completed" };
  if (m[2]) return { as: "not-planned" };
  return { as: "duplicate", of: { repo: m[3] ?? null, number: Number(m[4]) } };
}

/** The registry entries a plan's JSON may name, for the prompt: each skill and its arguments. */
export const PLAN_SKILLS = (): string =>
  REGISTRY.filter((e) => e.kind === "skill" && e.available).map((e) => `- ${e.name}: ${e.routerHint}${e.takes.length ? ` Takes: ${e.takes.join(", ")}.` : ""}`).join("\n");
