// The item's chat with AutoCraft, built from the item's log: people's messages with the surface they used and AutoCraft's
// confirmation under each, AutoCraft's own lines and replies, one work row per task (it opens Events on that task), GitHub
// activity folded into one line per stretch (it opens the GitHub tab), and the open question where it was asked, marked Open,
// with the bug's investigation and the current plan above it. Bookkeeping stays in Events.
// The log opens at the bottom and follows new entries while the reader is there; scrolled up, a New messages button shows.
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDownIcon, ArrowUUpLeftIcon, AtIcon, CaretRightIcon, CircleNotchIcon, GearSixIcon, GithubLogoIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import type { ItemEntry, ItemResponse, Part } from "../../../api/v2";
import { clock, span } from "../../../lib/format";
import type { Sent } from "../../../lib/useRequest";
import { Badge } from "../../../ui/atoms/Badge";
import { Button } from "../../../ui/atoms/Button";
import { TextButton } from "../../../ui/atoms/TextButton";
import { Logo } from "../../../ui/atoms/Logo";
import { cn } from "../../../ui/cn";
import { Markdown } from "../../../ui/molecules/Markdown";
import { chatRows, type Row } from "./chatRows";
import { costText, viaWords, withDays } from "./logParts";

/** How long the chat is in view before the notes to the reader count as read, when none of them is on screen. */
const NOTES_READ_AFTER_MS = 2000;

