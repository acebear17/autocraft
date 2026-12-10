// A GitHub comment to the app under the new core (design 7.3): the comment's text goes to request() as it is, and the line it
// returns is the answer posted in the thread. The queue around it (who wrote the comment, that it still says the same, the head
// it was written at, the expiry) is src/github/commands.ts; nothing here reads or writes the item itself.
import type { Db } from "../db/index.ts";
import { request } from "../commands/request.ts";
import { READ_BACKGROUND_WAIT_MS } from "../commands/read.ts";

export type CommentRequest = {
  repo: string;
  number: number;
  login: string;
  githubId: number;
  commentId: number;
  /** The comment from its first line addressed to the app on. */
  text: string;
  /** The names the app is mentioned by; a leading `@<name>` is not part of the command. */
  names: readonly string[];
  /** The commenter's write access to the repo, read from GitHub through the app just now. */
  canWrite: boolean;
  /** The pull request's head the comment was written at. */
  head?: string;
  /** When the comment was written (its created_at): the time the person's command is recorded at. */
  at?: string;
  now?: () => string;
};

/** `ok`: the request ran on the item. `line`: the confirmation, the refusal, or what AutoCraft understood; the same on every surface. */
export async function sendRequest(db: Db, o: CommentRequest): Promise<{ ok: boolean; line: string; coreOff?: true }> {
  const res = await request(db, {
    actor: { login: o.login, githubId: o.githubId },
    on: { repo: o.repo, number: o.number },
    items: [],
    text: o.text,
    via: "github",
    replyTo: `comment:${o.commentId}`,
    ...(o.head ? { head: o.head } : {}),
    ...(o.at ? { at: o.at } : {}),
  // A comment's reading runs while the comment queue waits, with the longer wait nobody is held by; a `do` waits on the item
  // for the sender's runner. It runs in the runner's command loop, which reads the command's own item first when it needs one, so
  // it never waits for a read: the comment queue holds the command until its item is read (src/github/commands.ts drainCommands).
  }, { canWrite: async (repo) => repo === o.repo && o.canWrite, slug: o.names, readWaitMs: READ_BACKGROUND_WAIT_MS, missingReadWaitMs: 0, ...(o.now ? { now: o.now } : {}) });
  switch (res.kind) {
    case "applied": return { ok: res.items.some((i) => i.ok), line: res.items.map((i) => i.line).join(" ") };
    case "ambiguous": return { ok: false, line: res.line };
    case "refused": return { ok: false, line: res.line, ...(res.code === "core-off" ? { coreOff: true as const } : {}) };
    // A comment takes neither late readings nor notes.
    case "waiting": case "noted": return { ok: true, line: res.line };
  }
}
