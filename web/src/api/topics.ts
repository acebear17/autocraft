/**
 * Which server topics each query reads. The server bumps a topic when a table
 * behind it changes (src/db/live.ts); a query is refetched when one of
 * its topics changes. The first matching prefix wins, longest prefix first.
 * A key that matches nothing is refetched on every change, so a new query is
 * correct before it is listed here.
 */
export type Topic =
  | "repos" | "sync" | "items" | "jobs" | "usage" | "agents" | "envs" | "tasks" | "workspaces" | "access"
  | "settings" | "outside" | "mainci" | "limits" | "discord" | "discord-links" | "downloads" | "build-features" | "remote-helpers" | "prompts" | "core" | "queue" | "github" | "trace" | "remote-calls" | "live-transcripts";

const RULES: [prefix: string, topics: Topic[]][] = [
  ["downloads", ["downloads", "items"]],
  // The new core's pages (src/dash/api/v2): item_state, questions, item_events, tasks and runs move the `core` topic; a list also follows the mirror's items.
  // The Stats page's spend and model-call rates come from agent_runs.
  ["v2:stats-", ["agents"]],
  ["v2:", ["core", "items"]],
  // The Overview reads nearly every queue: items and tasks (core), the mirror's merges, the landing queues, jobs, breakers and limits, the
  // Task Runners and their calls, build environments and workspaces. Its service numbers come from runner marks no topic moves,
  // so the page also reads again on a timer.
  ["v2:overview", ["core", "items", "queue", "jobs", "limits", "remote-helpers", "remote-calls", "agents", "envs", "tasks", "workspaces"]],
  // The merge queue also follows its train: cars, their members and merges (the `queue` topic).
  ["v2:queue", ["core", "items", "queue"]],
  // An item's log also lists AutoCraft's GitHub writes (audit rows), the mirror's comments and its timeline events (trace). While a try
  // of the item runs, the item page also follows `remote-calls` for its progress line (ItemBody).
  ["v2:events:", ["core", "items", "github", "trace"]],
  // A run's transcript: its live events, the stored transcript that replaces them and the run's end. A stored transcript never changes.
  ["run-transcript:", ["live-transcripts"]],
  ["transcript-", []],
  ["health", ["jobs", "envs", "sync", "settings", "repos", "mainci", "limits", "access", "core"]],
  ["progress", ["items", "core", "repos", "mainci"]],
  ["main-ci", ["mainci", "repos"]],
  // Open questions addressed to the reader, and the Repos page's started and asking counts: the core's questions and item_state.
  ["maintain-asked", ["core"]],
  ["maintain-repos", ["core", "items", "repos", "limits", "settings", "access"]],
  // A repo's one switch: its row in the repos table.
  ["repo-switch:", ["repos", "access"]],
  ["discord-setup", ["discord", "discord-links"]],
  ["discord-account", ["discord-links"]],
  ["repos", ["repos"]],
  ["repo-admin", ["repos", "sync", "settings", "build-features", "envs"]],
  ["contributors:", ["items", "settings"]],
  ["access", ["access"]],
  // Making and revoking a token writes an audit row.
  ["mcp-tokens", ["access"]],
  // Approving and revoking a runner writes an audit row.
  ["runners", ["remote-helpers", "access"]],
  ["runner-pending:", ["access"]],
  ["audit:", ["access"]],
  // Prompts, their revisions and the repos' guidance; the list also says who may edit, which follows access.
  ["prompt", ["prompts", "access"]],
  ["guidance:", ["prompts", "access"]],
  ["pipeline-state", ["settings", "jobs", "limits", "outside"]],
  ["outside-held", ["outside", "items", "repos"]],
  ["pipeline-jobs:", ["jobs", "usage"]],
  ["pipeline-job:", ["jobs", "usage", "agents"]],
  ["pipeline", ["jobs", "settings", "repos", "sync"]],
  ["mention", ["settings"]],
  ["envs-repos", ["repos"]],
  // The workspace pages read only their own tables; a settled call's output never changes.
  ["workspaces", ["workspaces"]],
  // The build share also shows the viewer's own limits, which are on the access row.
  ["workspaces:agent-builds", ["workspaces", "access"]],
  ["workspace:", ["workspaces"]],
  ["workspace-output:", []],
  // The person's own settings: their own changes come back with the write; the repo choices follow tracked repos and access.
  ["my-settings", ["repos", "access"]],
  // The caches report: the runner's node reads (envs), warm tasks, default-branch heads and the warm producer's settings.
  ["envs-caches", ["envs", "tasks", "mainci", "settings"]],
  ["envs", ["envs", "tasks"]],
  ["tasks:", ["tasks", "envs"]],
  ["task-", ["tasks", "envs"]],
].sort((a, b) => b[0].length - a[0].length) as [string, Topic[]][];

/** Topics a query key reads, or null for "any change". */
export function topicsFor(key: string): Topic[] | null {
  return RULES.find(([p]) => key.startsWith(p))?.[1] ?? null;
}
