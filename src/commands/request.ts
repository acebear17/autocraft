// request(): the one function every surface calls (design 7.3): identify and authorise the actor, read the text into
// commands, apply them as events, return the confirmation line and the item view. Refuses with core-off while core_v2 is off.
// It has no rule of its own for any surface: each caller declares what its surface does (RequestOptions), and `via` is only
// recorded.
//
// Reading: what the text is without a model comes from classifyText (classify.ts): a note, `ask <question>`, `do
// <instructions>` and `answer: <words>`, the exact match's plain commands, or text for the chat router (read.ts routeMessage), which reads it into a
// run plan over the skills registry: Jev first, Haiku when Jev is unsure. A plan runs only when Jev's score clears the bar of
// its risk; anything else runs nothing and the reply says what was understood. On one item with no other open question, a
// reading the router proposes is recorded as a `proposal` event and becomes the item's open question, so a yes runs exactly its
// commands, checked as if they were typed. A command for several items is applied to each
// separately. On an item with an open question the commands are its answer, unless they only set the weight, park the item,
// take it over or ask about it. After a plan, free text is plan feedback: on one issue whose open question is its plan's, text
// the exact match cannot read changes the plan as written (planAsked), and no model reads it.
//
// A surface that takes a late reply (`replyLater`) never waits on a model: text that needs a reading is recorded on each item
// as a `message` at once, and a `read` job keyed by the message reads it (readMessage); its outcome is a `reply` event on each
// item, and one reply for the whole message goes back to the surface's reply target. No surface refuses free text because no
// Task Runner is connected: Jev reads first, and only a reading that needs Haiku with no Task Runner free ends as a proposal
// that runs nothing, with that reason. On a surface that takes notes, a message that starts with a person's @login is a note
// to them: shown on the item, sent to them and put in their inbox, never run, and it needs no runner.
import { createHash, randomUUID } from "node:crypto";
import type { Db } from "../db/index.ts";
import { itemDomain, JOBS_DOMAIN } from "../db/domains.ts";
import { isConflict, isLockTimeout } from "../db/errors.ts";
import { serialBackoffMs } from "../db/write-mode.ts";
import { t } from "../i18n/index.ts";
import { canActMany, permKey, PERM_READ_TTL } from "../data/access/index.ts";
import { loadTrackedRepos, setting, SETTINGS } from "../data/control/index.ts";
import { addNotes, eventApplied, loadMessage, saidEventOf, noteAudience, questionsOf, loadQuestion } from "../data/item/index.ts";
import { enqueueJobs } from "../data/jobs/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import { commentLines } from "../github/comment-lines.ts";
import { actRefusal } from "../github/identity.ts";
import { mentionNames } from "../github/slugs.ts";
import { ownedBy } from "../owners.ts";
import { loadFacts, loadFactsMany } from "../item/facts.ts";
import { MISSING_READ_WAIT_MS, readMissing } from "../github/read-after.ts";
import { taskRoute } from "../item/next.ts";
import { reduceItem, reduceRound } from "../item/reduce.ts";
import { loadRouteView, ownRunner, talkFor } from "../runner/core-route.ts";
import { view } from "../item/view.ts";
import { itemId, planQuestion, proposalOf, type By, type Facts, type ItemEvent, type ItemKey, type ItemRow, type Part, type Question, type Reduced, type ReplyLine, type RunnerFacts, type RunnerWhy, type Surface, type Talk, type View } from "../item/contract.ts";
import type { CommandPart, Parsed } from "./parsed.ts";
import { answersQuestion, applicable, applyCommands, expandAnswer, holdsOf, implementationPrOf, linkedOf, reviewedOf, taskAgain, type Applied } from "./apply.ts";
import { findCycle, loadWaitGraph, type WaitEdge } from "../data/deps/index.ts";
import { loadItems, loadRepos } from "../data/mirror/index.ts";
import { trackedDep } from "../owners.ts";
import type { Command, ItemResult, ReadRecord, Reading, RefusedCode, Request, RequestResult } from "./contract.ts";
import { classifyText, planChange, type Classified } from "./classify.ts";
import { parse, withoutMention } from "./parse.ts";
import { dropsWords, planCommands, validatePlan } from "./plan.ts";
import { refsIn, readRecordOf, routeMessage, readingRuns, READ_BACKGROUND_WAIT_MS, READ_OWN_MAX, READ_TAKE_WAIT_MS, READ_WAIT_MS, within, type ReadContext, type ReadDeps, type ReadText } from "./read.ts";
import type { ChoiceItem } from "./read-choice.ts";
import { AGAIN, type ReadItem } from "./read-ask.ts";
import { partsMatching } from "./parts.ts";
import { YES_TRAILERS } from "./vocab.ts";

/** The data request() reads and the reducer it hands events to; tests replace them. */
export type RequestStore = {
  enabled(db: Db): Promise<boolean>;
  tracked(db: Db): Promise<ReadonlySet<string>>;
  facts(db: Db, item: ItemKey, now: string): Promise<Facts | null>;
  /** The facts of several items in one load, by item id; an item with none is left out. */
  factsOf(db: Db, items: ItemKey[], now: string): Promise<Map<string, Facts>>;
  /**
   * The facts of an item the mirror lacks (just opened, not read yet): read from GitHub first, waiting up to `waitMs` for the read.
   * `pending`: the read did not finish in time; else null facts mean GitHub gave no copy AutoCraft takes up.
   */
  missing(db: Db, item: ItemKey, now: string, waitMs: number): Promise<{ facts: Facts | null; pending: boolean }>;
  question(db: Db, id: number): Promise<Question | null>;
  questions(db: Db, item: ItemKey): Promise<Question[]>;
  quiet(db: Db, items: ItemKey[]): Promise<ReadonlySet<string>>;
  /**
   * Why the actor may not send commands on the repo at the request's time `at`, or null. `noWrite`: the write check refused, not
   * the login, the role or the identity.
   */
  refusal(db: Db, login: string, repo: string, at: string, canWrite: ((repo: string) => Promise<boolean>) | undefined): Promise<{ code: RefusedCode; line: string; noWrite?: boolean } | null>;
  reduce(db: Db, event: ItemEvent): Promise<Reduced>;
  /** Applies one event to each of several items, together (the reducer's rounds); throws the first item's failure once all were tried. */
  reduceEach(db: Db, events: ItemEvent[]): Promise<void>;
  view(db: Db, item: ItemKey): Promise<View | null>;
  /**
   * Whether the sender's `do` of this form on the item can run now (core-route.ts ownRunner): a change on a shared Task Runner whose
   * settings take it, a question on another user's Interactive slots unless the item is quiet, else their own Task Runner; and why not.
   */
  ownRunner(db: Db, login: string, item: { repo: string; row: ItemRow }, form: "push" | "read-only", quiet: boolean): Promise<RunnerFacts>;
  /** Whether a model can read the sender's message on the items now (core-route.ts talkFor). */
  talk(db: Db, login: string, items: ItemKey[]): Promise<Talk>;
  /** Which of the people a note names it may reach on the repo (notes.ts noteAudience), and who it may not. */
  audience(db: Db, repo: string, logins: readonly string[], quiet: boolean): Promise<{ to: string[]; refused: string[] }>;
  /** Stores a note's rows, one per person it names. */
  note(db: Db, n: { item: ItemKey; from: string; to: readonly string[]; text: string; at: string }): Promise<void>;
  /** Queues the `read` job of the message stored under `key`, on its first item. */
  queueReading(db: Db, m: { item: ItemKey; key: string }): Promise<void>;
  /** The message stored under `key` on the item, or null. */
  message(db: Db, item: ItemKey, key: string): Promise<Extract<ItemEvent, { kind: "message" }> | null>;
  /** Whether the item has an event under `key`. */
  applied(db: Db, item: ItemKey, key: string): Promise<boolean>;
  /** What the person's command or answer under `key` on the item came to (its line, whether it ran), or null when there is none. */
  said(db: Db, item: ItemKey, key: string): Promise<{ line: string | null; ran: boolean } | null>;
  /**
   * Runs `fn` in one write transaction under the writer-lock domains `domains` (WriteOptions.locks): the items it reduces and
   * the job queue when it queues a job, so it waits for those items' other writers instead of failing on conflicts with them.
   */
  write<T>(db: Db, fn: () => Promise<T>, domains: readonly string[]): Promise<T>;
  /** The app's mention names, for a reading that runs without its surface. */
  slug(db: Db): Promise<readonly string[]>;
  /**
   * What an `after` is checked against (afterRefusal): which of `items` the mirror has (`<repo>#<n>`), the wait graph of the open
   * items (loadWaitGraph), and which of the repos of `items` and of the graph's items are public.
   */
  afterGraph(db: Db, items: readonly ItemKey[]): Promise<{ known: ReadonlySet<string>; publicRepos: ReadonlySet<string>; edges: readonly WaitEdge[] }>;
};

