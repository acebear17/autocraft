// Help pages: Get started, Overview, Commands, After a command, Workflows, Examples, Who can do what, Keyboard.
import { Fragment, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowLeftIcon, CaretRightIcon } from "@phosphor-icons/react";
import { t } from "../../../../src/i18n/index.ts";
import { COMMANDS, CONTROLS, ENTRY_LABEL, HELP_COMMANDS, WEIGHT_HELP, type HelpCommand } from "../../../../src/commands/vocab.ts";
import type { Entry } from "../../../../src/commands/parsed.ts";
import type { QuestionKind } from "../../../../src/item/contract.ts";
import type { ViewProps } from "../../registry/types";
import { modules } from "../../registry";
import { MessageSample } from "../../ui/molecules/MessageSample";
import { StepFlow, type FlowRow } from "../../ui/molecules/StepFlow";
import { useQuery } from "../../api/client";

/** What to type after the `@` in a GitHub comment: the app's mention name or slug; a placeholder until it is known or without an app. */
function useMention(): string {
  const { data } = useQuery("mention", (api) => api.mention());
  return data?.mention ?? "app";
}

const MAIN = HELP_COMMANDS.filter((c) => !c.more);
const MORE = HELP_COMMANDS.filter((c) => c.more);
/** The questions an approved item comes back with, as the item core asks them (QuestionKind). */
const BLOCKERS: Partial<Record<QuestionKind, string>> = {
  decision: "A review names a decision about scope, policy or architecture.",
  "author-work": "The author added work beyond what was approved.",
  "failed-twice": "A step failed twice at the same commit.",
  cannot: "Only a person can go on: a required human review, a protected file the fix needs, an approver who lost write access, or a base branch that is not the default branch.",
};
const ITEM = "app#803";
/** Commands whose example ends in the person's own words: an item written after them would be part of the words, so it goes after a colon. */
const FREE_WORDS: ReadonlySet<string> = new Set(["fix", "ask-author"]);

/** Phrasings the parser reads, with the command each one runs. */
const WORKS: [string, () => string][] = [
  ["looks good, can you merge it please", () => "merge"],
  ["yes except 3", () => t("yes, without finding 3")],
  ["drop the second one", () => "drop 2"],
  ["merge once CI is green", () => t("merge; it only merges on green CI anyway")],
  ["close, it's a dupe of #12", () => "close as duplicate of #12"],
  ["fix the UV seam normals and add a test for empty meshes", () => t("does what the words say; on an item approved for merge, it then merges on green CI")],
  ["fix the UV seam normals but don't merge", () => t("does what the words say, then comes back to you with one recommendation")],
  ["implement: store the setting per document", () => t("implements the issue with your words as instructions, then comes back to you")],
  ["keep the old export and add the header behind an option", () => t("on an issue whose plan waits for you: writes the plan again with your changes and comes back with it")],
];
/** Phrasings that run nothing, with why. */
const NOT_RUN: [string, () => string][] = [
  ["maybe merge it?", () => t("A question or maybe never runs.")],
  ["merge after Friday's release", () => t("A condition AutoCraft can't check. At most it suggests a command.")],
  ["don't fix 2", () => t("A negation never runs. Write drop 2.")],
];

const PAGES = [
  { id: "tutorial", title: () => t("Get started") },
  { id: "start", title: () => t("Overview") },
  { id: "commands", title: () => t("Commands") },
  { id: "after", title: () => t("After a command") },
  { id: "workflows", title: () => t("Workflows") },
  { id: "examples", title: () => t("Examples") },
  { id: "roles", title: () => t("Who can do what") },
  { id: "keyboard", title: () => t("Keyboard") },
];

const Code = ({ children }: { children: ReactNode }) => <code className="code rounded bg-ink/[0.07] px-1 py-0.5 text-[0.9em]">{children}</code>;

function Part({ title, children, id }: { title: string; children: ReactNode; id?: string }) {
  return (
    <section id={id} aria-label={title} className="flex flex-col gap-1.5 border-t border-line pt-4">
      <h2 className="text-md font-semibold">{title}</h2>
      {children}
    </section>
  );
}

