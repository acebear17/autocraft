// JSON API for the dashboard frontend (web/src/api/client.ts `Api`). The
// server has already checked the session, and on POSTs the Origin, the CSRF
// header and the per-session limits; these handlers check roles and GitHub
// permissions themselves. Item and comment text is returned as data only.
import * as items from "./items.ts";
import { mayRunRepo } from "../repo-access.ts";
import { isHiddenRepo, type HiddenRepos } from "../../hidden-sql.ts";
import { loadRepos, loadSyncState } from "../../data/mirror/index.ts";
import { loadTrackedRepos } from "../../data/control/index.ts";
import type { Done, Funnel, Progress, RepoProgress, User } from "../../../web/src/api/types.ts";
import { trackedNames } from "../../repos.ts";
import { hiddenRepos, allVisibleRepos, repoOwners } from "./visible.ts";
import { closedSince, doneByRepo, funnelByRepo, itemStateVersion, trackingStart, trend, type DoneRow, type FunnelRow } from "./stats.ts";
import { HttpError } from "../server/util.ts";
import type { Req, Res, Route } from "../types.ts";
import * as adm from "./admin.ts";
import { githubUserId } from "../../github/users.ts";
import * as discord from "./discord.ts";
import * as agents from "./agents.ts";
import * as build from "./build.ts";
import * as workspaces from "./workspaces.ts";
import * as mcp from "./mcp.ts";
import * as userSettings from "./user-settings.ts";
import * as authors from "./authors.ts";
import * as repoPage from "./repos.ts";
import * as runners from "./runners.ts";
import * as modelQueue from "./model-queue.ts";
import * as pipeline from "./pipeline.ts";
import * as outside from "./outside.ts";
import * as prompts from "./prompts.ts";
import { health } from "./health.ts";
import { downloads } from "./downloads.ts";
import * as sim from "./similar.ts";
import * as inference from "./inference.ts";
import * as webErrors from "./web-errors.ts";
import { localEmbedder, type Embedder } from "../../embed/model.ts";
import { VectorIndex } from "../../embed/vectors.ts";
import { mainCiRepos, summarize } from "../../mainci/index.ts";
import { mention } from "./mention.ts";
import * as v2Items from "./v2/items.ts";
import * as v2Item from "./v2/item.ts";
import * as v2Home from "./v2/home.ts";
import * as v2Queue from "./v2/queue.ts";
import * as v2Agents from "./v2/agents.ts";
import * as v2Stats from "./v2/stats.ts";
import * as v2Overview from "./v2/overview.ts";
import * as v2Github from "./v2/github.ts";
import * as v2Events from "./v2/events.ts";
import * as v2Request from "./v2/request.ts";
import type { Db } from "../../db/index.ts";

export type ApiOptions = {
  // Embeds search queries and items without a stored vector; default: the local model, loaded on first use.
  embedder?: Embedder;
  // The in-memory item vectors semantic search ranks; the MCP connector shares it. Default: a new index over `embedder`.
  vectors?: VectorIndex;
  // Looks up a login's numeric GitHub id when an access entry is added; default: GitHub's API. Tests fake it.
  githubUserId?: adm.GithubUserLookup;
};

const ok = (fn: (db: Db, req: Req) => Promise<unknown>) => async (db: Db, req: Req): Promise<Res> => {
  try {
    const v = await fn(db, req);
    return v === undefined ? { status: 204 } : { json: v };
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status, json: { error: e.message } };
    throw e;
  }
};

async function writeRepos(db: Db, req: Req): Promise<string[]> {
  const repos = await allVisibleRepos(db, req);
  const ok = await Promise.all(repos.map((r) => req.user.canWrite(r).catch(() => false)));
  return repos.filter((_, i) => ok[i]);
}

/** The visible repos this user runs (src/dash/repo-access.ts): the web reads it instead of the role for per-repo and per-item actions. */
async function runRepos(db: Db, req: Req): Promise<string[]> {
  const repos = await allVisibleRepos(db, req);
  const ok = await Promise.all(repos.map((r) => mayRunRepo(req.user, r)));
  return repos.filter((_, i) => ok[i]);
}

async function me(db: Db, req: Req): Promise<User> {
  return {
    login: req.user.login,
    role: req.user.role,
    writeRepos: await writeRepos(db, req),
    runRepos: await runRepos(db, req),
  };
}

// ---- progress ----------------------------------------------------------------