export type RequestOptions = {
  /** The surface's live write check of the sender (a GitHub comment's permission, the dashboard user's); else the cached permission. */
  canWrite?: (repo: string) => Promise<boolean>;
  /**
   * Why the surface's live write check could not tell the sender's permission on the repo (no session, a token GitHub refused or
   * that could not be refreshed, a GitHub error), or null when it told it: a write refusal then gives this reason.
   */
  permissionError?: (repo: string) => Promise<string | null>;
  /** The app's mention names: a leading `@<slug>` is not part of the command. */
  slug?: string | readonly string[];
  /** The model readers; false reads with the parser only. */
  readers?: ReadDeps | false;
  now?: () => string;
  store?: Partial<RequestStore>;
  /**
   * The surface shows a reply that comes after the request returned (the dashboard's item log, a Discord reply): text that needs
   * a model reading is recorded at once and read by a `read` job. Without it the request waits for the reading.
   */
  replyLater?: boolean;
  /** The surface takes notes: a text that starts with a person's @login is a note to them. */
  notes?: boolean;
  /**
   * The sender waits for the outcome: a `do` whose runner route (taskRoute, as queuedHold reads it) cannot take it soon is refused
   * at once instead of waiting on the item for a runner.
   */
  refuseWithoutRunner?: boolean;
  /** The longest the request waits for a model reading (READ_WAIT_MS by default). */
  readWaitMs?: number;
  /**
   * The longest the request waits for the read of an item AutoCraft has no record of yet (MISSING_READ_WAIT_MS by default); 0 reads
   * nothing. A GitHub comment passes 0: its queue holds the command until the item is read (src/github/commands.ts).
   */
  missingReadWaitMs?: number;
  /**
   * The surface counts the items a request acts on against a budget: `charged` of them were spent before the request, so only the
   * items beyond that are spent now, with `spend` (it throws to refuse). More than `max` items are refused. Items listed in the
   * text replace the selected ones, so they are counted where they are known, not by the caller.
   */
  itemBudget?: { charged: number; max: number; spend: (n: number) => void };
  /**
   * A review the surface checked itself (a Discord review channel, src/discord/review-channel.ts): the request must be structured
   * with one plain `review` as its only command, which needs no write access (an AutoCraft login of the sender is still needed: the request
   * is made as that login, and one without it is refused as not signed in); anything else is refused as not applicable. It approves
   * no merge.
   */
  reviewOnly?: boolean;
};

const refusalLines: Record<string, (login: string, repo: string) => string> = {
  "no-login": (login) => t("{login} has no AutoCraft login. Sign in to AutoCraft to send commands.", { login }),
  "no-role": () => t("Only maintainers and operators send commands to AutoCraft."),
  "no-write": (login, repo) => t("{login} has no write access to {repo}.", { login, repo }),
  "box-identity": () => t("Commands wait until AutoCraft acts on GitHub as the person, through the GitHub App."),
};

const STORE: RequestStore = {
  enabled: async (db) => SETTINGS.coreV2.read(await setting(db, SETTINGS.coreV2.name)),
  tracked: async (db) => new Set((await loadTrackedRepos(db)).keys()),
  facts: loadFacts,
  factsOf: loadFactsMany,
  missing: async (db, item, now, waitMs) => {
    const m = await readMissing(db, item, () => loadFacts(db, item, now), waitMs);
    return { facts: m.found, pending: m.pending };
  },
  question: loadQuestion,
  questions: questionsOf,
  quiet: async (db, items) => loadQuiet(db, items.map((i) => itemId(i))),
  refusal: async (db, login, repo, at, canWrite) => {
    const cached = async (r: string): Promise<boolean> =>
      (await canActMany(db, [{ login, repo: r }], { identity: "app", mode: "cached", maxAgeMs: PERM_READ_TTL, now: Date.parse(at) })).get(permKey(login, r))?.ok === true;
    const why = await actRefusal(db, { login, canWrite: canWrite ?? cached }, repo);
    if (!why) return null;
    return { code: why === "no-login" ? "not-signed-in" : "no-write-access", line: refusalLines[why]!(login, repo), ...(why === "no-write" && { noWrite: true }) };
  },
  // The person waits for the answer, not for what the commit started (re-checks of the items waiting on freed workspaces,
  // a stopped gate's build cancel, the step's late reads and the re-step of this item they start): that runs after the step
  // returns. So the view request() reads right after the reduce may show the item before that re-step; do not rely on the
  // answer's view including it. Inside a caller's write it runs after that one commits. A process that exits right after must
  // await db.settled() first: the read job's own process (execJob), or a pool worker at its stop (src/runner/worker-main.ts).
  reduce: (db, event) => reduceItem(db, event, undefined, { afterCommit: "background" }),
  reduceEach: async (db, events) => {
    if (events.length === 1) { await reduceItem(db, events[0]!, undefined, { afterCommit: "background" }); return; }
    const done = await reduceRound(db, events.map((e) => ({ item: e.item, events: [e], at: e.at, kind: e.kind })));
    for (const e of events) { const r = done.get(itemId(e.item)); if (r && !r.ok) throw r.error; }
  },
  view,
  ownRunner: async (db, login, item, form, quiet) => ownRunner(await loadRouteView(db, Date.now()), login, item.repo, "do", form, { quiet, row: item.row }),
  talk: talkFor,
  audience: noteAudience,
  note: addNotes,
  queueReading: async (db, m) => {
    await enqueueJobs(db, [{ step: READ_STEP, params: { repo: m.item.repo, number: m.item.number, message: m.key.slice(MESSAGE_PREFIX.length), lane: "approved" }, repo: m.item.repo, by: "core" }]);
  },
  message: loadMessage,
  applied: eventApplied,
  said: saidEventOf,
  write: busyWrite,
  slug: mentionNames,
  afterGraph: async (db, items) => {
    const [known, edges] = await Promise.all([loadItems(db, [...items], "ref"), loadWaitGraph(db)]);
    // Every repo a chain can pass through, so afterRefusal knows which of the chain's items it may name.
    const names = new Set([...items.map((k) => k.repo), ...edges.flatMap((e) => [e.item.repo, e.on.repo])]);
    const repos = await loadRepos(db, { names: [...names], all: true });
    return {
      known: new Set(known.keys()), edges,
      publicRepos: new Set([...repos].flatMap(([name, r]) => (r.visibility?.toLowerCase() === "public" ? [name] : []))),
    };
  },
};

/**
 * How long after its first try a person's command or message write that gave up on contention is still run again: the person
 * waits a little longer rather than lose the command. That covers the quick give-ups (a serializable write that failed on
 * conflicts SERIAL_TRIES times, a deadlock). A lock wait that ran out after a longer busy timeout (30 s by default on Postgres)
 * is past it already, so that write fails after its one try.
 */
const BUSY_RETRY_MS = 5_000;

/** Whether `e` says a write gave up on contention: a lock wait that ran out (SerializationGaveUp too), a deadlock or a serialization failure. */
export const gaveUpOnContention = (e: unknown): boolean => isLockTimeout(e) || isConflict(e);

/** The mark on an error thrown after a command's write for one of its items committed (applyReading). */
type AfterRecord = { afterRecord?: boolean };

/** The answer when a person's command or message gave up on contention (`e`): whether any of it may have been recorded. */
export const commandBusyLine = (e?: unknown): string =>
  (e as AfterRecord | undefined)?.afterRecord
    ? t("AutoCraft is busy; some items of your command may have run already, so check them before sending it again.")
    : t("AutoCraft is busy; your command was not recorded, send it again.");

/**
 * The store's write (RequestStore.write): `fn` under `domains`, run again with backoff while it gives up on contention
 * (gaveUpOnContention) within BUSY_RETRY_MS of the first try; then its last error is thrown as it is. A failed write rolled
 * back, and the event keys keep a rerun from recording anything twice. Inside a caller's open write it runs once: that write's
 * own retry decides.
 */
async function busyWrite<T>(db: Db, fn: () => Promise<T>, domains: readonly string[]): Promise<T> {
  if (db.inTransaction("write")) return await db.write(fn, { locks: domains });
  const until = Date.now() + BUSY_RETRY_MS;
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.write(fn, { locks: domains });
    } catch (e) {
      if (!gaveUpOnContention(e) || Date.now() >= until) throw e;
      await new Promise((r) => setTimeout(r, serialBackoffMs(attempt)));
    }
  }
}

/** The job step that reads a message (src/runner/steps.ts `read`), and the prefix of a message's event key before its id. */
export const READ_STEP = "read";
export const MESSAGE_PREFIX = "message:";

/** Why a sender's change cannot run: no shared Task Runner takes it (their settings take changes on the repo's item), and their own cannot. */
const NO_CHANGE_LINES: Partial<Record<RunnerWhy, () => string>> = {
  offline: () => t("Nothing runs: no shared Task Runner takes changes here, and none of yours is connected. Connect a Task Runner to have changes made."),
  "quota-held": () => t("Nothing runs: no shared Task Runner takes changes here, and yours is at its usage limit."),
  "login-refresh": () => t("Nothing runs: no shared Task Runner takes changes here, and yours is renewing its model login. Send it again in a few minutes."),
  "no-model": () => t("Nothing runs: no shared Task Runner takes changes here, and yours offers no model they need."),
  version: () => t("Nothing runs: no shared Task Runner takes changes here, and yours is too old for workspace sessions. Update it to have changes made."),
};
/** Why a sender's question cannot run: neither another user's Interactive slots nor their own Task Runner can take it. */
const NO_ANSWER_LINES: Partial<Record<RunnerWhy, () => string>> = {
  offline: () => t("Nothing runs: no other Task Runner takes questions here, and none of yours is connected. Connect a Task Runner to ask the model."),
  "quota-held": () => t("Nothing runs: no other Task Runner takes questions here, and yours is at its usage limit."),
  "login-refresh": () => t("Nothing runs: no other Task Runner takes questions here, and yours is renewing its model login. Send it again in a few minutes."),
  "no-model": () => t("Nothing runs: no other Task Runner takes questions here, and yours offers no model questions need."),
  version: () => t("Nothing runs: no other Task Runner takes questions here, and yours is too old for workspace sessions. Update it to ask the model."),
};
const noRunnerLine = (form: "push" | "read-only", why: RunnerWhy | undefined): string =>
  (why && (form === "push" ? NO_CHANGE_LINES : NO_ANSWER_LINES)[why]?.())
    ?? (form === "push" ? t("Nothing runs: no shared Task Runner takes changes here, and yours is not ready.") : t("Nothing runs: no Task Runner can answer questions here now."));
