import type { Api } from "../client";
import type { InferenceSettings, JevStatus, McpToken, MySettings, PendingRunnerLogin, RunnerInfo, User } from "../types";
import { NOW } from "./fixtures";

const DAY = 86_400_000;
const MIN = 60_000;

/** The Connect page in memory; the server's rules (five tokens per kind, own tokens and runners only) apply. */
/** The task choices as the server lists them (src/remote/my-tasks.ts TASK_CHOICES). */
const TASKS = [
  { id: "classify", title: "Classify", about: "Gives each open item one type label and two flags (security, needs decision).", models: ["opus", "sonnet", "haiku"] },
  { id: "priority", title: "Priority", about: "Gives each open item a level from P0 to P4, then orders the merge queue and the waiting tasks by a work rank.", models: ["haiku"] },
  { id: "dupes", title: "Duplicates", about: "Finds items that describe the same bug or request as another open item, or one closed in the last year, and compares each group.", models: ["opus", "sonnet", "haiku"] },
  { id: "review", title: "Review", about: "Reviews a pull request at its head, or an issue, in the item's workspace session.", models: ["opus"] },
  { id: "fixup", title: "Fix-up", about: "Fixes review findings, red CI and merge conflicts on a pull request's branch.", models: ["sonnet"] },
  { id: "fix", title: "Implement", about: "Implements an issue and opens its pull request.", models: ["opus"] },
  { id: "postmerge", title: "Post-merge review", about: "Reviews a merged pull request that AutoCraft changed after its approval.", models: ["opus"] },
  { id: "checks", title: "Nightly checks and self-evaluation", about: "Runs the hourly self-evaluation of AutoCraft's own records while the setting eval_repo names a repo.", models: ["opus"] },
  { id: "other", title: "Other", about: "Calls of steps outside the stages above: the security scan's checks and private fixes, Discord mentions, searches and issue drafts, the self-evaluation's investigations, and any call whose step is not known.", models: ["haiku"] },
];

