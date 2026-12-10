// The text of an answer posted on Discord (reply-v2.ts): one message, cut to fit with a pointer to the item's chat after it, closing
// a code block the cut falls in. Private repos and quiet items get only the pointer (visibility.ts discordDetail).
import { envVar } from "../env.ts";
import { t } from "../i18n/index.ts";
import { itemPath } from "../../web/src/lib/links.ts";

/** The longest answer posted, within Discord's 2000 characters. */
const MESSAGE_MAX = 1990;

/** Where the whole answer is: the item's chat on the dashboard. */
export function chatPointer(repo: string, n: number, base: string | null = envVar("BASE_URL")?.replace(/\/+$/, "") || null): string {
  return base
    ? t("The answer is in the item's chat on AutoCraft: {url}", { url: `${base}${itemPath(repo, n)}` })
    : t("The answer is in the item's chat on AutoCraft.");
}

/** The fence of a code block the text leaves open, or null. */
function openFence(text: string): string | null {
  let open: string | null = null;
  for (const line of text.split("\n")) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (!m) continue;
    if (open === null) open = m[1]!;
    else if (m[1]![0] === open[0] && m[1]!.length >= open.length && /^ {0,3}[`~]+[ \t]*$/.test(line)) open = null;
  }
  return open;
}

/** At most `room` characters of the text; a code block the cut falls in is closed. */
function cutText(text: string, room: number): string {
  const cut = text.slice(0, Math.max(0, room)).trimEnd();
  const fence = openFence(cut);
  if (fence === null) return cut;
  const shorter = text.slice(0, Math.max(0, room - fence.length - 1)).trimEnd();
  const still = openFence(shorter);
  return still === null ? shorter : `${shorter}\n${still}\n`;
}

/** The text as one message, `note` last: cut, with the pointer after it, when it does not fit. */
export function answerText(text: string, pointer: string, note?: string): string {
  const tail = note ? `\n\n${note}` : "";
  if (text.length + tail.length <= MESSAGE_MAX) return text + tail;
  const end = `…\n\n${pointer}${tail}`;
  return `${cutText(text, MESSAGE_MAX - end.length)}${end}`;
}