const noReaderLine = (): string =>
  t("Nothing runs: reading this message needs a Task Runner, and none was free to read it. Commands such as merge or hold run without one.");


const refOf = (k: ItemKey): string => `${k.repo}#${k.number}`;
const noRecordLine = (k: ItemKey): string => t("AutoCraft has no record of {ref}.", { ref: refOf(k) });
const readingLine = (k: ItemKey): string => t("AutoCraft is reading {ref} from GitHub and has no copy of it yet. Send it again shortly.", { ref: refOf(k) });

/**
 * The facts of an item, or why there are none. One the mirror lacks is read from GitHub first (RequestStore.missing), so a command
 * on an item opened a moment ago is not refused only because the mirror has not caught up.
 */
async function factsOrRead(db: Db, s: RequestStore, o: RequestOptions, key: ItemKey, now: string): Promise<{ facts: Facts } | { code: RefusedCode; line: string }> {
  const facts = await s.facts(db, key, now);
  if (facts) return { facts };
  const waitMs = o.missingReadWaitMs ?? MISSING_READ_WAIT_MS;
  if (waitMs <= 0) return { code: "not-found", line: noRecordLine(key) };
  const m = await s.missing(db, key, now, waitMs);
  if (m.facts) return { facts: m.facts };
  return { code: "not-found", line: m.pending ? readingLine(key) : noRecordLine(key) };
}
const sameItem = (a: ItemKey, b: ItemKey): boolean => a.repo === b.repo && a.number === b.number;

/**
 * The head the person saw (Request.head) as it applies to `key`: a request written on an item (`on`) saw that item's head only,
 * so another item its text names gets none; a request with no such item (Discord's, whose head is of the one item it acts on)
 * gives it to the item it acts on.
 */
const headOn = (req: Request, key: ItemKey): string | null => (req.head && (!req.on || sameItem(req.on, key)) ? req.head : null);

/** The tracked repo a written name (`name` or `owner/name`) is, or null. */
function trackedRepo(tracked: ReadonlySet<string>, written: string): string | null {
  const [owner, name] = written.includes("/") ? written.split("/", 2) as [string, string] : [null, written];
  if (!tracked.has(name)) return null;
  return owner === null || ownedBy(name, owner) ? name : null;
}

/**
 * The parser's reading as commands. A fix's words that name one open part of the item fix that part; other words are
 * instructions, run as a `do` task, beside `implement` the implementation's instructions, and on a planned issue (`planned`) the
 * changes to its plan, a new revision of it. `review` beside `merge` is
 * `review and merge`; `implement` beside it is `implement and merge`, and after `review` it is `review and implement`. `plan` is
 * `review and plan`, and beside `merge` it carries the merge approval to the plan's question. `investigate` is a review that
 * investigates a bug: alone a review, beside implement or plan their review first, and beside merge alone `investigate, implement
 * and merge`.
 */
export function commandsOf(p: Exclude<Parsed, { kind: "ambiguous" }>, o: { repo: string; parts: readonly Part[] | null; planned?: boolean }): Command[] {
  if (p.kind === "yes") return [{ word: "yes" }, ...(p.weight === undefined ? [] : [{ word: "weight", weight: p.weight } as const])];
  const words = new Set(p.parts.map((x) => x.word));
  const order = p.parts.map((x) => x.word);
  const investigate = words.has("investigate");
  // `investigate and merge` on an issue is `investigate, implement and merge`: an issue merges through its implementation.
  const implementing = words.has("implement") || (investigate && words.has("merge") && !words.has("plan"));
  const reviewFirst = investigate || (words.has("review") && order.indexOf("review") < order.indexOf("implement"));
  // `review and plan`: the plan takes the review, and a merge beside it the plan's approval, so the review still runs; with
  // implement beside it, implement already plans first.
  const planning = words.has("plan") && !implementing;
  // Review before a fix-up is the fix-up, which has a full review find what to fix when nothing is listed (planCommands).
  const fixUpReviews = words.has("fix-up") && order.indexOf("review") < order.indexOf("fix-up");
  const out: Command[] = p.yes ? [{ word: "yes" }] : [];
  let fix: Extract<Command, { word: "fix" }> | null = null;
  const fixPart = (n: number): void => {
    if (!fix) out.push(fix = { word: "fix", parts: [] });
    if (fix.parts && !fix.parts.includes(n)) fix.parts.push(n);
  };
  const instructions: string[] = [];
  for (const x of p.parts as CommandPart[]) {
    switch (x.word) {
      case "review": if (!investigate && !words.has("merge") && !implementing && !planning && !fixUpReviews) out.push({ word: "review" }); break;
      case "investigate":
        if (planning) break;
        if (!implementing) out.push({ word: "review", investigate: true });
        else if (!words.has("implement")) out.push({ word: "implement", thenMerge: true, reviewFirst: true, investigate: true });
        break;
      case "plan": if (planning) out.push({ word: "plan", reviewFirst: true, ...(investigate ? { investigate: true as const } : {}), ...(words.has("merge") ? { thenMerge: true as const } : {}) }); break;
      case "no-merge": if (!words.has("review") && !investigate && !implementing && !planning) out.push({ word: "review" }); break;
      case "merge": if (!implementing && !planning) out.push({ word: "merge", fullReview: words.has("review") }); break;
      case "implement":
        if (x.args) instructions.push(x.args);
        out.push({ word: "implement", thenMerge: words.has("merge"), ...(reviewFirst ? { reviewFirst: true as const } : {}), ...(investigate ? { investigate: true as const } : {}) });
        break;
      case "fix-up": out.push({ word: "fix", parts: null }); break;
      case "fix": {
        if (typeof x.part === "number") { fixPart(x.part); break; }
        // `plan: <words>`: the words are the plan's own, as `implement: <words>` are the implementation's.
        if (planning && x.colon) {
          const at = out.findIndex((c) => c.word === "plan");
          const plan: Command = { word: "plan", instructions: x.text ?? x.part, ...(investigate ? { reviewFirst: true as const, investigate: true as const } : {}), ...(words.has("merge") ? { thenMerge: true as const } : {}) };
          if (at >= 0) out[at] = plan; else out.push(plan);
          break;
        }
        const found = o.parts ? partsMatching(o.parts, x.part, ["planned", "listed"]) : [];
        if (found.length === 1) fixPart(found[0]!.n);
        else if (implementing) instructions.push(x.text ?? x.part);
        else if (o.planned) out.push({ word: "plan", instructions: x.text ?? x.part });
        else out.push({ word: "do", instructions: x.text ?? x.part, form: "push" });
        break;
      }
      case "drop": out.push({ word: "drop", part: x.part }); break;
      case "ask-author": out.push({ word: "ask-author", ...(x.args ? { words: x.args } : {}) }); break;
      case "close":
        out.push({
          word: "close",
          ...(x.reason ? { reason: x.reason.as === "duplicate" ? { as: "duplicate" as const, of: { repo: x.reason.of.repo?.split("/").pop() ?? o.repo, number: x.reason.of.number } } : { as: x.reason.as } } : {}),
          ...(x.comment ? { comment: x.comment } : {}),
        });
        break;
      case "weight": out.push({ word: "weight", weight: x.weight }); break;
      case "autorepin": {
        const c: Command = { word: "autorepin" };
        if (x.args) Object.assign(c, { target: x.args });
        out.push(c);
        break;
      }
      case "ignore": if (x.args) out.push({ word: "ignore", target: x.args }); break;
      // A written `owner/repo` is resolved to a tracked repo, and `#n` (an empty repo here) to each item's own, before it applies (resolveAfter).
      case "after": out.push({ word: "after", on: x.on.map((k) => ({ repo: k.repo ?? "", number: k.number })) }); break;
      case "backlog": case "hold": case "resume": case "take": case "release": case "update": out.push({ word: x.word }); break;
    }
  }
  const implement = out.find((c): c is Extract<Command, { word: "implement" }> => c.word === "implement");
  if (implement && instructions.length) implement.instructions = instructions.join("; ");
  return out;
}

const ambiguousReply = (p: Extract<Parsed, { kind: "ambiguous" }>, text: string): string =>
  p.understood
    ? t("I read “{understood}”, but not “{rest}”. Nothing runs: send it again in other words.", { understood: p.understood, rest: p.rest })
    : t("I could not read “{rest}” as a command. Nothing runs.", { rest: (p.rest || text).slice(0, 200) });

