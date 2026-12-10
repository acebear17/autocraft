// The agent's side of the core v2 request path (design 7.3): `command` sends the same request() as GitHub, Discord and the
// dashboard, and `get_item` and `my_items` return the same view() as data. Used only while core_v2 is on; imports nothing from
// src/workflow.
import { previewRequest, request, type RequestOptions } from "../../commands/request.ts";
import type { Command, Request, RequestResult } from "../../commands/contract.ts";
import { entryOfCommand, skillCommands, skillsFor, stepsText, type SkillArgs } from "../../commands/skill.ts";
import { loadFacts } from "../../item/facts.ts";
import { commandText, commandsText } from "../../item/line.ts";
import { openQuestionsFor, itemsOfLogin, unreadNotes } from "../../data/item/index.ts";
import { view, views } from "../../item/view.ts";
import { itemId, type ItemKey, type View } from "../../item/contract.ts";
import { loadItems } from "../../data/mirror/index.ts";
import { loadQuiet } from "../../data/security/index.ts";
import { agentRunsOfCalls, runsOf } from "../../data/task/index.ts";
import type { Db } from "../../db/index.ts";
import { t } from "../../i18n/index.ts";
import { historyFor } from "../api/v2/common.ts";
import { visibleTo } from "../api/visible.ts";
import { itemRunnerReasons } from "../api/v2/runners.ts";
import type { User } from "../types.ts";

const refOf = (k: ItemKey): string => `${k.repo}#${k.number}`;

/** A view as the data an agent reads: the fields every surface shows, with the open question and what a yes runs. */
export function viewData(v: View, staff = false): Record<string, unknown> {
  return {
    item: refOf(v.item), kind: v.kind, state: v.label, line: v.line, delayed: v.delayed, goal: v.goal, fullReview: v.fullReview, weight: v.weight,
    people: v.people,
    question: v.question ? { id: v.question.id, kind: v.question.kind, text: v.question.text, yes: v.question.yesLine, options: v.question.options } : null,
    parts: v.parts, task: v.task, queue: v.queue, wait: v.wait ? { resource: v.wait.resource, text: v.wait.text, ...(staff && { order: v.wait.order }) } : null, link: v.link ? refOf(v.link) : null,
    ...(v.plan && { plan: { revision: v.plan.rev, head: v.plan.head, current: v.plan.current, ...v.plan.plan } }), planned: v.planned,
    ...(v.investigation && { investigation: { task: v.investigation.taskId, head: v.investigation.head, ...v.investigation.investigation } }),
    history: historyFor(v.history, staff).slice(-10),
  };
}

/** One try of the shown task, as get_item gives it to operators and maintainers: `transcript` is null before the try made a model call. */
type TryData = { try: number; runner: string | null; claimedAt: string; endedAt: string | null; transcript: string | null };

/**
 * The tries of a task, oldest first, each with the dashboard link of its transcript: the agent run of its latest model call
 * (remote_calls.run_id), as the item page's "Transcript of try N" links it; live while the try runs.
 */
async function triesOf(db: Db, taskId: number, link: (path: string) => string): Promise<TryData[]> {
  const runs = await runsOf(db, taskId);
  const agentRuns = await agentRunsOfCalls(db, runs.map((r) => r.callId));
  return runs.map((r) => {
    const run = r.callId === null ? undefined : agentRuns.get(r.callId);
    return { try: r.try, runner: r.runner?.login ?? null, claimedAt: r.claimedAt, endedAt: r.endedAt, transcript: run === undefined ? null : link(`/agents/${run}/transcript`) };
  });
}

/**
 * `get_item`: the view, or null when AutoCraft has no row for the item. A quiet item shows a viewer its state only. Operators and
 * maintainers, who may read transcripts, also get the shown task's tries with their transcript links (`link` makes a dashboard
 * path a URL), and the running try's link in the header. Staff also get `runners`: for each queued model task, whether each Task
 * Runner login its route considers takes it now and why not. `head`: a pull request's head in the mirror (null for an issue), which
 * `command` and `run_skill` take back as the head the user saw.
 */
export async function getItemV2(db: Db, user: User, item: ItemKey, o: { link: (path: string) => string }): Promise<{ header: string; data: Record<string, unknown> } | null> {
  const v = await view(db, item, { waits: true });
  const ref = refOf(item);
  if (!v) return null;
  const staff = user.role === "operator" || user.role === "maintainer";
  if (!staff && (await loadQuiet(db, [ref])).has(ref)) return { header: `${ref}: ${v.label}`, data: { item: ref, kind: v.kind, state: v.label } };
  const ask = v.question ? ` ${t("{ref} waits for an answer. Show your user the recommendation; send \"yes\" with command only if they agree, or what they want instead.", { ref })}` : "";
  const runners = staff ? await itemRunnerReasons(db, item) : [];
  // The head the user sees, to send back with a command on it (Request.head): a start accepts that head.
  const head = v.kind === "pr" ? (await loadItems(db, [item], "pr")).get(itemId(item))?.head_oid ?? null : null;
  const data = { ...viewData(v, staff), head, ...(runners.length && { runners }) };
  const wait = v.wait ? ` ${v.wait.text}${staff && v.wait.order ? ` ${v.wait.order}` : ""}` : "";
  if (!staff || !v.task) return { header: `${ref}: ${v.line}${wait}${ask}`, data };
  const tries = await triesOf(db, v.task.id, o.link);
  const live = tries.findLast((x) => x.endedAt === null && x.transcript !== null);
  const transcript = live ? `\n${t("Transcript of try {n} (live): {url}", { n: live.try, url: live.transcript! })}` : "";
  return { header: `${ref}: ${v.line}${wait}${ask}${transcript}`, data: { ...data, task: { ...v.task, tries } } };
}