const STEP_WORDS = { review: "Review", fixup: "Fix-up", implement: "Implement", merge: "Merge" } as const satisfies Record<Entry, string>;
/** The steps a command runs, in order; with `merge`, the merge follows the steps. */
const stepsFor = (entry: Entry, merge: boolean): string[] => {
  const steps: Entry[] = merge && entry !== "merge" ? [entry, "merge"] : [entry];
  return steps.map((s) => t(STEP_WORDS[s]));
};
const arrow = (names: string[]) => names.join(" → ");
const first = (word: string) => word.split(" ")[0]!;

function Page({ id, children }: { id: string; children: ReactNode }) {
  const i = PAGES.findIndex((p) => p.id === id);
  const next = PAGES[i + 1];
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4 text-md leading-relaxed">
      <Link to="/help" className="inline-flex h-11 w-fit items-center gap-1.5 rounded text-sm text-ink/70 hover:text-ink">
        <ArrowLeftIcon aria-hidden /> {t("Help")}
      </Link>
      <h1 className="text-xl font-semibold">{PAGES[i]!.title()}</h1>
      {children}
      {next && (
        <Link to={`/help/${next.id}`} className="mt-2 flex min-h-12 items-center justify-between rounded-lg border border-line px-3 text-md hover:bg-ink/[0.04]">
          <span>
            <span className="text-sm text-ink/70">{t("Next:")} </span>
            {next.title()}
          </span>
          <CaretRightIcon aria-hidden className="text-ink/60" />
        </Link>
      )}
    </div>
  );
}

function Start() {
  const mention = useMention();
  return (
    <Page id="start">
      <p>{t("AutoCraft reviews, fixes, implements and merges issues and pull requests. It classifies everything new on its own. It does more only when a maintainer sends a command, except small and medium bug fixes, which it handles itself.")}</p>
      <Part title={t("Connect a Task Runner")}>
        <p>
          {t("Model work runs on Task Runners: maintainers' own machines, on their own subscription. Run")} <Code>autocraft login</Code> {t("on yours, then pick what it takes on the")}{" "}
          <Link to="/runner" className="rounded text-accent-ink underline underline-offset-2">
            {t("Runner page")}
          </Link>
          .
        </p>
        <p>{t("Without one, your work waits for another runner that takes it. Home shows how many there are.")}</p>
        <p>{t("When no Task Runner can take work you start or approve, AutoCraft's reply says why and links the setup page. Work that waits for one later says so once, on the item's page and in its Discord thread.")}</p>
      </Part>
      <Part title={t("Link Discord")}>
        <p>
          {t("Link your Discord account on the Runner page, so")} <Code>@AutoCraft</Code> {t("and")} <Code>/autocraft do</Code> {t("act as you.")}
        </p>
        <p>{t("Once linked, the Verify button in the server's contributor role channel gives you the contributor role when you have a merged pull request.")}</p>
      </Part>
      <Part title={t("Where to type commands")}>
        <ul className="flex list-disc flex-col gap-1 pl-5">
          <li>
            {t("GitHub: a comment that starts with the app's name,")} <Code>{`@${mention} ${COMMANDS[1]!.example}`}</Code>
          </li>
          <li>
            {t("Discord: mention the bot in a watched channel:")} <Code>{`@AutoCraft ${COMMANDS[1]!.example} ${ITEM}`}</Code>.{" "}
            {t("Reply to a message that names items with")} <Code>@AutoCraft review</Code> {t("to act on all of them. AutoCraft answers in a thread, where a command that names no item acts on the thread's items.")}{" "}
            <Code>{`/autocraft do text:${COMMANDS[1]!.example}: ${ITEM}`}</Code> {t("does the same with a private answer.")}{" "}
            {t("Reply to a message with")} <Code>@AutoCraft status</Code> {t("for the status of the items it names, or name items after it; anyone may ask.")}
          </li>
          <li>{t("Your agent: the AutoCraft tools take the same words.")}</li>
          <li>{t("This app: the message box on an item's page, or the command bar on Items after ticking items.")}</li>
        </ul>
      </Part>
    </Page>
  );
}

