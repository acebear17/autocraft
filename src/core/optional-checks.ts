// How a repo's optional-check list matches check names. Pure, no imports, so the web client can use it too.

/** The separator GitHub puts between a calling workflow's job and the reusable workflow's job in a check's name. */
const WORKFLOW_SEP = " / ";

/**
 * Whether a check is on a repo's optional list. An entry matches a check of exactly its name; an entry ending in `*` matches every
 * check whose name starts with the text before the `*` (`sonarcloud / *` matches `sonarcloud / Tests 1/4`). An entry whose text
 * before the `*` is blank matches nothing, so a bare `*` never makes every check optional.
 */
export function optionalMatcher(list: readonly string[]): (name: string) => boolean {
  const exact = new Set<string>();
  const prefixes: string[] = [];
  for (const entry of list) {
    if (!entry.endsWith("*")) { exact.add(entry); continue; }
    const prefix = entry.slice(0, -1);
    if (prefix.trim()) prefixes.push(prefix);
  }
  return (name) => exact.has(name) || prefixes.some((p) => name.startsWith(p));
}

/** An entry that would match every check: only `*` (with blanks around it). */
export const matchesEverything = (entry: string): boolean => entry.endsWith("*") && !entry.slice(0, -1).trim();

/** The `<workflow> / *` prefix of each check name that has a workflow part (`sonarcloud / Tests 1/4` gives `sonarcloud / *`), once each. */
export function workflowPrefixes(names: readonly string[]): string[] {
  const out = new Set<string>();
  for (const n of names) {
    const at = n.indexOf(WORKFLOW_SEP);
    if (at > 0 && n.slice(0, at).trim()) out.add(`${n.slice(0, at)}${WORKFLOW_SEP}*`);
  }
  return [...out];
}
