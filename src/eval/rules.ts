// The self-evaluation's detectors by name: what each looks for, in one sentence, and the cause keys it groups evidence under.
// No imports: the docs generator (scripts/gen-docs.ts) renders the table in docs/pipeline.md from these.

export type Detector = "queued-call-idle-runner" | "queued-job" | "jobs-wait-on-calls" | "step-failing" | "idle-repeat"
  | "comment-churn" | "refused-write" | "retries" | "health-stays-on" | "calls-per-merge" | "ci-slow" | "pod-start-slow" | "task-start-gap" | "task-waits-free-runner"
  | "stalled-item" | "stalled-task" | "stalled-job" | "stalled-call" | "car-stalled" | "rate-drop" | "repeated-asks" | "stale-ci-wait" | "question-flip-flop" | "infra-retries" | "merge-drought";

/** What each detector looks for, in one sentence (shown to the model and in the issue). */
export const DETECTOR_RULES: Record<Detector, string> = {
  "queued-call-idle-runner": "A model call stays queued for 30 minutes or more while a ready Task Runner has a free slot.",
  "queued-job": "A job stays queued for an hour or more.",
  "jobs-wait-on-calls": "A job stays queued for an hour or more while every running job waits on a model call queued for 10 minutes or more.",
  "step-failing": "Jobs of one step, or item task runs of one kind, fail 3 or more times in 24 hours with the same error.",
  "idle-repeat": "One step runs 8 or more jobs in 24 hours on one repo that handle and act on nothing.",
  "comment-churn": "One GitHub comment or status action is written 10 or more times on the same item in 24 hours.",
  "refused-write": "One kind of GitHub write fails 3 or more times in 24 hours with the same error.",
  "retries": "One item task runs 5 or more times in 24 hours (work tries and infrastructure retries together).",
  "health-stays-on": "A health check stays in warning or failure for an hour or more.",
  "calls-per-merge": "A pull request merged in the last 7 days took at least 15 model calls and 3 times the median of merged pull requests.",
  "ci-slow": "A build task (AutoCraft CI, a push's build check, a merge car's build) takes over 15 minutes from queued to ended and over 1.5 times the 7-day median of the builds of the same repo and step with the same plan (the same step names; at least 3 builds).",
  "pod-start-slow": "A build pod or a workspace's first pod is scheduled or ready more than 3 minutes after its task was claimed, or a resumed workspace pod more than 3 minutes after it was made.",
  "task-start-gap": "An item task's first model call is queued, or starts running once a Task Runner took it, more than 2 minutes in all after its workspace was ready; the queue wait for a Task Runner is not counted.",
  "task-waits-free-runner": "An item task waits 5 minutes or more for a Task Runner while a runner that may take it reports free slots.",
  "stalled-item": "An open item stays in one wait (a Task Runner, a pod, GitHub, infrastructure, an ended backoff or timed limit) or working with no live task, unchanged past its wait kind's bound; waits on people, CI and other items are left out.",
  "stalled-task": "An item task's run stays claimed past the 24-hour p95 run time of its kind (at least 90 minutes).",
  "stalled-job": "A pipeline job stays running past the 24-hour p95 run time of its step (at least 2 hours); for a step with fewer than 5 ended jobs in 24 hours, past 6 hours.",
  "stalled-call": "A model call stays leased past its time limit and the 24-hour p95 run time of its prompt (at least 30 minutes).",
  "car-stalled": "An open landing queue car with nothing running on it or below it: its first failure is older than twice the repo's car CI p95 (at least 30 minutes) with no CI run, build or fix started after it, or it has not changed for twice that p95 (at least 45 minutes).",
  "rate-drop": "Model calls of one step and harness, item tasks of one kind or jobs of one step finish far fewer per hour than their 24-hour rate while they fail, or succeed far less often, over the last 15 or 60 minutes.",
  "repeated-asks": "Questions of one kind with the same cause (the error of the task that asked) are asked 3 or more times on 2 or more items in 24 hours.",
  "stale-ci-wait": "A PR waits on CI at a head whose stored checks are complete or that conflicts, read 10 minutes or more after the item last changed; or waits on CI longer than three times the repo's car CI p95 (at least 2 hours) with no check running.",
  "question-flip-flop": "One item is asked 3 or more questions of one kind in 6 hours, or two questions of one kind withdrawn within 30 minutes of being asked.",
  "infra-retries": "A live task has 6 or more infrastructure failures at its head, or 3 or more task runs end on one infrastructure layer in an hour while other runs end normally.",
  "merge-drought": "A repo's approved PRs wait in its merge queue longer than twice its landed cars' 7-day p95 (measured from the first car in each rebuild chain; at least 2 hours), no car has landed since the oldest of them was queued, and none of them is in a live car with CI running or a fix pending.",
};

/** The cause keys each detector groups its evidence under: they name the cause, never an item. */
export const CAUSE_KEYS: Record<Detector, string> = {
  "queued-call-idle-runner": "queued-call:<step>",
  "queued-job": "queued-job:<step>",
  "jobs-wait-on-calls": "running-jobs-wait-on-calls",
  "step-failing": "job-failed:<step>:<hash>, task-failed:<kind>:<hash>",
  "idle-repeat": "idle-jobs:<step>",
  "comment-churn": "churn:<action>",
  "refused-write": "write-failed:<action>:<hash>",
  "retries": "retries:<kind>",
  "health-stays-on": "health:<check>",
  "calls-per-merge": "calls-per-merge",
  "ci-slow": "ci-slow:<step>",
  "pod-start-slow": "pod-start:build:<step>, pod-start:workspace:<kind>",
  "task-start-gap": "task-start-gap:<kind>",
  "task-waits-free-runner": "runner-wait:<why>",
  "stalled-item": "stalled:item:<wait kind>",
  "stalled-task": "stalled:task:<kind>",
  "stalled-job": "stalled:job:<step>",
  "stalled-call": "stalled:call:<prompt>",
  "car-stalled": "car-stalled:<repo>",
  "rate-drop": "rate-drop:call:<step>:<harness>, rate-drop:task:<kind>, rate-drop:job:<step>",
  "repeated-asks": "asks:<kind>:<hash>",
  "stale-ci-wait": "ci-wait:<repo>",
  "question-flip-flop": "asks-flip:<kind>",
  "infra-retries": "infra:<layer>",
  "merge-drought": "drought:<repo>",
};