/**
 * A started issue with a current plan and no implementation PR yet: words that are no command change its plan. While its plan's
 * question is open (planAsked), any text the exact match cannot read is a change to the plan, with no model asked.
 */
export function plannedIssue(f: Facts): boolean {
  return f.kind === "issue" && f.row.goal !== null && f.plan !== null && f.implementationPr === null;
}

/** A planned issue whose open question is its plan's (next.ts planAsk): after a plan, free text is feedback on it. */
export function planAsked(f: Facts): boolean {
  return plannedIssue(f) && planQuestion(f.question);
}

export { planChange };

/** The plan change free text on one item makes, when that item's open question is its plan's; else null. */
const planFeedback = (req: Request, o: RequestOptions, targets: readonly Target[]): Command[] | null => {
  if (targets.length !== 1 || !planAsked(targets[0]!.facts)) return null;
  const commands = planChange(req.text, o.slug);
  return commands.length ? commands : null;
};

/** Words that ask for the retry option of a failed-twice question, beside its label. */
const RETRY_WORDS: readonly string[] = ["retry", "try again", "try it again", "run it again"];
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const OPTION_TRAILER = new RegExp(String.raw`[\s,]+(?:${[...YES_TRAILERS, "pls"].map(escapeRe).join("|")})$`);
const OPTION_LEAD = /^(?:please|pls)(?![\w-])[\s,]*/;
/** Longer text than this beyond the longest label names no option, and is not cleaned up: its regexes cost time in the text's length squared. */
const OPTION_SLACK = 100;

/** Words as an option label is compared with them: lower case, one space, without politeness or end punctuation. */
function optionWords(text: string): string {
  let s = text.toLowerCase().replace(/\s+/g, " ").trim();
  for (let before = ""; before !== s;) {
    before = s;
    s = s.replace(OPTION_LEAD, "").replace(/[\s.!?,]+$/, "").replace(OPTION_TRAILER, "");
  }
  return s;
}

/**
 * The commands of the open question's option the text names by its label ("Try again", "hold."), on a message to one item; else
 * null. On a failed-twice question its retry option (the first) is also named by RETRY_WORDS, and runs a yes when it was stored
 * with no commands (questions asked before the option carried its yes).
 */
const optionAnswer = (req: Request, o: RequestOptions, targets: readonly Target[]): Command[] | null => {
  const q = targets.length === 1 && targets[0]!.facts.question?.state === "open" ? targets[0]!.facts.question : null;
  if (!q?.options.length) return null;
  const own = commentLines(o.slug ? withoutMention(req.text, o.slug) : req.text).filter(Boolean).join(" ");
  if (own.length > Math.max(...q.options.map((x) => x.label.length), ...RETRY_WORDS.map((w) => w.length)) + OPTION_SLACK) return null;
  const said = optionWords(own);
  if (!said) return null;
  const retry = q.cause.kind === "failed-twice" ? q.options[0]! : null;
  for (const option of q.options) {
    const isRetry = option === retry;
    if (optionWords(option.label) !== said && !(isRetry && RETRY_WORDS.includes(said))) continue;
    if (option.commands.length) return option.commands.map((c) => ({ ...c }));
    return isRetry ? [{ word: "yes" }] : null;
  }
  return null;
};

/** What the readers see of one item, from its facts (read.ts ReadContext). */
function readItemOf(f: Facts, veiled: boolean): { read: ReadItem; choice: ChoiceItem } {
  const row = f.row;
  const q = f.question?.state === "open" ? f.question : null;
  const parts = veiled ? [] : row.parts.filter((p) => p.state === "planned" || p.state === "listed").map((p) => ({ n: p.n, title: p.title }));
  const again = taskAgain(q, f.asker);
  return {
    read: {
      ref: refOf(f.item), kind: row.kind === "pr" ? "pull request" : "issue", work: row.goal === null ? "not started" : row.state, ...(plannedIssue(f) ? { planned: true as const } : {}),
      ...(q && !veiled ? { question: q.text } : {}), ...(again ? { answerRuns: AGAIN[again.kind] } : {}), ...(parts.length ? { parts } : {}),
    },
    choice: {
      kind: row.kind, live: row.goal !== null && row.state !== "merged" && row.state !== "closed", held: row.parked !== null, approved: row.approved !== null, planned: plannedIssue(f),
      rec: q ? { text: veiled ? null : q.text, merges: q.recommendation.some((c) => c.word === "merge"), ...(again ? { again: again.kind, ...(q.recommendation.length ? {} : { empty: true as const }) } : {}) } : null, parts,
    },
  };
}


type Target = { key: ItemKey; facts: Facts };

const classifyOf = (text: string, o: RequestOptions, repo: string | undefined): Classified =>
  classifyText(text, { ...(o.slug ? { slug: o.slug } : {}), ...(repo ? { repo } : {}), notes: o.notes === true });

/** The router's reading of text the exact match could not read, on the targets. */
async function modelReading(db: Db, req: Request, s: RequestStore, o: RequestOptions, targets: Target[], waits?: Pick<ReadText, "waitMs" | "takeWaitMs">): Promise<Reading> {
  const plainReply = (p: Extract<Parsed, { kind: "ambiguous" }>): Reading => ({ kind: "ambiguous", understood: p.understood, rest: p.rest, reply: ambiguousReply(p, req.text) });
  // What the exact match read before the words it could not is quoted only when the message opens with a command.
  const parsed = parse((o.slug ? withoutMention(req.text, o.slug) : req.text).trim(), targets[0] ? { repo: targets[0].key.repo } : {});
  const fallback = plainReply(parsed.kind === "ambiguous" ? parsed : { kind: "ambiguous", understood: "", rest: req.text });
  if (o.readers === false || !targets.length) return fallback;
  const quiet = await s.quiet(db, targets.map((x) => x.key));
  const seen = targets.map((x) => readItemOf(x.facts, quiet.has(itemId(x.key))));
  const repo = targets[0]!.key.repo;
  const read: ReadText = {
    text: req.text, own: targets.map((x) => x.key), named: req.on === null && !req.items.length, approved: targets.some((x) => x.facts.row.approved !== null),
    waitMs: o.readWaitMs ?? READ_WAIT_MS, ...waits, repo, ...(o.readers ? { deps: o.readers } : {}),
  };
  const ctx: ReadContext = { ask: { ref: refOf(targets[0]!.key), message: req.text, items: seen.map((x) => x.read) }, quiet: quiet.size > 0, choice: seen.map((x) => x.choice), asks: true };
  const out = await within(read.waitMs!, routeMessage(db, req.actor.login, read, ctx));
  const reading = out?.reading ?? null;
  // Jev was unsure and no Task Runner was free for Haiku: nothing runs, and the reply says why.
  const noRunner = out?.noRunner === true;
  if (!reading) return noRunner ? { kind: "ambiguous", understood: "", rest: req.text, reply: noReaderLine() } : fallback;
  const record = readRecordOf(reading);
  if (readingRuns(reading, read)) return { kind: "commands", commands: planCommands(reading.plan, { repo }), items: [], reader: record.reader, score: reading.score, read: record };
  const proposed = reading.command;
  // A plan that leaves a long message's words out would run the bare command: it says so and proposes nothing.
  if (dropsWords(reading.plan, req.text)) {
    return { kind: "ambiguous", understood: proposed, rest: req.text, reply: t("I read this as `{command}` but could not tell which of your words are its instructions. Nothing runs: send `{command}: <instructions>` to run it with them.", { command: proposed }), read: record };
  }
  const two = !!reading.also && reading.also !== proposed;
  const reply = noRunner
    ? t("I read this as `{command}`, but no Task Runner was free to read it more closely. Nothing runs: send `{command}` to run it.", { command: proposed })
    : two
    ? t("I read this as `{command}`, or perhaps `{also}`. Nothing runs: send the one you mean.", { command: proposed, also: reading.also! })
    : t("I read this as `{command}`. Nothing runs: send `{command}` to run it.", { command: proposed });
  // The reading becomes the item's open question (applyReading) only when it is valid on the message's one item as it is now. Its
  // `after` is resolved and checked for that item now, as a typed one is before it is stored; one refused proposes nothing, and
  // the reply says why instead of asking for the command.
  const planned = planCommands(reading.plan, { repo });
  const after = targets.length === 1 && planned.some((c) => c.word === "after")
    ? await checkAfter(db, s, o, targets[0]!, planned, req.actor.login, o.now?.() ?? new Date().toISOString())
    : { commands: planned };
  if ("line" in after) return { kind: "ambiguous", understood: proposed, rest: req.text, reply: t("I read this as `{command}`. Nothing runs. {why}", { command: proposed, why: after.line }), read: record };
  const commands = after.commands;
  const valid = validatePlan(reading.plan, { message: req.text, items: ctx.choice, named: [...read.own, ...refsIn(req.text, repo)], repo }) === null;
  if (reading.plan.kind === "answer-yes") return { kind: "ambiguous", understood: proposed, rest: req.text, reply, yes: true, read: record };
  if (targets.length !== 1 || reading.fit !== "own" || !commands.length || !valid) return { kind: "ambiguous", understood: proposed, rest: req.text, reply, read: record };
  const yesReply = noRunner
    ? t("I read this as `{command}`, but no Task Runner was free to read it more closely. Nothing runs: reply yes or send `{command}` to run it.", { command: proposed })
    : two
    ? t("I read this as `{command}`, or perhaps `{also}`. Nothing runs: reply yes to run the first, or send the one you mean.", { command: proposed, also: reading.also! })
    : t("I read this as `{command}`. Nothing runs: reply yes or send `{command}` to run it.", { command: proposed });
  return { kind: "ambiguous", understood: proposed, rest: req.text, reply, proposal: { commands, command: proposed, reply: yesReply }, read: record };
}