export function createMcpMock(me: User, changed: () => void): Pick<Api, "mcp" | "inference" | "runners"> & { meSettings: Api["me"]["settings"] } {
  let jev: JevStatus = { enabled: true, unavailable: null };
  let inference: InferenceSettings = { models: { top: ["opus", "astra"], mid: ["sonnet"], small: ["haiku"] }, minEffort: { top: "high" } };
  let settings: MySettings = { reserve: { fiveHour: 20, weekly: 10 }, interactiveSlots: 1, manualOnly: false, tasks: TASKS.map((t) => t.id), taskChoices: TASKS, taskItems: "all", runnerPrivate: false, fixRedMain: true, fixRedMainRepos: ["photocraft"], setupDismissed: false, repos: ["designcraft", "photocraft", "textcraft"], repoChoices: ["designcraft", "fontcraft", "gridcraft", "iconcraft", "pdfcraft", "photocraft", "Sheetcraft", "wordcraft"] };
  const at = (ms: number) => new Date(NOW + ms).toISOString();
  const wait = <T>(v: T) => new Promise<T>((r) => setTimeout(() => r(v), 60));

  let runners: RunnerInfo[] = [
    { tokenId: 2, label: "desk-1", slots: 5, busy: 2, lastError: null, readiness: "ready", until: null, reason: null, fresh: true, lastSeen: at(-40_000), harness: "claude", models: { top: "opus", mid: "sonnet", small: "haiku" }, reserve: { fiveHour: 20, weekly: 10 },
      usage: { fiveHour: { usedPercent: 42, resetsAt: at(3 * 3600_000) }, weekly: { usedPercent: 18, resetsAt: at(4 * DAY) }, at: at(-40_000) },
      machine: { hostname: "kestrel", platform: "linux", arch: "x64" }, helperVersion: "1.3.0", createdAt: at(-30 * DAY), expiresAt: at(90 * DAY), maxCalls: 4, agent: true, answer: false },
    { tokenId: 7, label: "studio", slots: 2, busy: 0, lastError: null, readiness: "login-refresh", until: at(3 * MIN), reason: "no call fits before the Claude login is refreshed: the Task Runner has claude refresh it 4 minutes before it ends", fresh: true, lastSeen: at(-25_000), harness: "claude", models: { top: "opus", mid: "sonnet", small: "haiku" }, reserve: { fiveHour: 20, weekly: 10 },
      usage: { fiveHour: { usedPercent: 4, resetsAt: at(4.5 * 3600_000) }, weekly: { usedPercent: 9, resetsAt: at(5 * DAY) }, at: at(-25_000) },
      machine: { hostname: "studio.local", platform: "darwin", arch: "arm64" }, helperVersion: "1.3.0", createdAt: at(-2 * 3600_000), expiresAt: at(90 * DAY), maxCalls: 1, agent: true, answer: true },
    { tokenId: 3, label: "workstation", slots: 2, busy: 0, lastError: { text: "/api/remote/heartbeat: HTTP 502 bad gateway", at: at(-9 * MIN) }, readiness: "quota-held", until: at(95 * MIN), reason: "5-hour window 83% used (reserve 20% free)", fresh: true, lastSeen: at(-4 * MIN), harness: "codex", models: { top: "astra", mid: "astra-mini", small: "astra-mini" }, reserve: { fiveHour: 20, weekly: 10 },
      usage: { fiveHour: { usedPercent: 83, resetsAt: at(95 * MIN) }, weekly: { usedPercent: 61, resetsAt: at(2 * DAY) }, at: at(-4 * MIN) },
      machine: { hostname: "ws-0412", platform: "linux", arch: "x64" }, helperVersion: "1.3.0", createdAt: at(-12 * DAY), expiresAt: at(89 * DAY), maxCalls: 1, agent: false, answer: false },
    { tokenId: 4, label: "mini", slots: 1, busy: 0, lastError: { text: "Review of designcraft#412: the harness exited with code 1", at: at(-26 * MIN) }, readiness: "cooled-off", until: at(5 * 3600_000), reason: "its leases were lost 3 times within 2 hours (no heartbeat, or past the call's time limit)", fresh: true, lastSeen: at(-90_000), harness: "claude", models: { top: "opus", mid: "sonnet", small: "haiku" }, reserve: { fiveHour: 20, weekly: 10 },
      usage: { fiveHour: { usedPercent: 12, resetsAt: at(4 * 3600_000) }, weekly: { usedPercent: 30, resetsAt: at(4 * DAY) }, at: at(-90_000) },
      machine: null, helperVersion: "1.2.0", createdAt: at(-60 * DAY), expiresAt: at(80 * DAY), maxCalls: 1, agent: false, answer: false },
  ];
  // `?states=1` adds a runner that never reported in and one that stopped; left out by default, so the five-runner limit leaves room to approve a login.
  if (new URLSearchParams(location.search).get("states") === "1") runners.push(
    // Logged in but never reported in: its row says to start it.
    { tokenId: 8, label: "wsl", slots: null, busy: null, lastError: null, readiness: null, until: null, reason: null, fresh: false, lastSeen: null, harness: null, models: {}, reserve: null, usage: null,
      machine: { hostname: "desktop", platform: "linux", arch: "x64" }, helperVersion: "1.3.4", createdAt: at(-20 * MIN), expiresAt: at(90 * DAY), maxCalls: 4, agent: true, answer: false },
    // Reported in once, then stopped.
    { tokenId: 9, label: "old-box", slots: 1, busy: 0, lastError: null, readiness: "ready", until: null, reason: null, fresh: false, lastSeen: at(-3 * DAY), harness: "claude", models: { top: "opus", mid: "sonnet", small: "haiku" }, reserve: { fiveHour: 20, weekly: 10 }, usage: null,
      machine: { hostname: "old-box", platform: "linux", arch: "x64" }, helperVersion: "1.3.3", createdAt: at(-40 * DAY), expiresAt: at(50 * DAY), maxCalls: 4, agent: true, answer: false }
  );
  // `?runners=N` keeps the first N, for screenshots of a user with fewer Task Runners.
  const keep = new URLSearchParams(location.search).get("runners");
  if (keep !== null && /^\d+$/.test(keep)) runners = runners.slice(0, Number(keep));
  // `?runner=BCDF-GHJK` comes from this browser's address, `?runner=QRST-VWXZ` from another one.
  const pending = new Map<string, PendingRunnerLogin>([
    ["BCDFGHJK", { label: "desk", machine: { hostname: "desk-linux", platform: "linux", arch: "x64" }, ip: "203.0.113.24", yourIp: "203.0.113.24", startedAt: at(-50_000), helperVersion: "1.3.0", expiresAt: at(9 * MIN), scopes: { agent: true, answer: true } }],
    ["QRSTVWXZ", { label: "build-box", machine: { hostname: "build-07", platform: "linux", arch: "arm64" }, ip: "198.51.100.77", yourIp: "203.0.113.24", startedAt: at(-3 * MIN), helperVersion: "1.3.0", expiresAt: at(7 * MIN), scopes: { agent: true, answer: false } }],
  ]);
  const norm = (code: string) => code.replace(/-/g, "").toUpperCase();
  let nextRunner = 20;

  let next = 3;
  let tokens: McpToken[] = [
    { id: 2, label: "claude code", kind: "connector", canAnswer: false, canRun: false, createdAt: new Date(NOW - 3 * DAY).toISOString(), lastUsedAt: new Date(NOW - 40 * MIN).toISOString(), expiresAt: new Date(NOW + 87 * DAY).toISOString() },
  ];
  const settles = me.role !== "viewer";
  const list = () => ({ tokens: structuredClone(tokens), max: 5, path: "/mcp", answering: true });

  const staff = me.role !== "viewer";

  return {
    inference: {
      get: () => wait(structuredClone(inference)),
      async put(body) {
        if (me.role !== "operator") throw new Error("only operators change the accepted models");
        const minEffort = { ...inference.minEffort };
        for (const [t, e] of Object.entries(body.minEffort ?? {})) {
          if (e === null) delete minEffort[t as keyof typeof minEffort];
          else minEffort[t as keyof typeof minEffort] = e;
        }
        inference = { models: body.models ?? inference.models, minEffort };
        changed();
        return wait(structuredClone(inference));
      },
      jev: () => wait(structuredClone(jev)),
      async setJev(enabled) {
        if (me.role !== "operator") throw new Error("only operators switch Jev");
        jev = { enabled, unavailable: enabled ? null : { reason: "switched off", since: new Date(NOW).toISOString() } };
        changed();
        return wait(structuredClone(jev));
      },
    },
    meSettings: {
      get: () => wait(structuredClone(settings)),
      async put(body) {
        if (me.role === "viewer") throw new Error("viewers have no settings");
        const ok = (n: number) => Number.isInteger(n) && n >= 0 && n <= 90;
        if (body.reserve && (!ok(body.reserve.fiveHour) || !ok(body.reserve.weekly))) throw new Error("keep-free values are whole numbers from 0 to 90");
        settings = { ...settings, ...structuredClone(body), ...(body.repos && { repos: [...new Set(body.repos)].sort() }), ...(body.fixRedMainRepos && { fixRedMainRepos: [...new Set(body.fixRedMainRepos)].sort() }), ...(body.tasks && { tasks: TASKS.map((t) => t.id).filter((id) => body.tasks!.includes(id)) }) };
        changed();
        return wait(structuredClone(settings));
      },
    },
    runners: {
      list: () => wait({ runners: structuredClone(runners), answering: settles }),
      pending: (code) => wait(structuredClone(pending.get(norm(code)) ?? null)),
      async approve(code, label, scopes, otherMachine) {
        if (!staff) throw new Error("viewers cannot add Task Runners");
        if (scopes.answer && !settles) throw new Error("only operators and maintainers let a Task Runner send commands");
        const p = pending.get(norm(code));
        if (!p) throw new Error("no pending Task Runner login has this code");
        if (p.ip !== p.yourIp && !otherMachine) throw new Error("this login was started from another address than yours");
        if (runners.length >= 10) throw new Error("you have 10 Task Runners; revoke one first");
        pending.delete(norm(code));
        runners = [{ tokenId: nextRunner++, label: label?.trim() || p.label, slots: null, busy: null, lastError: null, readiness: null, until: null, reason: null, fresh: false, lastSeen: null, harness: null, models: {}, reserve: null, usage: null,
          machine: p.machine, helperVersion: p.helperVersion, createdAt: at(0), expiresAt: at(90 * DAY), maxCalls: 4, ...scopes }, ...runners];
        changed();
        return wait({ ok: true });
      },
      async deny(code) {
        if (!pending.delete(norm(code))) throw new Error("no pending Task Runner login has this code");
        changed();
        return wait({ ok: true });
      },
      async revoke(id) {
        if (!runners.some((r) => r.tokenId === id)) throw new Error("you have no such Task Runner");
        runners = runners.filter((r) => r.tokenId !== id);
        changed();
        return wait({ ok: true });
      },
      async setScopes(id, scopes) {
        const cur = runners.find((r) => r.tokenId === id);
        if (!cur) throw new Error("you have no such Task Runner");
        if (scopes.answer && !cur.answer && !settles) throw new Error("only operators and maintainers let a Task Runner send commands");
        runners = runners.map((r) => (r.tokenId === id ? { ...r, ...scopes } : r));
        changed();
        return wait({ ok: true });
      },
      async setMaxCalls(id, maxCalls) {
        if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > 64) throw new Error("maxCalls must be a whole number from 1 to 64");
        if (!runners.some((r) => r.tokenId === id)) throw new Error("you have no such Task Runner");
        runners = runners.map((r) => (r.tokenId === id ? { ...r, maxCalls, ...(r.slots !== null && r.slots >= 2 && { slots: maxCalls + 1 }) } : r));
        changed();
        return wait({ ok: true });
      },
      async rename(id, raw) {
        const label = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
        if (!label || label.length > 64) throw new Error("a Task Runner's name is 1 to 64 characters");
        if (!runners.some((r) => r.tokenId === id)) throw new Error("you have no such Task Runner");
        runners = runners.map((r) => (r.tokenId === id ? { ...r, label } : r));
        changed();
        return wait({ ok: true });
      },
    },
    mcp: {
      tokens: () => wait(list()),
      async create(label, answer = false) {
        if (me.role === "viewer") throw new Error("viewers cannot make agent tokens");
        if (answer && !settles) throw new Error("only operators and maintainers make tokens that send commands");
        if (tokens.length >= 5) throw new Error("you have 5 connector tokens; revoke one first");
        const id = next++;
        tokens = [{ id, label: label.trim() || null, kind: "connector", canAnswer: answer, canRun: false, createdAt: new Date(NOW).toISOString(), lastUsedAt: null, expiresAt: new Date(NOW + (answer ? 7 : 90) * DAY).toISOString() }, ...tokens];
        changed();
        return wait({ ...list(), id, token: `acmcp_mock${id}${"x".repeat(36)}` });
      },
      async revoke(id) {
        if (!tokens.some((t) => t.id === id)) throw new Error("you have no such token");
        tokens = tokens.filter((t) => t.id !== id);
        changed();
        return wait(list());
      },
    },
  };
}
