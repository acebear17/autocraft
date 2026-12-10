// The landing queues on the Landing queue page as one list per repo, grouped by car: the car that lands next first, then the PRs waiting for the
// next car. A group's head says when its car lands; each PR row says who queued it. Filters narrow it to the viewer's own PRs, one repo
// or words in the title; "Add" beside them approves PRs' merges and queues them. A car's head opens its checks and timeline. The last landed cars and the PRs ejected in the last day fold away.
import { useId, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CaretRightIcon, CheckCircleIcon, CircleDashedIcon, CircleNotchIcon, XCircleIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import type { CarLanding, QueueCarShape, QueueEntryShape, QueueResponse, QueueWaitShape } from "../../../api/v2";
import type { ItemState } from "../../../api/types";
import { clock, day } from "../../../lib/format";
import { itemPath } from "../../../lib/links";
import { useNow } from "../../../lib/useNow";
import { useUser } from "../../../shell/UserContext";
import { useScope } from "../../../api/scope";
import { EmptyState } from "../../../ui/atoms/EmptyState";
import { ItemIcon } from "../../../ui/atoms/ItemIcon";
import { Select } from "../../../ui/atoms/Select";
import { TextLink } from "../../../ui/atoms/TextLink";
import { cn } from "../../../ui/cn";
import { DisclosurePanel } from "../../../ui/molecules/DisclosurePanel";
import { SearchField } from "../../../ui/molecules/SearchField";
import { Segmented } from "../../../ui/molecules/Segmented";
import { AddPr } from "./AddPr";
import { CarDetail, Feed, waitLine } from "./CarDetail";

type Repo = QueueResponse["repos"][number];
type Show = "all" | "mine";

const stateOf = (s: string): ItemState => (s === "merged" || s === "closed" ? s : "open");
/** hh:mm today, the date before it on other days. */
const at = (iso: string, now: number) => (day(iso) === day(new Date(now).toISOString()) ? clock(iso) : `${day(iso)} ${clock(iso)}`);
const RED: ReadonlySet<QueueCarShape["phase"]> = new Set(["failed", "culprit", "fixing"]);
const share = (x: number) => Math.min(1, Math.max(0, x));

/** The viewer's own PR: they queued it or wrote it. */
const mine = (e: QueueEntryShape, login: string) => e.approver === login || e.author === login;
/** Words in the title, the number, the author or who queued it. */
function matches(e: QueueEntryShape, q: string): boolean {
  if (!q) return true;
  const s = q.toLowerCase().replace(/^#/, "");
  return [e.title, String(e.item.number), e.author ?? "", e.approver ?? ""].some((x) => x.toLowerCase().includes(s));
}

/** The car's state as a small icon; its words are in the group head. */
function PhaseIcon({ phase }: { phase: QueueCarShape["phase"] | "waiting" }) {
  const [Icon, cls] = phase === "green" ? [CheckCircleIcon, "text-ok"]
    : phase === "running" ? [CircleNotchIcon, "text-accent-ink"]
    : RED.has(phase as QueueCarShape["phase"]) ? [XCircleIcon, "text-bad"]
    : [CircleDashedIcon, "text-ink/50"];
  return <Icon aria-hidden weight="bold" className={cn("size-4 shrink-0", cls)} />;
}

/** "in 3 min" until the estimate, "now" once it is due. */
function inText(iso: string, now: number): string {
  const min = Math.ceil((Date.parse(iso) - now) / 60_000);
  return min > 0 ? t("in {n} min", { n: min }) : t("now");
}

/** A short bar from the car's CI start to its late estimate: the time gone filled, the stretch past the estimate a shade darker. */
function Bar({ name, l, now }: { name: string; l: CarLanding; now: number }) {
  const from = Date.parse(l.from), est = Date.parse(l.at), late = Math.max(Date.parse(l.late), est);
  const total = Math.max(1, late - from);
  const gone = share((now - from) / total), due = share((est - from) / total);
  const pct = Math.round(share((now - from) / Math.max(1, est - from)) * 100);
  return (
    <span
      role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
      aria-label={t("{name} on its way to landing", { name })} aria-valuetext={t("{p}% of the time to its landing estimate", { p: pct })}
      className="relative hidden h-1 w-14 shrink-0 overflow-hidden rounded-full bg-ink/[0.1] sm:block"
    >
      <span aria-hidden className="absolute inset-y-0 right-0 bg-ink/[0.15]" style={{ left: `${due * 100}%` }} />
      <span aria-hidden className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: `${gone * 100}%` }} />
    </span>
  );
}

