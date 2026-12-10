# Dashboard: UI design

The design of the dashboard frontend in `web/`. The data model, routes and access rules stay as in [dashboard-spec.md](dashboard-spec.md); this document covers what the reader sees and how features plug in.

## 1. Look: ArtCraft brand, developer-tool conventions

The dashboard is a working tool for issue and code review, so it follows the conventions of code-host pull request and issue pages and of issue trackers: a normal UI sans, compact rows, real tables, 28–32 px controls, hierarchy through weight and colour rather than size. ArtCraft supplies the brand cues, applied quietly.

### From ArtCraft branding (its website and app)

| Cue | Source | Use here |
|---|---|---|
| Logo mark | The ArtCraft icon (`#4e7bfb`); the neutral build (`VITE_BRANDING=neutral`) shows the AutoCraft mark instead | Top-left of the sidebar and phone header |
| Body face | The website's body text is Inter | Inter (bundled with `@fontsource-variable/inter`) for all UI text |
| Mono face | ArtCraft's Geist Mono | Only for code-like values: `repo#number`, diff stats, file paths, SHAs |
| Surfaces | App `--st-bg #121316`, `--st-panel #101014`, controls `#1e1f22`; site paper `#f2f1ee`, ink `#101014` | Dark: chrome `#101014`, content `#141518`, menus `#1e1f22`. Light: chrome `#f2f1ee`, content `#fbfaf8`, menus white |
| Accent | Primary `#2d81ff`, accent ink `#74aaff` | Primary buttons, the recommended option, links, focus ring, selected row |
| Corners | 3 px on pressable controls | 3 px controls, 4–6 px on boxes and menus |
| Icons | Lucide-style line icons, sized 1.15 em by a global rule | Phosphor (`@phosphor-icons/react`), sized the same way |
| Motion | `--ease-out`, short durations, reduced-motion collapse | Same, 120–180 ms |
| Chart hues | Timeline track colours (character, camera, object, audio, keyframe) | Categorical chart slots, re-stepped to pass colour-vision checks on both themes |

Not taken: Archivo display headings, uppercase letter-spaced mono labels, registration marks, dot grids, white filled buttons. Those belong to the marketing site and slow down reading in a dense tool.

### From developer tools