/** Reads the text: the exact match for plain commands, the router (Jev, then Haiku when Jev is unsure) for the rest. */
export async function readText(db: Db, req: Request, o: RequestOptions = {}): Promise<Reading> {
  const s = { ...STORE, ...o.store };
  const now = o.now?.() ?? new Date().toISOString();
  const tracked = await s.tracked(db);
  const targets: Target[] = [];
  for (const k of req.items.length ? req.items : req.on ? [req.on] : []) {
    const repo = trackedRepo(tracked, k.repo);
    const facts = repo ? await s.facts(db, { repo, number: k.number }, now) : null;
    if (facts) targets.push({ key: facts.item, facts });
  }
  return await readTargets(db, req, s, o, targets);
}

async function readTargets(db: Db, req: Request, s: RequestStore, o: RequestOptions, targets: Target[], waits?: Pick<ReadText, "waitMs" | "takeWaitMs">): Promise<Reading> {
  if (req.commands) return { kind: "commands", commands: req.commands, items: [], reader: "skill" };
  const repo = targets[0]?.key.repo ?? req.on?.repo;
  const plain = classifyOf(req.text, { ...o, notes: false }, repo);
  if (plain.kind === "do") return { kind: "commands", commands: [{ word: "do", instructions: plain.instructions, form: plain.form }], items: [], reader: "parser" };
  if (plain.kind === "answer") return { kind: "commands", commands: [{ word: "answer", instructions: plain.instructions }], items: [], reader: "parser" };
  if (plain.kind === "parsed") {
    const one = targets.length === 1 ? targets[0]!.facts.row.parts : null;
    const items = plain.items.map((i) => ({ repo: i.repo.split("/").pop()!, number: i.number }));
    return { kind: "commands", commands: commandsOf(plain.parsed, { repo: repo ?? "", parts: one, planned: targets.length === 1 && plannedIssue(targets[0]!.facts) }), items, reader: "parser" };
  }
  // An option of the open question named by its label ("Try again") runs that option's commands, which no model needs to read.
  const option = optionAnswer(req, o, targets);
  if (option) return { kind: "commands", commands: option, items: [], reader: "parser" };
  // After a plan, free text is feedback on it: a new revision with the words, which no model needs to read.
  const change = planFeedback(req, o, targets);
  if (change) return { kind: "commands", commands: change, items: [], reader: "parser" };
  return await modelReading(db, req, s, o, targets, waits);
}

/** The refusal of a whole request: nothing to act on, or every item refused (the first item's code, every item's line). */
const refused = (code: RefusedCode, line: string): RequestResult => ({ kind: "refused", code, line });

/** A yes, or a request naming a question, that has no open question to answer: why, or null when it does. */
async function questionRefusal(db: Db, s: RequestStore, req: Request, f: Facts, commands: Command[]): Promise<{ code: RefusedCode; line: string } | null> {
  const open = f.question?.state === "open" ? f.question : null;
  const gone = (q: Question): { code: RefusedCode; line: string } | null => {
    if (q.state === "answered" && q.answer) return { code: "already-answered", line: t("{login} answered this question already. Send hold to stop the work on {ref}.", { login: q.answer.by.login, ref: refOf(f.item) }) };
    if (q.state === "withdrawn") return { code: "not-applicable", line: t("That question on {ref} was withdrawn: {why}.", { ref: refOf(f.item), why: q.withdrawn?.why ?? "" }) };
    return null;
  };
  if (req.questionId !== undefined && open?.id !== req.questionId && answersQuestion(commands)) {
    const asked = await s.question(db, req.questionId);
    const why = asked ? gone(asked) : null;
    if (why) return why;
  }
  // A proposal was read for the head it was made at; a yes after the head moved would run it on code nobody read it for.
  if (open && proposalOf(open) && f.kind === "pr" && open.cause.head !== f.github.head && commands.some((c) => c.word === "yes")) {
    return { code: "not-applicable", line: t("The proposal on {ref} is stale: the pull request changed after it was made. Send your message again.", { ref: refOf(f.item) }) };
  }
  if (!open && ((!f.row.parked && commands.some((c) => c.word === "yes")) || commands.some((c) => c.word === "answer"))) {
    const last = (await s.questions(db, f.item)).at(-1);
    return (last && gone(last)) ?? { code: "not-applicable", line: t("There is no open question on {ref} to answer.", { ref: refOf(f.item) }) };
  }
  return null;
}

/** The event key of what a person said: the surface's reply target when it has one (a replayed request applies once), else a new one. */
const saidKey = (req: Request, fresh: string): string => (req.replyTo ? `request:${req.via}:${req.replyTo}` : `${fresh}:${randomUUID()}`);

/**
 * The id in a message's event key (a `read` job's `message` param, RUN_ID): derived from the surface's reply target when it has
 * one, so a replayed message (a gateway resume, a restart, a second replica) is the same message; else a new one.
 */
const messageId = (req: Request): string =>
  req.replyTo ? `m-${createHash("sha256").update(`${req.via}:${req.replyTo}`).digest("hex").slice(0, 40)}` : randomUUID();

/**
 * Why the sender may not send commands on the repo, or null (the store's refusal). A write refusal whose live check could not
 * read the permission (`permissionError`) says why instead of that the sender has no write access.
 */
async function refusalOf(db: Db, s: RequestStore, o: RequestOptions, login: string, repo: string, at: string): Promise<{ code: RefusedCode; line: string } | null> {
  const r = await s.refusal(db, login, repo, at, o.canWrite);
  if (!r) return null;
  const why = r.noWrite && o.permissionError ? await o.permissionError(repo).catch(() => null) : null;
  return {
    code: r.code,
    line: why ? t("AutoCraft could not read {login}'s write access to {repo} ({why}), so nothing runs.", { login, repo, why }) : r.line,
  };
}

/** What a request acts on before it is read: a refusal of the whole request, a note's people, or the items it names. */
type Gathered =
  | { kind: "refused"; code: RefusedCode; line: string }
  | { kind: "note"; to: string[]; by: By; now: string }
  | { kind: "targets"; targets: Target[]; results: ItemResult[]; by: By; now: string; login: string };

/** The checks every request makes before it reads the text: the core is on, the sender signed in, and each item named is tracked, theirs to command and known. */
async function gather(db: Db, req: Request, s: RequestStore, o: RequestOptions): Promise<Gathered> {
  const no = (code: RefusedCode, line: string): Gathered => ({ kind: "refused", code, line });
  if (!await s.enabled(db)) return no("core-off", t("AutoCraft's new core is not switched on yet."));
  const login = req.actor.login;
  if (!login) return no("not-signed-in", t("Sign in to AutoCraft to send commands."));
  if (o.reviewOnly && !(req.commands?.length === 1 && req.commands[0]!.word === "review" && !req.commands[0]!.investigate)) {
    return no("not-applicable", t("Only a review runs here. Nothing ran."));
  }
  const now = o.now?.() ?? new Date().toISOString();
  // When the person wrote it; the facts and the events are read and stamped now.
  const by: By = { login, at: req.at ?? now, via: req.via };

  // A structured request's text is only recorded: it is no note and names no items.
  const first = req.commands ? null : classifyOf(req.text, o, req.on?.repo);
  if (first?.kind === "note") return { kind: "note", to: first.to, by, now };

  // The items: a list in the text, else the selected rows, else the item the text was written on; on a surface with none, the
  // items free text names (the router reads it with them as its own items).
  const tracked = await s.tracked(db);
  const written = first?.kind === "parsed" && first.items.length ? first.items : req.items.length ? req.items : req.on ? [req.on]
    : first?.kind === "ambiguous" ? refsIn(req.text).slice(0, READ_OWN_MAX) : [];
  if (!written.length) return no("not-found", t("Name the item: write the command on it, or list it after a colon (merge: repo#12)."));
  // The items are counted before any is read or applied, as the surface counted the ones it was given.
  if (o.itemBudget) {
    if (written.length > o.itemBudget.max) return no("not-applicable", t("The command names {n} items; at most {max} at once.", { n: written.length, max: o.itemBudget.max }));
    if (written.length > o.itemBudget.charged) o.itemBudget.spend(written.length - o.itemBudget.charged);
  }
  // Each written item once, in order: refused, or the sender may act on it (`out` null) and its facts are loaded. Only those are
  // read from GitHub when the mirror lacks them, and the reads of several such items wait together.
  const seen: { key: ItemKey; out: ItemResult | null }[] = [];
  for (const w of written) {
    const repo = trackedRepo(tracked, w.repo);
    const key = { repo: repo ?? w.repo.split("/").pop()!, number: w.number };
    if (seen.some((x) => sameItem(x.key, key))) continue;
    if (!repo) { seen.push({ key, out: { item: key, ok: false, code: "not-tracked", line: t("AutoCraft does not track {repo}.", { repo: w.repo }) } }); continue; }
    // A review-only request was checked by its surface: who may ask for it there is the surface's rule, not write access.
    const refusal = o.reviewOnly ? null : await refusalOf(db, s, o, login, repo, now);
    seen.push({ key, out: refusal ? { item: key, ok: false, ...refusal } : null });
  }
  const loaded = await Promise.all(seen.map((x) => (x.out ? null : factsOrRead(db, s, o, x.key, now))));
  const results: ItemResult[] = [];
  const targets: Target[] = [];
  for (const [i, { key, out }] of seen.entries()) {
    const f = loaded[i];
    if (out) results.push(out);
    else if (f && "facts" in f) targets.push({ key, facts: f.facts });
    else if (f) results.push({ item: key, ok: false, ...f });
  }
  if (!targets.length) return no((results[0] as Extract<ItemResult, { ok: false }>).code, results.map((x) => x.line).join(" "));
  return { kind: "targets", targets, results, by, now, login };
}

