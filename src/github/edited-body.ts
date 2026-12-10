// A PR description's text after a fix's edits. Pure: the GitHub writer (ghEditOwnPr) makes the edits with it, and the item view
// reads with it whether a suggested change is already in a PR's body.

/** A PR description's text as compared: line ends as `\n`. */
const lf = (s: string): string => s.replace(/\r\n?/g, "\n");

/** Where `text` (whatever line ends it has) is in `body`, as far as the second place: none, one, or more than one. */
function placesOf(body: string, text: string): { at: number; len: number }[] {
  const re = new RegExp(lf(text).split("\n").map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("(?:\\r\\n|\\r|\\n)"), "g");
  const first = re.exec(body);
  if (!first) return [];
  const at = { at: first.index, len: first[0].length };
  re.lastIndex = first.index + 1;
  const second = re.exec(body);
  return second ? [at, { at: second.index, len: second[0].length }] : [at];
}

/**
 * The body after `edits`, spliced into the body as it is (its line ends and every text no edit touches stay): each edit's `old`
 * found exactly once is replaced, its new text written with the body's line ends. An edit already made counts as made: its new
 * text is there and its `old` is gone or inside it (a resend after the edit), or it deletes text that is no longer there. An
 * edit that cannot be placed is left out and named in `skipped` (its number and why); the others are made.
 */
export function editedBody(body: string, edits: readonly { old: string; new: string }[]): { body: string; skipped: string[] } {
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const skipped: string[] = [];
  let out = body;
  for (const [i, e] of edits.entries()) {
    const now = lf(e.new);
    if (!e.old) { skipped.push(`edit ${i + 1}: it has no text to replace`); continue; }
    const olds = placesOf(out, e.old);
    if (now && placesOf(out, now).length && (!olds.length || now.includes(lf(e.old)))) continue;
    if (olds.length === 1) { out = `${out.slice(0, olds[0]!.at)}${now.replace(/\n/g, eol)}${out.slice(olds[0]!.at + olds[0]!.len)}`; continue; }
    if (!olds.length && !now) continue;
    skipped.push(`edit ${i + 1}: its text is ${olds.length ? "in the description more than once" : "not in the description"}`);
  }
  return { body: out, skipped };
}