function Surfaces({ c }: { c: HelpCommand }) {
  const mention = useMention();
  const dt = "text-ink/70";
  // ask is answered on GitHub, on Discord and on the item's page; on Discord the item comes first, as the question runs to the end.
  const ask = c.word === "ask";
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
      <dt className={dt}>GitHub</dt>
      <dd className="min-w-0 break-words">
        <Code>{`@${mention} ${c.example}`}</Code>
      </dd>
      <dt className={dt}>Discord</dt>
      <dd className="min-w-0 break-words">
        <Code>{ask ? `@AutoCraft ask ${ITEM} ${c.example.replace(/^ask\s+/, "")}` : FREE_WORDS.has(c.word) ? `@AutoCraft ${c.example}: ${ITEM}` : `@AutoCraft ${c.example} ${ITEM}`}</Code>
      </dd>
      {!ask && (
        <>
          <dt className={dt}>{t("Agent")}</dt>
          <dd className="min-w-0 break-words">“{`${c.example}: ${ITEM}`}”</dd>
        </>
      )}
      <dt className={dt}>{t("App")}</dt>
      <dd className="min-w-0 break-words">{t("{word} in the message box on the item's page", { word: c.example })}</dd>
    </dl>
  );
}

function Commands() {
  return (
    <Page id="commands">
      <p>{t("The same words work everywhere. Combine them in one message.")}</p>
      <nav aria-label={t("Commands")} className="flex flex-wrap gap-1.5">
        {MAIN.map((c) => (
          <a key={c.word} href={`#cmd-${first(c.word)}`} className="code inline-flex h-11 items-center rounded border border-line px-2.5 text-sm hover:bg-ink/[0.06]">
            {c.word}
          </a>
        ))}
      </nav>
      {MAIN.map((c) => (
        <Part key={c.word} id={`cmd-${first(c.word)}`} title={c.usage}>
          <p>{t(c.does)}</p>
          {c.entry && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
              {c.entry === "merge" ? (
                <>
                  <dt className="text-ink/70">{t("Unstarted PR")}</dt>
                  <dd>{arrow(stepsFor("merge", true))}</dd>
                </>
              ) : (
                <>
                  <dt className="text-ink/70">{t("Runs")}</dt>
                  <dd>{arrow(stepsFor(c.entry, false))}</dd>
                  <dt className="text-ink/70">{t("With merge")}</dt>
                  <dd>{arrow(stepsFor(c.entry, true))}</dd>
                </>
              )}
            </dl>
          )}
          <p className="text-sm">
            <span className="text-ink/70">{t("Comes back:")} </span>
            {t(c.back)}
          </p>
          <Surfaces c={c} />
        </Part>
      ))}
      <Part title={t("Weight")}>
        <p>{t("Add a weight anywhere in a command to order the queues. Heavier goes first.")}</p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
          {WEIGHT_HELP.map((w) => (
            <Fragment key={w.word}>
              <dt className="code">{t(w.word)}</dt>
              <dd>{t(w.weight)}</dd>
            </Fragment>
          ))}
        </dl>
        <p>
          <Code>fix-up and merge, urgent</Code>. {t("On a started item the word alone changes it:")} <Code>@&lt;app&gt; urgent</Code>.
        </p>
      </Part>
      <Part title={t("Combining")}>
        <p>
          <Code>fix-up and merge</Code>, <Code>implement and merge</Code>, <Code>review and plan</Code>, <Code>review and implement</Code>, <Code>fix 1, drop 2, then merge</Code>, <Code>fix the export normals, then merge</Code>, <Code>review and fix the export normals</Code>.
        </p>
      </Part>
      <Part title={t("Writing normally")}>
        <p>{t("Ordinary phrasing works too. These run:")}</p>
        <ul className="flex flex-col gap-2">
          {WORKS.map(([said, does]) => (
            <li key={said}>
              <MessageSample tone="ok" note={`→ ${does()}`}>
                <Code>{said}</Code>
              </MessageSample>
            </li>
          ))}
        </ul>
        <p>
          <Code>land it</Code>, <Code>park it</Code>, <Code>carry on</Code>, <Code>ask the author</Code> {t("mean merge, backlog, resume and ask author.")}
        </p>
        <p>{t("These don't run:")}</p>
        <ul className="flex flex-col gap-2">
          {NOT_RUN.map(([said, why]) => (
            <li key={said}>
              <MessageSample tone="bad" note={why()}>
                <Code>{said}</Code>
              </MessageSample>
            </li>
          ))}
        </ul>
        <p>{t("A message with not, maybe or a question mark never runs as written. The phrases don't merge yet, not yet and not now still hold. When nothing runs, AutoCraft says what it understood.")}</p>
      </Part>
      <Part title={t("Several items")}>
        <p>
          {t("On Discord and in an agent, write them inline:")} <Code>merge app#803 app#19</Code>, {t("or as a list after a colon:")} <Code>merge, urgent: app#803 #19</Code>. {t("A bare number takes the repo before it. Each item gets its own answer line. A GitHub comment acts only on the item it is written on.")}
        </p>
        <p>
          {t("In this app, tick the items on Items, or paste text with refs or links into its search box to list exactly those items and tick them with Select all, then write only the command's words in the command bar:")} <Code>review and merge</Code>.
        </p>
      </Part>
      <Part title={t("More commands")}>
        {MORE.map((c) => (
          <p key={c.word}>
            <Code>{c.usage}</Code>: {t(c.does)} <Code>{c.example}</Code>
          </p>
        ))}
      </Part>
      <Part title={t("Controls")}>
        <p>{t("Buttons for what a command word does not cover. The agent has them as commands too.")}</p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
          {CONTROLS.map((c) => (
            <Fragment key={c.control}>
              <dt className="font-semibold">{t(c.name)}</dt>
              <dd>{t(c.short)}</dd>
            </Fragment>
          ))}
        </dl>
      </Part>
    </Page>
  );
}

