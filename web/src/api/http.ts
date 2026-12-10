import type { Api } from "./client";
import { requestProject, SCOPE_HEADER } from "./scope";
import type { MySettings, MySettingsChange, PendingRunnerLogin, User, WebErrorReport } from "./types";

/** Query string from the set fields; booleans as 1 / 0. */
function qs(f: object): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) {
    if (v === undefined || v === null || v === "") continue;
    q.set(k, typeof v === "boolean" ? (v ? "1" : "0") : String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

const CSRF_HEADER = "X-CSRF-Token";

function signIn(): never {
  location.assign(`/auth/signin?${new URLSearchParams({ return_to: location.pathname + location.search })}`);
  throw new Error("Your session has ended. Signing in again.");
}

/** The dashboard API over fetch, same origin, with the session cookie. */
export function createHttpApi(): Api {
  let csrf: string | null = null;
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((fn) => fn());

  async function call<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown, project?: string | null): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (project) headers[SCOPE_HEADER] = project;
    if (method !== "GET") {
      // Every /api/ response carries the session's token; a POST before any GET fetches it first.
      if (!csrf) await call("GET", "/api/me");
      headers[CSRF_HEADER] = csrf ?? "";
      if (body !== undefined) headers["content-type"] = "application/json";
    }
    const r = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
    });
    const token = r.headers.get(CSRF_HEADER);
    if (token) csrf = token;
    if (r.status === 401) signIn();
    if (!r.ok) {
      let msg = `${r.status} ${r.statusText}`;
      try {
        const j = (await r.json()) as { error?: unknown };
        if (typeof j.error === "string") msg = j.error;
      } catch {
        /* not JSON: keep the status line */
      }
      throw Object.assign(new Error(msg), { status: r.status });
    }
    if (r.status === 204) return undefined as T;
    return (await r.json()) as T;
  }

  // Views that mount together often ask for the same thing; they share one request.
  const inflight = new Map<string, Promise<unknown>>();
  const get = <T>(path: string): Promise<T> => {
    const project = requestProject();
    const key = `${project ?? ""} ${path}`;
    let p = inflight.get(key) as Promise<T> | undefined;
    if (!p) {
      p = call<T>("GET", path, undefined, project).finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    return p;
  };
  async function post<T>(path: string, body?: unknown): Promise<T> {
    const v = await call<T>("POST", path, body);
    changed();
    return v;
  }
  async function put<T>(path: string, body?: unknown): Promise<T> {
    const v = await call<T>("PUT", path, body);
    changed();
    return v;
  }
  async function del<T>(path: string): Promise<T> {
    const v = await call<T>("DELETE", path);
    changed();
    return v;
  }
  return {
    me: Object.assign(() => get<User>("/api/me"), {
      settings: {
        get: () => get<MySettings>("/api/me/settings"),
        put: (body: Partial<MySettingsChange>) => put<MySettings>("/api/me/settings", body),
      },
    }),
    repos: () => get("/api/repos"),
    repoOwners: () => get("/api/repos/owners"),
    // Outside `call`: a report must not send the page to sign-in or refresh the views.
    reportError: async (report: WebErrorReport) => {
      if (!csrf) return;
      await fetch("/api/web-errors", {
        method: "POST",
        headers: { "content-type": "application/json", [CSRF_HEADER]: csrf },
        body: JSON.stringify(report),
        credentials: "same-origin",
        cache: "no-store",
        keepalive: true,
      }).catch(() => {});
    },
    health: () => get("/api/health"),
    search: (q) => (q.trim() ? get(`/api/search?${new URLSearchParams({ q })}`) : Promise.resolve([])),
    progress: () => get("/api/progress"),
    maintain: {
      repos: () => get("/api/maintain/repos"),
      asked: () => get("/api/maintain/asked"),
    },
    v2: {
      enabled: () => get("/api/v2/enabled"),
      items: (q) => get(`/api/v2/items${qs(q)}`),
      item: (repo, number) => get(`/api/v2/items/${encodeURIComponent(repo)}/${number}`),
      home: () => get("/api/v2/home"),
      queue: (repo) => get(`/api/v2/queue${qs({ repo })}`),
      agents: () => get("/api/v2/agents"),
      github: (repo, number) => get(`/api/v2/items/${encodeURIComponent(repo)}/${number}/github`),
      events: (repo, number, before) => get(`/api/v2/items/${encodeURIComponent(repo)}/${number}/events${qs({ before })}`),
      notesRead: (repo, number) => post(`/api/v2/items/${encodeURIComponent(repo)}/${number}/notes/read`, {}),
      withdraw: (repo, number, key) => post(`/api/v2/items/${encodeURIComponent(repo)}/${number}/withdraw`, { key }),
      stats: () => get("/api/v2/stats"),
      statsHeadline: (days) => get(`/api/v2/stats/headline${qs({ days })}`),
      statsCost: (days) => get(`/api/v2/stats/cost${qs({ days })}`),
      statsRates: (window) => get(`/api/v2/stats/rates${qs({ window })}`),
      overview: () => get("/api/v2/overview"),
      request: (body) => post("/api/v2/request", body),
    },
    mainCi: () => get("/api/main-ci"),
    contributors: {
      list: (filter) => get(`/api/contributors${qs(filter)}`),
      previewRule: (rule) => get(`/api/contributors/rule-preview${qs(rule)}`),
      setRule: (rule) => post("/api/contributors/rule", rule),
      override: (login, input) => post(`/api/contributors/${encodeURIComponent(login)}/override`, input),
    },
    repoSwitch: {
      get: (repo) => get(`/api/repos/${encodeURIComponent(repo)}/switch`),
      set: (repo, on) => post(`/api/repos/${encodeURIComponent(repo)}/switch`, { on }),
    },
    repoAdmin: {
      list: () => get("/api/repos/all"),
      track: (name) => post("/api/repos/track", { name }),
      untrack: (name) => post("/api/repos/untrack", { name }),
      setOptionalCheck: (name, check, on) => post(on ? "/api/repos/optional-check-add" : "/api/repos/optional-check-remove", { name, check }),
      approveMainFixing: (name, approved) => post(approved ? "/api/repos/mainfix-approve" : "/api/repos/mainfix-revoke", { name }),
      setBuildFeature: (name, feature, on) => post("/api/repos/build-feature", { name, feature, on }),
    },
    inference: {
      get: () => get("/api/settings/inference"),
      put: (body) => put("/api/settings/inference", body),
      jev: () => get("/api/settings/jev"),
      setJev: (enabled) => put("/api/settings/jev", { enabled }),
    },
    mcp: {
      tokens: () => get("/api/mcp/tokens"),
      create: (label, answer = false) => post("/api/mcp/tokens", { label, answer }),
      revoke: (id) => post("/api/mcp/tokens/revoke", { id }),
    },
    runners: {
      list: () => get("/api/runners"),
      pending: (code) => get<PendingRunnerLogin>(`/api/runners/pending?code=${encodeURIComponent(code)}`).catch((e: unknown) => {
        if ((e as { status?: number }).status === 404) return null;
        throw e;
      }),
      approve: (code, label, scopes, otherMachine) => post("/api/runners/approve", { code, ...(label !== undefined && { label }), ...scopes, ...(otherMachine && { otherMachine: true }) }),
      deny: (code) => post("/api/runners/deny", { code }),
      revoke: (id) => post("/api/runners/revoke", { id }),
      setScopes: (id, scopes) => post("/api/runners/scopes", { id, ...scopes }),
      rename: (id, label) => post("/api/runners/rename", { id, label }),
      setMaxCalls: (id, maxCalls) => post("/api/runners/settings", { id, maxCalls }),
    },
    access: {
      overview: () => get("/api/access"),
      add: (input) => post("/api/access/add", input),
      remove: (login) => post("/api/access/remove", { login }),
      setRole: (login, role) => post("/api/access/role", { login, role }),
      revokeSession: (id) => post("/api/access/sessions/revoke", { id }),
      revokeToken: (id) => post("/api/access/tokens/revoke", { id }),
      setLimits: (login, limits) => post("/api/access/limits", { login, ...limits }),
      audit: (filter) => get(`/api/audit${qs(filter)}`),
    },
    githubApp: {
      status: () => get("/api/admin/github-app"),
      createLink: (org) => post("/api/admin/github-app/links", { org }),
      revokeLink: (id) => post("/api/admin/github-app/links/revoke", { id }),
      remove: () => post("/api/admin/github-app/remove", {}),
      setIdentity: (identity) => post("/api/admin/github-app/identity", { identity }),
      allowOwner: (login) => post("/api/admin/github-app/owners", { login }),
      removeOwner: (login) => post("/api/admin/github-app/owners/remove", { login }),
      ackForeignInstalls: () => post("/api/admin/github-app/foreign-ack", {}),
    },
    discord: {
      setup: () => get("/api/admin/discord"),
      setChannel: (channelId, watched) => put("/api/admin/discord/channel", { channelId, watched }),
      setChannelReview: (channelId, review) => put("/api/admin/discord/channel", { channelId, review }),
      setChannelRunner: (channelId, runner) => put("/api/admin/discord/channel", { channelId, runner }),
      setRunnerRoles: (guildId, roleIds) => put("/api/admin/discord/runner-roles", { guildId, roleIds }),
      setChannelRepo: (channelId, repo) => put("/api/admin/discord/channel-repo", { channelId, repo }),
      setContact: (contact) => put("/api/admin/discord/contact", { contact }),
      setReact: (on) => put("/api/admin/discord/react", { on }),
      setReactEmoji: (emoji) => put("/api/admin/discord/react", { emoji }),
      setRolePanel: (panel) => put("/api/admin/discord/role-panel", panel ?? { off: true }),
      removeLink: (id) => post("/api/admin/discord/unlink", { id }),
      addFilingRepo: (repo) => post("/api/admin/discord/filing-repos/add", { repo }),
      removeFilingRepo: (repo) => post("/api/admin/discord/filing-repos/remove", { repo }),
      setOffer: (repo, on) => post("/api/admin/discord/offer", { repo, on }),
      account: () => get("/api/account/discord"),
      unlinkOwn: () => post("/api/account/discord/unlink", {}),
      linkCode: () => post("/api/account/discord/code", {}),
    },
    pipeline: {
      overview: () => get("/api/pipeline"),
      jobs: (f) => get(`/api/pipeline/jobs${qs(f)}`),
      job: (id) => get(`/api/pipeline/jobs/${id}`),
      cancel: (id) => post(`/api/pipeline/jobs/${id}/cancel`),
      state: () => get("/api/pipeline/state"),
      setEnabled: (enabled) => put("/api/pipeline/state", { enabled }),
      setLimit: (step, limit) => put(`/api/pipeline/limits/${encodeURIComponent(step)}`, limit),
      resetLimit: (step) => post(`/api/pipeline/limits/${encodeURIComponent(step)}/reset`),
      ackDeadline: (step) => post(`/api/pipeline/steps/${encodeURIComponent(step)}/deadline-ack`),
      resumeTrip: (stage) => post(`/api/pipeline/trips/${encodeURIComponent(stage)}/resume`),
      heldAuthors: () => get("/api/pipeline/outside/held"),
      releaseAuthor: (author) => post("/api/pipeline/outside/release", { author }),
      setOutsideLimits: (input) => put("/api/pipeline/outside-limits", input),
    },
    envs: {
      list: () => get("/api/envs"),
      create: (input) => post("/api/envs", input),
      update: (id, input) => put(`/api/envs/${encodeURIComponent(id)}`, input),
      rotateKey: (id) => post(`/api/envs/${encodeURIComponent(id)}/rotate-key`),
      caches: () => get("/api/envs/caches"),
    },
    buildFeatures: {
      list: () => get("/api/build/features"),
      set: (input) => post("/api/build/features", input),
    },
    workspaces: {
      list: (f) => get(`/api/workspaces${qs(f)}`),
      get: (id) => get(`/api/workspaces/${id}`),
      calls: (id, q) => get(`/api/workspaces/${id}/calls${qs({ before: q?.before, after: q?.after, running: q?.running?.join(",") })}`),
      output: (id, call) => get(`/api/workspaces/${id}/calls/${call}`),
      imageUrl: (id, call) => `/api/workspaces/${id}/calls/${call}/image`,
      agentBuilds: () => get("/api/agent-builds"),
    },
    tasks: {
      list: (f) => get(`/api/tasks${qs(f)}`),
      get: (id) => get(`/api/tasks/${id}`),
      cancel: (id) => post(`/api/tasks/${id}/cancel`),
    },
    agents: {
      transcript: (runId, id) => get(`/api/agents/${runId}/transcripts/${id}`),
      runTranscript: (runId, after) => get(`/api/agents/${runId}/transcript${after ? `?after=${after}` : ""}`),
    },
    transcriptStore: {
      status: () => get("/api/admin/transcript-store"),
      save: (input) => put("/api/admin/transcript-store", input),
      clear: () => del("/api/admin/transcript-store"),
      test: (input) => post("/api/admin/transcript-store/test", input ?? {}),
    },
    prompts: () => get("/api/prompts"),
    prompt: {
      get: (id) => get(`/api/prompts/${encodeURIComponent(id)}`),
      history: (id) => get(`/api/prompts/${encodeURIComponent(id)}/history`),
      diff: (id, from, to) => get(`/api/prompts/${encodeURIComponent(id)}/diff${qs({ from: String(from), to: String(to) })}`),
      check: (id, body) => post(`/api/prompts/${encodeURIComponent(id)}/check`, body),
      save: (id, body) => post(`/api/prompts/${encodeURIComponent(id)}`, body),
      rollback: (id, body) => post(`/api/prompts/${encodeURIComponent(id)}/rollback`, body),
      useRelease: (id, body) => post(`/api/prompts/${encodeURIComponent(id)}/use-release`, body),
    },
    guidance: {
      list: () => get("/api/prompt-guidance"),
      get: (repo) => get(`/api/repos/${encodeURIComponent(repo)}/guidance`),
      check: (repo, body) => post(`/api/repos/${encodeURIComponent(repo)}/guidance/check`, body),
      save: (repo, body) => post(`/api/repos/${encodeURIComponent(repo)}/guidance`, body),
      rollback: (repo, body) => post(`/api/repos/${encodeURIComponent(repo)}/guidance/rollback`, body),
    },
    async signOut() {
      await call("POST", "/api/signout");
      location.assign("/auth/signed-out");
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    semanticSearch: (q) => get(`/api/search?${new URLSearchParams({ q, mode: "semantic" })}`),
    downloads: (range, app) => get(`/api/downloads${qs({ range, app })}`),
    mention: () => get("/api/mention"),
  };
}
