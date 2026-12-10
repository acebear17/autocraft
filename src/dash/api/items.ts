// Items API: the top-bar search.
import type { SearchHit } from "../../../web/src/api/types.ts";
import { loadQuickSearch } from "../../data/views/items.ts";
import type { Req } from "../types.ts";
import { itemState } from "./shown.ts";
import { hiddenRepos } from "./visible.ts";
import type { Db } from "../../db/index.ts";

/** Top-bar search: `repo#n`, `#n` and bare numbers jump by number; a word may be an author's login; text goes through the full-text index. */
export async function quickSearch(db: Db, req: Req): Promise<SearchHit[]> {
  const rows = await loadQuickSearch(db, { hidden: await hiddenRepos(db, req) }, req.query.get("q") ?? "", { limit: 20 });
  return rows.map((r) => ({ repo: r.repo, number: r.number, kind: r.kind === "pr" ? "pr" : "issue", title: r.title ?? "", author: r.author ?? "", state: itemState(r.state) }));
}
