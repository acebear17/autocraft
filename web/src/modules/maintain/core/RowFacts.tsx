// The facts of an Items row. Each fact is one element, so the desktop line and the narrow strip place the same pieces.
// Desktop: one wrapping line of markers, state, priority, size, CI, counts, linked item and labels, then the state sentence.
// Narrow (phones, a list pane under 520 px): a strip that never wraps, with each fact in a fixed-width slot so they line up from
// row to row, then the sentence on one line, then the markers (Asks you or No Task Runner, Duplicate), labels up to two
// pieces with "+n", and the author and time.
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  ChatCircleIcon, CircleIcon, DiscordLogoIcon, GitPullRequestIcon, HourglassMediumIcon, PauseCircleIcon,
  PlayIcon, QuestionIcon, RadioButtonIcon, UserIcon, UsersThreeIcon, type Icon as PhosphorIcon,
} from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import type { ItemKey, ItemsRow, TaskKind, ViewLabel } from "../../../api/v2";
import { STATE_TONE } from "../../../lib/status";
import { Badge, type Tone } from "../../../ui/atoms/Badge";
import { CiMark } from "../../../ui/atoms/CiMark";
import { LabelPill } from "../../../ui/atoms/LabelPill";
import { SizeChip } from "../../../ui/atoms/SizeChip";
import { TimeAgo } from "../../../ui/atoms/TimeAgo";
import { cn } from "../../../ui/cn";
import { LineText } from "./LineText";
import { labelText } from "./StateLine";

const ICON: Partial<Record<ViewLabel, PhosphorIcon>> = {
  "Not started": CircleIcon, Working: PlayIcon, Waiting: HourglassMediumIcon, "Waiting for author": UserIcon, "Needs answer": QuestionIcon, "On hold": PauseCircleIcon,
};
/** The narrow strip's word for a label without a step. */
const SHORT: Partial<Record<ViewLabel, string>> = { "Needs answer": "Answer", "Waiting for author": "Author", "Not started": "New" };
const STEP: Record<TaskKind, string> = { review: "Review", fix: "Fix-up", "ci-fix": "CI fix", conflict: "Conflicts", update: "Update", implement: "Implement", plan: "Plan", do: "Task" };
const priorityTone = (p: string): Tone => (p === "P0" ? "bad" : p === "P1" ? "warn" : "neutral");
const PHONE_LABELS = 2;

/** The step a live item is at: its task's kind, or the merge queue. */
const stepOf = (r: ItemsRow): string | null => (r.task ? t(STEP[r.task.kind]) : r.queue ? t("Merge") : null);

/** The state as a badge with its icon. Wide: "Working · Review"; narrow: icon and a short word, the full text for screen readers. */
function StateBadge({ r, short }: { r: ItemsRow; short: boolean }) {
  const Icon = ICON[r.label];
  const step = stepOf(r);
  const full = step ? `${labelText(r.label)} · ${step}` : labelText(r.label);
  const word = short ? (step && r.label === "Working" ? step : t(SHORT[r.label] ?? r.label)) : full;
  return (
    <span title={r.line} className="relative z-10">
      <Badge tone={STATE_TONE[r.label]} icon={Icon ? <Icon weight="fill" aria-hidden /> : undefined} className={short ? "px-1.5" : undefined}>
        <span aria-hidden={short || undefined}>{word}</span>
        {short && <span className="sr-only">{full}</span>}
      </Badge>
    </span>
  );
}