function After() {
  return (
    <Page id="after">
      <Part title={t("The confirmation")}>
        <p>{t("Every accepted command gets one line back, the same on every surface. It says what runs next, who sent it, and ends with how to halt it.")}</p>
        <p className="rounded border border-line bg-sunken px-3 py-2 text-sm">{t("Fixing 1 and 2, then merging when CI is green (approved by mira, 09:31 UTC). Reply hold to halt.")}</p>
      </Part>
      <Part title={t("On GitHub")}>
        <p>{t("One status comment per started item, and per open item in repos that are On, edited in place when its state changes: the state in a few words, who started and approved it, its place in the merge queue, the numbered findings, the open question and, last, the commands that fit its state.")}</p>
      </Part>
      <Part title={t("Following progress")}>
        <p>{t("Each item page starts with its state line: what AutoCraft does now, or what it waits for and what ends the wait. Below it is the chat with AutoCraft: what people said on every surface and AutoCraft's replies, one row per task it ran, and the open question last, with its numbered findings and what a yes runs. The message box under the chat takes commands, answers, questions and notes. The GitHub tab shows the item's text and conversation; Events lists everything that happened, with each task's tries and cost.")}</p>
        <p>{t("Home lists the questions for you, notes people wrote to you, the items that wait longer than expected, the repos and what runs now. The Home entry in the sidebar counts your questions and unread notes.")}</p>
        <p>{t("The Work queue shows the tasks running and waiting. The Landing queue page shows when the queued pull requests land: each repo's landing queue, car by car, with who queued each pull request, the landing estimate of each car and filters for your own pull requests.")}</p>
      </Part>
      <Part title={t("When AutoCraft asks you")}>
        <p>{t("AutoCraft asks one question with one recommendation, with the findings numbered, on the item's page and in its status comment on GitHub. The question reaches whoever started the item, whoever approved its merge and the people who wrote in its chat; anyone with write access to the repo may answer.")}</p>
        <MessageSample tone="asks">{t("Recommendation: Fix 1 and 2, then merge. Reply to go ahead: fix 1 and 2, then merge when CI is green.")}</MessageSample>
        <ul className="flex list-disc flex-col gap-1 pl-5">
          <li>
            <Code>yes</Code>, <Code>lgtm</Code>, <Code>proceed</Code>, <Code>go ahead</Code>: {t("runs the recommendation. If it ends in a merge, the answer also approves the merge.")}
          </li>
          <li>
            <Code>merge</Code>: {t("runs the recommendation, whatever it fixes first, then merges.")}
          </li>
          <li>
            {t("Or say what you want instead:")} <Code>fix 1, drop 2, then merge</Code>, <Code>fix the export normals, then merge</Code>, <Code>review</Code>, <Code>close</Code>, <Code>hold</Code>.
          </li>
          <li>{t("Anything unclear runs nothing as written. AutoCraft reads it as the part below says.")}</li>
        </ul>
        <p>{t("It comes back to you when:")}</p>
        <ul className="flex list-disc flex-col gap-1 pl-5">
          <li>{t("the steps are done and the merge is not approved;")}</li>
          <li>{t("the item reaches a blocker (below), approved or not.")}</li>
        </ul>
      </Part>
      <Part title={t("Merge approval")}>
        <ul className="flex list-disc flex-col gap-1 pl-5">
          <li>
            <Code>merge</Code> {t("asks AutoCraft to get the item merged, alone or with a start command. So does a yes to a recommendation that ends in a merge.")}{" "}
            <Code>merge</Code> {t("alone skips the full review: a final check of the code runs while CI runs.")} <Code>review and merge</Code> {t("reviews it in full first.")}
          </li>
          <li>{t("An approved item enters the merge queue when no step is left, CI is green or adds no new failures, and GitHub can merge it.")}</li>
          <li>{t("AutoCraft makes every fix the merge needs: the review's blocking findings, red CI with new failures, and conflicts. Small findings within the pull request's purpose that the full review recommends fixing are fixed before the merge too. Other findings go to follow-up issues and never hold the merge.")}</li>
          <li>{t("The merge queue lands pull requests in cars: each car stacks the waiting pull requests on the default branch or on the car before it, and CI runs once for the car. A car lands only when CI passed on that exact commit, and every pull request keeps its own commits. Cars are named by their place in landing order, with their integration pull request: car 1 (#130) lands first.")}</li>
          <li>{t("A red default branch stops no merge: a pull request merges when its CI adds no failing test of its own.")}</li>
          <li>{t("The approval stays through AutoCraft's own fixes and through a hold. It ends with backlog or close, and when the approver loses write access.")}</li>
          <li>{t("An approved item comes back only where AutoCraft cannot get to the merge:")}</li>
        </ul>
        <ol className="list-decimal pl-6 text-sm">
          {Object.entries(BLOCKERS).map(([k, text]) => (
            <li key={k}>{t(text)}</li>
          ))}
        </ol>
        <p className="text-sm">{t("At a blocker the approval stays. A yes resumes the plan.")}</p>
        <p className="text-sm">{t("New commits from the author after the approval are reviewed first, and the approval stays. Fixes, answers to review or CI, a merge of the base branch and small adjustments go on to the merge; the item comes back only when the review finds the commits beyond what was approved. A merge of the base branch that leaves the pull request's own changes as they were keeps the earlier review.")}</p>
        <p className="text-sm">{t("If AutoCraft changed code after the approval or the automatic rule approved the merge, a model reviews the change before the merge, and after it only what the merge landed beyond that review. Its findings become follow-up issues; a blocking finding with a class (regression, off-purpose, security or data loss) starts a fix, on a shared Task Runner or the approver's.")}</p>
      </Part>
      <Part title={t("Messages AutoCraft can't read")}>
        <ul className="flex list-disc flex-col gap-1 pl-5">
          <li>{t("Plain commands run as written. A model reads the rest: first a small classifier, then, when it is unsure, a model on a free Task Runner of someone who opted in, or on your own when none is free.")}</li>
          <li>{t("A clear reading runs. The confirmation line ends with the command it read from your words.")}</li>
          <li>{t("Otherwise AutoCraft replies with the command it thinks you meant and runs nothing. Send that command to run it.")}</li>
          <li>{t("A message that says not to, hedges, asks a question or sets a condition never runs this way, except a hold.")}</li>
          <li>{t("When the classifier is unsure and no Task Runner is free, AutoCraft also proposes a command and runs nothing.")}</li>
          <li>{t("In this app and on Discord the message shows at once, and the reading's result arrives as AutoCraft's reply to it.")}</li>
        </ul>
      </Part>
      <Part title={t("Holding and resuming")}>
        <ul className="flex list-disc flex-col gap-1 pl-5">
          <li>
            <Code>hold</Code> {t("ends all work on the item at once, its place in a car included. AutoCraft keeps off it and shows who holds it. It works on any open item, started or not.")}
          </li>
          <li>
            {t("On their own,")} <Code>stop</Code>, <Code>pause</Code>, <Code>wait</Code>, <Code>hold on</Code>, <Code>not yet</Code> {t("mean the same. In a longer message that asks for something else they run nothing.")}
          </li>
          <li>
            <Code>resume</Code>, <Code>continue</Code>, <Code>yes</Code> {t("on a held item go on with its plan, merge approval included, in the name of whoever wrote it. If the author pushed commits meanwhile, AutoCraft reviews them first.")}
          </li>
          <li>{t("Any other command starts the item again as usual.")}</li>
        </ul>
      </Part>
    </Page>
  );
}

