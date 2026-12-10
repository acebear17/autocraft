import type { KeySource } from "../keys.ts";
import type { RefKey } from "../mirror/types.ts";

export type { RefKey };
export type ItemKeys = KeySource;
export type Stage = "classified" | "labeled" | "reviewed" | "take" | "hold" | "batched" | "merged" | "closed" | "fixed-by-us" | "verify-ci-enough" | (string & {});
export type StageEventRow = { repo: string; number: number; stage: Stage; at: string; actor: string | null; note: string | null };
