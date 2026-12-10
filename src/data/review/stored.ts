// The shapes of a stored review's JSON columns, read again for their shape only.

/** What makes a defect stop the merge of a PR a maintainer approved. */
export type BlockingClass = "regression" | "security" | "data-loss" | "off-purpose";
/** `class` null: the defect does not stop an approved merge; `why` says why it does or does not, in one sentence. */
export type Blocking = { class: BlockingClass | null; why: string };

export type DecisionKind = "scope" | "policy" | "architecture" | "reference";
export type ReviewDecision = { kind: DecisionKind | null; question: string; options: string[] };
/** A correctness question about the code the review could not settle: a risk. `tried`: what it read or ran. */
export type Doubt = { doubt: string; tried: string };

const safeJson = (s: string): unknown => { try { return JSON.parse(s); } catch { return null; } };

export function storedDoubts(v: unknown): Doubt[] {
  const a = typeof v === "string" ? safeJson(v) : v;
  return (Array.isArray(a) ? a : []).filter((d): d is Doubt => !!d && typeof d === "object" && typeof d.doubt === "string" && typeof d.tried === "string");
}

export function storedDecision(v: unknown): ReviewDecision | null {
  const o = (typeof v === "string" ? safeJson(v) : v) as ReviewDecision | null;
  return o && typeof o === "object" && typeof o.question === "string" && Array.isArray(o.options)
    ? { kind: o.kind ?? null, question: o.question, options: o.options.filter((x) => typeof x === "string") } : null;
}