export async function request(db: Db, req: Request, o: RequestOptions = {}): Promise<RequestResult> {
  const s = { ...STORE, ...o.store };
  const g = await gather(db, req, s, o);
  if (g.kind === "refused") return refused(g.code, g.line);
  if (g.kind === "note") return await noteOn(db, req, s, o, g.to, g.by);
  const { targets, results, by, now, login } = g;

  // A surface that takes a late reply never waits on a model reading: the message is recorded now and its `read` job reads it.
  // Feedback on a plan and an option named by its label need no model and apply at once.
  if (o.replyLater && o.readers !== false && !req.commands && classifyOf(req.text, { ...o, notes: false }, targets[0]!.key.repo).kind === "ambiguous" && !optionAnswer(req, o, targets) && !planFeedback(req, o, targets)) {
    // A copy of a message whose plan change applied already (its plan question is answered now) is not recorded as a new message.
    if (req.replyTo && await s.applied(db, targets[0]!.key, saidKey(req, "said"))) return refused("already-answered", t("This message was applied already. Nothing runs again."));
    const talk = await s.talk(db, login, targets.map((x) => x.key));
    const key = `${MESSAGE_PREFIX}${messageId(req)}`;
    const first = targets[0]!.key;
    // The first item's message holds what the reading needs besides the text.
    const needs = {
      ...(targets.length > 1 ? { items: targets.map((x) => x.key) } : {}), ...(req.replyTo ? { replyTo: req.replyTo } : {}), ...(req.replyAuthor ? { replyAuthor: req.replyAuthor } : {}),
      ...(req.questionId !== undefined ? { questionId: req.questionId } : {}), ...(targets.length === 1 && headOn(req, first) ? { head: req.head! } : {}),
    };
    // The messages and their job in one write; a message recorded already (a replayed request) is not recorded or queued again.
    await s.write(db, async () => {
      if (await s.applied(db, first, key)) return;
      for (const [i, x] of targets.entries()) await s.reduce(db, { item: x.key, at: now, key, kind: "message", by, text: req.text, ...(i === 0 ? needs : {}) });
      await s.queueReading(db, { item: first, key });
    }, [...targets.map((x) => itemDomain(x.key)), JOBS_DOMAIN]);
    const line = talk.state === "busy"
      ? t("Waiting for a Task Runner to read this: {n} calls ahead of yours.", { n: talk.ahead ?? 0 })
      : t("Reading your message.");
    return { kind: "waiting", said: key, talk, line };
  }

  return await applyReading(db, req, by, s, o, targets, results, await readTargets(db, req, s, o, targets), now, saidKey(req, "said"));
}

/**
 * The `read` job of a message (MessageEvent): reads it with the longer waits nobody is held by, applies it as request() would
 * have, and answers with a `reply` event to the message on each item; the first item's reply carries every item's line to the
 * surface's reply target, which gets one reply for the message. A reading that throws is answered too. A message answered
 * already is not read again, and one whose reading applied before the job stopped (a `read:<key>` event) is answered with what
 * it applied and not read again, so a job that resumes after a restart applies it once.
 */
export async function readMessage(db: Db, m: { item: ItemKey; key: string }, o: RequestOptions = {}): Promise<string> {
  const s = { ...STORE, ...o.store };
  const msg = await s.message(db, m.item, m.key);
  if (!msg) return `${m.key}: no such message`;
  if (await s.applied(db, m.item, `reply:${m.key}`)) return `${m.key}: answered already`;
  const items = msg.items?.length ? msg.items : [m.item];
  const req: Request = {
    actor: { login: msg.by.login, githubId: null }, on: items.length === 1 ? items[0]! : null, items, text: msg.text, via: msg.by.via as Surface,
    ...(msg.replyTo ? { replyTo: msg.replyTo } : {}), ...(msg.questionId !== undefined ? { questionId: msg.questionId } : {}), ...(msg.head ? { head: msg.head } : {}),
  };
  const opts: RequestOptions = { ...o, slug: o.slug ?? await s.slug(db), refuseWithoutRunner: true };
  const now = o.now?.() ?? new Date().toISOString();
  const loaded = await s.factsOf(db, items, now);
  const targets: Target[] = items.flatMap((key) => { const facts = loaded.get(itemId(key)); return facts ? [{ key, facts }] : []; });
  const said = `read:${m.key}`;
  let lines: ReplyLine[];
  let command: string | undefined;
  const before = await Promise.all(targets.map(async (x) => ({ item: x.key, was: await s.said(db, x.key, said) })));
  if (before.some((x) => x.was)) {
    // The reading applied before the job stopped: its events say what ran.
    lines = before.map((x) => ({ item: x.item, line: x.was?.line ?? t("Nothing ran on {ref}.", { ref: refOf(x.item) }), ran: x.was?.ran === true }));
  } else {
    try {
      const reading = await readTargets(db, req, s, opts, targets, { waitMs: READ_BACKGROUND_WAIT_MS, takeWaitMs: READ_BACKGROUND_WAIT_MS - READ_TAKE_WAIT_MS });
      // The items as they are once read: the reading took a while.
      const at = o.now?.() ?? new Date().toISOString();
      const again = await s.factsOf(db, targets.map((x) => x.key), at);
      const fresh = targets.map((x) => ({ key: x.key, facts: again.get(itemId(x.key)) ?? x.facts }));
      const r = await applyReading(db, req, { ...msg.by, at }, s, opts, fresh, [], reading, at, said);
      // A question is answered where it was asked: its reply follows nothing.
      if (r.kind === "applied" && !r.reading.commands.every((c) => c.word === "do" && c.form === "read-only")) command = r.reading.commands.map((c) => c.word).join(", ");
      lines = targets.map((x) => {
        const one = r.kind === "applied" ? r.items.find((i) => sameItem(i.item, x.key)) : undefined;
        return { item: x.key, line: (r.kind === "applied" ? one?.line : r.line) || t("Nothing runs."), ran: one?.ok === true };
      });
    } catch (e) {
      console.log(`request: the reading of ${m.key} failed: ${e instanceof Error ? e.message : String(e)}`);
      lines = targets.map((x) => ({ item: x.key, line: t("AutoCraft could not read this message. Nothing runs: send it again."), ran: false }));
    }
  }
  const at = o.now?.() ?? new Date().toISOString();
  // One reply on the surface for the whole message, from the first item.
  const replyTo = msg.replyTo
    ? { via: msg.by.via, ref: msg.replyTo, items: lines, ...(command ? { follow: { login: msg.by.login, command, ...(msg.replyAuthor ? { author: msg.replyAuthor } : {}) } } : {}) }
    : undefined;
  await s.reduceEach(db, lines.map((x, i): ItemEvent => ({ item: x.item, at, key: `reply:${m.key}`, kind: "reply", to: m.key, text: x.line, ...(i === 0 && replyTo ? { replyTo } : {}) })));
  return `${m.key}: read on ${targets.length} item${targets.length === 1 ? "" : "s"}`;
}

/** A PR's base and its repo's default branch, for `applicable`; null for an issue. */
const branchesOf = (f: Facts): { base: string; defaultBranch: string } | null => (f.kind === "pr" ? { base: f.github.base, defaultBranch: f.github.defaultBranch } : null);

/**
 * The open question a proposal becomes on its one item, as its text: the reply with a yes in it, then the confirmation a yes
 * gives (what runs and where it comes back). Null when the item has an open question the item core asked, which a yes answers,
 * or when the commands do not apply to it now.
 */
async function proposalLine(db: Db, s: RequestStore, x: Target, p: NonNullable<Extract<Reading, { kind: "ambiguous" }>["proposal"]>, by: By): Promise<string | null> {
  const f = x.facts;
  const open = f.question?.state === "open" ? f.question : null;
  if (open && !proposalOf(open)) return null;
  const linked = linkedOf(f);
  const offDefault = f.links?.offDefault ?? [];
  if (!applicable(f.row, p.commands, linked, branchesOf(f), offDefault).ok) return null;
  const head = f.kind === "pr" ? f.github.head : null;
  const dry = applyCommands(f.row, p.commands, by, { question: null, head, seenHead: head, live: f.live, author: f.github.author, linked, offDefault, tracked: [...(await s.tracked(db))], reviewed: reviewedOf(f), holds: holdsOf(f), implementationPr: implementationPrOf(f) });
  return dry.line ? `${p.reply} ${t("On yes: {line}", { line: dry.line })}` : p.reply;
}

