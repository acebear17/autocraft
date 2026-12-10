// What a change does to tests and lint or test attributes, read deterministically for the gate (src/task/gate.ts): test
// paths, Rust tokens, and the attributes a patch's hunks add, remove or change.
export const TEST_PATH = /(^|\/)(tests?|benches)\/|(^|\/)tests?\.rs$|_tests?\.rs$|(^|\/)test_[^/]*\.rs$/;
type Code = { t: string; line: number }[];
const OPEN = new Set(["p:(", "p:[", "p:{"]), CLOSE = new Set(["p:)", "p:]", "p:}"]);

/** The index of the token that closes the bracket opened at `i`, or -1. */
function closing(code: Code, i: number): number {
  let depth = 0;
  for (let j = i; j < code.length; j++) {
    if (OPEN.has(code[j]!.t)) depth++;
    else if (CLOSE.has(code[j]!.t) && --depth === 0) return j;
  }
  return -1;
}

const ident = (t: string | undefined): string | null => (t?.startsWith("i:") ? t.slice(2).replace(/^r#/, "") : null);

/** Pairs of punctuation characters that form one operator; written apart (`- >`) they are other tokens. Other neighbours (`=&`, `{ }`) may be respaced freely. */
const COMPOUND = new Set(["->", "=>", "==", "!=", "<=", ">=", "&&", "||", "<<", ">>", "+=", "-=", "*=", "/=", "%=", "^=", "&=", "|=", "..", "::", "..=", "...", "<<=", ">>="]);
const RUST_SPACE = /[ \t\n\r\v\f\u0085\u200e\u200f\u2028\u2029]/;
const IDENT = /[\p{L}\p{N}_]/u;
const CHAR_LIT = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|[^\n])|[^\\'\n])'/;
const trimLines = (t: string) => t.split("\n").map((l) => l.trimEnd()).join("\n");

/**
 * Rust tokens of `src`, each with its start offset: identifiers and numbers, string, char and raw-string literals with their
 * exact text, comments as tokens (trailing spaces ignored), lifetimes, and single punctuation characters (marked when glued into
 * a two-character operator: `->` is not `- >`). Whitespace is the only thing not kept. null when a string or comment is not closed.
 */
function rustTokenSpans(src: string): { t: string; at: number }[] | null {
  const spans: { t: string; at: number }[] = [];
  let i = 0;
  // Every push happens at the token's start, before `i` moves past it.
  const out = { push: (t: string) => { spans.push({ t, at: i }); } };
  let lastPunctEnd = -1, run = "";
  const n = src.length;
  // Rust ignores a first-line shebang (`#!` not followed by `[`); it is one comment token here.
  if (src.startsWith("#!") && !/^#!\s*\[/.test(src)) {
    let e = src.indexOf("\n");
    if (e < 0) e = n;
    out.push(`c:${src.slice(0, e).trimEnd()}`);
    i = e;
  }
  while (i < n) {
    const ch = src[i]!;
    // Rust's whitespace is the Pattern_White_Space set; other spaces (NBSP) are not whitespace to rustc and stay as tokens.
    if (RUST_SPACE.test(ch)) { i++; continue; }
    if (src.startsWith("//", i)) {
      let e = src.indexOf("\n", i);
      if (e < 0) e = n;
      out.push(`c:${src.slice(i, e).trimEnd()}`);
      i = e;
      continue;
    }
    if (src.startsWith("/*", i)) {
      let depth = 0, j = i;
      for (; j < n; j++) {
        if (src.startsWith("/*", j)) { depth++; j++; }
        else if (src.startsWith("*/", j)) { depth--; j++; if (depth === 0) break; }
      }
      if (depth !== 0) return null;
      out.push(`C:${trimLines(src.slice(i, j + 1))}`);
      i = j + 1;
      continue;
    }
    const raw = /^(?:br|cr|r)(#*)"/.exec(src.slice(i, i + 260));
    if (raw) {
      const close = `"${raw[1]}`;
      const e = src.indexOf(close, i + raw[0].length);
      if (e < 0) return null;
      out.push(`s:${src.slice(i, e + close.length)}`);
      i = e + close.length;
      continue;
    }
    const pre = /^(?:b|c)?"/.exec(src.slice(i, i + 2));
    if (pre) {
      let j = i + pre[0].length;
      while (j < n && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      if (j >= n) return null;
      out.push(`s:${src.slice(i, j + 1)}`);
      i = j + 1;
      continue;
    }
    if (ch === "'" || (ch === "b" && src[i + 1] === "'")) {
      const at = ch === "b" ? i + 1 : i;
      const m = CHAR_LIT.exec(src.slice(at, at + 14));
      if (m) { out.push(`h:${src.slice(i, at + m[0].length)}`); i = at + m[0].length; continue; }
      if (ch === "'") {
        let j = i + 1;
        while (j < n && IDENT.test(src[j]!)) j++;
        if (j > i + 1) { out.push(`l:${src.slice(i + 1, j)}`); i = j; continue; }
      }
    }
    // A raw identifier is one token; `r #x` is not it. A number with a fraction is one token; `1. 0` is not.
    const rawId = /^r#[\p{L}_][\p{L}\p{N}_]*/u.exec(src.slice(i, i + 80));
    if (rawId && !/[\p{L}\p{N}_]/u.test(src[i - 1] ?? " ")) { out.push(`i:${rawId[0]}`); i += rawId[0].length; continue; }
    const num = /^\d[\d_]*\.\d[\w]*/.exec(src.slice(i, i + 80));
    if (num && !/[\p{L}\p{N}_]/u.test(src[i - 1] ?? " ")) { out.push(`i:${num[0]}`); i += num[0].length; continue; }
    if (IDENT.test(ch)) {
      let j = i;
      while (j < n && IDENT.test(src[j]!)) j++;
      out.push(`i:${src.slice(i, j)}`);
      i = j;
      continue;
    }
    const glued = lastPunctEnd === i && (COMPOUND.has(run.slice(-1) + ch) || COMPOUND.has(run.slice(-2) + ch));
    out.push(`${glued ? "~" : "p:"}${ch}`);
    run = lastPunctEnd === i ? run + ch : ch;
    lastPunctEnd = i + 1;
    i++;
  }
  return spans;
}

/** One line of a hunk side: its text, whether the change made it (added on the new side, removed on the old), its file line. */
type SideLine = { text: string; changed: boolean; line: number };
/**
 * An attribute on one side of a hunk: `line` is the file line of its `#`, `fn` the function and `mod` the module it sits on when
 * the hunk shows it, `body` its tokens, `lints` the lint paths an `allow(...)` or `expect(...)` inside it names.
 */
type HunkAttr = {
  name: string; last: string; idents: Set<string>; inner: boolean; changed: boolean; line: number; text: string; fn: string | null; mod: string | null;
  body: string; lints: string[];
};

/** The two sides of each hunk of one file's patch (hunk bodies only; file headers are skipped). */
function hunkSides(patch: string): { old: SideLine[]; now: SideLine[] }[] {
  const out: { old: SideLine[]; now: SideLine[] }[] = [];
  let cur: { old: SideLine[]; now: SideLine[] } | null = null, old = 0, now = 0;
  for (const l of patch.split("\n")) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { cur = { old: [], now: [] }; out.push(cur); old = Number(h[1]); now = Number(h[2]); continue; }
    if (!cur || l.startsWith("\\")) continue;
    if (l.startsWith("diff --git ")) { cur = null; continue; }
    const text = l.slice(1);
    if (l.startsWith("-")) cur.old.push({ text, changed: true, line: old++ });
    else if (l.startsWith("+")) cur.now.push({ text, changed: true, line: now++ });
    else { cur.old.push({ text, changed: false, line: old++ }); cur.now.push({ text, changed: false, line: now++ }); }
  }
  return out;
}

/**
 * The code tokens of a hunk side, each with the index of its side line. A side is a fragment of the file, so it may start inside a
 * string or comment; then each line is read alone, and an attribute split over lines is not seen there.
 */
function sideTokens(lines: SideLine[]): Code {
  const keep = (t: string) => !t.startsWith("c:") && !t.startsWith("C:");
  const text = lines.map((l) => l.text).join("\n");
  const spans = rustTokenSpans(text);
  if (!spans) return lines.flatMap((l, k) => (rustTokenSpans(l.text) ?? []).filter((x) => keep(x.t)).map((x) => ({ t: x.t, line: k })));
  const starts = [0];
  for (const l of lines) starts.push(starts[starts.length - 1]! + l.text.length + 1);
  let k = 0;
  return spans.filter((x) => keep(x.t)).map((x) => { while (starts[k + 1]! <= x.at) k++; return { t: x.t, line: k }; });
}

/** The attributes of a hunk side, an attribute the side cuts off running to the side's end. */
function sideAttrs(lines: SideLine[]): HunkAttr[] {
  const code = sideTokens(lines);
  const out: HunkAttr[] = [];
  /** The index past the attribute whose `#` is at `i`, or -1 when `i` starts none. */
  const past = (i: number): number => {
    const open = code[i + 1]?.t === "p:!" ? i + 2 : i + 1;
    if (code[i]?.t !== "p:#" || code[open]?.t !== "p:[") return -1;
    const close = closing(code, open);
    return close < 0 ? code.length : close + 1;
  };
  for (let i = 0; i < code.length; i++) {
    const end = past(i);
    if (end < 0) continue;
    const body = code.slice(code[i + 1]!.t === "p:!" ? i + 3 : i + 2, code[end - 1]!.t === "p:]" ? end - 1 : end);
    const name = ident(body[0]?.t) ?? "";
    let last = name;
    for (let k = 1; body[k]?.t === "p::" && body[k + 1]?.t === "~:"; k += 3) last = ident(body[k + 2]?.t) ?? last;
    const inner = code[i + 1]!.t === "p:!";
    let fn: string | null = null, mod: string | null = null;
    for (let j = end; !inner && j < code.length; j++) {
      const t = code[j]!.t;
      const skip = past(j);
      if (skip >= 0) { j = skip - 1; continue; }
      if (ident(t) === "fn") { fn = ident(code[j + 1]?.t); break; }
      if (ident(t) === "mod") { mod = ident(code[j + 1]?.t); break; }
      if (t === "p:;" || t === "p:{" || t === "p:}") break;
    }
    const from = code[i]!.line, to = code[Math.min(end, code.length) - 1]!.line;
    out.push({
      name, last, idents: new Set(body.flatMap((x) => ident(x.t) ?? [])), inner, fn, mod, body: body.map((x) => x.t).join(" "), lints: lintPaths(body),
      changed: lines.slice(from, to + 1).some((l) => l.changed), line: lines[from]!.line, text: lines[from]!.text.trim().slice(0, 160),
    });
  }
  return out;
}

/** The lint paths (`dead_code`, `clippy::too_many_arguments`) inside every `allow(...)` and `expect(...)` of an attribute body; a `reason = "..."` is not one. */
function lintPaths(body: Code): string[] {
  const out: string[] = [];
  for (let i = 0; i < body.length; i++) {
    const w = ident(body[i]!.t);
    if ((w !== "allow" && w !== "expect") || body[i + 1]?.t !== "p:(") continue;
    const close = closing(body, i + 1);
    const inside = body.slice(i + 2, close < 0 ? body.length : close);
    let path: string[] = [];
    const flush = (k: number) => { if (path.length && inside[k]?.t !== "p:=") out.push(path.join("::")); path = []; };
    for (let k = 0; k < inside.length; k++) {
      const t = inside[k]!.t, id = ident(t);
      if (id !== null) path.push(id);
      else if (t === "p::" && inside[k + 1]?.t === "~:") k++;
      else if (t === "p:,") flush(k);
      else if (t === "p:=") { path = []; while (k + 1 < inside.length && inside[k + 1]!.t !== "p:,") k++; }
    }
    flush(inside.length);
    if (close >= 0) i = close;
  }
  return out;
}

/** What a change does to one Rust file's lint and test attributes, read from the patch's own hunks. */
export type RustAttrChange = {
  /** Attributes on changed lines that switch a lint off: `allow`, `expect`, or a `cfg_attr` that holds one; `lints` are the lints it names. */
  silencing: { line: number; text: string; lints: string[] }[];
  /** `ignore` attributes, or `cfg_attr`s that hold one, on changed lines, with the test function they sit on when the hunk shows it. */
  ignored: { line: number; test: string | null }[];
  /** The test functions (under an attribute whose last segment is `test`) the hunks show before and after the change. */
  testsBefore: string[];
  testsAfter: string[];
  /** The test modules (a `mod` under `cfg(test)`, or named like a test module) the hunks show before and after the change. */
  testModsBefore: string[];
  testModsAfter: string[];
  /**
   * Configuration attributes on test code that the change alters: a `cfg` with `test` the change removes or rewrites, and a `cfg`
   * (or a `cfg_attr` holding one) it adds on a test function or test module, or, in a test file, at the file's top. `target` is
   * the test function or `mod <name>` it guards when the hunk shows it.
   */
  testCfg: { line: number; text: string; target: string | null }[];
};

const silences = (a: HunkAttr): boolean => a.name === "allow" || a.name === "expect" || (a.name === "cfg_attr" && (a.idents.has("allow") || a.idents.has("expect")));
const ignores = (a: HunkAttr): boolean => a.name === "ignore" || (a.name === "cfg_attr" && a.idents.has("ignore"));
const gates = (a: HunkAttr): boolean => a.name === "cfg" || (a.name === "cfg_attr" && a.idents.has("cfg"));
const testCfg = (a: HunkAttr): boolean => a.name === "cfg" && a.idents.has("test");
/** Names a module holding tests usually has: `tests`, `test`, `foo_tests`, `test_foo`. */
const TEST_MOD = /^tests?$|_tests?$|^tests?_/;

/** The modules a hunk side declares (`mod x;` or `mod x {`), with whether a `cfg(test)` attribute guards them on that side. */
function sideMods(lines: SideLine[], attrs: HunkAttr[]): { name: string; test: boolean }[] {
  const code = sideTokens(lines);
  const out: { name: string; test: boolean }[] = [];
  for (let i = 0; i + 2 < code.length; i++) {
    if (ident(code[i]!.t) !== "mod") continue;
    const name = ident(code[i + 1]!.t);
    if (name === null || (code[i + 2]!.t !== "p:;" && code[i + 2]!.t !== "p:{")) continue;
    out.push({ name, test: TEST_MOD.test(name) || attrs.some((a) => a.mod === name && testCfg(a) && !a.idents.has("not")) });
  }
  return out;
}

/**
 * The lint and test attributes a change to a Rust file adds, and the tests and test modules its hunks show on each side. Read on
 * tokens, so a split or commented attribute counts as written; a test that loses its attribute, or its function, is in
 * `testsBefore` only. `testFile`: the file is a test file (TEST_PATH), so a configuration attribute added at its top switches its tests off.
 */
export function rustAttrChange(patch: string, o: { testFile?: boolean } = {}): RustAttrChange {
  const out: RustAttrChange = { silencing: [], ignored: [], testsBefore: [], testsAfter: [], testModsBefore: [], testModsAfter: [], testCfg: [] };
  for (const h of hunkSides(patch)) {
    const was = sideAttrs(h.old), is = sideAttrs(h.now);
    const wasMods = sideMods(h.old, was), isMods = sideMods(h.now, is);
    for (const a of was) if (a.last === "test" && a.fn) out.testsBefore.push(a.fn);
    for (const m of wasMods) if (m.test) out.testModsBefore.push(m.name);
    for (const m of isMods) if (m.test) out.testModsAfter.push(m.name);
    const tests = new Set(is.filter((a) => a.last === "test" && a.fn).map((a) => a.fn!));
    const mods = new Set(isMods.filter((m) => m.test).map((m) => m.name));
    const target = (a: HunkAttr): string | null => (a.fn ? a.fn : a.mod ? `mod ${a.mod}` : null);
    // A configuration attribute rewritten in place, or only moved, keeps its body: only bodies the other side lacks count.
    const left = new Map<string, number>();
    for (const a of is) if (a.changed && gates(a)) left.set(a.body, (left.get(a.body) ?? 0) + 1);
    const gone = new Map<string, number>();
    for (const a of was) if (a.changed && gates(a)) gone.set(a.body, (gone.get(a.body) ?? 0) + 1);
    for (const a of was) {
      if (!a.changed || !testCfg(a)) continue;
      const n = left.get(a.body) ?? 0;
      if (n > 0) { left.set(a.body, n - 1); continue; }
      out.testCfg.push({ line: a.line, text: a.text, target: target(a) });
    }
    for (const a of is) {
      if (a.last === "test" && a.fn) out.testsAfter.push(a.fn);
      if (!a.changed) continue;
      if (silences(a)) out.silencing.push({ line: a.line, text: a.text, lints: a.lints });
      if (ignores(a)) out.ignored.push({ line: a.line, test: a.fn });
      if (!gates(a)) continue;
      const n = gone.get(a.body) ?? 0;
      if (n > 0) { gone.set(a.body, n - 1); continue; }
      const onTest = (a.fn !== null && tests.has(a.fn)) || (a.mod !== null && mods.has(a.mod)) || (a.inner && !!o.testFile);
      // A test cfg rewritten in place is one change, named once by its old side.
      if (onTest && !out.testCfg.some((c) => c.target !== null && c.target === target(a))) out.testCfg.push({ line: a.line, text: a.text, target: target(a) });
    }
  }
  return out;
}

/** JavaScript and TypeScript sources, whose added lines the gate reads for silenced type checks and lints (nodeSilencing). */
export const NODE_SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/** A comment's start, then a TypeScript directive that switches type checking off for a line or the file. */
const TS_DIRECTIVE = /\/[/*][/*!\s]*@ts-(ignore|expect-error|nocheck)(?![\w-])/g;
/** A comment's start, then an ESLint directive that switches rules off; group 1 the rest of the line (its rule list). */
const ESLINT_DISABLE = /\/[/*][*\s]*(eslint-disable(?:-next-line|-line)?)(?![\w-])([^\n]*)/g;
/** An inline ESLint configuration comment (`/* eslint rule: "off" *\/`); group 1 its body. */
const ESLINT_INLINE = /\/\*\s*eslint\s+([^*]*?)\*\//g;
/** A rule an inline configuration sets to off or to a warning, which no longer fails the lint. */
const RULE_WEAKENED = /([@\w/-]+)\s*:\s*\[?\s*["']?(?:off|warn|0|1)\b/g;
const AS_ANY = /\bas\s+any(?![\w$])/g;

/** What one line silences: `text` as it reads, `lints` the names an instruction uses to ask for it, `what` it switches off. */
type Silence = { text: string; lints: string[]; what: "a lint" | "type checking" };

/** `code`: the line with its comments and string and template text blanked (codeLines), where an `as any` cast counts. */
function lineSilences(line: string, code: string): Silence[] {
  const out: Silence[] = [];
  for (const m of line.matchAll(TS_DIRECTIVE)) out.push({ text: `@ts-${m[1]}`, lints: [`ts-${m[1]}`], what: "type checking" });
  for (const m of line.matchAll(ESLINT_DISABLE)) {
    const rules = m[2]!.split("*/")[0]!.split(/\s--\s/)[0]!.split(",").map((r) => r.trim()).filter(Boolean);
    out.push({ text: `${m[1]}${rules.length ? ` ${rules.join(", ")}` : ""}`, lints: rules.length ? rules : ["eslint-disable"], what: "a lint" });
  }
  for (const m of line.matchAll(ESLINT_INLINE)) {
    const rules = [...m[1]!.matchAll(RULE_WEAKENED)].map((r) => r[1]!);
    if (rules.length) out.push({ text: `eslint ${rules.join(", ")} off`, lints: rules, what: "a lint" });
  }
  const casts = code.match(AS_ANY)?.length ?? 0;
  for (let i = 0; i < casts; i++) out.push({ text: "as any", lints: ["as any"], what: "type checking" });
  return out;
}

/**
 * The type-check and lint silencing a change to a JavaScript or TypeScript file adds: `@ts-ignore`, `@ts-expect-error` and
 * `@ts-nocheck` comments, `eslint-disable` comments in every form, inline ESLint configuration that turns a rule off, and
 * `as any` casts. Only silencing the patch's removed lines do not already have counts: a moved or reindented line is not new.
 */
/**
 * Each line of a JavaScript or TypeScript fragment (a hunk side) with only its code kept: line and block comments, quoted
 * strings and template text are blanked, a template's `${...}` stays code. A fragment whose first line continues a block
 * comment (` * ...`) starts inside it.
 */
export function codeLines(lines: string[]): string[] {
  const first = lines.find((l) => l.trim());
  let mode: "code" | "block" | "tpl" = first !== undefined && /^\s*\*(?!\/)/.test(first) && !first.includes("/*") ? "block" : "code";
  const outer: number[] = [];
  let depth = 0;
  return lines.map((line) => {
    let out = "";
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!, n = line[i + 1];
      if (mode === "block") {
        if (c === "*" && n === "/") { mode = "code"; i++; out += " "; }
        out += " ";
        continue;
      }
      if (mode === "tpl") {
        if (c === "\\") { i++; out += "  "; continue; }
        if (c === "`") mode = "code";
        else if (c === "$" && n === "{") { outer.push(depth); depth = 0; mode = "code"; i++; out += " "; }
        out += " ";
        continue;
      }
      if (c === "/" && n === "/") break;
      if (c === "/" && n === "*") { mode = "block"; i++; out += "  "; continue; }
      if (c === "'" || c === '"') {
        let j = i + 1;
        while (j < line.length && line[j] !== c) j += line[j] === "\\" ? 2 : 1;
        out += " ".repeat(Math.min(j, line.length - 1) - i + 1);
        i = j;
        continue;
      }
      if (c === "`") { mode = "tpl"; out += " "; continue; }
      if (c === "{") depth++;
      else if (c === "}") {
        if (depth === 0 && outer.length) { depth = outer.pop()!; mode = "tpl"; out += " "; continue; }
        depth--;
      }
      out += c;
    }
    return out;
  });
}

export function nodeSilencing(patch: string): { line: number; text: string; lints: string[]; what: string }[] {
  const out: { line: number; text: string; lints: string[]; what: string }[] = [];
  const removed = new Map<string, number>();
  const key = (s: Silence) => `${s.text}\0${s.lints.join(",")}`;
  const sides = hunkSides(patch);
  for (const h of sides) {
    const code = codeLines(h.old.map((l) => l.text));
    h.old.forEach((l, k) => { if (l.changed) for (const s of lineSilences(l.text, code[k]!)) removed.set(key(s), (removed.get(key(s)) ?? 0) + 1); });
  }
  for (const h of sides) {
    const code = codeLines(h.now.map((l) => l.text));
    for (const [k, l] of h.now.entries()) {
      if (!l.changed) continue;
      for (const s of lineSilences(l.text, code[k]!)) {
        const n = removed.get(key(s)) ?? 0;
        if (n > 0) { removed.set(key(s), n - 1); continue; }
        out.push({ line: l.line, text: s.text, lints: s.lints, what: s.what });
      }
    }
  }
  return out;
}