export function ItemChat({ d, entries, sent, me, hasOlder, loadingOlder, onOlder, onShow, onDismiss, onWithdraw, visible, composer, onNotesSeen }: {
  d: ItemResponse;
  entries: ItemEntry[];
  sent: Sent[];
  me: string;
  hasOlder: boolean;
  loadingOlder: boolean;
  onOlder: () => void;
  /** Opens the GitHub tab, or Events at one entry. */
  onShow: (v: "github" | "events", event?: string) => void;
  onDismiss: (id: string) => void;
  /** Withdraws a message whose work waits for a Task Runner; resolves to the refusal's reason, or null once withdrawn. */
  onWithdraw: (key: string) => Promise<string | null>;
  /** False while another tab covers the chat. */
  visible: boolean;
  composer: ReactNode;
  /** The reader has seen the chat: once per item, when a note to them scrolls into view or the chat has been in view a moment. */
  onNotesSeen: () => void;
}) {
  const rows = chatRows(entries, sent, d.question ? { id: d.question.id, askedAt: d.question.askedAt } : null);
  const asked = rows.some((r) => r.k === "question");
  const log = useRef<HTMLOListElement>(null);
  const stuck = useRef(true);
  const olderFrom = useRef<number | null>(null);
  const [fresh, setFresh] = useState(false);
  const lastId = rows.length ? `${rows[rows.length - 1]!.id}:${sent.map((s) => s.state).join()}` : "";
  // The oldest loaded entry, not the first row: an unloaded open question stays the first row while older pages load.
  const firstId = entries[0]?.id ?? "";
  const toBottom = () => { const el = log.current; if (el) el.scrollTop = el.scrollHeight; stuck.current = true; setFresh(false); };

  const mineLast = rows[rows.length - 1]?.k === "sent";
  useLayoutEffect(() => {
    // The reader's own message always brings the log to the bottom.
    if (stuck.current || mineLast) toBottom();
    else if (lastId) setFresh(true);
  }, [lastId]); // eslint-disable-line react-hooks/exhaustive-deps
  // Older entries arrived above: keep what the reader looked at where it was.
  useLayoutEffect(() => {
    const el = log.current;
    if (el && olderFrom.current !== null) el.scrollTop += el.scrollHeight - olderFrom.current;
    olderFrom.current = null;
  }, [firstId]);
  useLayoutEffect(() => { if (visible && stuck.current) toBottom(); }, [visible]); // eslint-disable-line react-hooks/exhaustive-deps

  const itemKey = `${d.item.repo}#${d.item.number}`;
  const seenFor = useRef<string | null>(null);
  const seen = () => { if (seenFor.current !== itemKey) { seenFor.current = itemKey; onNotesSeen(); } };
  useEffect(() => {
    if (!visible || seenFor.current === itemKey) return;
    const timer = setTimeout(seen, NOTES_READ_AFTER_MS);
    return () => clearTimeout(timer);
  }, [visible, itemKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const el = log.current;
    if (!visible || !el || seenFor.current === itemKey || typeof IntersectionObserver === "undefined") return;
    const notes = el.querySelectorAll("[data-note-to-me]");
    if (!notes.length) return;
    const io = new IntersectionObserver((xs) => { if (xs.some((x) => x.isIntersecting)) seen(); }, { root: el });
    notes.forEach((n) => io.observe(n));
    return () => io.disconnect();
  }, [visible, itemKey, rows.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const onScroll = () => {
    const el = log.current;
    if (!el || el.clientHeight === 0) return;
    stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    if (stuck.current) setFresh(false);
  };
  const older = () => { olderFrom.current = log.current?.scrollHeight ?? null; onOlder(); };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="relative min-h-0 flex-1">
      <ol ref={log} role="log" aria-label={t("Chat")} onScroll={onScroll} tabIndex={0} className="relative flex h-full flex-col gap-3 overflow-y-auto px-4 py-3 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60">
        {hasOlder && (
          <li className="flex justify-center"><Button onClick={older} loading={loadingOlder}>{t("Show earlier messages")}</Button></li>
        )}
        {rows.length === 0 && <li className="text-sm text-ink/60">{t("Nothing yet.")}</li>}
        {withDays(rows, (r) => r.k === "question" ? (
          <Fragment key={r.id}>
            {d.investigation && <li><InvestigationCard v={d.investigation} /></li>}
            {d.plan && <li><PlanCard plan={d.plan} /></li>}
            {d.question && (
              <li>
                <section aria-label={t("AutoCraft asks")} className="rounded-xl border border-line-strong bg-raised p-3">
                  <p className="mb-1 flex items-center gap-2 text-xs font-medium text-ink/70"><Logo size={14} />{t("AutoCraft asks")}<Badge>{t("Open")}</Badge></p>
                  <p className="whitespace-pre-wrap break-words text-sm">{d.question.text}</p>
                  {d.parts.length > 0 && <Parts parts={d.parts} />}
                  <p className="mt-2 text-sm text-ink/80"><span className="font-medium">{t("A yes runs")}:</span> {d.question.yesLine}</p>
                  {d.question.options.length > 0 && (
                    <ul className="mt-2 list-disc pl-5 text-sm text-ink/70">{d.question.options.map((o) => <li key={o.label}>{o.label}</li>)}</ul>
                  )}
                </section>
              </li>
            )}
          </Fragment>
        ) : <ChatRow key={r.id} r={r} me={me} onShow={onShow} onDismiss={onDismiss} onWithdraw={onWithdraw} />)}
        {d.investigation && !asked && <li><InvestigationCard v={d.investigation} /></li>}
        {d.plan && !asked && <li><PlanCard plan={d.plan} /></li>}
      </ol>
      {fresh && (
        <button type="button" onClick={toBottom} className="absolute bottom-3 left-1/2 z-10 inline-flex min-h-9 -translate-x-1/2 items-center gap-1.5 rounded-full border border-line-strong bg-raised px-3 text-sm shadow-md hover:bg-ink/[0.06] max-md:min-h-11"
>
          <ArrowDownIcon aria-hidden />{t("New messages")}
        </button>
      )}
      </div>
      {composer}
    </div>
  );
}

/** An issue's newest plan: what the implementation follows, or what a maintainer answers with implement or changes. */
function PlanCard({ plan: p }: { plan: NonNullable<ItemResponse["plan"]> }) {
  const head = t("Plan, revision {rev}", { rev: p.rev });
  const list = (title: string, items: { key: string; text: ReactNode }[]) => items.length > 0 && (
    <>
      <h4 className="mt-2 text-xs font-medium text-ink/70">{title}</h4>
      <ul className="mt-0.5 list-disc pl-5 text-sm">{items.map((x) => <li key={x.key} className="break-words">{x.text}</li>)}</ul>
    </>
  );
  return (
    <section aria-label={head} className="rounded-xl border border-line bg-raised p-3">
      <h3 className="mb-1 flex flex-wrap items-center gap-2 text-xs font-medium text-ink/70">
        <Logo size={14} />{head}
        <Badge>{t("size {size}", { size: p.plan.size })}</Badge>
        {!p.current && <Badge tone="warn">{t("not current: the issue was reviewed after it")}</Badge>}
      </h3>
      <p className="whitespace-pre-wrap break-words text-sm">{p.plan.approach}</p>
      {list(t("Files to change"), p.plan.files.map((f) => ({ key: f.path, text: <><code className="text-xs">{f.path}</code>: {f.change}</> })))}
      {list(t("Tests"), p.plan.tests.map((x, i) => ({ key: `${i}`, text: <>{x.path && <><code className="text-xs">{x.path}</code>: </>}{x.change}</> })))}
      {list(t("Risks and open choices"), p.plan.risks.map((r, i) => ({ key: `${i}`, text: r })))}
    </section>
  );
}

/** The verdict of an investigation as its badge shows it: the words, and a tone that is never the only signal. */
function verdictBadge(v: NonNullable<ItemResponse["investigation"]>["investigation"]["verdict"]): { text: string; tone: "ok" | "warn" | "neutral" } {
  switch (v) {
    case "confirmed": return { text: t("reproduced"), tone: "ok" };
    case "cannot-reproduce": return { text: t("could not reproduce"), tone: "warn" };
    case "already-fixed": return { text: t("already fixed"), tone: "neutral" };
    case "not-a-bug": return { text: t("not a bug"), tone: "neutral" };
  }
}

/**
 * An issue's newest investigation of its bug: the verdict, the root cause with its file and line, the reproduction's commands and
 * output, and the failing test, which the plan, the implementation and the pull request's review start from.
 */
function InvestigationCard({ v }: { v: NonNullable<ItemResponse["investigation"]> }) {
  const inv = v.investigation;
  const head = t("Bug investigation");
  const badge = verdictBadge(inv.verdict);
  const pre = (s: string) => <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-ink/[0.03] p-2 font-mono text-xs">{s}</pre>;
  const h4 = (s: string) => <h4 className="mt-2 text-xs font-medium text-ink/70">{s}</h4>;
  return (
    <section aria-label={`${head}: ${badge.text}`} className="rounded-xl border border-line bg-raised p-3">
      <h3 className="mb-1 flex flex-wrap items-center gap-2 text-xs font-medium text-ink/70">
        <Logo size={14} />{head}
        <Badge tone={badge.tone}>{badge.text}</Badge>
      </h3>
      {inv.rootCause && (
        <>
          <p className="whitespace-pre-wrap break-words text-sm"><span className="font-medium">{t("Root cause:")}</span> {inv.rootCause.text}</p>
          <ul className="mt-0.5 list-disc pl-5 text-sm">
            {inv.rootCause.locations.map((l) => <li key={`${l.file}:${l.line}`} className="break-words"><code className="text-xs">{l.file}:{l.line}</code>{l.evidence && <>: {l.evidence}</>}</li>)}
          </ul>
        </>
      )}
      {inv.fix && <p className="mt-2 break-words text-sm"><span className="font-medium">{t("Fix direction:")}</span> {inv.fix}</p>}
      {inv.fixedBy && <p className="mt-2 break-words text-sm"><span className="font-medium">{t("Fixed by:")}</span> {inv.fixedBy}</p>}
      {inv.reason && <p className="mt-2 break-words text-sm"><span className="font-medium">{t("Reason:")}</span> {inv.reason}</p>}
      {inv.tried && inv.tried.length > 0 && (
        <>
          {h4(t("Tried:"))}
          <ol className="mt-0.5 list-decimal pl-5 text-sm">{inv.tried.map((s, i) => <li key={i} className="break-words">{s}</li>)}</ol>
        </>
      )}
      {inv.question && <p className="mt-2 break-words text-sm"><span className="font-medium">{t("Question for the reporter:")}</span> {inv.question}</p>}
      {inv.reproduction.map((r, i) => (
        <Fragment key={i}>
          {h4(t("Reproduction:"))}
          <p className="break-words text-sm"><code className="text-xs">{r.command}</code></p>
          {r.output && pre(r.output)}
        </Fragment>
      ))}
      {inv.test && (
        <>
          {h4(t("Failing test:"))}
          <p className="break-words text-sm"><code className="text-xs">{inv.test.path}</code>, {t("run with")} <code className="text-xs">{inv.test.command}</code></p>
          {pre(inv.test.content)}
          {inv.test.output && pre(inv.test.output)}
        </>
      )}
    </section>
  );
}

function Parts({ parts }: { parts: Part[] }) {
  return (
    <ol className="mt-2 flex flex-col gap-1 text-sm">
      {parts.map((p) => (
        <li key={p.n} className="flex gap-2">
          <span className="num w-4 shrink-0 text-ink/60">{p.n}.</span>
          <span className="min-w-0 break-words">{p.title}{p.blocking && <Badge tone="bad" className="ml-1.5 align-middle">{t("blocks the merge")}</Badge>}</span>
        </li>
      ))}
    </ol>
  );
}

function Meta({ children, end }: { children: ReactNode; end?: boolean }) {
  return <p className={cn("mb-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-ink/65", end && "justify-end")}>{children}</p>;
}

function Bubble({ id, text, dim, failed }: { id?: string; text: string; dim?: boolean; failed?: boolean }) {
  return <p id={id} className={cn("max-w-[85%] whitespace-pre-wrap break-words rounded-bubble bg-bubble px-3.5 py-2 text-sm", dim && "opacity-70", failed && "border border-bad/60")}>{text}</p>;
}

function Confirmation({ text, warn }: { text: string; warn?: boolean }) {
  return (
    <p className={cn("mt-1 flex max-w-[85%] items-start gap-1.5 whitespace-pre-line text-xs", warn ? "text-warn" : "text-ink/75")}>
      <Logo size={12} className="mt-0.5 shrink-0" /><span className="min-w-0 break-words">{text}</span>
    </p>
  );
}

function Aside({ icon, text }: { icon: "at" | "spin" | "withdrawn"; text: string }) {
  return (
    <p className="mt-1 flex max-w-[85%] items-start gap-1.5 text-xs text-ink/70">
      {icon === "spin" ? <CircleNotchIcon aria-hidden className="mt-0.5 shrink-0 animate-spin" /> : icon === "withdrawn" ? <ArrowUUpLeftIcon aria-hidden className="mt-0.5 shrink-0" /> : <AtIcon aria-hidden className="mt-0.5 shrink-0" />}
      <span className="min-w-0 break-words">{text}</span>
    </p>
  );
}

/** Withdraw on a message whose work waits for a Task Runner, and the reason when the server refuses it (a Task Runner took the work first). */
function Withdraw({ id, onWithdraw, end }: { id: string; onWithdraw: () => Promise<string | null>; end: boolean }) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setRefused(await onWithdraw());
    setBusy(false);
  };
  return (
    <div role="status" className={cn("mt-1 flex max-w-[85%] flex-wrap items-center gap-x-2 text-xs", end && "justify-end")}>
      {busy ? <span className="flex items-center gap-1.5 text-ink/65"><CircleNotchIcon aria-hidden className="animate-spin" />{t("Withdrawing")}</span>
        : <TextButton aria-describedby={id} onClick={() => void run()}>{t("Withdraw")}</TextButton>}
      {refused && <span className="flex items-start gap-1.5 text-warn"><WarningCircleIcon aria-hidden className="mt-0.5 shrink-0" /><span className="min-w-0 break-words">{refused}</span></span>}
    </div>
  );
}

