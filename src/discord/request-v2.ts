// Discord's side of the core v2 request path (design 7.3): the slash command `/autocraft do` and the @-command send the same
// request() as GitHub and the dashboard, and show the same confirmation and state lines. No logic of its own: this identifies the
// Discord sender's linked login, hands over the text and the context items, and renders the result for a channel that may be public.
// Used only while core_v2 is on; imports nothing from src/workflow.
import { request } from "../commands/request.ts";
import type { ReadDeps } from "../commands/read.ts";
import type { RequestResult } from "../commands/contract.ts";
import { setting, SETTINGS } from "../data/control/index.ts";
import { loadItems } from "../data/mirror/index.ts";
import type { Db } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import type { ItemKey } from "../item/contract.ts";
import { writeAccess, type PermissionFn } from "../remote/permission.ts";
import { discordDetail } from "./visibility.ts";

/** The reply target a request carries: `discord:<guild>/<channel>/<message>` (the message is the interaction id for a slash command). */
export const replyRef = (a: { guildId: string; channelId: string; messageId: string }): string => `discord:${a.guildId}/${a.channelId}/${a.messageId}`;
export function parseReplyRef(ref: string | null): { guildId: string; channelId: string; messageId: string } | null {
  const m = /^discord:(\d*)\/(\d+)\/(\d+)$/.exec(ref ?? "");
  return m ? { guildId: m[1]!, channelId: m[2]!, messageId: m[3]! } : null;
}

/** What a Discord surface posts for one request: the lines, and the items it ran on (`outcome: "run"` when the commands applied). */
export type Shown = {
  v2: true;
  /** Every command read-only (an `ask <question>`): answered by a reply, no thread. */
  readOnly: boolean;
  lines: string[];
  items: { repo: string; number: number; line: string; outcome: "run" | "no" }[];
};

export const coreV2On = async (db: Db): Promise<boolean> => SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name));

const shortKey = (i: { repo: string; number: number }): ItemKey => ({ repo: i.repo.split("/").pop()!, number: i.number });
const refOf = (i: ItemKey): string => `${i.repo}#${i.number}`;

/**
 * The result as lines and per-item outcomes: the confirmation line, then the state's public form (View.public, no runner or
 * infrastructure detail) when it adds to it.
 */
export function shownOf(result: RequestResult): Shown {
  if (result.kind !== "applied") return { v2: true, readOnly: false, lines: [result.line], items: [] };
  const many = result.items.length > 1;
  const items: Shown["items"] = [];
  const lines: string[] = [];
  for (const r of result.items) {
    // A question's line stays whole: the public form cuts it at its first clause.
    const shown = r.ok ? (r.view.question ? r.view.line : r.view.public) : "";
    const text = shown && !r.line.includes(shown) ? `${r.line}\n${shown}` : r.line;
    lines.push(many ? t("{ref}: {line}", { ref: refOf(r.item), line: text }) : text);
    items.push({ ...r.item, line: text, outcome: r.ok ? "run" : "no" });
  }
  const readOnly = result.reading.commands.length > 0 && result.reading.commands.every((c) => c.word === "do" && c.form === "read-only");
  return { v2: true, readOnly, lines, items };
}

/**
 * Sends one Discord command through request(). `items`: the context items (replied-to message, thread) a text naming none acts on.
 * `messageId` (the message, or the interaction of a slash command) keys what the request records, so a replayed gateway event
 * records and applies it once. `replyLater`: text only a model can read is recorded as a message and read by a job, whose answer
 * comes as one late reply to the message (@-commands); without it the request waits for the reading and the outcome stays in the
 * caller's reply (the slash command's private interaction reply). With `replyLater` the reply is public, so a write permission that
 * could not be read is refused with a fixed reason; the raw one (an API path naming the repo's owner, an internal error) goes to `log`.
 * `author`: the sender's keyed hash, which the late reply's thread follow records.
 */
export async function discordRequest(db: Db, o: {
  login: string; text: string; items: readonly { repo: string; number: number }[]; messageId: string;
  /** Where the message or interaction was sent: a reply is posted there. */
  guildId?: string | null; channelId?: string | null;
  replyLater: boolean; author?: string;
  /** The pull request head the person is taken to have seen: the mirror's head when the thread's post about the item was written (context.ts commandHead). */
  head?: string | null;
  read?: ReadDeps; permission?: PermissionFn;
  /** Where the raw reason of an unreadable write permission goes when the reply is public (`replyLater`). */
  log?: (line: string) => void;
}): Promise<Shown> {
  const access = writeAccess(db, o.login, o.permission);
  const logged = new Set<string>();
  const permissionError = !o.replyLater ? access.writeError : async (repo: string): Promise<string | null> => {
    const why = await access.writeError(repo);
    if (why === null) return null;
    if (!logged.has(repo)) {
      logged.add(repo);
      o.log?.(`discord: write access of ${o.login} to ${repo} could not be read: ${why}`);
    }
    return t("the permission could not be checked; send it again shortly");
  };
  const result = await request(db, {
    actor: { login: o.login, githubId: null },
    on: null,
    items: o.items.map(shortKey),
    text: o.text,
    via: "discord",
    replyTo: replyRef({ guildId: o.guildId ?? "", channelId: o.channelId ?? "", messageId: o.messageId }),
    ...(o.author ? { replyAuthor: o.author } : {}),
    ...(o.head ? { head: o.head } : {}),
  // Its sender waits for the outcome.
  }, { canWrite: access.canWrite, permissionError, replyLater: o.replyLater, refuseWithoutRunner: true, ...(o.read ? { readers: o.read } : {}) });
  return shownOf(result);
}

/**
 * The lines as a public channel may show them: an item of a private or quiet repo gets its outcome and link in place of its line,
 * which can carry a recommendation or review text.
 */
export async function publicShown(db: Db, shown: Shown): Promise<string[]> {
  if (!shown.items.length) return shown.lines;
  const detail = await discordDetail(db, shown.items);
  const quiet = (i: Shown["items"][number]): boolean => detail.get(refOf(shortKey(i))) !== "full";
  if (!shown.items.some(quiet)) return shown.lines;
  const many = shown.items.length > 1;
  const lines: string[] = [];
  for (const i of shown.items) {
    const ref = refOf(shortKey(i));
    if (!quiet(i)) { lines.push(many ? t("{ref}: {line}", { ref, line: i.line }) : i.line); continue; }
    const row = (await loadItems(db, [shortKey(i)], "labels")).values().next().value;
    lines.push([`${ref}: ${i.outcome === "run" ? t("ran") : t("did not run")}.`, row?.url].filter(Boolean).join(" "));
  }
  return lines;
}
