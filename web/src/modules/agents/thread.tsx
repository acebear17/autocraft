// A transcript as a thread: the model's own text turns in full, everything else folded to one line each. A tool call and its
// result are one row; a subagent's run is one row holding its own thread; thinking, session and other events are a row each.
// Rows start folded and keep their state while new entries arrive, so a live transcript grows below without moving what is read.
import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { BrainIcon, ChatTextIcon, FlagCheckeredIcon, GearSixIcon, RobotIcon, TerminalWindowIcon, UserIcon, WrenchIcon } from "@phosphor-icons/react";
import { t } from "../../../../src/i18n/index.ts";
import type { TranscriptEntry } from "../../api/types";
import { num } from "../../lib/format";
import { Button } from "../../ui/atoms/Button";
import { DisclosureButton } from "../../ui/molecules/DisclosureButton";
import { cn } from "../../ui/cn";

const KIND: Record<TranscriptEntry["kind"], { label: string; Icon: typeof ChatTextIcon }> = {
  system: { label: "Session", Icon: GearSixIcon },
  user: { label: "Prompt", Icon: UserIcon },
  text: { label: "Model", Icon: ChatTextIcon },
  thinking: { label: "Thinking", Icon: BrainIcon },
  tool: { label: "Tool call", Icon: WrenchIcon },
  result: { label: "Tool result", Icon: TerminalWindowIcon },
  final: { label: "Result", Icon: FlagCheckeredIcon },
  event: { label: "Event", Icon: GearSixIcon },
};
/** Lines of a long tool call or result shown before "Show all". */
const FOLD_LINES = 14;
/** Tools that start a subagent: their row holds the subagent's thread. */
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);

const clock = (iso: string | null) => (iso ? new Date(iso).toISOString().slice(11, 19) : "");

function EntryText({ e }: { e: TranscriptEntry }) {
  const lines = e.text.split("\n");
  const foldable = (e.kind === "tool" || e.kind === "result" || e.kind === "event") && lines.length > FOLD_LINES;
  const [open, setOpen] = useState(false);
  const shown = foldable && !open ? lines.slice(0, FOLD_LINES).join("\n") : e.text;
  const mono = e.kind !== "text" && e.kind !== "thinking" && e.kind !== "user";
  return (
    <>
      {e.text && (
        <pre className={cn("whitespace-pre-wrap break-words text-sm leading-relaxed", mono ? "code rounded border border-line bg-sunken p-2 text-xs" : "font-sans", e.kind === "thinking" && "text-ink/70", e.isError && "border-bad/40")}>
          {shown}
        </pre>
      )}
      {(foldable || (e.truncated ?? 0) > 0) && (
        <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-ink/60">
          {foldable && (
            <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="min-h-7 font-medium text-accent-ink hover:underline max-md:min-h-11">
              {open ? t("Show less") : `${t("Show all")} (${num(lines.length)} ${t("lines")})`}
            </button>
          )}
          {(e.truncated ?? 0) > 0 && (
            <span>
              {num(e.truncated!)} {t("more characters in the download")}
            </span>
          )}
        </div>
      )}
    </>
  );
}

// ---- rows -------------------------------------------------------------------------------------------------------------

type ToolRow = { kind: "tool"; key: string; call: TranscriptEntry | null; result: TranscriptEntry | null; sub: Rows | null };
type Row = { kind: "text"; key: string; e: TranscriptEntry } | { kind: "line"; key: string; e: TranscriptEntry } | ToolRow | { kind: "group"; key: string; sub: Rows };
type Rows = { rows: Row[]; tools: Map<string, ToolRow> };

const rowsOf = (): Rows => ({ rows: [], tools: new Map() });

/**
 * The rows of a list of entries: a result joins its call by id (or the last call still without one), a subagent's entries go
 * into the row of the call that started it (or a group of their own when that call is not in the list). Keys are entry
 * positions, so the rows already shown keep theirs as entries are added.
 */