/** One flow per starting point; the person's command first, the points where AutoCraft asks marked. */
function flows(): { title: string; note?: string; rows: FlowRow[] }[] {
  const ends = (approved: string): FlowRow => [
    { when: t("Merge approved"), text: approved, kind: "done" },
    { when: t("Not approved"), text: t("one recommendation"), kind: "asks" },
  ];
  return [
    {
      title: t(ENTRY_LABEL.review),
      note: t("A review that finds the pull request incomplete or wrong asks its author at once, with the findings, and waits for their push; one that asks whether the change is wanted at all comes to you first."),
      rows: [{ text: "review", kind: "you" }, { text: t("Model review of the pull request") }, ends(t("Fix the blocking findings, merge when CI is green"))],
    },
    {
      title: t("Review (issues)"),
      note: t("The review reads the issue and the code and recommends one next step. With review and implement, AutoCraft plans and implements the issue when the review recommends it, without asking."),
      rows: [
        { text: "review", kind: "you" }, { text: t("Model review of the issue against the code") },
        { text: t("one recommendation: implement, close, ask the reporter, or backlog"), kind: "asks" },
      ],
    },
    {
      title: t("Review and plan (issues)"),
      note: t("Answer yes or implement to build it as planned, implement and merge to approve the merge too, or reply with changes: the plan is written again and comes back."),
      rows: [
        { text: "review and plan", kind: "you" }, { text: t("Model review of the issue against the code") },
        { text: t("Implementation plan: approach, files, tests, risks and size") },
        { text: t("the plan, with implement as the recommendation"), kind: "asks" },
      ],
    },
    { title: t(ENTRY_LABEL.fixup), note: t("With findings listed already, the review step is skipped."), rows: [{ text: "fix-up", kind: "you" }, { text: t("Review, when nothing is found yet") }, { text: t("Fix what the review found") }, ends(t("Merge when CI is green"))] },
    {
      title: t(ENTRY_LABEL.implement),
      note: t("The new pull request is an item of its own: questions about the work are asked there, and the issue links to it."),
      rows: [{ text: "implement", kind: "you" }, { text: t("Follow the issue's plan, or write the plan first") }, { text: t("Write the change and its tests in a new pull request") }, { text: t("Review the pull request and fix its blocking findings") }, ends(t("Merge when CI is green"))],
    },
    {
      title: t(ENTRY_LABEL.merge),
      note: t("No full review; the approval is the command itself."),
      rows: [{ text: "merge", kind: "you" }, { text: t("Final check of the code while CI runs") }, { text: t("Fix conflicts and red CI") }, { text: t("Merge in the next car of the merge queue, once CI passes on the car"), kind: "done" }],
    },
    {
      title: t("Automatic, for everything new"),
      note: t("Only small and medium bug fixes and infra changes from contributors with a good merge history, in repos where automatic work is on, while a Task Runner that opted in for the repo can review them. Everything else waits for a maintainer's command."),
      rows: [
        { text: t("Classify: kind, size, duplicates, priority") },
        { text: t("Final check of the code while CI runs") },
        { text: t("Fix conflicts and red CI") },
        [{ when: t("All clear"), text: t("Merge"), kind: "done" }, { when: t("Needs a person"), text: t("one question, in nobody's inbox; any maintainer may answer it, and take makes the item theirs"), kind: "asks" }],
      ],
    },
  ];
}

