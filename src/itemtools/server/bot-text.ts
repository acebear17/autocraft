// Text other review tools write into items. Imports nothing, because the sandbox mounts just this directory.

/** Review bots whose accounts do not carry GitHub's Bot type or a `[bot]` suffix. */
export const DEFAULT_REVIEW_BOTS = ["coderabbitai", "dependabot", "renovate"];

const START = /<!--[^\n]*this is an auto-generated comment[^\n]*-->/i;
const END = /<!--[^\n]*end of auto-generated comment[^\n]*-->/i;

/**
 * An item body without the blocks other tools generate into it: from a line with an "auto-generated comment" marker
 * through the matching "end of auto-generated comment" line, for any tool. A start marker with no end after it removes
 * only its own line, so an author cannot hide text from a model by writing a marker. Models see only what people wrote,
 * so a review stands on its own.
 */
export function withoutBotBlocks(body: string | null | undefined): string {
  if (!body) return "";
  const lines = body.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!START.test(lines[i]!)) { kept.push(lines[i]!); continue; }
    const end = lines.findIndex((l, j) => j > i && END.test(l));
    if (end > i) i = end;
  }
  return kept.join("\n").replace(/(?:[ \t]*\r?\n){3,}/g, "\n\n").trim();
}