export function threadOf(entries: TranscriptEntry[], base = 0): Row[] {
  const top = rowsOf();
  const subs = new Map<string, Rows>();
  let loose: Rows | null = null;
  entries.forEach((e, i) => {
    const key = String(base + i);
    let into = top;
    if (e.parent) {
      let r = subs.get(e.parent);
      if (!r) {
        r = rowsOf();
        subs.set(e.parent, r);
        const owner = top.tools.get(e.parent);
        if (owner) owner.sub = r;
        else top.rows.push({ kind: "group", key: `g${key}`, sub: r });
      }
      into = r;
    } else if (e.sub) {
      if (!loose) top.rows.push({ kind: "group", key: `g${key}`, sub: (loose = rowsOf()) });
      into = loose;
    }
    if (!e.sub) loose = null;
    if (e.kind === "text") into.rows.push({ kind: "text", key, e });
    else if (e.kind === "tool") {
      const row: ToolRow = { kind: "tool", key, call: e, result: null, sub: (e.id && subs.get(e.id)) || null };
      if (e.id) into.tools.set(e.id, row);
      into.rows.push(row);
    } else if (e.kind === "result") {
      const call = (e.id && into.tools.get(e.id)) || [...into.rows].reverse().find((r): r is ToolRow => r.kind === "tool" && r.result === null && r.call !== null && !r.call.id);
      if (call && call.result === null) call.result = e;
      else into.rows.push({ kind: "tool", key, call: null, result: e, sub: null });
    } else into.rows.push({ kind: "line", key, e });
  });
  return top.rows;
}

const firstLine = (s: string) => s.split("\n").find((l) => l.trim())?.trim() ?? "";

