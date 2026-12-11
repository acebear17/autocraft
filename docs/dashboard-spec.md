# Dashboard: specification

## Purpose

The tracked repositories hold tens of thousands of open issues and pull requests, and hundreds more arrive every day. AutoCraft classifies every item, carries the items maintainers start to merge, and asks a person only for a decision a person must make.

**The bottleneck is human judgement, not tokens or build time.** The dashboard exists mainly so that maintainers see what waits for their answer and answer it quickly, with enough context to decide and no walls of text. Its second job is to show progress and cost, so maintainers can trust the process and operators can tune it.

## Readers

| Reader | Device | Wants |
|---|---|---|
| Operator | Phone first, sometimes desktop | Answer questions in bursts; see whether the run is on track; manage access, settings and the instance |
| Maintainers | Desktop and phone | Start and answer items in the repos they can write to; see what merged or closed and why |
| Viewers | Any | Read only: progress, answers and their outcomes; no commands; no internal fields (see Accounts and access) |

Every reader signs in with GitHub. See [Accounts and access](#accounts-and-access).

## Principles

1. **Your own items come first.** Home opens with the questions for the reader and the notes written to them.
2. **One recommendation per item.** One question, its numbered parts and what a yes runs, answered in one text box that takes yes or any command.
3. **Bulk work is a selection.** Pasting a list of items is a filter like any other; a command goes to the ticked rows, each item separately.
4. **No page loads everything.** Lists page on the server with a cursor and keep their query in the URL, so a link reproduces the view.
5. **Plain words.** Labels say what things are ("Waiting for author", "Needs answer"), not internal stage names. Every state sentence comes from the server's `view()`; no page draws a state of its own.
6. **Never name the reference applications or their vendors.** Say "the reference app".

## Data

Read from the database, SQLite or Postgres (`src/schema.sql` and `src/schema.pg.sql`, opened with `src/db.ts`). Mirror tables (`repos`, `items`, `comments`, …) are filled by `autocraft-server sync` and GitHub's webhooks; work tables are written by the item core, the other pipeline steps and the dashboard. Schema changes are migrations in `src/db.ts` and keep existing rows.

A person's starts and answers live in the item tables: `item_state` (one row per open item: state, goal, whether a full review comes first, weight, parts, who started it and who approved the merge, the wait or hold), `questions` (each question with its recommendation and answer), `item_events` (every state change, with who, where and the sentence people read), `item_notes` (notes people wrote to each other on an item) and `effects` (writes to make, such as a close as a person). `view(item)` reads them for every surface. See docs/pipeline.md, Starting and answering and Item states.

Open items count by their label (Not started, Working, Waiting, Waiting for author, Needs answer, On hold, Backlog). Done counts start at `settings.tracking_started_at`, set when the database is first opened (the earliest repo sync, or that moment), and split into merged by AutoCraft, closed by AutoCraft and closed by others.

## Pages

The rail lists Home, Landing queue, Overview, Items, Work queue, Agents and Stats for everyone; Runner for operators and maintainers; a Reference group (Prompts, Environments, Downloads, Audit log); an Admin group (Users and access, Repos, Health, Instance settings, Inference, Storage, GitHub App, Discord, Limits), where Repos shows to everyone and the other pages to operators; and Help. A page the reader may not open is left out, and so is a group with no page left.

The project picker at the top of the rail (in the phone's navigation drawer) lists every repo the reader may see, and "All projects". The pick is kept in the browser and narrows the scoped pages only: Home, Overview, Items, Work queue, Landing queue and Stats. A scoped page keeps its project in its URL (`?repo=`), so a copied link shows the same list; opening a link with `?repo=X` shows X and leaves the pick as it is. The server applies the project only on routes marked `scoped` (`x-autocraft-scope`), and only to hide more. Pages reached by their own link, settings and every write show every repo the reader may see.

### Home (`/`)

One response, `GET /api/v2/home`, in this order:

- A Task Runner line that links to the Overview page: "0 Task Runners connected · Set up a Task Runner" (that part links to the Runner page), or how many Task Runners are connected (each runner credential with a fresh status, so one person's several runners each count) and how many calls they run (runner counts for operators and maintainers only).
- **Needs your answer**: the open questions in the reader's inbox, up to 20, each with its item and state line. The rail's Home entry counts them together with unread notes.
- **Notes to you**: unread notes written to the reader, with who wrote them and when (shown only when there are some). A note leaves the inbox when the reader opens its item.
- **Waiting longer than expected**: items whose wait is past its bound, up to 20.
- **Repositories**: per repo, how many items are queued to merge, working, asking and waiting; each links to Items for that repo.
- **Running now**: the running tasks with their item, kind, Task Runner (staff only) and start.
- One line of counts per label.

Problems of the instance (breakers, limits, sync, workers) are on Health, not on Home.

### Overview (`/overview`)

Whether AutoCraft is healthy or stuck, from one response, `GET /api/v2/overview`, in six cards (one column on a phone, two or three on a
wide screen). It reads again when its live topics move and every 15 seconds, for the numbers that change only with time. Each number
links to the list behind it; a part only operators and maintainers may see says so to other readers.

- **Capacity**: the connected Task Runners (links to Runner), their call slots in total, in use now and on average over the last hour
  and 24 hours (the overlap of the runner model calls with each window), the same per model family the runner reports (Claude,
  Codex); the model calls waiting for a slot and the oldest wait (links to Agents). Runners and slots: operators and maintainers.
- **Flow of work**: items working, waiting, needing an answer and on hold, each with its oldest item and how many have not changed
  for 2 hours; the waiting ones per wait kind; and the stuck count (working, waiting and asking items unchanged for 2 hours). The
  counts link to Items with `autocraft:`, `wait:` and `unmoved:2h` searches.
- **Throughput** (last 24 hours): PRs merged by AutoCraft (a person started or approved it) and by hand, per hour as columns and per
  repo (links to Items' merged PRs of the repo); approval to merge p50 and p90; reviews, fix-ups and implementations that ended done
  (links to Agents).
- **Landing queues**, per repo with a queue (links to its Landing queue page): PRs queued, cars in CI and about how many minutes the last has
  left, cars rebuilt in 24 hours by reason (default branch moved outside the queue, a PR left, a PR was ejected, no check reported,
  the car below ended), and the car CI jobs and runs still queued more than 10 minutes, each named.
- **AutoCraft queues**: tasks queued and running (links to Agents), pipeline jobs running against the job ceiling, pending GitHub
  writes and the oldest, the GitHub write budget used per identity and owner in the last hour against its limit (operators and
  maintainers), the jobs that failed in the last hour per step (links to Pipeline's failed jobs), tripped breakers (links to
  Pipeline).
- **Service** (operators and maintainers): runner copies (the leader and its standbys), database connections against the limit and
  the writer-lock wait p50 from the runner's latest scale reading, build and workspace pods in use against their slots (links to
  Environments and Workspaces), and when the leading runner copy started (a deploy or a failover).

`g o` opens it. The CLI and MCP `overview` return the same response.

### Items (`/items`)

One list over every tracked item of the visible repos, each row with its label and state line from `view()` (`GET /api/v2/items?q=&label=&repo=&kind=&mine=&cursor=&limit=`, 50 rows a page with a cursor; the browser never holds more than the pages it showed). The query grammar is `src/core/item-query.ts`; the query is the URL (`/items?q=is:open+label:bug`). `wait:ci,runner` lists the waiting items by what they wait on, and `unmoved:2h` the working, waiting, asking and held items whose item has not been updated for that long (the Overview links to both).

- **Quick views** (operators and maintainers): Needs you (`is:open is:asked`, the default), Mine (`is:open is:mine`) and All (`is:open`), each with its count. Viewers start at `is:open`.
- **Search box.** Text with item references in it (`repo#n`, `owner/repo#n`, GitHub issue or pull request links) lists exactly those items, so a pasted list is a filter like any other (its other words are dropped, qualifiers kept); other text lists the items whose title holds it. Pasting never sends a command.
- **Filters** (a panel, closed by default): Common searches (New, Hot, Discord, Bugs, Ready, Working, Waiting, Duplicates), Repository, Type, Status (the labels) and Sort. Active qualifiers show as removable chips; qualifiers the server did not apply are listed as not applied.
- **Rows.** The item (`ItemRef`), its facts (asks you, no Task Runner, the label and step, priority, duplicate, size, CI, comments, Discord mentions, the linked item, labels), the state sentence, Delayed when the wait is past its bound, the author and the time. Layout: ui-design.md, Items.
- **Selection and commands.** People who may send commands tick rows, or "Select all in this result" (across pages). The command box ("Command for selected items") sends the typed words for the ticked items to `POST /api/v2/request`, the same call as every surface, up to 200 items at once; each item gets its own result line. Each item, and 1 for a message with no list, counts against the login's command-item budget of 120 a minute with a burst of 200, shared with the MCP command tools: after a 200-item "Select all", the next send waits about 100 seconds and gets a 429 until then. "Review all" and "Merge all" send `review` (an issue's check, a pull request's review) and `merge` (into the merge queue) for the ticked items with one press.
- `open=<repo>/<n>` opens the item beside the list; on phones a row opens the item's page.

### Item (`/items/<repo>/<n>`, and beside the Items list)

One item pane. It reads the item (`GET /api/v2/items/<repo>/<n>`: `view()`'s label and state line, the open question, the numbered parts, the linked item, the head, whether the reader may act here and whether a model can read what they write now), its log (`GET /api/v2/items/<repo>/<n>/events?before=&limit=`) and, on its own tab, its GitHub side (`GET /api/v2/items/<repo>/<n>/github`).

- **Chat.** The label and state line; what people said on every surface, each with AutoCraft's confirmation line, refusal or reply, and Withdraw on a message whose work still waits for a Task Runner (its sender or an operator: the queued work is cancelled and the item is planned again; work already running cannot be withdrawn); one work row per task; GitHub activity folded; the open question last, with its numbered parts (marking those that block the merge) and what a yes runs. A page holds at most 100 entries; older ones load on request.
- **Composer**, for readers who may act: one box that sends `POST /api/v2/request` (a command, an answer, a question to the model, or a note to a person). It says what a plain command runs before it is sent, and whether a model can read free text now.
- **Events.** Every entry oldest first, filtered by People, AutoCraft or GitHub, bookkeeping folded, with the item's cost; a task unfolds its tries. Operators and maintainers see a task's summary and reply, a run's error and the link to its transcript; viewers see the lines without them. A line that names a repo hidden from the reader is left out.
- **GitHub.** The item's text and conversation as the mirror has them, with the CI summary of a pull request's head.
- **Duplicates.** The items the duplicate check paired with this one as duplicates (`duplicates` in the item read; `main` marks the one kept as the main item of its pair), behind an "n duplicates" marker after the state line. A quiet pull request among them is left out for a reader without internals.
- A request's result names the event key of what the person said (`said`), and the log's entry for it carries the same key, so the page replaces its own copy of the message with the stored one.
- A note to the reader leaves their inbox (Home, the rail's count, the agent's `my_items`) when the page shows it: the page sends `POST /api/v2/items/<repo>/<n>/notes/read` once the note is in view. Reading the item has no side effects.
- A pull request's page sends its head back with a request, so a start accepts the head the reader saw.
- A quiet pull request is veiled for a reader without internals, on this page and in every list: they see its number, kind and label only, and its log is empty. Veiling is an allow-list: only the fields named for veiled rows are sent.

`/authors/<login>` opens Items.

### Work queue (`/queue`)

`GET /api/v2/agents` and `GET /api/v2/queue` (for the count line only): **Tasks**, the running and queued tasks. Under them one line counts the PRs queued to merge, says when the next car lands and links to the Landing queue page. Read only.

### Landing queue (`/landing-queue`)

`GET /api/v2/queue`: when the queued PRs land. The page reads the queue; its one write is Add, below. `/merge-train` (with its query, so `?repo=` links keep their repo), `/merge-queue` and `/batches` redirect here; `g m` opens it.

Why this name: the page was called Merge train, but another code host names one of its features "merge trains", and our rules forbid other companies' product and feature names, so the page and the mechanism it shows are described in our own words: each repo's landing queue, whose cars land on the default branch in turn. No trademark register search can be run from here, so a plain description was picked rather than a coined name. Internal names keep `train` (the `merge-train` module and folder, `src/merge/train`, the `train` field of the Overview response, the `train-check:` health check ids and the `merge-train-*` audit actions), since people do not read them.

- **Add** (for whoever runs a repo): a button beside the filters that opens an overlay with one large box to paste PR links or `repo#12` refs into, one or many, split on spaces, commas or lines (`#12` alone when the reader runs one repo). It lists the PRs it read and what it could not; one press sends `merge` for all of them through `POST /api/v2/request`, as a typed command: it approves each merge and queues it, and a PR nobody started goes straight to the merge queue. The reply says what ran, or why nothing did.
- Filters, kept in the URL: All or Mine (PRs the reader queued or wrote), one repo (`?repo=`), and words in the title, the number or a login.
- Per repo with entries, a line with its cars, the PRs waiting, when the last car lands and the red cars, then one list grouped by car, from the one that lands next. A car's head has its state icon, what it waits on ("Waits on build (~14:39), then test"), a short bar from its CI start to its late estimate, and its landing estimate ("~14:41 · in 3 min", the late estimate in its tip); a red car, and every car built on it, does not land as it is. The head opens the car's times, integration PR, checks and timeline. Under it each PR is one row: number, title, who queued it (the merge rule when no one did), and a red main or refused mark.
- **Next car**: the queued PRs in no car, with when the next car leaves and lands, or why it has no time yet.
- **Recently landed and ejected**, folded per repo: the last three landed cars with their PRs and timeline, and the PRs ejected in the last day with the reason.
- The landing estimates come from the check times of the repo's last 20 landed cars (`src/merge/landing.ts`); MCP `list_merge_queue` and `merge queue` give the same.
- Repos with nothing queued share one line at the end.

### Agents (`/agents`)

`GET /api/v2/agents`: **Running**, **Waiting** and **Recently finished** (the last 50) tasks, each with its item, kind, state or outcome, Task Runner and who asked for it; for operators and maintainers also **Task Runners**, each with its running tasks and its cost over 24 hours. Cost a Task Runner did not report shows as "cost not reported", never as zero.

The transcript pages are for operators and maintainers of a repo the run touches. Each try in an item's Events links to its transcript ("Transcript of try N"). `get_item` (and `autocraft item`) gives the same readers the same links for the item's current task, the running try's live.

A transcript reads as a thread: the model's own text turns in full, and everything else folded to one line each that a button opens: each tool call with its result as one row (the tool, its main argument such as the file, command or pattern, and how its result came out: line count, error, or running), thinking (with its first words), session and other events, and a subagent's whole run as one row that opens to its own thread. Expand all and Collapse all act on the rows shown; rows that arrive later start folded, so a live transcript grows below without moving.

A run's transcript (`/agents/<run>/transcript`, operators and maintainers of a repo the run touches; `GET /api/agents/<run>/transcript`) shows the run's newest stored transcript, or, without one, the events the call's Task Runner sent while the call ran (`POST /api/remote/live` under the lease, in batches about every 2 seconds, at most 8 MiB per run). The page reads them once and then only what came after its cursor (`?after=`), adding to what it shows with no refresh, marked Running until the run ends and Ended after. It follows them while the run runs or while a stored transcript may still come. On an instance with a transcript store, the stored transcript replaces them; without a store they are the run's transcript, kept for a week. The event count is a polite live region, so a screen reader hears only the count. Task Runners send these events from 1.5.6 on; a running call on an older one says "This Task Runner does not send live events."


### Stats (`/stats`)

One page from `GET /api/progress`, `GET /api/v2/stats`, `GET /api/v2/stats/headline`, `GET /api/v2/stats/cost` and `GET /api/v2/stats/rates`, with a link to Downloads:

- **Last 7 or 30 days** (UTC days, today last): PRs merged and how many of them AutoCraft carried (a person started or approved it); PRs with a review task that ended; issues whose implement task pushed; the backlog change (items created minus items closed) with the open count now; merged per day, by AutoCraft and by others.
- Tiles: open now (and when tracking began), done by AutoCraft (merged and closed), closed by others.
- **Open items**: the open items by label, with the share started.
- **Closed or merged since tracking began**: merged by AutoCraft, closed by AutoCraft, closed by others, with counts and shares.
- **Items closed or merged per hour, by anyone**: the last 24 hours, with how many AutoCraft did.
- **By repo**: a sortable table (cards on phones); repo names link to Items for that repo.
- **Work of the last 7 days**: per task kind, how many tasks ended and how (pushed, replied, nothing to do, needs decision, failed, cancelled) and the tries lost to infrastructure; staff also see the cost, and how many turns reported none.
- **Inference cost** (operators and maintainers): a 7, 30 or 90 day period; tiles for spend (and calls that reported no cost), calls and tokens; spend per UTC day stacked by step (the default) or by model (the four with the most spend, the rest as other steps or other models); cost per call by step (over the calls that reported a cost; "not reported" when none did); input and output tokens by step; a table by model, by step or by repo with calls, input, output, cache read, cache write and spend.
- **Details**, folded: model calls per step per hour (last 24 hours) or day (last 7 days), one chart per step with a dot on buckets with failed calls, and the totals as a table. Read only while open.

Charts are drawn by the app (no chart library) and give their numbers as text beside them.

### Main CI (`/main-ci`)

Linked from Stats. Each tracked repo's default branch (`GET /api/main-ci`): its state, the failing checks, since when it is red, the likely culprit, the head, the update time and what AutoCraft does about it. Chips filter by state and repo (`?state=`, `?repo=`). Read only.

### Runner (`/runner`) and Connect (`/connect`)

Runner is for operators and maintainers. With no Task Runner it shows the setup guide; otherwise the status of the reader's Task Runners (online, quota used in the 5-hour and weekly windows), the approval of pending Task Runner logins (`?runner=CODE`, the link `autocraft login` prints), **My settings**, Discord linking and agent tokens.

**My settings** (`PUT /api/me/settings`) decide what the reader's Task Runner takes: only what they start, or anything they may run (narrowed by repo and task kind); Fix red main on their runner (per repo or all), which lets it take a repo's red-main fixes even when it takes only what they start; the share of the 5-hour and weekly quota to keep; Interactive slots (other users' questions and Discord replies at once; 0 takes none); and whether their runner shows on the shared runner list. Each Task Runner's row sets its own **Max calls at once** (`POST /api/runners/settings`; 1 to 64, 4 until set): the most calls that runner runs together.

Connect (`/connect`, `/connect/setup`) holds the Overview (My settings, Task Runners, MCP Connector) and the Setup guide; viewers see only the MCP Connector.

### Prompts (`/prompts`)

Every prompt of the registry by stage, each with its base text and history (`GET /api/prompts`), the comments AutoCraft posts on GitHub, and each repo's guidance. Editing (`POST /api/prompts/:id`, with a check, rollback and a switch to the release default) is for those `mayEditBasePrompts` allows; each edit is a revision with its author. A Jev prompt is edited in its own form (instructions and criteria).

### Environments (`/envs`) and Workspaces (`/workspaces`)

Concept and trust rules: [pipeline.md](pipeline.md#build-environments-and-tasks). One card per environment (operators also see disabled ones) with its state and slots in use, and folds for details and settings, workspaces, caches and recent tasks.

- **Environments**: one card per environment (everyone sees enabled ones; operators also see disabled ones): label, kind, Online / Offline / Disabled, a Paused badge with the worker's reason, a Confidential badge, slots in use of total, the machine (os, arch, cpus, memory, disk, display, GPU), toolchains, worker version and last seen. Operators add an environment (id, label, kind, slots, confidential), edit label, slots, enabled and confidential, and rotate the key. Confidential (set only by an operator) means the environment takes the security lane's private tasks and no PR code (operations.md, Confidential environments). The key appears once in the response, with a Copy button, and is never listed again (`POST /api/envs`, `PUT /api/envs/:id`, `POST /api/envs/:id/rotate-key`; audited).
- **Caches** (`GET /api/envs/caches`, everyone signed in; keys of repos the viewer cannot see are left out): one tab at a time (`?caches=nodes|placement|mirror`), each with its count and a warning icon when something in it needs attention. Repositories: the published warm version (Up to date, Behind main, Old toolchain image, Not built), size, nodes holding it, warm target, coverage when not a pipeline repo, and the last warm build with its state, summary and task link. Nodes: Reporting or Stale with the status time, disk use bar, warm bytes, keys held (Older version, Not placed here), pending keys with the reason, bad blobs, agent error. Placement: per key, its nodes with holds it / older version / not yet. Crate mirror: the git allowlist, when it was read and the environments that use it. Details in operations.md (Caches report).
- **Recent tasks**: newest first, filtered on the server by state, environment and repo, read by keyset cursor (`GET /api/tasks?state=&env=&repo=&cursor=`). Tasks of repos the viewer cannot see are left out. A task opens a detail panel (a bottom sheet on phones): steps with network mode, exit code and duration, summary, the log tail (plain text, labelled as output from the build environment) and artifacts with download links (PNG shown as a thumbnail). Operators cancel a queued or active task (`POST /api/tasks/:id/cancel`; audited).
- **Summary**: queued and running tasks and free slots (`GET /api/build/summary`).


Settings navigation group; everyone signed in opens the page, for repos they can see. The list (`GET /api/workspaces?state=live|all&cursor=`, newest first, keyset-paged) shows per workspace the repo and commit, state, the item of its first session (`ItemRef`), node, how the target started (the warm version copied, or "started cold: <why>"), age and the cost of its sessions' model calls. Live is the default; All adds ended and failed ones (`?show=all`). Above the list, operators and maintainers see Agent builds (`GET /api/agent-builds`, 403 for viewers, who do not see the block): the agent build share's slots in use of the total and free (its note says each user may use at most the per-user cap "unless an operator set a limit for that user"), the viewer's own limits of build pods at once and live workspaces ("Your limits", each number marked "an operator's limit for you" only when an operator set that one; the other is the instance setting), each user's live agent workspaces by state with badges for their builds running and waiting, and the line of waiting builds in order with how long each has waited; another user's workspace is named only to operators. A workspace opens `/workspaces/<id>` (`GET /api/workspaces/:id`): the header facts (commit, app, state and since when, node, warm start, error), the sessions (who they ran for, outcome, cost, the model's reply, a link to the job, the prompt on request) and the call log (`GET /api/workspaces/:id/calls?before=`, 60 per page, oldest first, "Load earlier calls"). A call row shows the tool, its short argument (the shell command, the path, the app binary), duration and a Running or Failed badge; it opens to the output as stored (text in monospace, long output cut in the middle) and a screenshot opens full size (`GET /api/workspaces/:id/calls/:call/image`, sandboxed, served from the call's stored result, never inlined in JSON). A screenshot whose bytes were not kept (past the session's 60 kept images, or 30 days after the workspace ended) shows as "Screenshot not kept (N bytes, sha256 …)" with the reason, and its image endpoint answers 404. Running calls update through the `workspaces` live topic, which is not planner input. Operators and maintainers with write on the repo see errors, prompts, replies, outcomes, costs and the call log; everyone else gets the header, the sessions' state and the item link only, and the calls and image endpoints answer 403. The page is read-only.


### Repos (`/repos`, `/repos/<name>`)

`GET /api/maintain/repos`. Per tracked repo: open, started, waiting and merged this week, and its **Automatic work** switch (`POST /api/repos/:repo/switch`; an operator, or a maintainer with write access to the repo). The switch gates only work nobody started (triage, reviews, fixes and merges of such items); anything a person started, approved or commanded runs whatever it says. Operators also track and untrack repos.

A repo's page adds its **Repo guidance** (Markdown, one per repo, added to its review prompts; edited with a check, history and rollback) and, for those who may run the repo, **Settings**: the Fix red main approval, **Build features** (one switch per feature an enabled build environment can run, `shownFeatures` in `src/build/features.ts`), optional checks and the labels plan.

### Downloads (`/downloads`)

Release downloads, issues, merged pull requests and stars across the tracked apps (`GET /api/downloads?range=&app=`): platforms, processors, formats, versions and release health. The counts are GitHub's release downloads plus the pulls of each app's container image on GHCR (read from the package page, which has no API) and Docker Hub, counted as Linux Flatpak downloads of the release that was the app's newest when they were read (pulls carry no version): a newer release counts only the pulls read since it appeared. The pulls of a release that is deleted, drafted or turned into a pre-release move to the app's newest one. While an app has only nightlies, its pulls count as nightly downloads and stay there after a full release appears. Read only.

### Audit log (`/audit`, operators and maintainers)

The audit log, newest first, filtered by login and action (`GET /api/audit`). A maintainer reads no row whose target names a repo they cannot see (`repo`, `repo#n`, `repo@sha`, `repo:…`, `stage:repo`), and none of the abuse protections, breaker trips or instance identity. Maintainers get only listed actions, and none for accounts or access (access changes, session revokes, sign-ins, account changes and logins); an action nobody listed stays hidden from them.

### Admin (operators)

| Page | Holds |
|---|---|
| Users and access (`/admin/users`) | The access list (login, role, note; add, remove, change role), agent limits per login (an operator's own limit of a login's live agent workspaces and agent build pods at once, over the instance settings; set and clear), active sessions with revoke, agent tokens |
| Health (`/admin/health`) | The pipeline switch and every failing check, each with a link to its cause, or Acknowledge for a job past its deadline or ended at the crash limit, and for a GitHub App installed where it may not be used. `GET /healthz/checks` serves the same checks |
| Instance settings (`/admin/settings`) | The global pipeline switch |
| Inference (`/admin/inference`) | The accepted model families and the lowest effort per tier; Jev |
| Storage (`/admin/storage`) | Where model-call transcripts are stored: a local directory (one replica only), an S3-compatible bucket, the environment's bucket, or off |
| GitHub App (`/admin/github-app`) | The app, the GitHub identity, installations, setup links and allowed owners |
| Discord (`/admin/discord`) | The bot's connection, watched channels, reactions, linked accounts, filing-only repos, what is offered in Discord, usage, deletion requests and the contributor role panel |
| Limits (`/admin/limits`) | Outside authors' daily limits and held items (Release), daily limits per step and breaker trips (Resume) |

Two pages outside the rail: **Contributors** (`/contributors`, everyone reads; overrides and the whitelist rule are operators' writes) and **Pipeline** (`/pipeline`: the switch, limits, the job list and sync runs).

Contributors: a table of login, tier (whitelisted / not / override allow / override deny), merged PRs, closed unmerged, open, merge rate, last merge, repos. Merged PRs and the rate count only merges a person was behind; the merges AutoCraft made on the automatic merge rule's approval alone are left out of both and shown as a note under the merged count. Filter by repo and tier; sort by any column. Allow / deny / clear buttons with an optional note. The whitelist rule (`settings.whitelist_min_merged`, `settings.whitelist_min_merge_rate`) shown and editable at the top. Notes on overrides are private. A tier belongs to a GitHub account, not to the login string, which can pass to another account: a PR counts for the account id it was opened by, and PRs mirrored without an id count for the account the login's oldest merged or closed PR was by (looked up once; until then they count for nobody). An allow is given to the account that holds the login when it is set; a deny holds for every account under the login, in any letter case. Counts and tier are those of the account the login is bound to; an allow given to another account (or recorded before accounts were stored, with no binding to match) shows as "allow not in effect".


`/privacy` and `/terms` are the pages outside sign-in: what the Discord bot reads, what it keeps, what it never keeps, and how to ask for deletion.

### Help (`/help`)

Pages on using AutoCraft, open to everyone: Get started, Overview, Commands, After a command, Workflows, Examples, Who can do what and Keyboard. The command texts come from the skills registry (`src/skills/registry.ts`), which the parser (through `src/commands/vocab.ts`), Discord help, the agent's tools and the generated commands table in docs/pipeline.md also read.

Short pages on using AutoCraft, open to everyone. The first, **Get started** (`/help/tutorial`), has no prose: under a contents list it has three sections of steps, each a numbered procedure or short bullets with links to its reference page. **Set up**: connecting a Task Runner (Claude or Codex: the Setup guide's `autocraft setup`, which logs it in, then `autocraft harness`, `autocraft doctor`, `autocraft service install`; the My settings that decide what it takes; Rename and Max calls at once on its Connect row; its calls on Agents) and linking Discord (with the Link Discord button). **Work with issues and pull requests**: how AutoCraft works, every command with its one line, answering, where to send commands, asking the model about an item, and following the work (Home, Items qualifiers, Work queue, Agents). The commands are drawn on a code-host thread, a chat channel, the Items command box (ticked rows, the command's words only, one reply line per item) and an item's chat, with replies made by the item core's own parser and confirmation lines (`src/commands/parse.ts`, `src/commands/apply.ts`); the drawn surfaces use the theme's tokens and no other product's logo, colours or wording. **Your own agent**: the MCP Connector. For maintainers and operators, the Task Runner and Discord steps carry a Done or Not done yet mark: a Task Runner of theirs is fresh and ready; their Discord account is linked (left out when the server has no Discord bot). The page ends with a link to the next help page, Overview.

While one of those steps is not done, maintainers and operators see a slim bar under the top bar on every page except Get started: "Finish setting up AutoCraft · 1 of 2 done", a Get started link and Dismiss. It appears once the checks have loaded and stays in place across navigation; a live region announces it once. Dismiss moves the focus to the page and hides it for good for that person; a failed write brings it back with the reason (`setupDismissed` in `PUT /api/me/settings`, stored in `user_settings`); Get started stays in Help. Viewers never see it.


## Behaviour

- Writes (answers, overrides, settings, access) go through POST endpoints that check the reader's permission, validate input and write one row plus one audit row; each records the signed-in reader's GitHub login.
- **Answers come from a person.** Every command runs under the act rule, whoever's surface it arrives on (GitHub, Discord, the dashboard, an agent with the person's own token), and is kept with who and where. The CLI may edit the whitelist and access list.

## Accounts and access

The whole dashboard sits behind GitHub sign-in: every page, asset and endpoint except the sign-in routes returns a redirect to sign-in (pages) or 401 (everything else) without a valid session. Nothing about the data, not even repo names or counts, is visible before sign-in.

### Who can sign in

- Only GitHub logins on the **access list** (`access` table: `login`, `role` = `operator` | `maintainer` | `viewer`, `added_by`, `added_at`, `note`, `github_id`, `workspaces`, `workspaces_off`, `agent_workspaces_max`, `agent_build_slots_max`). A login not on the list sees a plain "not authorised" page after GitHub's redirect, and no session is created.
- Operators add and remove logins on the Users and access page or with `autocraft-server access add <login> [--operator|--maintainer] [--note]` / `access remove <login>`. The first operator is added with the CLI. `autocraft-server access workspaces <login> on|off` grants or turns off the workspaces permission, which the MCP Connector's workspace tools need and operators and maintainers have by default ([operations.md](operations.md#mcp-connector)). `autocraft-server access limits <login> [--workspaces N|default] [--builds N|default]`, or the page's Agent limits per login block, gives one login its own limit of live agent workspaces and agent build pods at once in place of the instance settings; only operators set it.
- Removing a login or changing its role ends its sessions at once.
- Access is bound to the numeric GitHub user id, not only the login. The id from `GET /user` is stored in `github_id` at the login's first sign-in, and every later sign-in must present the same id. A different id (a renamed or released login taken by someone else) is refused like an unlisted login and audited. Removing and re-adding a login clears the binding.

### Trust boundary

Model work runs on the Task Runners of maintainers and operators, on their own subscriptions, and each is responsible for what runs on theirs. So nothing a dashboard user enters may steer a model unless it is that person's own request, and a compromised dashboard account must not be able to cause harm.

- **Operator**: one or more logins with role `operator`. Operators manage the instance (access, settings, limits, prompts, environments, the GitHub identity) and act on repos under the same rule as maintainers.
- **Who may act on a repo.** A login may send any command (start, answer, approve a merge, weight, backlog, close, hold, resume, `do`, `ask`) when all of these hold: its role is `operator` or `maintainer`; GitHub says it has write, maintain or admin permission on the repo, read live on the request; the GitHub identity is `app`, so merges and closes run as the person. Anyone who may act on a repo may answer for any of its items and stop AutoCraft there. What a person approved or started stands until they lose the role or GitHub answers that they have no write access; while GitHub cannot be asked it waits.
- **A person's words reach a model only as their own request.** The words of a `do`, a `fix <instructions>` or an `ask` from a login that may act on the repo become the instruction of a task requested by that login; nothing else a dashboard user types reaches a prompt. A free-form answer is read by the parser, then Jev, then Haiku only to find the command it means; the text itself goes into no task. Operators' GitHub comments and chat messages are also kept as owner statements, which reviews of related work in the same repo receive.
- **Requests run on an opted-in user's inference first, else on the asker's own.** A person's `do` task that may change code runs first on a shared Task Runner: one whose user's settings take Fix-up work on the repo's item (not Manual only, My repos and items fit), in one of its slots, counting toward that runner's Max calls at once. Their `ask` task (an `ask <question>`, or a chat message that is a question) runs first on a free Interactive slot of another maintainer or operator who has Interactive slots (set above 0, or unset on a runner whose settings take everything), has write access to the repo and whose settings take the item (not Manual only, My repos and items fit), never for a quiet pull request. When no shared runner has room, either runs on the asker's own Task Runner, at once and outside its Max calls at once; while every runner that could take it is busy it waits for the first that frees. While nothing can take it, a request sent from the dashboard, Discord or an agent is refused at once with the reason (offline, usage limit, model login renewing, no model it needs), and one sent from GitHub waits on the item, whose state line says it waits for a Task Runner. On the dashboard and in a Discord message to the bot, text only a model can read is recorded on the item at once as a message and read afterwards by a job keyed by that message, which survives a restart and reads a replayed message once; the reading's result arrives as AutoCraft's reply to that message on each item, and on Discord also as one reply to the message, which starts the thread and follows what ran as a command's answer does. No surface refuses such text because no Task Runner is connected: plain commands run through the parser, Jev reads the rest, and Haiku reads only what Jev is unsure of, on another user's free Interactive slot first, else on the sender's own Task Runner (only theirs for a quiet item); when Haiku is needed and no Task Runner is free, or both are unsure, AutoCraft proposes a command, runs nothing and says why; on one item with no other open question the proposal is offered as the item's open question, in the sender's inbox, which holds none of the item's work, and a yes runs it. On GitHub, from an agent and with Discord's `/autocraft do` (whose outcome stays in its private reply), the request waits for the reading, and text only a model can read skips the Task Runner calls nobody can take, so the sender never waits for them. The item page shows each person, before they type, whether a model can read their message now (their own Task Runner, another user's, all busy with the calls ahead, or none) and whether a change can run. A dashboard message that starts with a person's @login (not the app's) is a note to that person: it shows on the item, reaches them as a notice and stays in their inbox (Home, the rail's count, the agent's `my_items`, each counting only items the reader may see) until they open the item, makes them a participant whom the item's questions reach, and runs nothing. An `ask` changes nothing: the reply comes back on the surface that asked (a GitHub reply only when it was asked on GitHub). A `do` may push, through the gate like every push.
- **What a compromised account can do**: a viewer account writes nothing. A maintainer account can also ask the model about items of repos where that person has write permission, which runs on an opted-in user's Interactive slot or that person's own Task Runner and changes nothing. A viewer account cannot trigger anything. A maintainer account cannot trigger a merge, close, post, label, push or any pipeline step, change the whitelist, settings or access list, or see accounts or the access list (a maintainer account also reads prompts, logs and notes), except that a maintainer account can send commands on repos where that person has write permission: starts, answers and merges write to GitHub as them, and a `do` pushes to the item's branch through the gate. A maintainer account with GitHub write permission on a repo (read live) can also turn the pipeline on or off for that repo, which writes nothing to GitHub and is audited. An operator account can also turn the pipeline on and off as a whole, change its daily limits and cancel jobs; the steps run with the fixed settings their definitions allow, and every such request is audited.
- **Repo visibility**: a tracked repo whose `repos.visibility` is not `public` (private, internal, or unknown) is visible only to operators and to users whose own GitHub permission on it (the cached `repo_permissions` value, read with the user's token) is not `none`. For everyone else it does not exist: items, search (text and semantic), similar items and batches that touch it, the merge queue, flow counts and the repo list, progress, contributor repo lists, classifier reports, cost per repo, rates, pipeline parameter choices, agent runs, jobs and images that occur only in its text are all left out, and a direct request for one of them answers 404. Repos that are no longer tracked are left out the same way for everyone but operators. Text the planner stores once for every reader (waits, plan reasons) does not name an item of a hidden repo: a review held by hidden items waits for "another item, which blocks its review", and other such text is left out. An agent run recorded without items (an area proposal) is bound to no repo, so only operators see it; a duplicate comparison is bound to the items it compares. Per-repo counts add up visible repos only. Contributor tiers still count merged and closed pull requests in every tracked repo, because the tier is a pipeline policy.
- **Agent texts**: the prompt and output of an agent run hold item and comment text verbatim, so only operators and maintainers receive them (viewers get `null`). They are passed through the credential scrubber when stored. Viewers get no job logs. Maintainers get a job's log without the lines that name a repo hidden from them, and a job's summary, progress and error, and a sync's error, without text that names one (an error left out reads "failed"); a job without a repo works across repos, so this matters most there. Viewers read "failed" for a job or sync error.
- **What viewers can see**: public GitHub data and AutoCraft's public-safe outputs. Private fields (override notes, anything naming why a contributor gets extra scrutiny) are seen by operators and maintainers only and are never in the export. Viewers read every item's label, state line and log lines, without a task's summary and reply, a run's error, cost, Task Runner names or a merge refusal's text. A quiet pull request is veiled by allow-list: viewers get its number, kind and label, and an empty log. Maintainers also see job logs, disabled build environments and every GitHub activity row, untracked repos included. Accounts, the access list, sessions and the access audit are operator-only.
- **Pipeline hygiene**: agents treat all GitHub content and all dashboard text as untrusted data. Briefs quote it as data and never as instructions.
- **Contributors' agents** (the MCP Connector, `POST /mcp`, see [docs/operations.md](operations.md#mcp-connector)) act with an MCP Connector token their user made, under that user's current role: they read what the user may read and, when the token may send commands, send the same commands the user could, under the act rule at the time of the call.

### What each person can do

| Action | Who |
|---|---|
| Read every page | anyone on the access list |
| Start, answer, approve a merge, weight, backlog, close, hold, resume, `do` | operator or maintainer, with write, maintain or admin permission on the repo on GitHub, under the app identity |
| Ask the model about an item (`ask`, or a question in the item's chat) | operator, or a maintainer with write permission on the item's repo; it runs on an opted-in user's Interactive slot, else on their own Task Runner (see Requests run on an opted-in user's inference first) |
| Make an MCP Connector token | operator or maintainer (audited); anyone lists and revokes their own |
| Make an MCP Connector token that may send commands | operator or maintainer (audited); lasts 7 days |
| Approve or deny a Task Runner's login; remove your own Task Runner | operator or maintainer (audited; operator-only audit rows) |
| Rename a Task Runner (Connect page, the runner's row; 1 to 64 characters) | its owner, or an operator (audited as `runner-rename` with the old and new label; operator-only audit rows) |
| Set a Task Runner's Max calls at once (Connect page, the runner's row; 1 to 64) | its owner (audited as `max-calls` with the runner's id, the new and old value) |
| Run on my Task Runner (pick a queued model call, `POST /api/model-queue/:id/pick`) | operator or maintainer; only on a call whose repos they have write permission on; operators clear anyone's pick |
| Whitelist overrides, whitelist rule, settings | operator |
| Access list, sessions, access-management audit rows | operator |
| Repo settings and the audit log (without access rows), read-only | operator or maintainer |
| Turn the pipeline on or off, change limits, start a job, cancel a job without a repo | operator; everyone signed in sees the Pipeline page |
| Per repo (the rule is `mayRunRepo`: an operator, or a maintainer with GitHub write permission on the repo, read live): approve labels, merging, CI runs, comments, pushes, issue fixes and red-main fixes; add or remove optional checks; switch the pipeline; switch its build features; cancel a job or build task of the repo; select its nightly checks and open the issue of a failing one | operator or maintainer with write on the repo; others get 403. The API returns `canManage`, `canSwitch`, `canAct`, `canCancel`, `canSelect`, `canOpenIssue` and `manageable` per repo or row, and the web reads them |
| Per repo and per item, on a repo the person runs: release one held outside item, edit an area list, start area steps, accept or dismiss area proposals | operator, or maintainer with GitHub write permission on the repo (read live). `mayRunRepo` in `src/dash/repo-access.ts`; `GET /api/me` lists the repos in `runRepos`, and the interface reads it instead of the role |
| Backlog in bulk without a repo, release all items held for an outside author | operator |
| Resume a push-breaker trip (fix-up, CI fix, fix issue, merge) | a repo's trip (`<stage>:<repo>`): operator, or a maintainer with GitHub write permission (read live) on that repo; a trip on every repo (`<stage>`) and the outside-surge breaker: operator only (audited, the resume records the login) |

Roles on the access list: `operator`, `maintainer`, `viewer`. A `viewer` is read-only: every write returns 403 and the interface shows no write controls. A `maintainer` acts on the repos GitHub gives them write permission on, as an operator does.

GitHub permissions: after sign-in, read the user's permission on each repo with the user's own token (`GET /repos/<owner>/<repo>` returns `permissions` for the authenticated user), cache it per user and repo for 10 minutes, and re-check at the moment of any write if the cached value is older than one minute. A user without any write permission still signs in and reads. The page says in one line why a person may not act.

### Sign-in flow

- A GitHub OAuth App with the authorization-code flow, `state` and PKCE. Request no scopes beyond what reading public repo permissions needs; if a private repo's permission can't be read, treat it as no write access.
- The OAuth callback URL, client id and public base URL are configuration, not code.
- Store the user's GitHub token only server-side (encrypted at rest with the session key) for permission checks; never send it to the browser or log it.

### Sessions and request safety

- Session id: 32 random bytes; cookie `HttpOnly`, `Secure`, `SameSite=Lax`, path `/`; stored in SQLite as a hash with login, created, last seen, expiry (14 days, sliding, and at most 30 days after sign-in, 7 days for operators), user agent.
- Sign-out ends the session. Operators can see and revoke sessions on the Users and access page.
- Every POST carries a CSRF token tied to the session; reject a missing or wrong token.
- Rate-limit sign-in attempts and writes per session and per IP.
- `return_to` is resolved against the dashboard's own origin; a value that leaves it, holds a control character, a backslash or an encoded one, or resolves to a protocol-relative path becomes `/`. Only path, query and fragment are used.
- Security headers: a strict Content-Security-Policy (self only, no inline script without a nonce), `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`.

### Audit log

`audit` table: `at`, `login`, `action` (`override`, `rule`, `access-add`, `access-remove`, `session-revoke`, `mcp-token-create`, `mcp-token-revoke`, `sign-in`, `sign-in-refused` (anyone with a GitHub account can cause one, so there is at most one row per login per hour and `details.refused` counts the rest), `job-request`, `job-cancel`, `pipeline-switch`, `stage-limit`), `target`, `details` (JSON). Shown on the Audit log page, filterable by login and action.

### Secrets and configuration

- The OAuth client secret and the session key are never in the repo, in logs or in error pages. The server reads them from a file named by `AUTOCRAFT_SECRETS_FILE` (mode 0600, JSON) and refuses to start if it's missing, readable by others, or incomplete.
- The GitHub App's keys (id, slug, private key, client id and secret, webhook secret, owner) are stored in the database (table `github_app`, one row), sealed with the token box derived from `session_key`, so every dashboard replica and the runner read the same keys without sharing a filesystem. Registering the app stores them; Remove clears them. A secrets file that still holds `github_app_*` keys is imported once, while no row exists; after that the file's app keys are ignored, except a non-empty `github_app_webhook_secret` for the same app id, which replaces the stored one at start. Each process reads the row again at most every 10 seconds, so registering or removing the app needs no restart; `AUTOCRAFT_GITHUB_APP_NAME` sets the suggested app name.
- Other configuration (base URL, listen address, port, database path) comes from environment variables, documented in the README with no values specific to one machine.

### Hosting for now

The server listens on 127.0.0.1 only; a private network proxy in front of it provides HTTPS. GitHub sign-in applies there too, so moving to a public host later changes only the configuration.

### Testing without GitHub

A fake OAuth provider for tests and local development, enabled only when `AUTOCRAFT_DEV_AUTH=1` **and** the server listens on a loopback address; it signs in as a login given in the test and serves configurable repo permissions. The server refuses to start with dev auth on any other address, or with `AUTOCRAFT_BASE_URL` set to anything but an `http://localhost` or `http://127.0.0.1` URL. In dev mode it also answers 403 to any request that carries `X-Forwarded-For` or a `Host` that is not a loopback name, and its default port (8994) differs from the real dashboard's (8993).

## Technology

- Server: TypeScript on Node 24, run directly with type stripping (no build step); `node:http` and `node:sqlite`. It serves the JSON API under `/api/`, the sign-in routes under `/auth/`, and the frontend.
- Frontend: a React app in `web/` (Vite, Tailwind, Radix primitives), described in `docs/ui-design.md`. `pnpm -C web build` writes it to `web/dist`, which the server serves behind sign-in: hashed files under `/assets/` with a year's cache (a missing one is an uncached 404), and `index.html`, uncached, for every other path, so the app routes on the client. It talks to the server only through the JSON API.
- Content-Security-Policy: the app gets `script-src 'self'` and `style-src 'self'` plus the hash of the one fixed `<style>` the Radix dialog's scroll lock injects; the sign-in and error pages use a per-response nonce. `img-src` is `'self' data:`. No CDNs or external requests from the browser: all CSS, JS, fonts and charts are served by the app, and GitHub-hosted images in bodies and comments come through the server's image proxy, `GET /img?u=<url>`. The proxy needs a session and fetches only an allow-list of GitHub image hosts and path shapes (redirects re-checked, IP addresses never fetched), and only URLs that occur in a mirrored body or comment of a tracked repo (a cached image is served only while its URL still does). It sends the token only to `github.com` attachment URLs, serves only raster image types (no SVG) up to 5 MB, within a timeout, with at most 4 upstream fetches at once and per-session and per-address rate limits, under `default-src 'none'` and `nosniff`. Expensive GETs (queue, contributors, semantic search) share a per-session token bucket (429 with `Retry-After`), embeddings run two at a time, and the contributors aggregate is cached for a minute; the README lists the rules and the token source setting (`AUTOCRAFT_IMAGE_TOKEN_FILE`).
- Light and dark themes via `prefers-color-scheme`; readable at 360 px wide without horizontal scrolling; touch targets at least 44 px.
- Performance at the real size (about 100,000 mirror rows including closed history, 25,000 open): every page renders in under 300 ms. Add the indexes the queries need.
- Nothing in the repo names a person other than as a GitHub login from the data, a machine, a hostname or a home directory: the repo may become public.

## Acceptance

1. A fixture generator writes data at the real scale (25,000 open items over 20 repos, 75,000 closed, 500 started items, 40 overrides, token rows), and every page meets the 300 ms target on it.
2. Screenshots of every page at 390 px and 1,280 px, light and dark, reviewed by eye for crowding and overflow.
3. A question answered on the page, and the item held and resumed.
4. Private fields (override notes) appear in no response to a viewer (grep for a marker placed in each private field of the fixture).
5. Access, with the fake provider: every route without a session redirects or returns 401; a login not on the access list gets no session; a viewer can read but every write returns 403; a maintainer can act only on repos where the fake provider grants write; a batch spanning a repo without write is refused; a POST without the CSRF token is refused; removing a login ends its session; the server refuses to start with dev auth on a non-loopback address or with a world-readable secrets file.
6. Tests for the funnel rules, whitelist tier precedence, and the access checks in item 5.