function Workflows() {
  return (
    <Page id="workflows">
      <p>{t("A command picks where the item enters. Every merge waits for CI that is green or adds no new failures, and goes only into the default branch.")}</p>
      {flows().map((f) => (
        <Part key={f.title} title={f.title}>
          {f.note && <p className="text-sm">{f.note}</p>}
          <StepFlow label={t("Steps of {flow}", { flow: f.title })} rows={f.rows} />
        </Part>
      ))}
      <Part title={t("At any step")}>
        <p>{t("A blocker stops the item and asks, even when it is approved.")}</p>
      </Part>
    </Page>
  );
}

/** A worked example: numbered steps, each a sentence with an optional message under it. */
function Story({ title, steps }: { title: string; steps: { text: ReactNode; said?: string; tone?: "ok" | "asks" | "neutral" }[] }) {
  return (
    <Part title={title}>
      <ol className="flex list-decimal flex-col gap-3 pl-6">
        {steps.map((s, i) => (
          <li key={i} className="flex flex-col gap-1.5 pl-1">
            <span>{s.text}</span>
            {s.said && <MessageSample tone={s.tone ?? "ok"}>{s.said}</MessageSample>}
          </li>
        ))}
      </ol>
    </Part>
  );
}

function Examples() {
  const mention = useMention();
  const by = (who: string, typed: string) => (
    <>
      <span className="font-semibold">{who}:</span> <Code>{typed}</Code>
    </>
  );
  return (
    <Page id="examples">
      <Story
        title={t("A contributor's bug fix")}
        steps={[
          { text: t("A contributor with a good merge history opens a 40-line bug fix. Nobody types anything.") },
          { text: t("AutoCraft checks the code for blocking problems while CI runs, and finds none.") },
          { text: t("CI is green. AutoCraft merges it, then reviews the merged change, because the automatic rule merged it.") },
          { text: t("Another time the check names a decision about the change's scope. AutoCraft asks one question on the item. Nobody started it, so the question is in nobody's inbox; maintainers find it with the Needs answer status on Items."), said: t("Needs answer: the fix also changes the export format. Keep that change, or drop it?"), tone: "asks" },
          { text: <>{by("mira", `@${mention} take`)} {t("Mira now owns the item: its questions reach her, and its merge approval is hers.")}</> },
        ]}
      />
      <Story
        title={t("A review with findings")}
        steps={[
          { text: by("mira", `@${mention} review`), said: t("Reviewing, then coming back with a recommendation (started by mira, 09:31 UTC). Reply hold to halt.") },
          { text: t("The review finds three problems. Nothing is fixed yet: the merge is not approved.") },
          { text: t("AutoCraft asks:"), said: t("Recommendation: Fix 1 and 2, then merge."), tone: "asks" },
          { text: by("mira", "drop 2, merge"), said: t("Dropping 2, fixing 1, then merging when CI is green (approved by mira, 10:02 UTC). Reply hold to halt.") },
          { text: t("AutoCraft fixes 1, waits for green CI and merges in Mira's name. It changed code after the approval, so it reviews the merged change.") },
        ]}
      />
      <Story
        title={t("A normal reply read by the model")}
        steps={[
          { text: t("AutoCraft has asked: Fix 1 and 2, then merge.") },
          { text: by("mira", `@${mention} sure thing, just get the export bug sorted and land it`) },
          { text: t("That is not a plain command, and the classifier is unsure. A model on Mira's Task Runner reads it as fix 1, merge.") },
          { text: t("The classifier is sure of that reading, and the message has no but, if or question. So it runs:"), said: t("Fixing 1, then merging when CI is green (approved by mira, 10:02 UTC). Reply hold to halt. Read from your words as `fix 1, merge`.") },
          { text: t("Had she written land it once you've sorted the export bug, it would not run. AutoCraft would reply with the command to send instead.") },
        ]}
      />
    </Page>
  );
}