/** "~11:41 · in 3 min", the late estimate in its tip; or why there is no time. */
function When({ l, now, none }: { l: CarLanding | null; now: number; none: string }) {
  if (!l) return <span className="shrink-0 text-xs text-ink/60">{none}</span>;
  const late = clock(l.late) !== clock(l.at) ? t("late estimate {time}", { time: clock(l.late) }) : undefined;
  return (
    <span className="num shrink-0 text-xs" title={late}>
      <span className="font-medium text-ink">~{clock(l.at)}</span>
      <span className="text-ink/60"> · {inText(l.at, now)}</span>
      {late && <span className="sr-only">, {late}</span>}
    </span>
  );
}

/** What a car waits on, in one line. */
function carLine(c: QueueCarShape): string {
  const l = c.lands;
  if (l?.via && l.last) return t("Waits on {name} (~{time}), then {last}", { name: l.via.name, time: clock(l.via.at), last: l.last });
  if (c.phase === "green") return t("Green; lands on the next pass");
  if (!l && !RED.has(c.phase)) return t("Built on a red car; waits for it to be fixed or split");
  return waitLine(c.wait);
}

/** Why the next car has not left yet. */
function nextLine(w: QueueWaitShape | null, leaves: string | null, running: number): string {
  const why = !w ? null
    : w.kind === "now" ? t("leaves on the next pass")
    : w.kind === "quiet" || w.kind === "hold" ? t("waiting for more PRs")
    : w.kind === "pace" ? t("paced after the last car")
    : w.kind === "publish" ? t("cars did not publish")
    : w.kind === "slots" ? (running === 1 ? t("every CI run in use") : t("every CI run in use ({n} cars)", { n: running }))
    : t("waiting for the cars ahead");
  return [leaves ? t("Leaves ~{time}", { time: clock(leaves) }) : null, why].filter(Boolean).join(", ");
}

/**
 * One PR: its number and title, who queued it, why the merge was refused or that main is red, and why it rides in a car of its own
 * (`alone`: its car's reason, else the entry's own reasons).
 */
function PrRow({ e, number, repo, alone }: { e: QueueEntryShape | undefined; number: number; repo: string; alone?: string | null }) {
  const why = alone || (e?.alone.length ? e.alone.join("; ") : null);
  // A veiled entry has no head (queue.ts): its approver is hidden, not absent.
  const by = e ? (e.approver ?? (e.head === "" ? null : t("the merge rule"))) : null;
  return (
    <li className="flex min-h-9 flex-wrap items-center gap-x-2.5 gap-y-0.5 px-3 py-1.5 pl-[38px] text-sm hover:bg-ink/[0.025]">
      <ItemIcon kind="pr" state={e ? stateOf(e.githubState) : "open"} draft={e?.draft} />
      <Link to={itemPath(repo, number)} className="flex min-w-0 flex-1 items-baseline gap-2 outline-none hover:underline focus-visible:underline">
        <span className="num shrink-0 text-xs text-ink/60">#{number}</span>
        <span className="truncate">{e?.title ?? ""}</span>
      </Link>
      {e?.redMain && <span className="shrink-0 text-2xs text-warn">{t("red main")}</span>}
      {e?.refused && <span className="shrink-0 text-2xs text-warn">{t("refused")}</span>}
      {why && <span className="shrink-0 text-2xs text-warn">{t("rides alone")}</span>}
      {by && <span className="max-w-[45%] shrink-0 truncate text-xs text-ink/70">{t("queued by {who}", { who: by })}</span>}
      {e?.refused && <p className="basis-full pl-[26px] text-xs text-warn">{e.refused}</p>}
      {why && <p className="basis-full pl-[26px] text-xs text-ink/70">{t("Rides alone: {why}", { why })}</p>}
    </li>
  );
}

/**
 * A group: its head (a button that opens `detail` when given) and its PRs. `when` sits beside the button, not inside it: the
 * children of a button are presentational, so a progressbar in it would not be exposed. A press on the head's row opens it too.
 */