function factsOf(r: ItemsRow, short: boolean, hrefOf: (k: ItemKey) => string) {
  const count = (n: number, Icon: PhosphorIcon, name: string, tip: string) => n > 0 && (
    <span className="relative z-10 inline-flex items-center gap-1" title={tip}>
      <Icon aria-hidden /><span className="num">{n}</span><span className="sr-only">{name}</span>
    </span>
  );
  return {
    asks: r.asksYou ? <Badge tone="accent" className={short ? "px-1.5" : undefined}>{t("Asks you")}</Badge> : r.waitsForRunner && <Badge tone="warn">{t("No Task Runner")}</Badge>,
    state: <StateBadge r={r} short={short} />,
    priority: r.priority && <Badge tone={priorityTone(r.priority)} className={short ? "px-1.5" : undefined}><span className="sr-only">{t("Priority")} </span>{r.priority}</Badge>,
    duplicate: r.duplicate && <Badge tone="warn">{t("Duplicate")}</Badge>,
    size: r.size && <SizeChip size={r.size} />,
    ci: r.ci && <CiMark ci={r.ci} />,
    comments: count(r.comments, ChatCircleIcon, t("comments"), t("{c} comments, {r} reactions", { c: r.comments, r: r.reactions })),
    discord: count(r.discord, DiscordLogoIcon, t("mentions on Discord"), t("{n} mentions on Discord", { n: r.discord })),
    linked: r.linked !== null && (
      <Link to={hrefOf({ repo: r.item.repo, number: r.linked })} aria-label={r.kind === "pr" ? t("Closes #{n}", { n: r.linked }) : t("Pull request #{n}", { n: r.linked })}
        className="relative z-10 inline-flex items-center gap-0.5 hover:underline">
        {r.kind === "pr" ? <RadioButtonIcon aria-hidden /> : <GitPullRequestIcon aria-hidden />}<span className="num">#{r.linked}</span>
      </Link>
    ),
  };
}

/** The author, a team icon for authors on the team, and the time. */
export function Who({ r, className }: { r: ItemsRow; className?: string }) {
  return (
    <span className={cn("flex items-center gap-1 whitespace-nowrap", className)}>
      {r.author && <span className="max-w-[7rem] truncate md:max-w-[10rem]">{r.author}</span>}
      {r.team && <span role="img" aria-label={t("On the team")} title={t("On the team")} className="relative z-10 inline-flex text-accent-ink"><UsersThreeIcon weight="bold" /></span>}
      {r.author && r.updatedAt && <span aria-hidden>·</span>}
      {r.updatedAt && <TimeAgo iso={r.updatedAt} className="relative z-10" />}
    </span>
  );
}

export function RowFacts({ r, narrow, hrefOf }: { r: ItemsRow; narrow: boolean; /** Where the linked item's link goes. */ hrefOf: (k: ItemKey) => string }) {
  const f = factsOf(r, narrow, hrefOf);
  const sentence = (
    <p className={cn("text-sm text-ink/80", narrow && "truncate text-xs")} title={narrow ? r.line : undefined}>
      <LineText line={r.line} queue={r.queue} />
      {r.delayed && <> <Badge tone="warn">{t("Delayed")}</Badge></>}
    </p>
  );
  if (!narrow) {
    return (
      <>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-ink/70">
          {f.asks}{f.state}{f.priority}{f.duplicate}{f.size}{f.ci}{f.comments}{f.discord}{f.linked}
          {r.labels.map((l) => <LabelPill key={l} name={l} />)}
        </div>
        {sentence}
      </>
    );
  }
  const slot = (node: ReactNode, width: string) => node && <span className={cn("flex shrink-0 items-center", width)}>{node}</span>;
  const shown = Math.max(0, PHONE_LABELS - (r.asksYou || r.waitsForRunner ? 1 : 0) - (r.duplicate ? 1 : 0));
  const more = r.labels.length - shown;
  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs text-ink/70">
      {/* Slot widths hold each fact's widest value: a short state word with its icon, P0, XL, two-digit counts, a five-digit #number. */}
      <div className="flex h-5 flex-nowrap items-center gap-1 overflow-hidden">
        {slot(f.state, "w-[5.6rem]")}
        {slot(f.priority, "w-[1.75rem]")}
        {slot(f.size, "w-[1.4rem]")}
        {slot(f.ci, "w-4")}
        {slot(f.comments, "w-[1.9rem]")}
        {slot(f.linked, "w-[4rem]")}
        {slot(f.discord, "w-[1.9rem]")}
      </div>
      {sentence}
      <div className="flex min-h-5 items-center gap-1.5">
        <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          {f.asks}
          {f.duplicate}
          {r.labels.slice(0, shown).map((l) => <LabelPill key={l} name={l} className="min-w-[2.75rem] max-w-[7rem] shrink" />)}
          {more > 0 && <span className="shrink-0">+{more}<span className="sr-only"> {t("labels")}</span></span>}
        </span>
        <Who r={r} className="shrink-0" />
      </div>
    </div>
  );
}