- Sentence-case section headings (12–13 px semibold), no all-caps labels.
- Body 13 px on desktop, titles 15–20 px semibold; one title per screen.
- List rows of two lines (title; `repo#n` · recommendation) at about 52 px, tables with 32–36 px rows, sortable headers with arrows.
- Badges are small rounded pills with a tinted fill for state (Whitelisted, write / no write, role).
- Controls 28–32 px on desktop, at least 44 px on phones.
- Key-value property lists (as in a code host's pull request sidebar) for facts and item metadata.

## 2. Tokens

| Group | Tokens (Tailwind name → CSS variable in `web/src/styles/tokens.css`) |
|---|---|
| Surface | `bg` (sidebar, top bar), `panel` (content), `raised` (menus, buttons), `sunken` (inputs) |
| Ink | `ink` with alpha steps: 100 text, 85–90 body, 60 secondary, 45–50 hints; `inv` for text on accent |
| Lines | `line` (8 % dark, 10 % light), `line-strong` (16 % / 20 %) |
| State | `accent` / `accent-ink`, `ok`, `warn`, `bad`, `merged` (purple, GitHub's merged colour) |
| Charts | `c1`–`c5`, validated per theme (lightness band, chroma floor, CVD ΔE ≥ 8, normal-vision ΔE ≥ 15, 3:1 contrast) |
| Type | `2xs` 11, `xs` 12, `sm` 13 (body), `base` 14, `md` 15, `lg` 17 (recommendation), `xl` 20 (page and item titles), `2xl` 24 (stat values) |
| Radius | 3 px controls, 4 px boxes, 6 px menus and dialogs, full for pills and avatars |
| Shadow | menus and dialogs only |

## 3. Component rules

- **Buttons**: primary (accent fill) for the one main action; secondary (raised, hairline) for the rest; ghost for icon and toolbar actions. Sentence-case labels.
- **Refs** (`app#4127`) are mono. A ref is only ever shown as part of an item (see Items below) or as a mention inside prose.
- **Items**: every issue or PR is drawn by `ItemRef` (`web/src/ui/molecules/ItemRef.tsx`): the kind and state icon, `repo#number` in mono, then the full title. The title wraps; it is never truncated or clamped. The icon (`ItemIcon`) is a plain icon, one text line tall (`1lh`), so it sits with the text also on wrapped titles. Icon, `repo#number` and title together are one link to the item page; with `stretch` the whole row or card is. Every `ItemRef` ends with a GitHub button (`GithubButton`, Phosphor `GithubLogoIcon`, label "Open repo#number on GitHub") that opens the item on GitHub in a new tab. It is a sibling of the item link, never inside it, and sets `relative z-10` itself. Its visible size is small; an invisible hit area makes it 32 px on desktop and 44 px on touch screens without making rows taller. `github={false}` leaves it out. A row that is an item uses `stretch`, so the row is a `relative` container, and the other controls inside it (queue badge, menu, buttons, selects) sit above the link with `relative z-10`. Elements with a tooltip (`title`) or text people copy, such as dates, hints and error messages, count as controls and get `relative z-10` too. A row with no target of its own, such as a GitHub activity row (an action on an item), stretches to its item. A row that is something else, such as an agent run, keeps its own target and shows its items as `ItemRef` without `stretch`. Prose mentions such as `#123` in a summary stay inline: `Refs` links the number to the item page and adds a `GithubButton`. Nothing outside `web/src/ui/` builds an item link by hand; `githubItemUrl` in `web/src/lib/links.ts` is the one URL builder. Icon colours follow GitHub: open green, draft grey, merged purple, closed PR red, closed issue purple. The icon is drawn bold at 1.2× the text size. Sticky headers sit above it (`z-20`).
- **Filter chips** are 28 px outlined chips with counts; active chips take an accent tint.
- **Items rows** show the item as `ItemRef`, its facts and its state sentence (section 4, Items).
- **Tabs** are segmented text buttons with count pills.
- **Lists** are rows with hairlines, no cards. The selected row gets an accent tint and a 2 px accent bar.
- **Disclosures** are chevron rows with a sentence-case title and a count pill.
- **Empty states** use a muted icon and one line of text.

### Component folders

Shared components in `web/src/ui/` are grouped by size:

- `atoms/`: one element, no data fetching, no app domain types, styled only with tokens. Avatar, Badge, BadgeButton, Button, ButtonLink, Chip, CiMark, EmptyState, ErrorLine, GithubButton, Heading, Input, ItemIcon, Kbd, LabelPill, Logo, MainCiBadge, Pending, ResizeHandle, Select, SizeChip, Switch, TextButton, TextLink, Textarea, Th, TimeAgo, Tooltip.
- `molecules/`: a few atoms doing one job, props only (no queries, no routing except `Link`). BarList, Block, CheckRow, CodeBlock, ConfirmButton, Dialog, DisclosureButton, DisclosurePanel, Facts, ItemRef, LineDiff, Markdown, MessageSample, Pager, RadioRow, RepoOnOff, RepoSelect, RowList, SearchField, Section, Segmented, Stat, StepFlow, Tabs.
- `BadgeButton` is a badge that opens something, such as the item header's duplicates marker. `ButtonLink` is a button that reads as a link; `TextButton` is an underlined text button inside a line of text. `LabelPill`, `SizeChip` and `CiMark` draw a GitHub label, a size and a CI state the same way on every page. `RadioRow` and `CheckRow` are the rows of a pick-one and a tick list (title, optional tag, content under the title, `CheckRow` also an action at the right edge).
- `organisms/`: a self-contained block with layout and behaviour. It may take domain-shaped props and never fetches. ChannelMock, CommentThreadMock, HealthMenu, Page, SideDock, TutorialStep. `Page` gives every page its title and width (a narrow variant for reading pages); `SideDock` is the resizable, closable dock beside a main column that turns into tabs when narrow.
- `ChannelMock` and `CommentThreadMock` draw a chat channel and an issue thread in our own neutral look, for help pages; they are figures with a caption and hold no controls. `TutorialStep` is one numbered step with an optional Done / Not done yet mark and its links into Help.
- `ui/` itself holds helpers that are not components (`cn.ts`, `markdownHtml.ts`).
- `modules/<m>/`: anything bound to one feature's data or wording. Pages compose the folders above and own their queries.

Rules:

- The second module that needs a component moves it to `ui/` in the same change. Modules never import from another module's files.
- Buttons, inputs, selects, textareas, links, pills, cards, table header cells and empty states are not styled by hand outside `ui/`. A class string of more than about six utilities that appears twice becomes a component.
- Phone touch heights (44 px, `max-md:h-11`) are built into the atoms. Callers do not append them.
- Names: the component name is the file name, with one exported component per file. Controlled inputs take `{value, onChange}`; `tone` sets colour, `size` is `sm | md | lg`, `label` is accessible text. Status label and tone maps live in `lib/status.ts`, not in components.
- Items are always drawn with `ItemRef` (or `ItemIcon` plus text in the header of the item page and of the Items page's item panel) (see Items above).
- Check `ui/` before writing a component. New shared components are added to the lists above with their folder.
- Hooks shared by modules (`useWrite`, `useUrlState`) live in `web/src/lib/hooks.ts`. Every page that sends a request to AutoCraft uses `useRequest` (`web/src/lib/useRequest.ts`): one call, one result per item, and the event key of what was said.

## 4. Layout model

- **Shell**: sidebar, 44 px top bar (global search, the default branches' CI dots, the live connection dot, the health menu, the user menu with theme and shortcuts), workspace. Under the top bar, maintainers and operators with setup left see the setup bar (dashboard-spec.md, Help).
- **Sidebar** (220 px, collapses to 52 px with `[`): ArtCraft logo, the project picker, then Home, Landing queue, Overview, Items, Work queue, Agents and Stats, Runner (operators and maintainers), the Reference group (Prompts, Environments, Downloads, Audit log), the Admin group (Repos for everyone, the other pages for operators) and Help. A page the reader cannot open is left out, and so is a group with no page left.
- **Workspace**: each view is a row of panels in a `PanelGroup`. Panels are resizable; panels marked `collapsible` fold to a narrow strip with a vertical label. Layouts are saved per user and view (`autocraft:<login>:layout:<view>` in localStorage; the storage adapter is two calls the server can implement later).
- **Phones** (< 768 px): one column. A view either supplies its own phone component (Work queue) or its panels stack top to bottom, skipping those marked `hideOnPhone`. The bottom tab bar holds the first four main entries (Home, Landing queue as "Landing", Overview, Items). A hamburger button left of the logo opens the sidebar as a left drawer: the same rail component (groups, icons, permission filtering, active state), scrolling on its own, with a scrim; it closes on scrim tap, Escape, close button and route change, traps focus and locks body scroll. Search opens full screen.

### Project scope

- The sidebar and the phone drawer hold the project picker.
- A single `repo` in a list URL wins over the saved pick; a URL with several repositories picks no project. Item and settings pages are not scoped.
- Picking a project replaces the list URL; it adds no history entry. While a project is picked, lists hide their own repository control.

### Items

- `/items` is one page with two panes: the list, and the item named by `open=` beside it. With nothing open, the list is centred at most 896 px wide. With an item open, the list takes 34 % of the content (22 to 60 %) and the item pane the rest; the divider between them is a focusable separator ("Resize the item list") that the pointer, arrow keys, Home and End move. The widths are kept per viewer (`layoutStorage(login)`, localStorage).
- Phones (< 768 px) show the list or the item, never both: a row opens the item's full page, and an `open=` link shows the item with a back link to the list.
- The page never scrolls. The list pane scrolls its rows under a sticky search block; the command bar sits under the rows while rows are ticked. The item pane's header stays put and its body scrolls.
- The search block: the title, the search box with qualifiers and the Filters button on one row (the button shows only its icon in a narrow pane), then the quick views. The Filters panel is closed by default; each filter is a select over one qualifier with its label above it, and the empty option is "Any". The active filters show as removable chips; qualifiers the server did not apply are listed as not applied, in warning text. The query is the URL (`?q=is:open+label:bug`). Grammar and views: dashboard-spec.md, Items.
- Rows: a checkbox (staff), the item link (`ItemRef` without its GitHub button; it covers the row), the row facts, and the state sentence. The open row has an accent edge and `aria-current`.
- Wide rows (list pane 520 px and wider): one wrapping line of facts: "Asks you" or "No Task Runner", the state badge with its icon and step ("Working · Review"), priority, Duplicate, size (`S`, `M`, `L`, `XL`), CI, comments, Discord mentions, the linked item and the labels as pills; then the state sentence. A right column holds the GitHub button over the author, a team icon for authors on the team, and the time.
- Narrow rows (phones, and a list pane under 520 px): one strip that never wraps with the state (icon and a short word), priority, size, CI, comments, linked item and Discord mentions, each in a fixed-width slot so they line up from row to row (a missing value takes no slot); the state sentence on one line; then "Asks you" or "No Task Runner", Duplicate and labels up to two pieces with "+n", and the author, team icon and time at the right. The GitHub button leaves the row; the item header has it.
- Every fact has an accessible name ("Priority P1", "Size S", "CI passed", "6 comments", "Closes #12029", "On the team"); a short state word carries the full state for screen readers.

| URL | Shows |
|---|---|
| `/items?q=…` | The list |
| `/items?q=…&open=app/12031` | The list and the item beside it (`open=app%2312031` also works) |
| `/items/app/12031` | The item's full page |
| `…&tab=github` | The item's GitHub tab |

| Key | In the list |
|---|---|
| `j` / `k`, ↓ / ↑, Home / End | Move focus between the rows' links. With an item open, the focused row opens after 250 ms, replacing the history entry |
| Enter | Opens the focused row, pushing a history entry |
| `x` | Ticks the focused row |
| `o` | Full page of the open item |
| Esc, in the item pane outside a text box | Closes the item; focus returns to its row |

### Home

- One Task Runner line first, linking to the Runner page ("0 Task Runners connected · Set up a Task Runner"), then Needs your answer, Notes to you, Waiting longer than expected, Repositories and Running now (dashboard-spec.md, Home). Each item row is its `ItemRef` with the state line under it.
- The Home entry in the sidebar counts the reader's open questions and unread notes.
- Editable fields use 16 px text on phones, so the page does not zoom on focus.

## 5. Extensibility

One file lists the feature modules: `web/src/registry/index.ts`. The shell builds routes, panel layouts, permission checks and the shortcut sheet from their declarations; the rail's entries are listed in `web/src/shell/AppShell.tsx` and shown only when the reader may open their route.

```ts
interface FeatureModule {
  id: string;
  permission: "viewer" | "staff" | "operator" | `write:${string}`;
  routes: { path; view: { id; title; panels: PanelDef[]; phone? }; permission?; scoped? }[];
  commands?: { id; keys; label; group }[];   // listed in the "?" sheet
}
```

- **Panels** declare `defaultSize`, `minSize`, `maxSize`, `collapsible`, `startCollapsed`, `hideOnPhone`. Panels of one view share state through the URL (selection, filters) or a small view-local store.
- `scoped` marks a list page the project picker narrows.
- **Data hooks**: `useQuery(key, api => …)` over the typed `Api` interface (`web/src/api/client.ts`). It refetches after any write. `createHttpApi()` (`web/src/api/http.ts`) implements it over the server's JSON API; `createMockApi()` implements it over deterministic fixtures for the mockup build (`VITE_MOCK=1`).
- **Keyboard**: views register the keys they handle (`useShortcutHelp`), so the `?` sheet lists exactly what works on the current screen.

## 6. Screens

### Item status and chat

- The state line says what AutoCraft does now and on whose Task Runner, what the item waits for and what ends the wait, or the open question's recommendation. The facts line under it says who approved the merge ("Approved for merge by mira").
- A recommendation is AutoCraft's message in the chat: the findings and changes as a numbered list, then one plain sentence of what AutoCraft does next and whether it then merges or comes back. `drop 2` removes a part by number or by words of its title.
- The composer takes the same text as every other surface (`yes`, `fix 1 and 2, then merge`, `hold`). Text that is not fully understood runs nothing; AutoCraft replies with what it read. Every accepted answer gets one confirmation line.
- Weight shows as a word next to the item when it is not normal.

Description rendering is for untrusted input: raw HTML is dropped, only `http(s)`, `mailto`, relative and anchor links survive, links open in a new tab with `rel="noopener noreferrer nofollow"`, and only GitHub-hosted images load inline. The CSP allows only same-origin images, so the renderer sends images on the hosts the server allows through the image proxy; others show as a link.

### Who may answer

| Reader | May |
|---|---|
| Operator or maintainer with write access on the repo | start, answer, approve the merge, hold and resume any item of that repo; the name is kept with the action |
| Operator | also the instance settings (access, accounts, global pipeline switch, limits, prompts) |
| Viewer | read only |

The top bar shows the reader's role badge (Operator / Maintainer / Viewer).

### Item detail

One item pane (`ItemPane`), the same beside the Items list (split) and on the item's full page (`/items/:repo/:number`); the full page gives it the content width.

- Header, which never scrolls: the item's `ItemRef` (kind and state icon, `repo#number`, title) as the heading, then the GitHub button; in a split Full page (`o`) and Close (Esc), on the full page Show list, which returns to the list with its last search and this item beside it. On phones a back link to the list replaces them. Under it the `StateLine`: the label as a `Badge` (tone per label: Working accent, Waiting and Waiting for author warn, Needs answer bad, Merged merged, the rest neutral) and the one state sentence, marked when the wait is past its bound, then "n duplicates" when the duplicate check paired the item with others: it opens the Duplicates dialog (a bottom sheet on phones), one `ItemRef` row per duplicate, the one kept as the main item first and marked. Then one line of facts, hidden on phones: approved for merge by, weight when not normal, an issue's implementation PR or the issue a PR fixes, and the head.
- Body: the chat beside a dock with the GitHub and Events tabs (`SideDock`) while the pane is 760 px wide or wider; under that, and on phones, Chat, GitHub and Events are tabs and the composer shows only on Chat. The dock is resizable and closable (the header's "GitHub and Events" reopens it); its view, its width per view and whether it is open are kept per viewer. `tab=github|events` opens that tab or dock view, `event=<id>` opens Events at that entry. The page never scrolls: the chat log, the GitHub view and the Events view each scroll themselves, and the header and composer stay put.
- Chat (`ItemChat`), from `GET /api/v2/items/:repo/:n/events`: people's messages with their surface and time and AutoCraft's confirmation under each; AutoCraft's replies; one work row per task (title, model, Task Runner, time, cost; it opens Events at the task); GitHub activity folded into one line per stretch (it opens the GitHub tab); the open question at the place it was asked, marked Open, with the current plan above it ("AutoCraft asks", the numbered parts marking the one that blocks the merge, "A yes runs"); a message sent after it shows below it. Bookkeeping stays in Events. The log (`role="log"`) opens at the bottom and follows new entries while the reader is there; scrolled up, a New messages button shows. Show earlier messages reads the page before.
- Composer, for readers who may act: one box ("Message AutoCraft", or "Answer: yes, or say what to do instead" while a question is open) that sends `POST /api/v2/request`. The message shows in the log at once ("Sending"); a failed send is marked "Not sent" and the text returns to the box. Under the box, "Runs: …" names what a plain command runs, read by the server's parser (`src/commands/parse.ts`), and a message that starts with @logins is "A note to …", which runs nothing. On a planned issue's open plan question, free text that is no command shows "Changes the plan: a new revision with your words": the server reads it as a plan change with no Task Runner, but a Task Runner writes the revision, so with none free the status says it waits. The item read's `talk` says whether a model can read the reader's text now: with no Task Runner a status row links to Task Runner setup, and free text still sends: AutoCraft reads it without a Task Runner when it can, and otherwise proposes a command and runs nothing; with runners busy, free text waits its turn. A message a model reads shows "Waiting for a Task Runner" until its reply arrives under it. A person's message whose work still waits for a Task Runner (its task queued, or its request waiting behind other work) carries a small Withdraw action for its sender and for operators (`POST /api/v2/items/<repo>/<n>/withdraw`); a withdrawn message shows "Withdrawn by <login>" under it, and a refusal (a Task Runner took the work first) shows its reason there. Readers without `talk` (viewers) get no composer.
- Events (`ItemEvents`): every entry oldest first with day dividers, filtered All, People, AutoCraft or GitHub, bookkeeping folded behind "Show n bookkeeping events", the item's cost in the header and on each row that spent. A task unfolds its runs (try, Task Runner, model, turns, time, cost); the failure text, a running try's latest progress line under "running" (followed live only while a try of the item runs) and "Transcript of try N" (the run's transcript page, live while the try runs) show only when the read carries them (staff).
- GitHub tab (`GithubTab`): the item's text and conversation as the mirror has them, and a pull request's CI summary.
- While the item read loads, the header shows the ref and the body placeholder lines; an item the reader cannot read shows "app#12031 is not tracked by AutoCraft, or you cannot see it." with Retry.
- Every line is plain words from `view()`: the page draws no state of its own.

### Stats

- Title with the tracking start and repo count, and a link to Downloads.
- Last 7 or 30 days (period chips): four stat cards (PRs merged, with how many by AutoCraft; PRs reviewed; issues implemented; the backlog change, with the open count now) and merged per day as stacked columns, by AutoCraft and by others, with a legend of totals.
- Three stat cards: open now (and when tracking began), done by AutoCraft (merged and closed), closed by others.
- Open items as one stacked bar by label (Working, Needs answer, Waiting, Waiting for author, On hold, Backlog, Not started) with a legend and counts.
- Done since tracking began: stacked bar (merged by AutoCraft, closed by AutoCraft, closed by others) and a small table with counts and shares.
- Throughput: 24 hourly columns in one hue with a dashed average line and a hover readout, drawn at the container's pixel width so labels stay at type size.
- By repo: a table with sortable headers. Repo names link to Items filtered to that repo. On phones, one compact row per repo.
- Work of the last 7 days: one row per task kind with how its tasks ended.
- Inference cost (operators and maintainers): period chips, three stat cards, stacked daily spend columns by step or by model (chips, step first) with a legend of totals, bars of cost per call and of tokens in and out by step, and tabs for the table by model, step or repo; phones keep calls and spend and drop the token columns.
- Details, a folded panel: one small column chart of model calls per step, and the same totals as a table.

Charts are hand-written SVG and HTML (no chart library): every bar has a 2 px surface gap, series are identified by legend and direct labels, never colour alone, and hover shows exact values.

## 7. Keyboard

| Key | Action |
|---|---|
| `/` or `Ctrl K` | Search (`repo#123`, `#123`, title or author; arrows and Enter); `Alt M` in the box searches by meaning |
| `?` | Shortcut sheet for the current screen |
| `[` | Collapse or expand the sidebar |
| `g h`, `g i`, `g q`, `g m`, `g s` | Go to Home, Items, Work queue, Landing queue, Stats |
| `j` / `k`, `x`, `o`, Esc | On Items: next and previous row, tick the row, full page of the open item, close the item (section 4, Items) |
| `Ctrl Enter` | Send the message or command box |

Keys are ignored while typing, except `Esc` and `Ctrl Enter`.

## 8. Accessibility

- Contrast: body text ≥ 4.5:1 on both themes; amber, red and green have separate light-theme steps for that reason. Chart marks ≥ 3:1 against the surface.
- Focus: a 2 px accent-ink outline on every focusable element; all actions reachable by keyboard; Radix handles focus in menus and dialogs.
- Semantics: the item chat is a `log`; tabs, radio groups and toggles carry their ARIA roles and states; each chart has an `aria-label` and its numbers appear as text beside it.
- State is never colour alone: disagreeing verdicts have a marker and amber text, chart series have legends.
- Phones: targets ≥ 44 px (option buttons 52 px), no horizontal page scroll at 360–390 px.
- `prefers-reduced-motion` collapses all durations.

## 9. Open points

- Layout persistence is localStorage only; a `PUT /api/me/layout/:key` endpoint would make layouts follow the user.