/** Who a note on one item reaches: the people it names who may read the item, and those it does not go to; or why it is refused. */
async function noteReach(db: Db, req: Request, s: RequestStore, o: RequestOptions, named: string[], by: By): Promise<{ ok: false; code: RefusedCode; line: string } | { ok: true; item: ItemKey; to: string[]; cannot: string }> {
  const no = (code: RefusedCode, line: string) => ({ ok: false as const, code, line });
  const items = req.on ? [req.on] : req.items;
  if (items.length !== 1) return no("not-applicable", t("A note to a person is written on one item."));
  const tracked = await s.tracked(db);
  const repo = trackedRepo(tracked, items[0]!.repo);
  if (!repo) return no("not-tracked", t("AutoCraft does not track {repo}.", { repo: items[0]!.repo }));
  const item = { repo, number: items[0]!.number };
  const refusal = await refusalOf(db, s, o, by.login, repo, by.at);
  if (refusal) return no(refusal.code, refusal.line);
  const f = await factsOrRead(db, s, o, item, by.at);
  if (!("facts" in f)) return no(f.code, f.line);
  // A note reaches only people who may read the item: never a login outside AutoCraft or the repo, nor a viewer on a quiet item.
  const audience = await s.audience(db, repo, named, (await s.quiet(db, [item])).size > 0);
  const cannot = audience.refused.length ? t("{people} cannot read {ref}, so it does not go to them.", { people: peopleText(audience.refused), ref: refOf(item) }) : "";
  if (!audience.to.length) return no("not-applicable", `${cannot} ${t("Nothing is sent.")}`);
  return { ok: true, item, to: audience.to, cannot };
}

const peopleText = (logins: readonly string[]): string => logins.map((x) => `@${x}`).join(", ");

/** A note on one item: stored for the people it names who may read the item (their inbox and a notice), shown in the item's history, never run. */
async function noteOn(db: Db, req: Request, s: RequestStore, o: RequestOptions, named: string[], by: By): Promise<RequestResult> {
  const r = await noteReach(db, req, s, o, named, by);
  if (!r.ok) return refused(r.code, r.line);
  const { item, to } = r;
  const said = saidKey(req, "note");
  // The note's rows and its history event in one write: one that gives up on contention stores neither.
  await s.write(db, async () => {
    await s.note(db, { item, from: by.login, to, text: req.text, at: by.at });
    await s.reduce(db, { item, at: by.at, key: said, kind: "note", by, text: req.text, to, read: { reader: "parser" } });
  }, [itemDomain(item)]);
  return { kind: "noted", said, to, line: [t("Sent to {people}. AutoCraft runs nothing for a note.", { people: peopleText(to) }), r.cannot].filter(Boolean).join(" ") };
}

/**
 * The commands with each `after` resolved for `item`: an empty repo is the item's own, a written `owner/repo` or `repo` the tracked
 * repo it names. A line refusing it when one names no tracked repo. Pure.
 */
export function resolveAfter(commands: readonly Command[], item: ItemKey, tracked: ReadonlySet<string>): { commands: Command[] } | { line: string } {
  const out: Command[] = [];
  for (const c of commands) {
    if (c.word !== "after") { out.push(c); continue; }
    const on: ItemKey[] = [];
    for (const k of c.on) {
      if (!k.repo) { on.push({ repo: item.repo, number: k.number }); continue; }
      const [owner, name] = k.repo.includes("/") ? k.repo.split("/", 2) as [string, string] : [null, k.repo];
      const found = tracked.has(k.repo) ? { repo: k.repo, number: k.number } : trackedDep([...tracked], { owner, name, number: k.number });
      if (!found) return { line: t("AutoCraft does not track {repo}, so {ref} cannot wait for {other}.", { repo: k.repo, ref: refOf(item), other: `${k.repo}#${k.number}` }) };
      on.push(found);
    }
    out.push({ word: "after", on });
  }
  return { commands: out };
}

/**
 * Why `item` cannot wait for the items an `after` names, or null when it can: an item the mirror does not have, an item of a repo
 * that is not public which the sender may not see (`canSee`: they can write to it), or a wait that comes back to the item
 * (itself, or a chain through the open items' waits, the item's earlier `after` replaced by this one). The line names the chain;
 * an item in it of another repo that is not public and that the sender may not see shows as a private repository's item.
 */
export async function afterRefusal(item: ItemKey, row: ItemRow, on: readonly ItemKey[], g: { known: ReadonlySet<string>; publicRepos: ReadonlySet<string>; edges: readonly WaitEdge[] }, canSee: (repo: string) => Promise<boolean>): Promise<string | null> {
  const seen = new Map<string, Promise<boolean>>();
  const hidden = async (k: ItemKey): Promise<boolean> => {
    if (k.repo === item.repo || g.publicRepos.has(k.repo)) return false;
    let can = seen.get(k.repo);
    if (!can) seen.set(k.repo, (can = canSee(k.repo)));
    return !(await can);
  };
  const shown = async (k: ItemKey): Promise<string> => ((await hidden(k)) ? t("a private repository's item") : refOf(k));
  for (const k of on) {
    if ((await hidden(k)) || !g.known.has(refOf(k))) return t("AutoCraft has not read {other}, so {ref} cannot wait for it.", { other: refOf(k), ref: refOf(item) });
  }
  if (on.some((k) => sameItem(k, item))) return t("{ref} cannot wait for itself.", { ref: refOf(item) });
  const earlier = new Set((row.after ?? []).map(refOf));
  const edges = [...g.edges.filter((e) => !(sameItem(e.item, item) && earlier.has(refOf(e.on)))), ...on.map((k) => ({ item, on: k }))];
  const chain = findCycle(edges, item);
  if (!chain) return null;
  return t("{ref} cannot wait for {other}: the waits would come back to it ({chain}).", { ref: refOf(item), other: on.map(refOf).join(", "), chain: (await Promise.all([...chain, item].map(shown))).join(" → ") });
}

/** The commands with each `after` resolved for the item (resolveAfter), or the line refusing one that cannot hold its work (afterRefusal). */
async function checkAfter(db: Db, s: RequestStore, o: RequestOptions, x: Target, commands: readonly Command[], login: string, at: string): Promise<{ commands: Command[] } | { line: string }> {
  const resolved = resolveAfter(commands, x.key, await s.tracked(db));
  if ("line" in resolved) return resolved;
  const on = resolved.commands.flatMap((c) => (c.word === "after" ? c.on : []));
  const why = await afterRefusal(x.key, x.facts.row, on, await s.afterGraph(db, on), async (repo) => (await s.refusal(db, login, repo, at, o.canWrite)) === null);
  return why ? { line: why } : resolved;
}

/** How the message was read, for its item event: the model reading's record, else the reader that read it (the parser for text nobody read closer). */
const readOf = (r: Reading): ReadRecord => r.read ?? { reader: r.kind === "commands" ? r.reader : "parser" };

/** What a model reading adds to each item's line: how the words were read. Nothing for the parser or a skill. */
function readNote(reading: Extract<Reading, { kind: "commands" }>): string {
  if (reading.reader === "parser" || reading.reader === "skill") return "";
  const asked = reading.commands.length > 0 && reading.commands.every((c) => c.word === "do" && c.form === "read-only");
  return asked ? ` ${t("Read from your words as a question.")}` : ` ${t("Read from your words as {commands}.", { commands: reading.commands.map((c) => c.word).join(", ") })}`;
}

/** The quiet items among the targets, read once and only when asked. */
function quietOnce(db: Db, s: RequestStore, targets: Target[]): () => Promise<ReadonlySet<string>> {
  let quiet: Promise<ReadonlySet<string>> | null = null;
  return () => (quiet ??= s.quiet(db, targets.map((x) => x.key)));
}

/** One item's check of the commands, which changes nothing: why it refuses them, or what applying them gives. */
type ItemCheck =
  | { ok: false; code: RefusedCode; line: string }
  | { ok: true; applied: Applied; question: Question | null; seen: string | null; commands: Command[] };

/**
 * Checks the commands on one item as a request applies them, and applies them to a copy of its row (applyCommands is pure): an
 * open question they cannot answer, no runner route for a `do` when the sender waits for the outcome, commands that do not apply.
 * Writes nothing; applyReading records what it gives, previewRequest only shows it.
 */