/** The argument a tool call is about: its file, command, pattern or description; else its first text value. */
export function toolArg(name: string, text: string): string {
  let input: Record<string, unknown> | null = null;
  try {
    const v = JSON.parse(text) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) input = v as Record<string, unknown>;
  } catch {
    // A cut input: its first text value.
    const m = /"[^"]+":\s*"((?:[^"\\]|\\.)*)"/.exec(text);
    return m ? firstLine(m[1]!.replace(/\\n/g, "\n").replace(/\\"/g, '"')) : "";
  }
  if (!input) return "";
  const str = (k: string) => (typeof input![k] === "string" ? (input![k] as string) : null);
  const where = (k: string) => (str(k) ? ` ${t("in")} ${str(k)}` : "");
  const short = name.replace(/^mcp__.+__/, "");
  if (["Read", "Write", "Edit", "MultiEdit"].includes(short)) return str("file_path") ?? "";
  if (short === "NotebookEdit") return str("notebook_path") ?? "";
  if (short === "Bash") return firstLine(str("command") ?? "");
  if (short === "Grep" || short === "Glob") return `${str("pattern") ?? ""}${where("path")}`;
  if (short === "WebFetch") return str("url") ?? "";
  if (short === "WebSearch") return str("query") ?? "";
  if (SUBAGENT_TOOLS.has(short)) return str("description") ?? "";
  if (short === "TodoWrite" && Array.isArray(input.todos)) return t("{n} items", { n: input.todos.length });
  const first = Object.values(input).find((v): v is string => typeof v === "string" && v.trim() !== "");
  return first ? firstLine(first) : "";
}

/** What a result came to, in a few words. */
function resultHint(r: TranscriptEntry | null, live: boolean): string {
  if (!r) return live ? t("running") : t("no result");
  if (r.isError) return t("error");
  if (!r.text.trim()) return t("no output");
  const n = r.text.split("\n").length;
  return n === 1 ? t("1 line") : t("{n} lines", { n: num(n) });
}

// ---- rendering --------------------------------------------------------------------------------------------------------

/** Expand all / Collapse all: each press opens or folds every row mounted then; rows mounted later start folded. */
const Fold = createContext<{ gen: number; open: boolean }>({ gen: 0, open: false });

function useFold(): [boolean, (open: boolean) => void] {
  const f = useContext(Fold);
  const [open, setOpen] = useState(false);
  const seen = useRef(f.gen);
  useEffect(() => {
    if (f.gen === seen.current) return;
    seen.current = f.gen;
    setOpen(f.open);
  }, [f.gen, f.open]);
  return [open, setOpen];
}

/** One folded row: a button with the label, the summary and its end (time, hint); the body shows while it is open. */
function FoldRow({ Icon, label, name, summary, hint, at, error, keepMounted, children }: {
  Icon: typeof ChatTextIcon; label: string; name?: string; summary: string; hint?: string; at: string | null; error?: boolean; keepMounted?: boolean; children: ReactNode;
}) {
  const [open, setOpen] = useFold();
  const id = useId();
  return (
    <li className="py-0.5">
      <DisclosureButton open={open} onToggle={setOpen} controls={id} className="min-h-9 gap-2 rounded px-1 py-1 font-normal text-ink/75 max-md:min-h-11">
        <Icon aria-hidden className={cn("shrink-0 text-[15px]", error ? "text-bad" : "text-ink/55")} />
        <span className="shrink-0 text-xs font-semibold text-ink/80">{label}</span>
        {name && <span className="code shrink-0 text-xs text-ink">{name}</span>}
        <span className="min-w-0 flex-1 truncate text-xs text-ink/70">{summary}</span>
        {hint && <span className={cn("shrink-0 text-xs", error ? "font-medium text-bad" : "text-ink/60")}>{hint}</span>}
        <span className="num shrink-0 text-xs text-ink/50 max-sm:hidden">{clock(at)}</span>
      </DisclosureButton>
      {(open || keepMounted) && (
        <div id={id} hidden={!open} className={cn("mb-2 ml-3 mt-1 flex-col gap-2 border-l-2 border-line pl-3", open ? "flex" : "hidden")}>
          {children}
        </div>
      )}
    </li>
  );
}

function RowView({ row, live }: { row: Row; live: boolean }) {
  if (row.kind === "text") {
    return (
      <li className="flex gap-3 py-3">
        <ChatTextIcon aria-hidden className="mt-0.5 shrink-0 text-[16px] text-ink/55" />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2 text-xs">
            <span className="font-semibold text-ink/80">{t("Model")}</span>
            <span className="num ml-auto text-ink/50">{clock(row.e.at)}</span>
          </div>
          <div className="mt-1"><EntryText e={row.e} /></div>
        </div>
      </li>
    );
  }
  if (row.kind === "group") {
    const n = row.sub.rows.filter((r) => r.kind === "tool").length;
    return (
      <FoldRow Icon={RobotIcon} label={t("Subagent")} summary="" hint={t("{n} tool calls", { n: num(n) })} at={null} keepMounted>
        <Thread rows={row.sub.rows} live={live} />
      </FoldRow>
    );
  }
  if (row.kind === "line") {
    const e = row.e, k = KIND[e.kind];
    // A user entry with a sender is a message steered into the running call, not the prompt.
    const label = e.kind === "user" && e.name ? t("Message from {name}", { name: e.name }) : t(k.label);
    return (
      <FoldRow Icon={k.Icon} label={label} summary={firstLine(e.text)} at={e.at} error={e.isError} hint={e.isError ? t("error") : undefined}>
        <EntryText e={e} />
      </FoldRow>
    );
  }
  const name = row.call?.name ?? t("tool");
  const arg = row.call ? toolArg(name, row.call.text) : "";
  if (row.sub && SUBAGENT_TOOLS.has(name.replace(/^mcp__.+__/, ""))) {
    const n = row.sub.rows.filter((r) => r.kind === "tool").length;
    return (
      <FoldRow Icon={RobotIcon} label={t("Subagent")} summary={arg} hint={row.result || !live ? t("{n} tool calls", { n: num(n) }) : t("running")} at={row.call?.at ?? null} error={row.result?.isError} keepMounted>
        {row.call && <EntryText e={row.call} />}
        <Thread rows={row.sub.rows} live={live} />
        {row.result && <EntryText e={row.result} />}
      </FoldRow>
    );
  }
  return (
    <FoldRow Icon={WrenchIcon} label={name} summary={arg} hint={resultHint(row.result, live)} at={row.call?.at ?? row.result?.at ?? null} error={row.result?.isError}>
      {row.call && <EntryText e={row.call} />}
      {row.result && <EntryText e={row.result} />}
      {row.sub && <Thread rows={row.sub.rows} live={live} />}
    </FoldRow>
  );
}

function Thread({ rows, live }: { rows: Row[]; live: boolean }) {
  return (
    <ol className="flex flex-col">
      {rows.map((r) => <RowView key={r.key} row={r} live={live} />)}
    </ol>
  );
}

/** A transcript's entries as a thread, with Expand all / Collapse all over it. `base` is the position of the first entry. */
export function TranscriptThread({ entries, base = 0, live = false }: { entries: TranscriptEntry[]; base?: number; live?: boolean }) {
  const [fold, setFold] = useState({ gen: 0, open: false });
  const rows = threadOf(entries, base);
  return (
    <Fold.Provider value={fold}>
      <div className="mt-3 flex justify-end">
        <Button size="sm" variant="ghost" onClick={() => setFold((f) => ({ gen: f.gen + 1, open: !f.open }))}>
          {fold.open ? t("Collapse all") : t("Expand all")}
        </Button>
      </div>
      <Thread rows={rows} live={live} />
    </Fold.Provider>
  );
}
