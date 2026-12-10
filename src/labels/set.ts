// The label set from the proposal to label community PRs instead of closing them.
// Type labels are exclusive (one per item); flags sit next to the type. A PR also gets one priority label for its level.
import type { Level } from "../priority/score.ts";

export type LabelDef = { name: string; color: string; description: string };

export const TYPE_LABELS: LabelDef[] = [
  { name: "bugfix", color: "d73a4a", description: "Fixes something that is broken: wrong result, crash, data loss" },
  { name: "performance", color: "fbca04", description: "Same behaviour, faster or uses less memory" },
  { name: "missing feature", color: "0e8a16", description: "The reference application has it and we do not, or only part of it" },
  { name: "small extra", color: "c5def5", description: "Goes beyond the reference application, but is tiny and changes no default" },
  { name: "plugin candidate", color: "7057ff", description: "A good idea that is too specific or too big for the core" },
  { name: "infra", color: "bfd4f2", description: "Tests, CI, docs, build, packaging, tooling" },
];

export const FLAG_LABELS: LabelDef[] = [
  { name: "security", color: "b60205", description: "A real security hole is fixed, or security hardening" },
  { name: "needs decision", color: "e99695", description: "Needs a product or scope decision by a maintainer" },
];

/** One per priority level, P0 first. */
export const PRIORITY_LABELS: LabelDef[] = [
  { name: "critical", color: "e11d21", description: "AutoCraft priority: crash, data loss, security hole, broken build or unusable app" },
  { name: "high", color: "d93f0b", description: "AutoCraft priority: a core feature is broken, or a regression" },
  { name: "normal", color: "fef2c0", description: "AutoCraft priority: an ordinary bug, feature or change" },
  { name: "low", color: "c2e0c6", description: "AutoCraft priority: cosmetic, wording, docs or nice-to-have" },
  { name: "wishlist", color: "ededed", description: "AutoCraft priority: vague, wishlist or very large with little reach" },
];

/** The priority label of each level. */
export const PRIORITY_LABEL_OF: Record<Level, string> = {
  P0: PRIORITY_LABELS[0]!.name, P1: PRIORITY_LABELS[1]!.name, P2: PRIORITY_LABELS[2]!.name, P3: PRIORITY_LABELS[3]!.name, P4: PRIORITY_LABELS[4]!.name,
};

export const ALL_LABELS: LabelDef[] = [...TYPE_LABELS, ...FLAG_LABELS, ...PRIORITY_LABELS];

const lower = (s: string) => s.toLowerCase();
const TYPE_SET = new Set(TYPE_LABELS.map((l) => lower(l.name)));

export const isTypeLabel = (name: string): boolean => TYPE_SET.has(lower(name));
export const sameLabel = (a: string, b: string): boolean => lower(a) === lower(b);