async function checkItem(db: Db, req: Request, by: By, s: RequestStore, o: RequestOptions, x: Target, asked: Command[], quietOf: () => Promise<ReadonlySet<string>>): Promise<ItemCheck> {
  const { key, facts } = x;
  const row = facts.row;
  // `after`: resolved for this item, and refused when it cannot hold the work (checkAfter).
  const afterCheck = (list: readonly Command[]) => checkAfter(db, s, o, x, list, by.login, by.at);
  let commands = asked;
  if (asked.some((c) => c.word === "after")) {
    const checked = await afterCheck(commands);
    if ("line" in checked) return { ok: false, code: "not-applicable", line: checked.line };
    commands = checked.commands;
  }
  const no = await questionRefusal(db, s, req, facts, commands);
  if (no) return { ok: false, ...no };
  // A review-only request (a Discord review channel) never changes what a maintainer decided: a `review` would answer the open
  // question, resume a held item, drop a merge approval or turn merge or implement work into a review.
  if (o.reviewOnly && (facts.question?.state === "open" || row.parked !== null || row.approved !== null || row.goal === "merge" || row.goal === "implement")) {
    return { ok: false, code: "not-applicable", line: t("{ref} has work or a question a maintainer looks after, so a review is not started from here. Nothing ran.", { ref: refOf(key) }) };
  }
  // An answer to a proposal is checked as the commands it runs, so a yes needs what typing them needs: an `after` it takes from
  // the proposal is refused as a typed one is.
  const open = facts.question?.state === "open" ? facts.question : null;
  const runs = proposalOf(open) && answersQuestion(commands) ? expandAnswer(commands, open) : commands;
  if (runs !== commands && runs.some((c) => c.word === "after")) {
    const checked = await afterCheck(runs);
    if ("line" in checked) return { ok: false, code: "not-applicable", line: checked.line };
  }
  const asks = runs.filter((c): c is Extract<Command, { word: "do" }> => c.word === "do");
  if (asks.length > 0 && o.refuseWithoutRunner === true) {
    const quiet = await quietOf();
    // The route the task would wait on (queuedHold's): a shared runner whose slots are all in use, or the sender's own runner, takes it when one frees.
    const form = asks.some((c) => c.form === "push") ? "push" : "read-only";
    const own = await s.ownRunner(db, by.login, { repo: key.repo, row }, form, quiet.has(itemId(key)));
    const { route } = taskRoute({ kind: "do", requestedBy: by }, { ownRunners: { [by.login]: own }, runner: facts.runner ?? {} });
    if (!route?.ready && route?.why !== "busy") return { ok: false, code: "no-runner", line: noRunnerLine(form, route?.why) };
  }
  const linked = linkedOf(facts);
  const offDefault = facts.links?.offDefault ?? [];
  const ok = applicable(row, runs, linked, branchesOf(facts), offDefault);
  if (!ok.ok) return { ok: false, code: "not-applicable", line: ok.line };
  const question = open;
  const head = facts.kind === "pr" ? facts.github.head : null;
  // The head the person saw is the one a start accepts and records (By.head); a request that gives none accepts and records the
  // head in the facts.
  const seen = facts.kind === "pr" ? headOn(req, key) : null;
  const applied = applyCommands(row, commands, by, {
    question, head, seenHead: seen, live: facts.live, author: facts.github.author, linked, offDefault, tracked: [...(await s.tracked(db))], reviewed: reviewedOf(facts), asker: facts.asker ?? null,
    holds: holdsOf(facts), implementationPr: implementationPrOf(facts), ...(req.replyTo ? { replyRef: req.replyTo } : {}),
  });
  return { ok: true, applied, question, seen, commands };
}

/** One item of a dry run: the commands that would run and the line a real send gives, or why it would be refused. */
export type PreviewItem =
  | { item: ItemKey; ok: true; commands: Command[]; line: string }
  | { item: ItemKey; ok: false; code: RefusedCode; line: string };

/**
 * A dry run's result (previewRequest): the reading and each item's line, the reply an unclear reading gets (with the line a yes
 * would give when it would be proposed), a note's people, or the refusal of the whole request.
 */
export type PreviewResult =
  | { kind: "commands"; reading: Extract<Reading, { kind: "commands" }>; items: PreviewItem[] }
  | { kind: "ambiguous"; reading: Extract<Reading, { kind: "ambiguous" }>; line: string }
  | { kind: "noted"; to: string[]; line: string }
  | { kind: "refused"; code: RefusedCode; line: string };

/**
 * A dry run of request(): the same checks and the same reading (the parser, then Jev, then Haiku only when Jev is unsure), and
 * each item's confirmation or refusal line, with nothing recorded, queued or sent. It never defers the reading (`replyLater`):
 * the caller waits for it.
 */
export async function previewRequest(db: Db, req: Request, o: RequestOptions = {}): Promise<PreviewResult> {
  const s = { ...STORE, ...o.store };
  const g = await gather(db, req, s, o);
  if (g.kind === "refused") return g;
  if (g.kind === "note") {
    const r = await noteReach(db, req, s, o, g.to, g.by);
    if (!r.ok) return { kind: "refused", code: r.code, line: r.line };
    return { kind: "noted", to: r.to, line: [t("This is a note to {people}: it would be sent to them, and AutoCraft runs nothing for a note.", { people: peopleText(r.to) }), r.cannot].filter(Boolean).join(" ") };
  }
  const { targets, results, by } = g;
  const reading = await readTargets(db, req, s, o, targets);
  if (reading.kind === "ambiguous") {
    const one = targets.length === 1 ? targets[0]! : null;
    const line = one && reading.proposal ? await proposalLine(db, s, one, reading.proposal, by) : null;
    return { kind: "ambiguous", reading, line: line ?? reading.reply };
  }
  const note = readNote(reading);
  const items: PreviewItem[] = results.map((x) => (x.ok ? { item: x.item, ok: true, commands: x.commands, line: x.line } : x));
  const quietOf = quietOnce(db, s, targets);
  for (const x of targets) {
    const c = await checkItem(db, req, by, s, o, x, reading.commands, quietOf);
    items.push(c.ok ? { item: x.key, ok: true, commands: c.commands, line: c.applied.line + note } : { item: x.key, ok: false, code: c.code, line: c.line });
  }
  return { kind: "commands", reading, items };
}

/**
 * The instructions this message handed to an issue's open implementation PR (Part.handedTo, set by applyCommands): planned on the
 * PR at once, as a command event with no commands that carries them (CommandEvent.handed), so a fix makes them before it merges.
 */
async function handToPr(db: Db, s: RequestStore, x: Target, by: By, now: string, said: string, text: string): Promise<void> {
  const pr = implementationPrOf(x.facts);
  if (pr === null) return;
  const before = new Set(x.facts.row.parts.filter((p) => p.handedTo === pr).map((p) => p.n));
  const after = await s.facts(db, x.key, now);
  const titles = (after?.row.parts ?? []).filter((p) => p.handedTo === pr && p.state === "planned" && !before.has(p.n)).map((p) => p.title);
  if (!titles.length) return;
  await s.reduce(db, { item: { repo: x.key.repo, number: pr }, at: now, key: `${said}:pr`, kind: "command", by, text, commands: [], handed: titles });
}

/**
 * Applies a reading to the targets, as request() does; `results` holds the items refused before the reading. `said` is the key
 * of each item's command or answer event.
 */
async function applyReading(db: Db, req: Request, by: By, s: RequestStore, o: RequestOptions, targets: Target[], results: ItemResult[], reading: Reading, now: string, said: string): Promise<RequestResult> {
  if (reading.kind === "ambiguous") {
    // The router's reading of a message on one item, beside no question the item core asked, becomes the item's open question:
    // a yes runs exactly its commands.
    const one = targets.length === 1 ? targets[0]! : null;
    const line = one && reading.proposal ? await proposalLine(db, s, one, reading.proposal, by) : null;
    if (one && line !== null) {
      await s.reduce(db, { item: one.key, at: now, key: said, kind: "proposal", by, text: req.text, recommendation: reading.proposal!.commands, line, read: readOf(reading) });
      return { kind: "ambiguous", reading, line };
    }
    // An ambiguous answer runs nothing; it is kept in the history of the question it was meant for.
    for (const x of targets) {
      const q = x.facts.question?.state === "open" ? x.facts.question : null;
      if (q) await s.reduce(db, { item: x.key, at: now, key: said, kind: "answer", by, questionId: q.id, text: req.text, commands: null, ...(reading.yes ? { yes: true as const } : {}), read: readOf(reading) });
    }
    return { kind: "ambiguous", reading, line: reading.reply };
  }

  const note = readNote(reading);
  const quietOf = quietOnce(db, s, targets);
  // Each item has a write of its own, so a failure after one committed leaves it recorded: commandBusyLine then says so.
  let recorded = false;
  try {
    for (const x of targets) {
      const c = await checkItem(db, req, by, s, o, x, reading.commands, quietOf);
      if (!c.ok) { results.push({ item: x.key, ok: false, code: c.code, line: c.line }); continue; }
      const { key } = x;
      const base = { item: key, at: now, key: said, ...(c.seen ? { head: c.seen } : {}), by, text: req.text, commands: c.commands, read: readOf(reading) };
      // The item's event and the PR's, which carries the instructions handed to it, in one write: a stop between them would leave the
      // issue saying the part is on the PR while the PR never got it. Under both items' domains.
      const pr = implementationPrOf(x.facts);
      await s.write(db, async () => {
        await s.reduce(db, c.question && answersQuestion(c.commands) ? { ...base, kind: "answer", questionId: c.question.id } : { ...base, kind: "command" });
        await handToPr(db, s, x, by, now, said, req.text);
      }, [itemDomain(key), ...(pr !== null ? [itemDomain({ repo: key.repo, number: pr })] : [])]);
      recorded = true;
      const v = await s.view(db, key);
      results.push(v ? { item: key, ok: true, commands: c.commands, line: c.applied.line + note, view: v } : { item: key, ok: false, code: "not-found", line: noRecordLine(key) });
    }
  } catch (e) {
    if (recorded && typeof e === "object" && e !== null) (e as AfterRecord).afterRecord = true;
    throw e;
  }
  if (!results.some((x) => x.ok)) return refused((results[0] as Extract<ItemResult, { ok: false }>).code, results.map((x) => x.line).join(" "));
  return { kind: "applied", said, reading, items: results };
}