/** `my_items`: the open questions addressed to the user, the notes to them they have not read, and the user's own open items, newest first. */
export async function myItemsV2(db: Db, user: User): Promise<{ header: string; data: Record<string, unknown> }> {
  const [asked, noteRows] = await Promise.all([openQuestionsFor(db, user.login), visibleTo(db, user).then((repos) => unreadNotes(db, user.login, repos))]);
  const keys = await itemsOfLogin(db, user.login, ["idle", "working", "waiting", "asking", "parked"], 500);
  const [askedViews, openViews] = await Promise.all([views(db, asked.map((q) => ({ repo: q.item.repo, number: q.item.number }))), views(db, keys)]);
  const login = user.login.toLowerCase();
  const mine = [...openViews.values()].filter((v) => v.label !== "Not started" && [v.people.startedBy, v.people.approvedBy, v.people.heldBy].some((p) => p?.toLowerCase() === login));
  const titles = await loadItems(db, [...askedViews.values(), ...mine].map((v) => v.item), "card");
  const row = (v: View) => ({ item: refOf(v.item), title: titles.get(itemId(v.item))?.title ?? null, state: v.label, line: v.line, weight: v.weight });
  const notes = noteRows.slice(0, 25).map((x) => ({ item: refOf(x.item), from: x.from, text: x.text, at: x.at }));
  const data = { mine: mine.slice(0, 25).map(row), mineTotal: mine.length, askedOfYou: [...askedViews.values()].map(row), notesToYou: notes, notesTotal: noteRows.length };
  const n = data.askedOfYou.length;
  const noted = noteRows.length ? ` ${noteRows.length === 1 ? t("1 unread note to your user.") : t("{n} unread notes to your user.", { n: noteRows.length })}` : "";
  return { header: `${n} item${n === 1 ? "" : "s"} waiting for your user's answer; ${data.mine.length} of their ${mine.length} open items.${noted}`, data };
}

/**
 * `command`: the same request() as every other surface, on one item or on a list as the dashboard's selected rows. `question`: the id
 * get_item gave with the recommendation your user read. `dryRun`: the same checks and reading, and what would run, with nothing
 * sent. `head`: on one item, the pull request's head get_item gave, the one the user saw (Request.head). `ro`: tests replace the store.
 */
export async function sendCommandV2(db: Db, user: User, o: { items: ItemKey[]; text: string; question?: number; head?: string; dryRun?: boolean }, ro: RequestOptions = {}): Promise<string> {
  const req: Request = {
    actor: { login: user.login, githubId: null },
    on: o.items.length === 1 ? o.items[0]! : null,
    items: o.items.length > 1 ? o.items : [],
    text: o.text,
    via: "agent",
    ...(o.question !== undefined ? { questionId: o.question } : {}),
    ...(o.head !== undefined && o.items.length === 1 ? { head: o.head } : {}),
  };
  return o.dryRun ? await agentPreview(db, user, req, ro) : await agentRequest(db, user, req, ro);
}

/**
 * run_skill: one registry entry with its arguments, applied as the command tool applies text, with no reading, on each of the
 * items: one request per repo, as an item's own repo completes a short reference in the arguments. `ok: false`: the skill or its
 * arguments are not valid, and nothing was sent. `dryRun`: what it would run, with nothing sent. `head`: as sendCommandV2's.
 */
export async function runSkillV2(db: Db, user: User, o: { items: ItemKey[]; skill: string; head?: string; dryRun?: boolean } & SkillArgs, ro: RequestOptions = {}): Promise<{ ok: true; text: string } | { ok: false; line: string }> {
  const byRepo = new Map<string, ItemKey[]>();
  for (const i of o.items) byRepo.set(i.repo, [...(byRepo.get(i.repo) ?? []), i]);
  const reqs: Request[] = [];
  for (const [repo, items] of byRepo) {
    const got = skillCommands(o.skill, o, repo);
    if (!got.ok) return got;
    reqs.push({ actor: { login: user.login, githubId: null }, on: items.length === 1 ? items[0]! : null, items: items.length > 1 ? items : [], text: got.text, commands: got.commands, via: "agent", ...(o.head !== undefined && o.items.length === 1 ? { head: o.head } : {}) });
  }
  const send = o.dryRun ? agentPreview : agentRequest;
  if (reqs.length === 1) return { ok: true, text: await send(db, user, reqs[0]!, ro) };
  // A repo whose request fails gets its own line and the next repo still runs: the repos before it have applied already.
  const lines: string[] = [];
  for (const req of reqs) {
    const repo = (req.on ?? req.items[0]!).repo;
    try {
      lines.push(await send(db, user, req, ro));
    } catch (e) {
      console.error(`mcp run_skill on ${repo}: ${(e as Error).stack ?? e}`);
      lines.push(t("{repo}: a server error stopped this request (it is logged); some of its items may have run already, so check them with get_item before sending it again.", { repo }));
    }
  }
  return { ok: true, text: lines.join("\n") };
}