const toFunnel = (r: FunnelRow | undefined): Funnel => ({
  open: r?.open ?? 0, notStarted: r?.notStarted ?? 0, working: r?.working ?? 0, waitingForAuthor: r?.waitingForAuthor ?? 0, waiting: r?.waiting ?? 0,
  needsAnswer: r?.needsAnswer ?? 0, onHold: r?.onHold ?? 0, backlog: r?.backlog ?? 0,
});
const toDone = (r: DoneRow | undefined): Done => ({
  mergedByPipeline: r?.merged_pipeline ?? 0, closedByPipeline: r?.closed_pipeline ?? 0, closedByOthers: r?.closed_others ?? 0,
});
const sum = <T extends object>(xs: T[], zero: T): T => {
  const out = { ...zero } as Record<string, number>;
  for (const x of xs) for (const [k, v] of Object.entries(x)) out[k] = (out[k] ?? 0) + (v as number);
  return out as T;
};

type Heavy = Omit<Progress, "mainCi">;
// One entry per set of hidden repos (nearly always the operator's empty set and one other).
const progressCache = new WeakMap<Db, Map<string, { key: string; at: number; value: Heavy }>>();
const PROGRESS_MAX_AGE = 60_000;

// The item-based part of Progress: scans most of the mirror, so it is kept until
// the mirror, the item rows or the tracked repos change, or for a minute at most
// (the hourly counts show within that minute).
async function progressItems(db: Db, hidden: HiddenRepos): Promise<Heavy> {
  const [repoRows, sync, itemRows, trackedRepos] = await db.together(() => Promise.all([loadRepos(db, { all: true }), loadSyncState(db), itemStateVersion(db), loadTrackedRepos(db)]));
  const sig = {
    synced: [...repoRows.values()].reduce<string | null>((m, r) => (r.synced_at !== null && (m === null || r.synced_at > m) ? r.synced_at : m), null),
    hw: sync.org_high_water, items: itemRows, tr: [...trackedRepos.keys()].sort().join(","),
  };
  const key = JSON.stringify(sig);
  const cache = progressCache.get(db) ?? progressCache.set(db, new Map()).get(db)!;
  const slot = JSON.stringify([hidden, hidden.visible ?? null]);
  const hit = cache.get(slot);
  if (hit && hit.key === key && Date.now() - hit.at < PROGRESS_MAX_AGE) return hit.value;
  const start = await trackingStart(db);
  const now = Date.now();
  const funnels = new Map((await funnelByRepo(db)).filter((r) => !isHiddenRepo(hidden, r.repo)).map((r) => [r.repo, r]));
  const done = new Map((await doneByRepo(db, start)).filter((r) => !isHiddenRepo(hidden, r.repo)).map((r) => [r.repo, r]));
  const perHour = new Array<number>(24).fill(0);
  const perHourPipeline = new Array<number>(24).fill(0);
  const since = now - 24 * 3600_000;
  for (const r of await closedSince(db, new Date(since).toISOString(), hidden)) {
    const h = Math.floor((Date.parse(r.closedAt) - since) / 3600_000);
    if (h >= 0 && h < 24) {
      perHour[h]!++;
      if (r.ours) perHourPipeline[h]!++;
    }
  }
  const names = [...new Set([...await trackedNames(db), ...funnels.keys(), ...done.keys()])].filter((n) => !isHiddenRepo(hidden, n)).sort();
  const { series } = await trend(db, start, new Map(names.map((n) => [n, funnels.get(n)?.open ?? 0])));
  const repos: RepoProgress[] = names.map((repo) => ({
    repo, funnel: toFunnel(funnels.get(repo)), done: toDone(done.get(repo)),
    openTrend: series.get(repo)!,
  }));
  const value: Heavy = {
    trackingSince: start, now: new Date(now).toISOString(),
    funnel: sum(repos.map((r) => r.funnel), toFunnel(undefined)),
    done: sum(repos.map((r) => r.done), toDone(undefined)),
    perHour, perHourPipeline, repos,
  };
  cache.set(slot, { key, at: now, value });
  if (cache.size > 8) cache.delete(cache.keys().next().value!);
  return value;
}

async function progress(db: Db, hidden: HiddenRepos): Promise<Progress> {
  const [heavy, ci] = await Promise.all([progressItems(db, hidden), mainCiRepos(db, hidden)]);
  return { ...heavy, mainCi: summarize(ci) };
}

// ---- routes --------------------------------------------------------------

