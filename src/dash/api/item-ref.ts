import { ownedBy } from "../../owners.ts";

/** `https://github.com/<owner>/<repo>/pull/<n>` (or `/issues/<n>`), `<repo>#<n>` or `<owner>/<repo>#<n>`. */
export function parseItemRef(input: unknown): { repo: string; number: number } {
  const t = typeof input === "string" ? input.trim() : "";
  const m = /^https?:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/(?:pull|issues)\/([1-9][0-9]*)(?:[/?#].*)?$/.exec(t)
    ?? /^(?:([A-Za-z0-9._-]+)\/)?([A-Za-z0-9._-]+)#([1-9][0-9]*)$/.exec(t);
  if (!m) throw new Error("not an item: use a GitHub URL, repo#number or owner/repo#number");
  if (m[1] && !ownedBy(m[2]!, m[1])) throw new Error(`${m[1]}/${m[2]} is not a tracked repo of ${m[1]}`);
  return { repo: m[2]!, number: Number(m[3]) };
}