function ChatRow({ r, me, onShow, onDismiss, onWithdraw }: { r: Exclude<Row<Sent>, { k: "question" }>; me: string; onShow: (v: "github" | "events", event?: string) => void; onDismiss: (id: string) => void; onWithdraw: (key: string) => Promise<string | null> }) {
  switch (r.k) {
    case "said": {
      const mine = r.e.actor === me;
      const toMe = r.e.to?.some((x) => x.toLowerCase() === me.toLowerCase());
      return (
        <li className={cn("flex flex-col", mine ? "items-end" : "items-start")} data-note-to-me={toMe || undefined}>
          <Meta end={mine}><span className="font-medium text-ink/85">{r.e.actor ?? t("Someone")}</span>{viaWords(r.e.via) && <span>{viaWords(r.e.via)}</span>}<span>{clock(r.at)}</span></Meta>
          <Bubble id={`said-${r.id}`} text={r.e.text} dim={!!r.e.withdrawnBy} />
          {r.e.to ? <Aside icon="at" text={t("A note to {people}. It runs nothing.", { people: r.e.to.map((x) => `@${x}`).join(", ") })} />
            : r.e.waiting ? <Aside icon="spin" text={t("Waiting for a Task Runner")} />
            : r.e.reply && <Confirmation text={r.e.reply} />}
          {r.e.withdrawnBy && <Aside icon="withdrawn" text={t("Withdrawn by {login}", { login: r.e.withdrawnBy })} />}
          {r.e.withdrawable && r.e.key && <Withdraw id={`said-${r.id}`} end={mine} onWithdraw={() => onWithdraw(r.e.key!)} />}
        </li>
      );
    }
    case "sent": {
      const s = r.s;
      return (
        <li className="flex flex-col items-end">
          <Meta end><span className="font-medium text-ink/85">{me}</span><span>{viaWords("dashboard")}</span><span>{clock(s.at)}</span></Meta>
          <Bubble text={s.text} dim={s.state === "sending"} failed={s.state === "failed"} />
          {s.state === "sending" && <p className="mt-1 flex items-center gap-1.5 text-xs text-ink/65"><CircleNotchIcon aria-hidden className="animate-spin" />{t("Sending")}</p>}
          {s.state === "sent" && s.waiting && <Aside icon="spin" text={s.reply || t("Waiting for a Task Runner")} />}
          {s.state === "sent" && !s.waiting && s.reply && <Confirmation text={s.reply} warn={!s.ok} />}
          {s.state === "failed" && (
            <p className="mt-1 flex flex-wrap items-center justify-end gap-x-2 text-xs text-bad">
              <WarningCircleIcon aria-hidden />{t("Not sent: {reason}", { reason: s.reply ?? "" })}
              <TextButton onClick={() => onDismiss(s.id)}>{t("Dismiss")}</TextButton>
            </p>
          )}
        </li>
      );
    }
    case "work": {
      const { e } = r;
      const run = e.runs[e.runs.length - 1];
      const running = e.task.state === "running" || e.task.state === "queued";
      const facts = [
        run?.model,
        run?.runner ? t("{who}'s Task Runner", { who: run.runner }) : null,
        run?.durationMs ? span(run.durationMs) : null,
      ].filter(Boolean).join(" · ");
      return (
        <li>
          <button type="button" onClick={() => onShow("events", e.id)}
            className="relative flex w-full items-center gap-2.5 rounded-lg border border-line px-3 py-2 text-left text-sm hover:bg-ink/[0.04] max-md:min-h-11">
            {running ? <CircleNotchIcon aria-hidden className="shrink-0 animate-spin text-accent-ink" /> : <GearSixIcon aria-hidden className="shrink-0 text-accent-ink" />}
            <span className="min-w-0 flex-1 break-words"><span className="font-medium">{e.line}</span>{facts && <span className="text-ink/65"> · {facts}</span>}</span>
            {((e.cost ?? 0) > 0 || !!e.costUnreported) && <span className="num shrink-0 text-xs text-ink/65">{costText(e.cost ?? 0, e.costUnreported)}</span>}
            <span className="shrink-0 text-xs text-ink/55">{clock(r.at)}</span>
            <CaretRightIcon aria-hidden className="shrink-0 text-ink/55" />
            <span className="sr-only">{t("Open in Events")}</span>
          </button>
        </li>
      );
    }
    case "reply":
      return (
        <li className="flex flex-col items-start">
          <Meta><Logo size={13} /><span className="font-medium text-accent-ink">AutoCraft</span><span>{clock(r.at)}</span></Meta>
          <div className="max-w-[92%] rounded-xl border border-line bg-raised px-3.5 py-2.5 text-sm"><Markdown source={r.text} /></div>
        </li>
      );
    case "line":
      return (
        <li className="flex items-start gap-2 text-sm">
          {r.e.group === "people" ? <span className="mt-0.5 w-3.5 shrink-0" /> : <Logo size={13} className="mt-1 shrink-0" />}
          <span className="min-w-0 flex-1 break-words text-ink/80">{r.e.actor && r.e.group === "people" && <span className="font-medium">{r.e.actor} </span>}{r.e.line}</span>
          <span className="shrink-0 text-xs text-ink/55">{clock(r.at)}</span>
        </li>
      );
    case "github": {
      const n = r.list.length;
      const words = r.list.slice(0, 3).map((e) => e.line).join(", ") + (n > 3 ? ", …" : "");
      return (
        <li>
          <button type="button" onClick={() => onShow("github")} className="flex w-full items-center gap-2 rounded px-1 py-1 text-left text-xs text-ink/70 hover:text-ink max-md:min-h-11">
            <GithubLogoIcon aria-hidden className="shrink-0" />
            <span className="min-w-0 flex-1 break-words">{n === 1 ? words : `${t("{n} updates on GitHub", { n })}: ${words}`}</span>
            <span className="shrink-0">{clock(r.list[n - 1]!.at)}</span>
          </button>
        </li>
      );
    }
  }
}