function Group({ icon, name, line, when, detail, children }: { icon: ReactNode; name: string; line: string; when: ReactNode; detail?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const head = (
    <>
      {icon}
      <span className="shrink-0 text-sm font-medium">{name}</span>
      <span className="min-w-0 flex-1 truncate text-xs text-ink/60">{line}</span>
    </>
  );
  return (
    <li>
      {detail ? (
        // The row's click is for the mouse; the button inside is the keyboard's way in (its click bubbles up to the row).
        <div onClick={() => setOpen(!open)} className="flex min-h-10 cursor-pointer items-center gap-2.5 bg-ink/[0.025] px-3 hover:bg-ink/[0.045]">
          <button type="button" aria-expanded={open} aria-controls={id}
            className="flex min-h-10 min-w-0 flex-1 items-center gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60">
            {head}
          </button>
          {when}
          <CaretRightIcon aria-hidden className={cn("size-3.5 shrink-0 text-ink/45 transition-transform", open && "rotate-90")} />
        </div>
      ) : (
        <div className="flex min-h-10 items-center gap-2.5 bg-ink/[0.025] px-3">{head}{when}<span aria-hidden className="w-3.5 shrink-0" /></div>
      )}
      {open && detail && <div id={id} className="border-y border-line bg-raised px-4 py-3 pl-[38px]">{detail}</div>}
      <ul>{children}</ul>
    </li>
  );
}

/** One repo's train: a group per car, then the next car's, then the landed and ejected PRs folded away. */
function RepoTrain({ r, keep, filtering, now, showName }: { r: Repo; keep: (e: QueueEntryShape) => boolean; filtering: boolean; now: number; showName: boolean }) {
  const byNumber = new Map(r.entries.map((e) => [e.item.number, e] as const));
  const shown = (n: number) => { const e = byNumber.get(n); return e ? keep(e) : !filtering; };
  const inCar = new Set(r.cars.flatMap((c) => c.members));
  const waiting = r.entries.filter((e) => !inCar.has(e.item.number) && keep(e));
  const cars = r.cars.map((c) => ({ c, members: c.members.filter(shown) })).filter((x) => !filtering || x.members.length > 0);
  const n = r.next;
  const nextLands: CarLanding | null = n?.leaves && n.at && n.late ? { from: n.leaves, at: n.at, late: n.late, last: null, via: null, cars: n.cars } : null;
  const ats = r.cars.flatMap((c) => (c.lands ? [c.lands.at] : []));
  const last = ats.length ? ats.reduce((a, b) => (b > a ? b : a)) : null;
  const red = r.cars.filter((c) => RED.has(c.phase)).length;
  const running = r.cars.filter((c) => c.ciStartedAt !== null).length;
  if (filtering && !cars.length && !waiting.length) return null;
  const summary = [
    r.cars.length === 1 ? t("1 car") : t("{n} cars", { n: r.cars.length }),
    t("{n} waiting", { n: r.entries.length - inCar.size }),
    ...(last ? [t("last lands ~{time}", { time: clock(last) })] : []),
  ].join(" · ");
  return (
    <section aria-label={t("Landing queue of {repo}", { repo: r.repo })} className="flex flex-col gap-2">
      <h2 className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        {showName && <span className="text-sm font-semibold">{r.repo}</span>}
        <span className="num text-xs text-ink/60">{summary}{red > 0 && <span className="text-bad"> · {red === 1 ? t("1 car red") : t("{n} cars red", { n: red })}</span>}</span>
      </h2>
      <ol aria-label={t("Cars of {repo}, the next to land first", { repo: r.repo })} className="divide-y divide-line overflow-hidden rounded border border-line bg-panel">
        {cars.map(({ c, members }) => {
          const name = t("Car {n}", { n: c.index });
          return (
            <Group key={c.id} icon={<PhaseIcon phase={c.phase} />} name={name} line={carLine(c)} detail={<CarDetail c={c} now={now} />}
              when={<>{c.lands && <Bar name={name} l={c.lands} now={now} />}<When l={c.lands} now={now} none={t("does not land")} /></>}>
              {members.map((m) => <PrRow key={m} e={byNumber.get(m)} number={m} repo={r.repo} alone={c.alone} />)}
            </Group>
          );
        })}
        {waiting.length > 0 && (
          <Group icon={<PhaseIcon phase="waiting" />} name={t("Next car")} line={nextLine(r.wait, n?.leaves ?? null, running)}
            when={<When l={nextLands} now={now} none={n?.leaves ? t("no time while a car is red") : t("no time yet")} />}>
            {waiting.map((e) => <PrRow key={e.item.number} e={e} number={e.item.number} repo={r.repo} />)}
          </Group>
        )}
      </ol>
      {!filtering && (r.landed.length > 0 || r.ejected.length > 0) && (
        <DisclosurePanel className="rounded border-line bg-transparent" title={<span className="text-xs font-medium text-ink/70">{t("Recently landed and ejected")}</span>}
          summary={[r.landed.length ? t("{n} landed", { n: r.landed.reduce((s, c) => s + c.members.length, 0) }) : null, r.ejected.length ? t("{n} ejected", { n: r.ejected.length }) : null].filter(Boolean).join(" · ")}>
          <ul className="divide-y divide-line text-sm">
            {r.landed.map((c) => (
              <li key={`l${c.id}`} className="px-4 py-2">
                <p className="flex items-center gap-2 text-xs text-ink/60">
                  <CheckCircleIcon aria-hidden weight="bold" className="size-4 text-merged" />
                  <span className="num">{t("Landed {time}", { time: at(c.at, now) })}</span>
                  {c.pr !== null && c.prUrl && <TextLink href={c.prUrl} className="code" aria-label={t("Integration PR #{n} on GitHub", { n: c.pr })}>#{c.pr}</TextLink>}
                </p>
                <ul className="mt-1 flex flex-col gap-0.5 pl-6">{c.members.map((m) => (
                  <li key={m.item.number} className="flex items-baseline gap-2 text-sm"><span className="num text-xs text-ink/60">#{m.item.number}</span><Link to={itemPath(m.item.repo, m.item.number)} className="truncate hover:underline">{m.title}</Link></li>
                ))}</ul>
                {c.feed.length > 0 && <div className="mt-1.5 pl-6"><Feed feed={c.feed} label={t("Timeline of the landed car")} /></div>}
              </li>
            ))}
            {r.ejected.map((x) => (
              <li key={`e${x.item.number}`} className="px-4 py-2">
                <p className="flex items-baseline gap-2"><XCircleIcon aria-hidden weight="bold" className="size-4 shrink-0 self-center text-bad" /><span className="num text-xs text-ink/60">#{x.item.number}</span><Link to={itemPath(x.item.repo, x.item.number)} className="truncate hover:underline">{x.title}</Link></p>
                <p className="pl-6 text-xs text-ink/60"><span className="num">{t("Ejected {time}", { time: at(x.at, now) })}</span> · {x.reason ?? t("Its car failed")}</p>
              </li>
            ))}
          </ul>
        </DisclosurePanel>
      )}
    </section>
  );
}

/**
 * The landing queues of every repo with something queued, with the filters above them. Filters live in the URL so a link keeps them. With
 * nothing queued it shows that and Add: the toolbar keeps one shape, so Add is the same element before and after a PR is queued
 * (its reply and the overlay's return focus survive the reload).
 */
export function MergeTrains({ repos, onAdded }: { repos: Repo[]; onAdded: () => void }) {
  const now = useNow(60_000);
  const { login } = useUser();
  const pick = useScope();
  const [params, setParams] = useSearchParams();
  const show: Show = params.get("show") === "mine" ? "mine" : "all";
  const repo = params.get("repo") ?? "";
  const q = params.get("q") ?? "";
  const set = (k: string, v: string) => setParams((p) => { const n = new URLSearchParams(p); if (v) n.set(k, v); else n.delete(k); return n; }, { replace: true });
  const queued = repos.filter((r) => r.entries.length > 0);
  const mineCount = queued.reduce((s, r) => s + r.entries.filter((e) => mine(e, login)).length, 0);
  const keep = (e: QueueEntryShape) => (show === "all" || mine(e, login)) && matches(e, q);
  const filtering = show === "mine" || q !== "";
  // The repos that show a row: with a filter on, those with a queued PR it keeps (car members stay queued until they land).
  const list = queued.filter((r) => (!repo || r.repo === repo) && (!filtering || r.entries.some(keep)));
  const any = queued.length > 0;
  // The page's project pick puts `repo` back in the URL, so "All repos" can clear only a `repo` the URL names alone.
  const picker = queued.length > 1 || (repo !== "" && !pick);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-2">
        {!any && <EmptyState className="flex-1 px-0 py-0 text-ink/60">{t("Nothing is queued to merge.")}</EmptyState>}
        {any && (
          <Segmented<Show> label={t("Whose PRs")} value={show} onChange={(v) => set("show", v === "all" ? "" : v)}
            options={[{ value: "all", label: t("All") }, { value: "mine", label: t("Mine"), count: mineCount, tip: t("PRs you queued or wrote") }]} />
        )}
        {/* A repo the URL names keeps the picker, so "All repos" stays reachable when that repo's queue drains (not under a project pick, which names it again). */}
        {any && picker && (
          <Select size="sm" aria-label={t("Repo")} value={repo} onChange={(e) => set("repo", e.target.value)}>
            {!pick && <option value="">{t("All repos")}</option>}
            {queued.map((r) => <option key={r.repo} value={r.repo}>{r.repo}</option>)}
            {repo && !queued.some((r) => r.repo === repo) && <option value={repo}>{repo}</option>}
          </Select>
        )}
        {any && <div className="min-w-[12rem] flex-1"><SearchField label={t("Find a PR")} placeholder={t("Title, number or login")} value={q} onChange={(v) => set("q", v)} /></div>}
        <AddPr onAdded={onAdded} />
      </div>
      {list.map((r) => <RepoTrain key={r.repo} r={r} keep={keep} filtering={filtering} now={now} showName={!repo} />)}
      {any && list.length === 0 && (
        <p className="text-sm text-ink/60">
          {filtering ? (show === "mine" && !q ? t("None of your PRs is queued to merge.") : t("No queued PR matches.")) : t("Nothing queued in {repo}", { repo })}
        </p>
      )}
    </div>
  );
}
