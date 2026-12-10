## Sync

**What.** Copies every issue, pull request and comment of the tracked repos from GitHub, then prepares each title and body for similar-item search.

**When.** Every minute. CI of each default branch is read every two minutes, even when the pipeline is off.

**Model.** None.

**You see.** Fresh items on the Items page within a minute or two.

**Can go wrong.** The copy can be a few minutes behind GitHub. Every later stage checks the live state on GitHub first and skips an item that changed.

## Duplicates

**What.** Finds open items that describe the same bug or request as another open item, or one closed in the last year, and compares each group.

**When.** After Sync, for new or changed items.

**Model.** Jev first, Haiku for the unclear pairs.

**You see.** A duplicate signal on the items. It closes nothing and holds back only a pull request nobody started.

**Can go wrong.** A pair you already ruled on is not asked again.

## Classify

**What.** Gives each open item one type and two flags (security, needs decision).

**When.** For every open item, repos with the pipeline on first.

**Model.** Jev first, Haiku for a second opinion.

**You see.** The type and flags on the item. A disagreement on the type goes to a referee model; if it is unsure, the item gets the needs-decision flag and stays off the automatic path.

**Can go wrong.** When Jev is unavailable, Haiku decides alone.

## Priority

**What.** Gives each open item a level from P0 to P4, then orders the candidates of later stages by a work rank.

**When.** After Classify.

**Model.** A model rates the item; the ranking is plain arithmetic.

**You see.** The level on the item and the order of the work queue.

**Can go wrong.** Nothing a person has to fix.

## Starting and answering

**What.** A maintainer says what they want for an item (review, merge, review and merge, implement, fix, hold, close), and answers one recommendation when AutoCraft comes back.

**When.** Whenever someone picks an item. Small bug fixes that pass the automatic merge rule start by themselves.

**Model.** Plain commands are read without a model. Jev, then Haiku, read free text.

**You see.** The same confirmation line and the same recommendation on GitHub, Discord, the item page and in your agent.

**Can go wrong.** Text that is not clearly understood runs nothing; AutoCraft answers with what it read.

## Label

**What.** Writes each settled type and flag, and the priority of pull requests, to GitHub.

**When.** In batches, for repos that are On.

**Model.** None.

**You see.** Labels on the GitHub item.

**Can go wrong.** In an Off repo, the stage only plans. An item with a type label a person set gets no type label or flags and is reported, though a pull request still gets its priority label.

## Item work

**What.** Carries every item a person started or approved to merge: one state per item, tasks in a workspace session on the item's own branch (review, fix, CI fix, conflict resolution, base update, implement, free-form requests), and one gate for every push.

**When.** As soon as an event changes what the item needs: a push, a check result, a command, an answer, a Task Runner coming online.

**Model.** Opus, Sonnet or Haiku on a Task Runner, by the task. Jev and Haiku read free-form answers.

**You see.** One state line per item: Working on a task, Waiting for one named thing and what ends it, Needs answer, On hold, Merged or Closed.

**Can go wrong.** A task that fails for infrastructure reasons retries after 1, 5 and 15 minutes and then waits on the unhealthy layer. A task that fails twice at one head asks a person.

## Merge queue

**What.** Merges approved items. A pull request with fresh green CI merges at once; pull requests whose CI is stale share one batch and one CI run.

**When.** Continuously. A red default branch does not stop it: a pull request merges when it adds no new failing test.

**Model.** None in the queue. The final code of an item approved without a full review gets one blocking-problems check while CI runs.

**You see.** The place in line or the batch on the item and its status comment.

**Can go wrong.** A pull request that fails alone in a batch goes to a CI fix with its approval kept. A person who merges by hand moves the default branch under the queue and can make CI results stale.

## Fix red main

**What.** For repos with the approval, opens an ordinary pull request with an empty commit when the default branch turns red. A CI fix task works on it, and it merges first in the queue.

**When.** When the default branch settles red.

**Model.** Opus or Sonnet in a CI fix task.

**You see.** A pull request named after the failing tests. AutoCraft closes it when the default branch turns green by another route.

**Can go wrong.** A fix that fails twice asks a maintainer.

## Post-merge review

**What.** Reviews the pull request before the merge, beside CI, when AutoCraft changed the code after the approval or merges by the automatic rule; after the merge it reviews only what the merge landed beyond the head that review read. Each defect becomes a follow-up issue.

**When.** Before such a merge, and after it only when the merge landed more than was reviewed (or no review covered the head). A pull request that merged as a person approved it, with no change by AutoCraft after, gets none.

**Model.** Opus.

**You see.** Follow-up issues.

**Can go wrong.** A blocking finding with a class the review finds starts a fix on the approver's Task Runner.

## What needs a person

**What.** Starting an item, answering its recommendation, and hard blockers: a decision about scope, policy or architecture, author work nobody approved, a step that failed twice, and what only a person can do.

**When.** As they come up. Operators and maintainers with write access on the repo answer, in words.

**Model.** The review writes the recommendation.

**You see.** Home and the item page; the question also goes to the inbox of whoever started or approved the item.

**Can go wrong.** Nobody answers: only that item waits. A close that could not be made is listed on Home.