export function apiRoutes(opts: ApiOptions = {}): Route[] {
  const vectors = opts.vectors ?? new VectorIndex(opts.embedder ?? localEmbedder({ threads: 2 }));
  const get = (pattern: string, fn: (db: Db, req: Req) => Promise<unknown>): Route => ({ method: "GET", pattern, handler: ok(fn) });
  const post = (pattern: string, fn: (db: Db, req: Req) => Promise<unknown>): Route => ({ method: "POST", pattern, handler: ok(fn) });
  const heavy = (r: Route, when?: (q: URLSearchParams) => boolean): Route => ({ ...r, expensive: when ?? true });
  // The lists the web app's project picker narrows; pages reached by their own link, writes, search and settings see every repo.
  const scoped = (r: Route): Route => ({ ...r, scoped: true });
  return [
    get("/api/me", me),
    get("/api/repos", allVisibleRepos),
    get("/api/repos/owners", repoOwners),
    get("/api/mention", (db) => mention(db)),
    get("/api/maintain/repos", repoPage.repos),
    get("/api/maintain/asked", repoPage.asked),
    // The new core's pages (src/dash/api/v2); request() refuses with core-off while the core_v2 setting is off.
    get("/api/v2/enabled", v2Request.enabled),
    scoped(get("/api/v2/items", v2Items.list)),
    get("/api/v2/items/:repo/:n", v2Item.get),
    get("/api/v2/items/:repo/:n/github", v2Github.get),
    get("/api/v2/items/:repo/:n/events", v2Events.get),
    post("/api/v2/items/:repo/:n/notes/read", v2Item.notesRead),
    scoped(get("/api/v2/home", v2Home.get)),
    scoped(get("/api/v2/queue", v2Queue.get)),
    scoped(get("/api/v2/agents", v2Agents.get)),
    scoped(get("/api/v2/stats", v2Stats.get)),
    scoped(get("/api/v2/stats/headline", v2Stats.headline)),
    scoped(get("/api/v2/stats/cost", v2Stats.cost)),
    scoped(get("/api/v2/stats/rates", v2Stats.rates)),
    scoped(get("/api/v2/overview", v2Overview.get)),
    // Each selected item counts against the login's command-item budget, shared with the MCP command tools.
    { ...post("/api/v2/request", v2Request.send), items: v2Request.itemCount },
    post("/api/v2/items/:repo/:n/withdraw", v2Request.withdraw),
    get("/api/mcp/tokens", mcp.tokens),
    post("/api/mcp/tokens", mcp.create),
    post("/api/mcp/tokens/revoke", mcp.revoke),
    // An author's item counts, for their page and the hover card on their name.
    get("/api/authors/:login", authors.stats),
    get("/api/me/settings", userSettings.settings),
    { method: "PUT", pattern: "/api/me/settings", handler: ok(userSettings.setSettings) },
    get("/api/runners", runners.list),
    get("/api/runners/pending", runners.pending),
    post("/api/runners/approve", runners.approve),
    post("/api/runners/deny", runners.deny),
    post("/api/runners/revoke", runners.revoke),
    post("/api/runners/scopes", runners.scopes),
    post("/api/runners/rename", runners.rename),
    post("/api/runners/settings", runners.settings),
    get("/api/model-queue", modelQueue.get),
    post("/api/model-queue/:id/pick", modelQueue.pick),
    post("/api/model-queue/:id/unpick", modelQueue.unpick),
    heavy(get("/api/search", async (db, req) => req.query.get("mode") === "semantic" ? sim.semanticSearch(db, req, vectors) : items.quickSearch(db, req)), (q) => q.get("mode") === "semantic"),
    get("/api/progress", async (db, req) => await progress(db, await hiddenRepos(db, req))),
    get("/api/main-ci", async (db, req) => {
      const repos = await mainCiRepos(db, await hiddenRepos(db, req));
      return { summary: summarize(repos), repos };
    }),
    get("/api/main-ci/summary", async (db, req) => summarize(await mainCiRepos(db, await hiddenRepos(db, req)))),
    heavy(get("/api/contributors", adm.listContributors)),
    heavy(get("/api/contributors/rule-preview", adm.previewRule)),
    post("/api/contributors/rule", adm.saveRule),
    post("/api/contributors/:login/override", async (db, req) => adm.override(db, req, opts.githubUserId ?? githubUserId)),
    get("/api/repos/all", adm.allRepos),
    post("/api/repos/track", async (db, req) => adm.track(db, req, true)),
    post("/api/repos/untrack", async (db, req) => adm.track(db, req, false)),
    get("/api/sandbox/workspace", adm.workspaceInfo),
    { method: "GET", pattern: "/api/admin/discord", operator: true, handler: ok(discord.setup) },
    { method: "PUT", pattern: "/api/admin/discord/channel", operator: true, handler: ok(discord.putChannel) },
    { method: "PUT", pattern: "/api/admin/discord/runner-roles", operator: true, handler: ok(discord.putRunnerRoles) },
    { method: "PUT", pattern: "/api/admin/discord/channel-repo", operator: true, handler: ok(discord.putChannelRepo) },
    { method: "POST", pattern: "/api/admin/discord/unlink", operator: true, handler: ok(discord.removeLink) },
    { method: "POST", pattern: "/api/admin/discord/filing-repos/add", operator: true, handler: ok(discord.addFiling) },
    { method: "POST", pattern: "/api/admin/discord/filing-repos/remove", operator: true, handler: ok(discord.removeFiling) },
    { method: "POST", pattern: "/api/admin/discord/offer", operator: true, handler: ok(discord.setOffer) },
    get("/api/account/discord", discord.account),
    post("/api/account/discord/unlink", discord.unlinkOwn),
    post("/api/account/discord/code", discord.linkCode),
    // Every signed-in page reports its browser errors, whatever the role.
    post("/api/web-errors", webErrors.report),
    { method: "PUT", pattern: "/api/admin/discord/contact", operator: true, handler: ok(discord.putContact) },
    { method: "PUT", pattern: "/api/admin/discord/react", operator: true, handler: ok(discord.putReact) },
    { method: "PUT", pattern: "/api/admin/discord/role-panel", operator: true, handler: ok(discord.putRolePanel) },
    { method: "PUT", pattern: "/api/sandbox/workspace", operator: true, handler: ok(adm.setWorkspaceInfo) },
    { method: "GET", pattern: "/api/settings/inference", operator: true, handler: ok(inference.get) },
    { method: "PUT", pattern: "/api/settings/inference", operator: true, handler: ok(inference.put) },
    { method: "GET", pattern: "/api/settings/jev", operator: true, handler: ok(inference.getJev) },
    { method: "PUT", pattern: "/api/settings/jev", operator: true, handler: ok(inference.putJev) },
    post("/api/repos/mainfix-approve", async (db, req) => await adm.mainFixApproval(db, req, true)),
    post("/api/repos/mainfix-revoke", async (db, req) => await adm.mainFixApproval(db, req, false)),
    post("/api/repos/optional-check-add", async (db, req) => await adm.optionalCheck(db, req, true)),
    post("/api/repos/optional-check-remove", async (db, req) => await adm.optionalCheck(db, req, false)),
    get("/api/repos/:repo/switch", async (db, req) => await adm.repoSwitch(db, req, req.params.repo!)),
    post("/api/repos/:repo/switch", async (db, req) => await adm.flipRepoSwitch(db, req, req.params.repo!)),
    post("/api/repos/build-feature", adm.buildFeatureSwitch),
    post("/api/repos/merge-settings", adm.setMergeSettings),
    post("/api/repos/merge-dry-run", adm.setMergeDryRunRoute),
    post("/api/repos/merge-check", adm.setMergeCheckRoute),
    get("/api/repos/:repo/merge-report", async (db, req) => await adm.mergeReportRoute(db, req, req.params.repo!)),
    { method: "GET", pattern: "/api/access", operator: true, handler: ok(adm.accessOverview) },
    { method: "POST", pattern: "/api/access/add", operator: true, handler: ok(async (db, req) => adm.accessAdd(db, req, opts.githubUserId ?? githubUserId)) },
    { method: "POST", pattern: "/api/access/remove", operator: true, handler: ok(adm.accessRemove) },
    { method: "POST", pattern: "/api/access/role", operator: true, handler: ok(adm.accessRole) },
    { method: "POST", pattern: "/api/access/limits", operator: true, handler: ok(adm.accessLimits) },
    { method: "POST", pattern: "/api/access/sessions/revoke", operator: true, handler: ok(adm.revokeSession) },
    { method: "POST", pattern: "/api/access/tokens/revoke", operator: true, handler: ok(adm.revokeAgentToken) },
    get("/api/audit", adm.auditLog),
    get("/api/pipeline", pipeline.overview),
    get("/api/pipeline/jobs", pipeline.jobs),
    get("/api/pipeline/jobs/:id", pipeline.job),
    { method: "POST", pattern: "/api/pipeline/jobs", operator: true, handler: ok(pipeline.request) },
    { method: "POST", pattern: "/api/pipeline/jobs/:id/cancel", handler: ok(pipeline.cancel) },
    get("/api/pipeline/state", pipeline.state),
    { method: "PUT", pattern: "/api/pipeline/state", operator: true, handler: ok(pipeline.putState) },
    { method: "PUT", pattern: "/api/pipeline/limits/:step", operator: true, handler: ok(pipeline.putLimit) },
    { method: "POST", pattern: "/api/pipeline/limits/:step/reset", operator: true, handler: ok(pipeline.resetLimit) },
    { method: "POST", pattern: "/api/pipeline/steps/:step/deadline-ack", operator: true, handler: ok(pipeline.ackStepDeadline) },
    { method: "POST", pattern: "/api/pipeline/trips/:stage/resume", handler: ok(pipeline.resumeTrip) },
    { method: "PUT", pattern: "/api/pipeline/outside-limits", operator: true, handler: ok(outside.putLimits) },
    { method: "GET", pattern: "/api/pipeline/outside/held", operator: true, handler: ok(outside.held) },
    { method: "POST", pattern: "/api/pipeline/outside/release", operator: true, handler: ok(outside.releaseAll) },
    get("/api/prompts", prompts.prompts),
    get("/api/prompts/:id", prompts.prompt),
    get("/api/prompts/:id/history", prompts.history),
    get("/api/prompts/:id/diff", prompts.diff),
    post("/api/prompts/:id/check", prompts.check),
    post("/api/prompts/:id", prompts.save),
    post("/api/prompts/:id/rollback", prompts.rollbackPrompt),
    post("/api/prompts/:id/use-release", prompts.useReleasePrompt),
    get("/api/prompt-guidance", prompts.guidanceList),
    get("/api/repos/:repo/guidance", prompts.guidance),
    post("/api/repos/:repo/guidance", prompts.saveGuidance),
    post("/api/repos/:repo/guidance/check", prompts.checkGuidance),
    post("/api/repos/:repo/guidance/rollback", prompts.rollbackGuidance),
    // A run's whole live transcript (up to LIVE_RUN_MAX) spends the expensive-GET budget; a read on from a cursor does not.
    heavy(get("/api/agents/:id/transcript", agents.runTranscript), (q) => !Number(q.get("after"))),
    // A transcript is read from the store and inflated (up to RAW_MAX): each read spends the expensive-GET budget.
    heavy({ method: "GET", pattern: "/api/agents/:id/transcripts/:tid", external: true, handler: ok(agents.transcript) }),
    heavy({ method: "GET", pattern: "/api/agents/:id/transcripts/:tid/download", external: true, handler: agents.transcriptDownload }),
    { method: "GET", pattern: "/api/admin/transcript-store", operator: true, handler: ok(agents.storeGet) },
    { method: "PUT", pattern: "/api/admin/transcript-store", operator: true, handler: ok(agents.storePut) },
    { method: "DELETE", pattern: "/api/admin/transcript-store", operator: true, handler: ok(agents.storeClear) },
    { method: "POST", pattern: "/api/admin/transcript-store/test", operator: true, external: true, handler: ok(agents.storeTest) },
    get("/api/envs", build.envs),
    get("/api/envs/caches", build.caches),
    { method: "POST", pattern: "/api/envs", operator: true, handler: ok(build.postEnv) },
    { method: "PUT", pattern: "/api/envs/:id", operator: true, handler: ok(build.putEnv) },
    { method: "POST", pattern: "/api/envs/:id/rotate-key", operator: true, handler: ok(build.postRotate) },
    get("/api/workspaces", workspaces.list),
    get("/api/agent-builds", workspaces.agentBuilds),
    get("/api/workspaces/:id", workspaces.detail),
    get("/api/workspaces/:id/calls", workspaces.calls),
    get("/api/workspaces/:id/calls/:call", workspaces.output),
    { method: "GET", pattern: "/api/workspaces/:id/calls/:call/image", handler: workspaces.image },
    get("/api/tasks", build.tasks),
    get("/api/tasks/:id", build.task),
    { method: "POST", pattern: "/api/tasks/:id/cancel", handler: ok(build.cancel) },
    { method: "GET", pattern: "/api/tasks/:id/artifacts/:name", external: true, handler: build.artifact },
    get("/api/build/features", build.features),
    { method: "POST", pattern: "/api/build/features", handler: ok(build.postFeature) },
    get("/api/health", health),
    get("/api/downloads", downloads),
  ];
}
