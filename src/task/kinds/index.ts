// The eight task kinds by name (design 3.3).
import type { KindModule, TaskKind } from "../contract.ts";
import { ciFixKind } from "./ci-fix.ts";
import { conflictKind } from "./conflict.ts";
import { doKind } from "./do.ts";
import { fixKind } from "./fix.ts";
import { implementKind } from "./implement.ts";
import { planKind } from "./plan.ts";
import { reviewKind } from "./review.ts";
import { updateKind } from "./update.ts";

export const KINDS: Record<TaskKind, KindModule> = {
  review: reviewKind, fix: fixKind, "ci-fix": ciFixKind, conflict: conflictKind, update: updateKind, implement: implementKind, plan: planKind, do: doKind,
};
