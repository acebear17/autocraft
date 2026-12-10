// Who a dashboard message that starts with @logins is a note to. No imports: the web composer reads it too, to say a note runs nothing.
/**
 * The people a note names: the @logins it starts with, when the first is not the app's (`slug`); empty for any other text. A
 * GitHub login is letters, digits and single hyphens, at most 39 characters.
 */
export function noteRecipients(text: string, slug?: string | readonly string[]): string[] {
  const apps = new Set([slug ?? []].flat().map((n) => n.replace(/\[bot\]$/i, "").toLowerCase()));
  const out: string[] = [];
  let rest = text.trimStart();
  for (let m = NOTE_RE.exec(rest); m; m = NOTE_RE.exec(rest)) {
    const login = m[1]!;
    if (apps.has(login.toLowerCase())) break;
    if (!out.some((x) => x.toLowerCase() === login.toLowerCase())) out.push(login);
    rest = rest.slice(m[0].length);
  }
  return out.length && !apps.has(out[0]!.toLowerCase()) ? out.slice(0, NOTE_TO_MAX) : [];
}
const NOTE_RE = /^@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))(?![\w-])[\s,:]*/;
/** The most people one note names. */
const NOTE_TO_MAX = 10;
