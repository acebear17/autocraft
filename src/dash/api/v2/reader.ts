// What one v2 dashboard reader may see of stored text: staff (operators and maintainers) read it unless it names a repo hidden from
// them; viewers read plain words; a quiet pull request shows viewers none of it.
import { listQuietPrs } from "../../../data/security/index.ts";
import type { HiddenRepos } from "../../../hidden-sql.ts";
import type { Db } from "../../../db/index.ts";
import type { Req } from "../../types.ts";
import { canSeeInternals } from "../staff.ts";
import { blankIfHidden, hiddenRepos } from "../visible.ts";

export type Reader = {
  staff: boolean; hidden: HiddenRepos; /** Quiet pull requests as `repo#number`; empty for staff, who see them. */ quiet: Set<string>;
  /** Whether the reader may read the text: an operator reads all of it, anyone else none that names a repo hidden from them. */
  sees(text: string | null | undefined): boolean;
};

export async function readerOf(db: Db, req: Req): Promise<Reader> {
  const staff = canSeeInternals(req);
  const operator = req.user.role === "operator";
  const hidden = await hiddenRepos(db, req);
  return { staff, hidden, quiet: staff ? new Set() : await listQuietPrs(db), sees: (text) => operator || !text || blankIfHidden(text, hidden) !== "" };
}