function Roles() {
  const rows: [string, string[]][] = [
    [t("Viewer"), [t("Reads items, Work queue, Landing queue, Agents, Stats, Prompts, Environments, Repos and Downloads."), t("Sends no commands.")]],
    [t("Maintainer (write access on the repo)"), [t("Starts, answers, approves the merge, holds, resumes and closes any item in that repo."), t("Writes notes to people on an item, and asks the model about it."), t("Turns the repo's automatic work on or off, approves Fix red main, edits the repo's guidance for reviews, resumes paused steps and releases outside authors' items."), t("Connects a Task Runner.")]],
    [t("Operator"), [t("Everything a maintainer can, on every repo where they have write access."), t("Admin: users and access, health, instance settings, inference, storage, GitHub App, Discord and limits.")]],
    [t("Outside contributor"), [t("Sees the status of their own issues and pull requests.")]],
  ];
  return (
    <Page id="roles">
      <p>{t("Every action is logged with who did it: “approved by mira”, “held by jonas”.")}</p>
      {rows.map(([who, can]) => (
        <Part key={who} title={who}>
          <ul className="flex list-disc flex-col gap-1 pl-5">
            {can.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </Part>
      ))}
    </Page>
  );
}

function Keyboard() {
  const all = [
    { id: "search", keys: "/", label: t("Search"), group: t("Anywhere") },
    { id: "help", keys: "?", label: t("Keyboard shortcuts"), group: t("Anywhere") },
    { id: "rail", keys: "[", label: t("Toggle sidebar"), group: t("Anywhere") },
    ...modules.flatMap((m) => m.commands ?? []),
  ];
  const groups = [...new Set(all.map((c) => c.group))];
  return (
    <Page id="keyboard">
      <p>{t("Press ? anywhere for this list.")}</p>
      {groups.map((g) => (
        <Part key={g} title={g}>
          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
            {all
              .filter((c) => c.group === g)
              .map((c) => (
                <Fragment key={c.id}>
                  <dt>{c.label}</dt>
                  <dd>
                    <Code>{c.keys}</Code>
                  </dd>
                </Fragment>
              ))}
          </dl>
        </Part>
      ))}
    </Page>
  );
}

export function HelpView({ params }: ViewProps) {
  return (
    <div className="h-full overflow-y-auto">
      <HelpPage page={params.page} />
    </div>
  );
}

function HelpPage({ page }: { page?: string }) {
  if (page === "start") return <Start />;
  if (page === "commands") return <Commands />;
  if (page === "after") return <After />;
  if (page === "workflows") return <Workflows />;
  if (page === "examples") return <Examples />;
  if (page === "roles") return <Roles />;
  if (page === "keyboard") return <Keyboard />;
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4 text-md leading-relaxed">
      <h1 className="text-xl font-semibold">{t("How to use AutoCraft")}</h1>
      <p>{t("Tell AutoCraft what to do with an issue or pull request: on GitHub, in Discord, from your agent or here. The words are the same everywhere.")}</p>
      <ul className="divide-y divide-line rounded-lg border border-line bg-panel">
        {PAGES.map((p) => (
          <li key={p.id}>
            <Link to={`/help/${p.id}`} className="flex min-h-12 items-center justify-between rounded px-3 hover:bg-ink/[0.04]">
              {p.title()}
              <CaretRightIcon aria-hidden className="text-ink/60" />
            </Link>
          </li>
        ))}
      </ul>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 rounded-lg border border-line bg-raised px-3 py-3 text-sm">
        {MAIN.map((c) => (
          <Fragment key={c.word}>
            <dt className="code font-semibold">{c.word}</dt>
            <dd>{t(c.short)}</dd>
          </Fragment>
        ))}
      </dl>
    </div>
  );
}