/**
 * The options of an agent's request: its user's write check and why that check could not read the permission, and a `do` no
 * runner can take soon is refused at once.
 */
const agentOptions = (user: User, ro: RequestOptions): RequestOptions => ({
  ...ro, canWrite: (repo) => user.canWrite(repo), permissionError: async (repo) => (await user.permissionError?.(repo)) ?? null, refuseWithoutRunner: true,
});

/** `ro`: tests replace the store. */
async function agentRequest(db: Db, user: User, req: Request, ro: RequestOptions = {}): Promise<string> {
  // A tool call has no channel for a later answer: the agent waits for the reading. Its sender waits for the outcome.
  const result: RequestResult = await request(db, req, agentOptions(user, ro));
  if (result.kind !== "applied") return result.line;
  return result.items.map((r) => (r.ok && r.view.line && !r.line.includes(r.view.line) ? `${r.line}\n${r.view.line}` : r.line)).join("\n");
}

/** Whether the commands approve the merge, so the work comes back only at a blocker. */
const approvesMerge = (commands: Command[]): boolean =>
  commands.some((c) => c.word === "merge" || ((c.word === "implement" || c.word === "plan") && c.thenMerge === true));

/**
 * A dry run as text: that nothing was sent, the commands in order with who read them and each one's tasks, then each item's
 * line as a real send gives it (no view line: nothing changed). An unclear reading gives the reply a real send gives.
 */
async function agentPreview(db: Db, user: User, req: Request, ro: RequestOptions = {}): Promise<string> {
  const p = await previewRequest(db, req, agentOptions(user, ro));
  const head = t("Dry run: nothing was sent.");
  if (p.kind === "refused") return `${head} ${t("A real send is refused: {line}", { line: p.line })}`;
  if (p.kind === "noted") return `${head}\n${p.line}`;
  const modelRead = (by: string | undefined): string =>
    by === "jev" || by === "haiku" ? ` ${t("A model read your words; a real send reads them again and may read them differently.")}` : "";
  if (p.kind === "ambiguous") return `${head}${modelRead(p.reading.read?.reader)}\n${t("A real send runs nothing and replies: {line}", { line: p.line })}`;
  const { commands, reader } = p.reading;
  const merging = approvesMerge(commands);
  const runs = p.items.some((x) => x.ok);
  const lines = [
    `${head}${modelRead(reader)}`,
    runs
      ? t("A real send runs, in this order: {commands} (read by: {reader}).", { commands: commandsText(commands), reader })
      : t("A real send is refused, so nothing runs. It reads as, in this order: {commands} (read by: {reader}).", { commands: commandsText(commands), reader }),
    ...commands.map((c, i) => {
      const e = entryOfCommand(c);
      return `${i + 1}. ${commandText(c)}: ${e ? stepsText(e, merging) : t("runs the open question's recommendation, as get_item shows it")}`;
    }),
    ...(merging ? [t("The merge is approved: the work comes back only at a blocker.")] : []),
    ...p.items.map((x) => `${refOf(x.item)}: ${x.ok ? x.line : t("refused: {line}", { line: x.line })}`),
  ];
  return lines.join("\n");
}

/**
 * run_skill with no skill: the skills that fit the item as it is now, with their arguments and an example each. Null when
 * AutoCraft has no row for the item.
 */
export async function skillsV2(db: Db, item: ItemKey, now = new Date().toISOString()): Promise<string | null> {
  const [f, v] = await Promise.all([loadFacts(db, item, now), view(db, item)]);
  if (!f) return null;
  const ref = refOf(item);
  const fits = skillsFor(f);
  const asked = f.question?.state === "open"
    ? [t("{ref} waits for an answer: a skill sent now answers its open question, unless it only sets the weight, holds or backlogs the item, takes it over, updates it or asks about it. get_item shows the recommendation.", { ref })]
    : [];
  return [
    `${ref}: ${v?.line ?? f.row.state}`,
    ...asked,
    t("Skills that fit {ref} now ({n}): send run_skill with the item, the skill and its arguments (on the command line: autocraft skill <item> <skill> [--instructions T] [--parts 1,3] [--merge]). Add dry_run (--dry-run) to see what one would run without sending it.", { ref, n: fits.length }),
    ...fits.map((x) => {
      const example = JSON.stringify({ skill: x.entry.name, ...x.example });
      return `- ${x.entry.name}: ${t(x.entry.summary)} ${x.args.length ? t("Arguments: {args}.", { args: x.args.join(", ") }) : t("No arguments.")} ${t("Example: {example}", { example })}`;
    }),
  ].join("\n");
}
