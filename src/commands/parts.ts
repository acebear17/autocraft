// Naming a numbered part by words from its title, as answers and commands do (drop export dialog, fix the seam normals).

/** Words that say nothing about which part is meant. */
export const FILLER = new Set(["the", "a", "an", "of", "in", "on", "for", "to", "and", "part", "finding", "change", "one"]);

export const wordsOf = (s: string): string[] => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The parts in `states` (default planned) whose title holds every word of `words` as a whole word (case-insensitive; filler words ignored). */
export function partsMatching<P extends { title: string; state: string }>(plan: readonly P[], words: string, states: readonly string[] = ["planned"]): P[] {
  const ws = wordsOf(words).filter((w) => !FILLER.has(w));
  if (!ws.length) return [];
  return plan.filter((p) => { const title = new Set(wordsOf(p.title)); return states.includes(p.state) && ws.every((w) => title.has(w)); });
}
