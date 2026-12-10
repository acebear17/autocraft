# How AutoCraft works

AutoCraft reads every issue and pull request in the tracked repos, sorts them, and carries the ones a maintainer picks through to merge. Models do the reading and the work. People answer the questions that need judgement.

## Sync

Copies every issue, pull request and comment from GitHub once a minute. It also reads CI on each default branch every two minutes and prepares the text for similar-item search. Nothing here needs a person.

## Duplicates

Finds items that report the same bug or request as another item. It compares each group and shows the result on the items. A duplicate closes nothing by itself. A pull request nobody started waits for a maintainer while another open or merged one duplicates it, unless the comparison keeps it.

## Classify

Gives each item one type (bugfix, performance, missing feature, small extra, plugin candidate or infra) and two flags: security and needs decision. Jev answers first. Haiku gives a second opinion when Jev is unsure. A referee settles what they disagree on.

## Priority

Rates each item from P0 (critical) to P4 and orders the work, highest first. Security items rank one level higher. Nothing to do here.

## Label

Writes each settled type and flag, and the priority of pull requests, to GitHub as a label. A label a person set is never changed. It runs only in repos where an operator approved labels.

## Starting and answering

A maintainer says what they want for an item, in a GitHub comment that mentions the app, in Discord, on the dashboard or from their own agent. The commands are the same everywhere:

- `review`: come back with one recommendation.
- `merge`: carry the item to merge, as if the maintainer pressed the merge button, with AutoCraft making every fix the merge needs first.
- `review and merge`: the same, with a full review first.
- `implement`: write the change for an issue and open a pull request.
- `fix`, `drop`, `ask`, `ask author`, `hold`, `backlog`, `resume`, `close`, `ignore`, `autorepin`, `take`, `release` and a weight word (`urgent`, `high`, `low`).

A message on the dashboard that starts with a person's `@login` is a note to that person: it reaches their inbox and runs nothing. Anything else a maintainer writes is read as a request. A clear request runs. An unclear one runs nothing, and AutoCraft says what it understood; that reading is offered on the item, so a reply of yes runs it, and the item's work goes on meanwhile. Small bug fixes from whitelisted authors start by themselves where the repo allows it.

## The item

Each open item has one state: not started, working, waiting, needs answer, on hold, merged or closed. One function decides what happens next from the item's facts, and it always gives an answer: start a task, merge, wait for one named thing, ask one question, or done. Nothing sits in an unknown state. A wait always says what ends it, such as "Waiting for CI on 3f2a1c0" or "Waiting for mira's Task Runner".

A pull request that pins, or says it depends on, an open pull request of another tracked repo waits for it before its merge, and is repinned to the merge commit once that one merges. The mirror finds these links when it reads the heads; `ignore` drops one. Any item's work can also wait until other items land: a `Depends on #N` line in its text, or `after #N` at the end of a command (`implement and merge after #443`), holds it until each has merged or closed as completed.

## Tasks

Model work happens in a session on a Task Runner whose tools run in a restricted workspace pod at the item's head, where it can read the code, build and run tests. The kinds of task are review, fix, CI fix, conflict resolution, base update, implement, and free-form requests. A task never pushes by itself. AutoCraft pushes after one gate: the head is unchanged, the change touches no protected path, a dependency change is one the task kind may make, lint passes, and a model check confirms the change stays within the task's scope. A task that fails gets a second try, and a second failure asks a person. Infrastructure failures retry on their own. A session that makes no progress for 15 minutes, or runs 3 hours, is stopped and goes on once from the tree it left. A step that failed only for a fault of AutoCraft's own code is tried again under the next release.

## Merge queue

An item merges when a maintainer approved it, its code is accepted, no blocking problem is open, and CI is green. Blocking means a regression, a security problem, data loss, or a change that does not do what it says. Small findings within the pull request's purpose that the full review recommends fixing are fixed before the merge, and so are those of the pre-merge review in files the pull request changes; each fix-up AutoCraft makes after the approval gets a narrow check first. Everything else becomes a follow-up issue. A pull request whose CI is fresh merges at once. When CI must run again, all such pull requests go into one batch and CI runs once for the batch. A red default branch does not stop merging: a pull request merges when it adds no new failing test, and the fix for a red default branch is an ordinary pull request.

## Post-merge review

When AutoCraft changed the code after the approval, or merged a pull request by the automatic rule, a model reviews the pull request before the merge, beside CI, and the merge waits for it. After the merge a review runs only when the merge landed more than the head that review read, or when no such review covered the head. Each defect that no open item covers becomes a follow-up issue. A pull request that merged as a person approved it, with no change by AutoCraft after, gets no such review.

## What needs a person

Nothing runs on an item nobody picked, except the small bug fixes above. These wait for a person:

- **Starting an item**, or leaving it.
- **The recommendation** of a review nobody approved for merge.
- **A decision** about scope, policy or architecture that a task names.
- **A blocker** of an approved item: someone else's commits that go beyond what was approved, a step that failed twice, or something only a person can do. Everything else the merge needs, AutoCraft does first.
- **A close** that could not be made.

Operators and maintainers with write access on the repo answer in words, on GitHub, Discord, the dashboard or with their own agent. Viewers only read. When nobody answers, only that item waits.
