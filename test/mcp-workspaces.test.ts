// Workspaces through the MCP server: offered only where a kubernetes environment takes workspaces, opened on a recorded
// default-branch commit, seen only by their owner (an operator's override is audited), the patch applied before any other
// call, results (images too) returned through the runner's agent server, a call that outlives its wait read later, builds
// that run their lines one after another with a live state, the agent build share's wait and queue, and the workspaces
// permission: operators' and maintainers' by default, and turned off per login, which closes the login's workspaces.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { addLogin, setWorkspaces } from "../src/access.ts";
import { AgentWorkspaceServer, BUILD_LOG_DIR, BUILD_TOOL, SETUP_TOOL } from "../src/build/agent-workspaces.ts";
import { createEnv } from "../src/build/envs.ts";
import type { KubeApi } from "../src/build/kube-api.ts";
import { getWorkspace, moveWorkspace } from "../src/build/workspaces.ts";
import type { WorkspaceToolResult } from "../src/build/workspace-tools.ts";
import { STDIN_MAX_BYTES } from "../src/build/workspace-tool-specs.ts";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import { createToken, isRestricted, loadToken } from "../src/dash/mcp/tokens.ts";
import { connect } from "../src/db.ts";
import { WORKSPACES_OFF_DONE, workspacesOffSqlite } from "../src/db/workspaces-off.ts";
import type { Role } from "../src/dash/types.ts";
import { OPERATOR, world, type World } from "./world-db.ts";

const MAIN = "a".repeat(40);
let current: World | null = null;
afterEach(() => current?.close());

async function fresh(k8s = true): Promise<World> {
  const w = current = await (await world()).repo();
  const at = "2026-01-02T00:00:00Z";
  await w.db.run(w.db.k.insertInto("main_ci").values({ repo: "app", head_sha: MAIN, branch: "main", state: "green", failing: "[]", checks: "[]", committed_at: at, first_seen_at: at, state_changed_at: at, updated_at: at }));
  if (k8s) await createEnv(w.db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2 }, OPERATOR);
  return w;
}

const envOf = (w: World, role: Role, login = role === "operator" ? OPERATOR : "maint", canWrite = true, canAnswer = true, mayUseWorkspaces = true): McpEnv => ({
  db: w.db, baseUrl: null, credential: "connector", canAnswer, mayUseWorkspaces, expensive: () => 0, commandItems: () => 0,
  user: async () => ({ login, role, canWrite: async () => canWrite, canRead: async () => true }),
});

let id = 0;
const rpc = async (env: McpEnv, method: string, params?: Record<string, unknown>): Promise<any> => (await handleMcp(env, { jsonrpc: "2.0", id: ++id, method, ...(params ? { params } : {}) }))!.result;
async function call(env: McpEnv, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean; content: any[] }> {
  const r = await rpc(env, "tools/call", { name, arguments: args });
  return { text: r.content[0].text as string, isError: r.isError === true, content: r.content };
}
const json = async (env: McpEnv, name: string, args: Record<string, unknown>): Promise<any> => {
  const r = await call(env, name, { ...args, format: "json" });
  assert.equal(r.isError, false, r.text);
  return JSON.parse(r.text);
};
const names = async (env: McpEnv): Promise<string[]> => (await rpc(env, "tools/list")).tools.map((t: { name: string }) => t.name);

/** A server whose sessions answer from `answer`, recording the calls in order. */
function fakeServer(w: World, answer: (tool: string, args: any) => WorkspaceToolResult = () => ({ text: "exited 0 after 0.1 s\nok" })) {
  const ran: { tool: string; args: any }[] = [];
  const server = new AgentWorkspaceServer(w.db, null, () => {}, () => ({
    whenReady: async () => {},
    call: async (tool: string, args: unknown, row: number) => {
      ran.push({ tool, args });
      const res = answer(tool, args);
      await w.db.run(w.db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify(res), finished_at: new Date().toISOString() }).where("id", "=", row));
      return res;
    },
  }));
  return { server, ran };
}
/** Polls a condition every few ms; the deadline is generous because it only ends a hang, and a slow run never trips it. */
const until = async (what: string, cond: () => boolean | Promise<boolean>): Promise<void> => {
  const end = Date.now() + 30_000;
  while (!(await cond())) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const settle = (server: AgentWorkspaceServer): Promise<void> => until("the server to go idle", () => !server.running);
/** The agent's tool call waiting on a workspace has stored its row (a CLI row has no agent login), so a serve pass now sees it. */
const queuedFor = (w: World, ws: number): Promise<void> => until(`a queued call for workspace ${ws}`, async () =>
  (await w.db.get(w.db.k.selectFrom("workspace_calls").select("id").where("workspace_id", "=", ws).where("state", "=", "queued").where("agent_login", "is not", null))) !== undefined);

test("the workspace tools are offered to operators and maintainers only where a kubernetes environment takes workspaces", async () => {
  const none = await fresh(false);
  assert.equal((await names(envOf(none, "operator"))).includes("workspace_open"), false);
  const r = await call(envOf(none, "operator"), "workspace_open", { repo: "app" });
  assert.equal(r.isError, true);
  assert.match(r.text, /no kubernetes build environment takes workspaces/);
  none.close();
  const w = await fresh();
  for (const role of ["operator", "maintainer"] as const) {
    const list = await names(envOf(w, role));
    for (const n of ["workspace_base", "workspace_open", "workspace_build", "workspace_shell", "workspace_screenshot", "workspace_diff", "workspace_close"]) assert.ok(list.includes(n), `${role}: ${n}`);
  }
  assert.equal((await names(envOf(w, "viewer"))).includes("workspace_open"), false);
  // A credential made without commands, and a login without the workspaces permission (an operator's too), are offered none of
  // them, and a call refuses, the workspace tools included.
  for (const [env, why] of [[envOf(w, "operator", OPERATOR, true, false), /cannot send commands/], [envOf(w, "operator", OPERATOR, true, true, false), /does not have the workspaces permission/]] as const) {
    assert.deepEqual((await names(env)).filter((n) => n.includes("workspace")), []);
    for (const [name, args] of [["workspace_open", { repo: "app" }], ["list_workspaces", {}], ["workspace_build", { workspace: 1, steps: ["true"] }], ["workspace_shell", { workspace: 1, command: "ls" }], ["workspace_read", { workspace: 1, path: "x" }]] as const) {
      const r = await call(env, name, args);
      assert.equal(r.isError, true, name);
      assert.match(r.text, why, name);
    }
  }
});

test("a workspace opens on the current head by default, never on an unrecorded commit, at most agent_workspaces_per_login per user, and its patch is queued as its setup", async () => {
  const w = await fresh(false);
  // Workspace slots enough that the agents' share over all users (half of them) does not refuse before the per-user cap.
  await createEnv(w.db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { workspaceSlots: 40 } }, OPERATOR);
  const maint = envOf(w, "maintainer");
  assert.equal((await call(maint, "workspace_open", { repo: "app", base: "c".repeat(40) })).isError, true);
  assert.match((await call(maint, "workspace_open", { repo: "app", patch: "diff --git a/x b/x\nGIT binary patch\n" })).text, /binary/);
  const v = await json(maint, "workspace_open", { repo: "app", patch: "diff --git a/x b/x\n" });
  assert.equal(v.base, MAIN);
  assert.equal(v.owner, "maint");
  assert.equal(v.patch, "queued");
  assert.equal((await getWorkspace(w.db, v.id))!.owner, "agent:maint");
  // The default cap is the agent_workspaces_per_login setting's default: the user opens until refused.
  let held = 1;
  for (;;) {
    const r = await call(maint, "workspace_open", { repo: "app" });
    if (r.isError) {
      assert.match(r.text, new RegExp(`already has ${held} live workspaces .*; ${held} live workspaces, the most one user may hold`));
      break;
    }
    held++;
    assert.ok(held <= 20, "the per-user cap refuses before the agents' share");
  }
  assert.ok(held > 3, `a user may hold more than 3 live workspaces (held ${held})`);
  // The setting is read at each open: lowered below what the user holds, the refusal names the new cap and the count.
  await w.db.run(w.db.k.insertInto("settings").values([{ key: "agent_workspaces_per_login", value: "2" }]));
  const lowered = await call(maint, "workspace_open", { repo: "app" });
  assert.equal(lowered.isError, true);
  assert.match(lowered.text, new RegExp(`already has ${held} live workspaces .*; 2 live workspaces, the most one user may hold`));
  const other = envOf(w, "maintainer", "other");
  assert.equal((await call(other, "workspace_open", { repo: "app" })).isError, false);
  assert.equal((await call(other, "workspace_open", { repo: "app" })).isError, false);
  assert.match((await call(other, "workspace_open", { repo: "app" })).text, /already has 2 live workspaces .*; 2 live workspaces, the most one user may hold/);
  assert.equal((await call(envOf(w, "maintainer", "maint", false), "workspace_open", { repo: "app" })).isError, true, "a maintainer needs write access");
});

test("an operator's limit for one login caps that login's live workspaces and names itself, others keep the setting, and a maintainer cannot set one", async () => {
  const w = await fresh(false);
  await createEnv(w.db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { workspaceSlots: 40 } }, OPERATOR);
  await addLogin(w.db, OPERATOR, "maint", "maintainer", null);
  await addLogin(w.db, OPERATOR, "other", "maintainer", null);
  const maint = envOf(w, "maintainer"), other = envOf(w, "maintainer", "other"), op = envOf(w, "operator");
  const stored = async () => (await w.db.get(w.db.k.selectFrom("access").select(["agent_workspaces_max", "agent_build_slots_max"]).where("login", "=", "maint")))!;
  const audits = async () => (await w.db.all(w.db.k.selectFrom("audit").select("login").where("action", "=", "access-agent-limits"))).length;
  // A maintainer is not offered the tools and is refused writing their own limit: nothing is stored or audited.
  assert.equal((await names(maint)).some((n) => n.endsWith("_agent_limits")), false);
  for (const [name, args] of [["set_agent_limits", { login: "maint", workspaces: 50 }], ["list_agent_limits", {}]] as const) {
    const r = await call(maint, name, args);
    assert.equal(r.isError, true, name);
    assert.match(r.text, /only operators/, name);
  }
  assert.equal((await stored()).agent_workspaces_max, null);
  assert.equal(await audits(), 0);
  // The operator sets maint's limit of live workspaces to 2.
  assert.ok((await names(op)).includes("set_agent_limits"));
  const set = await call(op, "set_agent_limits", { login: "maint", workspaces: 2 });
  assert.equal(set.isError, false, set.text);
  assert.equal(Number((await stored()).agent_workspaces_max), 2);
  assert.equal((await stored()).agent_build_slots_max, null, "a limit left out stays as it was");
  assert.equal(await audits(), 1);
  assert.deepEqual((await json(op, "list_agent_limits", {})).logins, [{ login: "maint", workspaces: 2, builds: null }]);
  assert.equal((await call(op, "set_agent_limits", { login: "maint", workspaces: 1001 })).isError, true);
  // maint's third workspace is refused naming the limit of 2 and that it is an operator's; other opens a third.
  for (let i = 0; i < 2; i++) assert.equal((await call(maint, "workspace_open", { repo: "app" })).isError, false);
  const refused = await call(maint, "workspace_open", { repo: "app" });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /already has 2 live workspaces .*; 2 live workspaces, the most maint may hold \(an operator's limit for maint\)/);
  for (let i = 0; i < 3; i++) assert.equal((await call(other, "workspace_open", { repo: "app" })).isError, false, `other's workspace ${i + 1}`);
  // maint sees its own limit in the queue; other sees the setting.
  assert.deepEqual([(await json(maint, "workspace_queue", {})).limits.workspaces, (await json(maint, "workspace_queue", {})).limits.workspacesOverride], [2, true]);
  assert.equal((await json(other, "workspace_queue", {})).limits.workspacesOverride, false);
  // Cleared (0), maint has the setting again.
  assert.equal((await call(op, "set_agent_limits", { login: "maint", workspaces: 0 })).isError, false);
  assert.equal((await stored()).agent_workspaces_max, null);
  assert.equal((await call(maint, "workspace_open", { repo: "app" })).isError, false);
});

test("a workspace is seen only by who opened it; an operator's use of another's is audited, and the tools reach no other workspace", async () => {
  const w = await fresh();
  const ws = (await json(envOf(w, "maintainer"), "workspace_open", { repo: "app" })).id;
  const other = envOf(w, "maintainer", "someone-else");
  for (const [name, args] of [["workspace_status", { workspace: ws }], ["workspace_shell", { workspace: ws, command: "ls", wait_sec: 0 }], ["workspace_build", { workspace: ws, steps: ["true"], wait_sec: 0 }], ["workspace_close", { workspace: ws }]] as const) {
    const r = await call(other, name, args);
    assert.equal(r.isError, true, name);
    assert.match(r.text, /no workspace \d+ of yours/, name);
  }
  assert.deepEqual((await json(other, "list_workspaces", {})).workspaces, []);
  assert.equal((await call(other, "list_workspaces", { all_users: true })).isError, true, "only operators list everyone's");
  const op = envOf(w, "operator");
  const overrides = async () => (await w.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'mcp-workspace-override'").get() as { n: number }).n;
  assert.deepEqual((await json(op, "list_workspaces", {})).workspaces, [], "an operator's own list holds only theirs");
  assert.equal(await overrides(), 0);
  assert.deepEqual((await json(op, "list_workspaces", { all_users: true })).workspaces.map((x: { id: number }) => x.id), [ws]);
  assert.equal((await call(op, "workspace_status", { workspace: ws })).isError, false);
  assert.equal(await overrides(), 2);
  const { createWorkspace } = await import("../src/build/workspaces.ts");
  const cli = await createWorkspace(w.db, { repo: "app", baseSha: MAIN, envId: "pods", owner: "cli" });
  assert.equal((await call(envOf(w, "operator"), "workspace_shell", { workspace: cli, command: "ls", wait_sec: 0 })).isError, true);
  assert.equal((await w.db.prepare("SELECT COUNT(*) AS n FROM workspace_calls WHERE workspace_id = ?").get(cli) as { n: number }).n, 0);
});

test("the patch is applied before any other call, results and images come back, and a call past its wait is read later", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app", patch: "diff --git a/x b/x\n" })).id;
  const png = "iVBORw0KGgo=";
  const { server, ran } = fakeServer(w, (tool) => (tool === "screenshot" ? { text: "screenshot 1", images: [{ data: png, mimeType: "image/png" }] } : { text: "exited 0 after 0.1 s\nok" }));
  // Queued while the setup waits: the shell call does not run first.
  const pending = call(maint, "workspace_shell", { workspace: ws, command: "cargo build", wait_sec: 0 });
  const early = await pending;
  assert.match(early.text, /still running/);
  const callId = Number(/call (\d+)/.exec(early.text)![1]);
  await server.serve();
  await settle(server);
  assert.deepEqual(ran.map((r) => r.tool), ["shell"], "only the setup ran");
  assert.equal(ran[0]!.args.command, "git apply --whitespace=nowarn -");
  await server.serve();
  await settle(server);
  assert.deepEqual(ran.map((r) => r.args.command), ["git apply --whitespace=nowarn -", "cargo build"]);
  assert.match((await call(maint, "workspace_result", { workspace: ws, call: callId, wait_sec: 0 })).text, /exited 0/);
  assert.equal((await json(maint, "workspace_status", { workspace: ws })).patch, "applied");
  const shot = call(maint, "workspace_screenshot", { workspace: ws, wait_sec: 5 });
  await queuedFor(w, ws);
  await server.serve();
  const r = await shot;
  assert.equal(r.content.find((c: { type: string }) => c.type === "image")?.data, png);
});

test("a patch that did not apply refuses the workspace's other calls, and a session that cannot reach the cluster still answers", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app", patch: "diff --git a/x b/x\n" })).id;
  const { server, ran } = fakeServer(w, () => ({ text: "exited 1 after 0.1 s\nerror: patch failed: x:1" }));
  await server.serve();
  await settle(server);
  assert.match((await json(maint, "workspace_status", { workspace: ws })).patch, /^failed: exited 1/);
  const shell = call(maint, "workspace_shell", { workspace: ws, command: "cargo test", wait_sec: 5 });
  await queuedFor(w, ws);
  await server.serve();
  const r = await shell;
  assert.equal(r.isError, true);
  assert.match(r.text, /patch did not apply/);
  assert.deepEqual(ran.map((x) => x.args.command), ["git apply --whitespace=nowarn -"], "the build never ran on the unpatched tree");

  // Outside the cluster the session only refuses, without settling its row: the server stores that answer.
  const plain = (await json(maint, "workspace_open", { repo: "app" })).id;
  const offline = new AgentWorkspaceServer(w.db, null, () => {});
  const read = call(maint, "workspace_read", { workspace: plain, path: "Cargo.toml", wait_sec: 5 });
  await queuedFor(w, plain);
  await offline.serve();
  const out = await read;
  assert.equal(out.isError, true);
  assert.match(out.text, /not in the cluster/);
});

test("rows the server does not own are left alone, a closed workspace refuses its queued calls, and a restart fails calls of unknown outcome", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  const at = new Date().toISOString();
  // A row the CLI's `workspace tool` made runs in the CLI, never here.
  await w.db.run(w.db.k.insertInto("workspace_calls").values({ workspace_id: ws, tool: "shell", args: "{}", state: "queued", created_at: at }));
  // A row an earlier runner left running before the helper gave it a number.
  const stuck = Number((await w.db.get(w.db.k.insertInto("workspace_calls").values({ workspace_id: ws, tool: "read", args: "{}", state: "running", created_at: at, agent_login: "maint" }).returning("id")))!.id);
  const { server, ran } = fakeServer(w);
  await server.recover();
  assert.equal((await w.db.get(w.db.k.selectFrom("workspace_calls").select("state").where("id", "=", stuck)))!.state, "failed");
  await server.serve();
  assert.deepEqual(ran, []);
  const queued = call(maint, "workspace_read", { workspace: ws, path: "Cargo.toml", wait_sec: 5 });
  await queuedFor(w, ws);
  assert.match((await call(maint, "workspace_close", { workspace: ws })).text, /closed/);
  const r = await queued;
  assert.equal(r.isError, true);
  assert.match(r.text, /closed/);
  assert.equal((await getWorkspace(w.db, ws))!.state, "ended");
  assert.equal((await call(maint, "workspace_shell", { workspace: ws, command: "ls" })).isError, true);
  assert.equal((await w.db.prepare("SELECT COUNT(*) AS n FROM workspace_calls WHERE tool = ?").get(SETUP_TOOL) as { n: number }).n, 0);
});

test("agents' workspaces take at most half of an environment's workspace slots over all users, also for calls made at once", async () => {
  const w = await fresh(false);
  await createEnv(w.db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { workspaceSlots: 4 } }, OPERATOR);
  const open = (login: string) => call(envOf(w, "maintainer", login), "workspace_open", { repo: "app" });
  const all = await Promise.all(["ann", "bea", "cal", "dee"].map(open));
  assert.equal(all.filter((r) => !r.isError).length, 2);
  assert.match(all.find((r) => r.isError)!.text, /at their limit/);
  const first = (await json(envOf(w, "operator"), "list_workspaces", { all_users: true })).workspaces[0].id;
  await call(envOf(w, "operator"), "workspace_close", { workspace: first });
  assert.equal((await open("eve")).isError, false, "a closed workspace gives its place back");
});

test("a patch over the limit once its final newline is added is refused at once, and one at the limit reaches git apply whole", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const head = "diff --git a/x b/x\n";
  const full = head + " ".repeat(STDIN_MAX_BYTES - head.length);
  const r = await call(maint, "workspace_open", { repo: "app", patch: full });
  assert.equal(r.isError, true);
  assert.match(r.text, new RegExp(`larger than ${STDIN_MAX_BYTES / 1024 ** 2} MiB`));
  const ws = (await json(maint, "workspace_open", { repo: "app", patch: full.slice(0, -1) })).id;
  const { server, ran } = fakeServer(w);
  await server.serve();
  await settle(server);
  assert.equal(ran[0]!.args.stdin, `${full.slice(0, -1)}\n`, "the setup gives git apply the whole patch");
  assert.equal((await json(maint, "workspace_status", { workspace: ws })).patch, "applied");
});

test("workspace_status says when a resume rebuilt the workspace and lost changes", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  assert.equal((await json(maint, "workspace_status", { workspace: ws })).restored, null);
  const checkpoint = "checkpoint 2026-01-02T23:00:00.000Z";
  const at = "2026-01-03T00:00:00.000Z";
  await moveWorkspace(w.db, ws, ["requested"], "ready", { restored: checkpoint, restored_at: at });
  const v = await json(maint, "workspace_status", { workspace: ws });
  assert.equal(v.restored, checkpoint);
  assert.equal(v.restoredAt, at);
  assert.match((await call(maint, "workspace_status", { workspace: ws })).text, /resumed .*checkpoint of 2026-01-02T23:00.*were lost/);
});

test("workspace_diff resumes a parked workspace and then reads its changes", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  await moveWorkspace(w.db, ws, ["requested"], "parked", { base_commit: MAIN });
  const diff = "diff --git a/x b/x\n";
  const api = {
    listPods: async () => [{ metadata: { name: "pod", labels: { "craft.build/workspace": String(ws) } }, status: { phase: "Running" } }],
    exec: async (_ns: string, _pod: string, _container: string, argv: string[]) => ({ exitCode: 0, stdout: Buffer.from(argv[0] === "head" ? diff : "WS exited 0 1 0\n"), stderr: Buffer.alloc(0), truncated: false }),
  } as unknown as KubeApi;
  const server = new AgentWorkspaceServer(w.db, api, () => {});
  const asked = call(maint, "workspace_diff", { workspace: ws, format: "json" });
  await queuedFor(w, ws);
  await server.serve();
  // The launcher's part: once the row asks for a pod again, bring it up.
  await until("the workspace to leave parked", async () => (await getWorkspace(w.db, ws))!.state !== "parked");
  await moveWorkspace(w.db, ws, ["requested"], "ready", { pod: "pod" });
  const r = await asked;
  assert.equal(r.isError, false, r.text);
  assert.equal(JSON.parse(r.text).diff, diff);
});

test("the runner drops the session of a workspace that is no longer live", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  const server = new AgentWorkspaceServer(w.db, null, () => {});
  const first = server.sessionOf(ws);
  await server.serve();
  assert.equal(server.sessionOf(ws), first, "a live workspace keeps its session");
  await call(maint, "workspace_close", { workspace: ws });
  await server.serve();
  assert.notEqual(server.sessionOf(ws), first);
});

test("a build runs its lines one after another, every line also after one fails, shows each line's state while it runs, and returns exit codes, log ends and images", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  const png = "iVBORw0KGgo=";
  const exits: Record<string, number> = { "cargo build": 0, "cargo test": 101, "cargo run --bin shot": 0 };
  const lines = new Map<number, string>();
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const ran: string[] = [];
  const server = new AgentWorkspaceServer(w.db, null, () => {}, () => ({
    whenReady: async () => {},
    call: async (tool: string, args: any, row: number) => {
      let res: WorkspaceToolResult;
      if (tool === "shell" && args.background) {
        const line = Object.keys(exits).find((c) => args.command.includes(`'${c}'`))!;
        lines.set(row, line);
        ran.push(line);
        res = { text: JSON.stringify({ id: row }) };
      } else if (tool === "shell_status") {
        const line = lines.get(args.id)!;
        if (line === "cargo test") await held;
        res = { text: `exited ${exits[line]} after 2.0 s, 10 bytes of output in all\n(no new output)` };
      } else if (tool === "shell" && args.command.startsWith("tail")) res = { text: `exited 0 after 0.1 s\nend of ${args.command.includes("line-2") ? "the tests" : "a line"}` };
      else if (tool === "shell") res = { text: "exited 0 after 0.1 s\n2048 shots/main.png\n12 out/report.txt" };
      else if (tool === "read") res = { text: "shots/main.png: image/png", images: [{ data: png, mimeType: "image/png" }] };
      else throw new Error(`unexpected ${tool}`);
      await w.db.run(w.db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify(res), finished_at: new Date().toISOString() }).where("id", "=", row));
      return res;
    },
  }));
  const queued = await call(maint, "workspace_build", { workspace: ws, steps: ["cargo build", "cargo test", "cargo run --bin shot"], files: ["shots/*.png", "out/*"], wait_sec: 0 });
  const build = Number(/call (\d+)/.exec(queued.text)![1]);
  await server.serve();
  await until("the second build line to run", () => ran.length >= 2);
  // While line 2 runs, the state comes from the runner's progress, not a log.
  const live = (await call(maint, "workspace_result", { workspace: ws, call: build, wait_sec: 0 })).text;
  assert.match(live, /running line 2 of 3/);
  assert.match(live, /1\. ok, \d+ s: cargo build/);
  assert.match(live, /3\. waiting: cargo run --bin shot/);
  assert.match((await call(maint, "workspace_status", { workspace: ws })).text, /build running: running line 2 of 3/);
  release();
  await settle(server);
  const done = await call(maint, "workspace_result", { workspace: ws, call: build, wait_sec: 5 });
  assert.equal(done.isError, false, done.text);
  assert.deepEqual(ran, ["cargo build", "cargo test", "cargo run --bin shot"]);
  assert.match(done.text, /2 of 3 lines passed/);
  assert.match(done.text, /2\. failed \(exit 101\)/);
  assert.match(done.text, /line 2, end of its log[^\n]*\nend of the tests/);
  assert.match(done.text, /out\/report\.txt \(12 bytes\)/);
  assert.equal(done.content.find((c: { type: string }) => c.type === "image")?.data, png);
  // The rows a build runs for its lines stay out of the workspace's recent calls.
  assert.deepEqual((await json(maint, "workspace_status", { workspace: ws })).recentCalls.map((c: { tool: string }) => c.tool), ["build"]);
});

/** A scripted build session: each line's command exits with `exits[command]`, a tail prints the line it read, other calls are refused. */
function buildSession(w: World, exits: Record<string, number>, o: { hold?: string; ran?: { tool: string; args: any; row: number }[] } = {}) {
  const lines = new Map<number, string>();
  return () => ({
    whenReady: async () => {},
    call: async (tool: string, args: any, row: number) => {
      o.ran?.push({ tool, args, row });
      let res: WorkspaceToolResult;
      if (tool === "shell" && args.background) {
        lines.set(row, Object.keys(exits).find((c) => args.command.includes(`'${c}'`))!);
        res = { text: JSON.stringify({ id: row }) };
      } else if (tool === "shell_status") {
        const line = lines.get(args.id) ?? (await w.db.get(w.db.k.selectFrom("workspace_calls").select("args").where("id", "=", args.id)).then((r) => Object.keys(exits).find((c) => r!.args.includes(`'${c}'`))))!;
        if (line === o.hold) await new Promise(() => {}); // the runner restarts here: this call never answers
        res = { text: `exited ${exits[line]} after 2.0 s, 10 bytes of output in all\n(no new output)` };
      } else if (tool === "shell" && args.command.startsWith("tail")) res = { text: `exited 0 after 0.1 s\nend of the log of line ${/line-(\d+)\.log/.exec(args.command)![1]}` };
      else res = { text: `refused: unexpected ${tool}`, isError: true };
      await w.db.run(w.db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify(res), finished_at: new Date().toISOString() }).where("id", "=", row));
      return res;
    },
  });
}

test("a runner restart during a build carries on with it and returns the real exit status and log", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  const before = new AgentWorkspaceServer(w.db, null, () => {}, buildSession(w, { "cargo build": 0, "cargo clippy": 3, "cargo test": 0 }, { hold: "cargo clippy" }));
  const queued = await call(maint, "workspace_build", { workspace: ws, steps: ["cargo build", "cargo clippy", "cargo test"], wait_sec: 0 });
  const build = Number(/call (\d+)/.exec(queued.text)![1]);
  await before.serve();
  // Line 2's wait only, found by the call it waits on: line 1's status row also shows as running until its session answers.
  let held = 0;
  await until("line 2's status wait", async () => {
    const rows = await w.db.all(w.db.k.selectFrom("workspace_calls").select(["id", "tool", "args", "state"]).where("parent_id", "=", build));
    const start = rows.find((r) => r.tool === "shell" && r.args.includes("'cargo clippy'"));
    held = rows.find((r) => r.tool === "shell_status" && r.state === "running" && JSON.parse(r.args).id === start?.id)?.id ?? 0;
    return held !== 0;
  });
  assert.match((await call(maint, "workspace_result", { workspace: ws, call: build, wait_sec: 0 })).text, /running line 2 of 3/);

  // A new runner: the first one's build is still marked running, line 2's command still runs in the workspace and then exits 3.
  const ran: { tool: string; args: any; row: number }[] = [];
  const after = new AgentWorkspaceServer(w.db, null, () => {}, buildSession(w, { "cargo build": 0, "cargo clippy": 3, "cargo test": 0 }, { ran }));
  await after.recover();
  await settle(after);
  const done = await call(maint, "workspace_result", { workspace: ws, call: build, wait_sec: 5 });
  assert.equal(done.isError, false, done.text);
  assert.doesNotMatch(done.text, /restarted/);
  assert.deepEqual(ran.filter((r) => r.tool === "shell" && r.args.background).map((r) => /'cargo [a-z]+'/.exec(r.args.command)![0]), ["'cargo test'"], "only the line that had not started starts");
  assert.match(done.text, /1\. ok, \d+ s: cargo build/);
  assert.match(done.text, /2\. failed \(exit 3\), \d+ s: cargo clippy/);
  assert.match(done.text, /3\. ok, \d+ s: cargo test/);
  for (const n of [1, 2, 3]) assert.match(done.text, new RegExp(`line ${n}, end of its log[^\\n]*\\nend of the log of line ${n}`));
  assert.notEqual((await w.db.get(w.db.k.selectFrom("workspace_calls").select("state").where("id", "=", held)))!.state, "running", "the first runner's wait does not stay running");
});

test("a resumed build line without a recorded call reattaches its start row, or starts only when it has none", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  const at = new Date().toISOString();
  const insert = async (v: { tool: string; args: string; n?: number; parent_id?: number }): Promise<number> => Number((await w.db.get(w.db.k.insertInto("workspace_calls").values({ workspace_id: ws, state: "running", created_at: at, started_at: at, agent_login: "maint", ...v }).returning("id")))!.id);
  // Two builds an earlier runner left with line 1 running before it recorded the line's call.
  const seed = async (command: string): Promise<number> => {
    const id = await insert({ tool: BUILD_TOOL, args: JSON.stringify({ steps: [command], step_minutes: 60, files: [], log_lines: 40 }) });
    const progress = { startedAt: at, phase: "lines", lines: [{ line: 1, command, state: "running", exitCode: null, seconds: null, call: null, log: `${BUILD_LOG_DIR}/${id}/line-1.log` }] };
    await w.db.run(w.db.k.updateTable("workspace_calls").set({ progress: JSON.stringify(progress) }).where("id", "=", id));
    return id;
  };
  const started = await seed("cargo build");
  const unstarted = await seed("cargo test");
  // The first one's start row: the session had given it a call number, so it may run in the workspace.
  const dir = `${BUILD_LOG_DIR}/${started}`;
  const startRow = await insert({ tool: "shell", n: 7, parent_id: started, args: JSON.stringify({ command: `mkdir -p '${dir}' && bash -c 'cargo build' > '${dir}/line-1.log' 2>&1`, background: true }) });
  const ran: { tool: string; args: any; row: number }[] = [];
  const server = new AgentWorkspaceServer(w.db, null, () => {}, buildSession(w, { "cargo build": 0, "cargo test": 2 }, { ran }));
  await server.recover();
  await settle(server);
  const starts = ran.filter((r) => r.tool === "shell" && r.args.background);
  assert.deepEqual(starts.filter((r) => r.args.command.includes("'cargo build'")).map((r) => r.row), [startRow], "the start row goes back to the session");
  assert.equal(starts.filter((r) => r.args.command.includes("'cargo test'")).length, 1, "a line with no start row starts once");
  const startRows = async (build: number) => (await w.db.all(w.db.k.selectFrom("workspace_calls").select("args").where("parent_id", "=", build).where("tool", "=", "shell"))).filter((r) => JSON.parse(r.args).background === true).length;
  assert.equal(await startRows(started), 1);
  assert.equal(await startRows(unstarted), 1);
  const a = await call(maint, "workspace_result", { workspace: ws, call: started, wait_sec: 5 });
  assert.match(a.text, /1 of 1 lines passed/);
  const b = await call(maint, "workspace_result", { workspace: ws, call: unstarted, wait_sec: 5 });
  assert.match(b.text, /1\. failed \(exit 2\)/);
});

test("a resumed build line counts its wait and run time from when its start call returned, not from its start row's start", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  // The start rows were made 10 minutes ago, and their start calls returned seconds ago (they waited for the workspace to resume).
  const rowAt = new Date(Date.now() - 10 * 60_000).toISOString();
  const calledAt = new Date(Date.now() - 5_000).toISOString();
  const insert = async (v: { tool: string; args: string; n?: number; parent_id?: number }): Promise<number> => Number((await w.db.get(w.db.k.insertInto("workspace_calls").values({ workspace_id: ws, state: "running", created_at: rowAt, started_at: rowAt, agent_login: "maint", ...v }).returning("id")))!.id);
  // Two builds an earlier runner left with line 1 running on a recorded call.
  const seed = async (command: string, n: number): Promise<{ build: number; start: number }> => {
    const build = await insert({ tool: BUILD_TOOL, args: JSON.stringify({ steps: [command], step_minutes: 60, files: [], log_lines: 0 }) });
    const dir = `${BUILD_LOG_DIR}/${build}`;
    const start = await insert({ tool: "shell", n, parent_id: build, args: JSON.stringify({ command: `mkdir -p '${dir}' && bash -c '${command}' > '${dir}/line-1.log' 2>&1`, background: true }) });
    const progress = { startedAt: rowAt, phase: "lines", lines: [{ line: 1, command, state: "running", exitCode: null, seconds: null, call: start, calledAt, log: `${dir}/line-1.log` }] };
    await w.db.run(w.db.k.updateTable("workspace_calls").set({ progress: JSON.stringify(progress) }).where("id", "=", build));
    return { build, start };
  };
  const a = await seed("cargo build", 7);
  const b = await seed("cargo test", 8);
  let looksA = 0;
  const server = new AgentWorkspaceServer(w.db, null, () => {}, () => ({
    whenReady: async () => {},
    call: async (tool: string, args: any, row: number) => {
      let res: WorkspaceToolResult;
      // A waits in line once, then is found killed; B is found timed out at once.
      if (tool === "shell_status" && args.id === a.start) {
        res = ++looksA === 1
          ? { text: "waiting for an agent build slot: 1st in line; 8 of 8 in use (bob 8); the command has not started" }
          : { text: "killed after 3.0 s, 0 bytes of output in all\n(no new output)" };
      } else if (tool === "shell_status" && args.id === b.start) res = { text: "timed out after 4.0 s, 0 bytes of output in all\n(no new output)" };
      else throw new Error(`unexpected ${tool}`);
      await w.db.run(w.db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify(res), finished_at: new Date().toISOString() }).where("id", "=", row));
      return res;
    },
  }));
  await server.recover();
  await settle(server);
  const ra = (await call(maint, "workspace_result", { workspace: ws, call: a.build, wait_sec: 5 })).text;
  const waited = /1\. killed, (\d+) s, waited (\d+) s for an agent build slot: cargo build/.exec(ra);
  assert.ok(waited, ra);
  assert.equal(Number(waited[1]), 3, `the run time is the pod's, not the time since the start row: ${ra}`);
  assert.ok(Number(waited[2]) < 60, `the wait leaves out the time before the start call returned: ${ra}`);
  const rb = (await call(maint, "workspace_result", { workspace: ws, call: b.build, wait_sec: 5 })).text;
  const ran = /1\. timed out, (\d+) s: cargo test/.exec(rb);
  assert.ok(ran, rb);
  assert.equal(Number(ran[1]), 4, `the run time is the pod's, not the time since the start row: ${rb}`);
});

test("a build line waiting for an agent build slot names the wait in its progress and result, and its time limit counts from its start", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  const WAIT = "waiting for an agent build slot: 2nd in line; 8 of 8 in use (alice 2, bob 2, carol 2, dave 2)";
  let looks = 0;
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const waits: number[] = [];
  const tools: string[] = [];
  const server = new AgentWorkspaceServer(w.db, null, () => {}, () => ({
    whenReady: async () => {},
    call: async (tool: string, args: any, row: number) => {
      tools.push(tool);
      let res: WorkspaceToolResult;
      if (tool === "shell" && args.background) res = { text: JSON.stringify({ id: row }) };
      else if (tool === "shell_status") {
        waits.push(args.wait_sec);
        // Two looks in line (the second held until the test has read the progress), then the command runs, then it ends.
        if (++looks <= 2) {
          if (looks === 2) await held;
          res = { text: `${WAIT}; the command has not started`, isError: false };
        } else if (looks === 3) res = { text: "running for 1.0 s, 0 bytes of output in all\n(no new output)" };
        else res = { text: "exited 0 after 2.0 s, 10 bytes of output in all\n(no new output)" };
      } else if (tool === "shell") res = { text: "exited 0 after 0.1 s\nbuilt" };
      else throw new Error(`unexpected ${tool}`);
      await w.db.run(w.db.k.updateTable("workspace_calls").set({ state: "done", result: JSON.stringify(res), finished_at: new Date().toISOString() }).where("id", "=", row));
      return res;
    },
  }));
  const queued = await call(maint, "workspace_build", { workspace: ws, steps: ["cargo build"], step_minutes: 1, wait_sec: 0 });
  const build = Number(/call (\d+)/.exec(queued.text)![1]);
  await server.serve();
  await until("the line's second look", () => looks >= 2);
  const live = (await call(maint, "workspace_result", { workspace: ws, call: build, wait_sec: 0 })).text;
  assert.ok(live.includes(`line 1 of 1 waiting: ${WAIT}`), live);
  assert.ok(live.includes(`1. waiting (${WAIT})`), live);
  release();
  await settle(server);
  const done = await call(maint, "workspace_result", { workspace: ws, call: build, wait_sec: 5 });
  assert.equal(done.isError, false, done.text);
  assert.match(done.text, /1\. ok, \d+ s, waited \d+ s for an agent build slot: cargo build/);
  assert.ok(!tools.includes("shell_kill"), "a wait in line never times the line out");
  // In line the line only looks; once it started, it waits for its whole step limit.
  assert.ok(waits[0]! < 60 && waits[1]! < 60 && waits[2]! < 60, String(waits));
  assert.ok(waits[3]! >= 59, `the limit counts from the command's start: ${waits}`);
});

test("workspace_queue shows each user's workspaces and builds, the slots and the line; only an operator sees other users' workspaces", async () => {
  const w = await fresh();
  const maint = envOf(w, "maintainer");
  const mine = (await json(maint, "workspace_open", { repo: "app" })).id;
  const theirs = (await json(envOf(w, "maintainer", "bob"), "workspace_open", { repo: "app" })).id;
  await w.db.run(w.db.k.insertInto("settings").values([{ key: "agent_build_slots", value: "1" }]));
  // Recent, so the waiting rows still have their waiters.
  const t0 = Date.now() - 10_000;
  const at = (s: number) => new Date(t0 + s * 1000).toISOString();
  await w.db.run(w.db.k.insertInto("agent_build_slots").values([
    { workspace_id: theirs, n: 3, env_id: "pods", login: "bob", state: "granted", created_at: at(1), granted_at: at(1), seen_at: at(1) },
    { workspace_id: mine, n: 5, env_id: "pods", login: "maint", state: "waiting", created_at: at(2), granted_at: null, seen_at: at(2) },
    { workspace_id: theirs, n: 4, env_id: "pods", login: "bob", state: "waiting", created_at: at(1), granted_at: null, seen_at: at(1) },
  ]));
  const q = await json(maint, "workspace_queue", {});
  assert.deepEqual(q.slots, { inUse: 1, total: 1, free: 0, perLogin: 1 });
  assert.deepEqual(q.logins.map((u: any) => [u.login, u.workspaces.reduce((a: number, x: any) => a + x.count, 0), u.running, u.waiting]), [["bob", 1, 1, 1], ["maint", 1, 0, 1]]);
  // bob holds a slot, so maint's later ask goes first; bob's workspace is not named to maint.
  assert.deepEqual(q.line.map((e: any) => [e.place, e.login, e.workspace]), [[1, "maint", mine], [2, "bob", null]]);
  assert.equal(q.running[0].workspace, null);
  const text = (await call(maint, "workspace_queue", {})).text;
  assert.match(text, /1 of 1 in use, 0 free; at most 1 per user/);
  assert.match(text, /1\. maint, workspace \d+ command 5/);
  assert.ok(!text.includes(`workspace ${theirs}`), text);
  const op = await json(envOf(w, "operator"), "workspace_queue", {});
  assert.deepEqual(op.line.map((e: any) => e.workspace), [mine, theirs]);
  assert.equal((await call(envOf(w, "viewer", "v"), "workspace_queue", {})).isError, true);
});

test("maintainers have the workspaces permission by default; turning it off closes the login's workspaces and refuses their queued calls, and on gives it back", async () => {
  const w = await fresh();
  await addLogin(w.db, OPERATOR, "maint", "maintainer", null);
  await addLogin(w.db, OPERATOR, "viewer1", "viewer", null);
  const may = async (login: string) => {
    const caller = await loadToken(w.db, (await createToken(w.db, login, "t", { canAnswer: true })).token);
    assert.ok(caller && !isRestricted(caller), "a connector token loads as an MCP caller");
    return caller.mayUseWorkspaces;
  };
  assert.equal(await may("maint"), true, "a maintainer without a grant has it by default");
  assert.equal(await may("viewer1"), false, "a viewer does not");
  const maint = envOf(w, "maintainer", "maint", true, true, await may("maint"));
  const ws = (await json(maint, "workspace_open", { repo: "app" })).id;
  const mine = (await json(envOf(w, "operator"), "workspace_open", { repo: "app" })).id;
  const queued = call(maint, "workspace_build", { workspace: ws, steps: ["cargo build"], wait_sec: 5 });
  await queuedFor(w, ws);
  await setWorkspaces(w.db, OPERATOR, "Maint", false); // another spelling of the login still closes its workspaces
  const r = await queued;
  assert.equal(r.isError, true);
  assert.match(r.text, /closed/);
  assert.equal((await getWorkspace(w.db, ws))!.state, "ended");
  assert.notEqual((await getWorkspace(w.db, mine))!.state, "ended", "another login's workspace stays");
  assert.equal(await may("maint"), false, "turned off, the default no longer applies");
  const refused = await call(envOf(w, "maintainer", "maint", true, true, await may("maint")), "workspace_open", { repo: "app" });
  assert.match(refused.text, /does not have the workspaces permission/);
  assert.equal(await setWorkspaces(w.db, OPERATOR, "maint", false), false, "already off");
  await setWorkspaces(w.db, OPERATOR, "maint", true);
  assert.equal(await may("maint"), true, "turned back on");
});

test("at the upgrade, a login whose workspaces permission an operator turned off keeps it off; the others get the default", async () => {
  const sync = connect(":memory:");
  sync.prepare("DELETE FROM main.settings WHERE key = ?").run(WORKSPACES_OFF_DONE); // opening the database ran it on no rows
  const login = sync.prepare("INSERT INTO main.access (login, role, workspaces) VALUES (?, 'maintainer', ?)");
  const audit = sync.prepare("INSERT INTO main.audit (at, login, action, target, details) VALUES (?, 'op', 'access-workspaces', ?, ?)");
  login.run("alice", 0);
  audit.run("2026-01-01T00:00:00Z", "alice", JSON.stringify({ on: true }));
  audit.run("2026-01-02T00:00:00Z", "alice", JSON.stringify({ on: false }));
  login.run("bob", 1);
  audit.run("2026-01-01T00:00:00Z", "bob", JSON.stringify({ on: false }));
  audit.run("2026-01-02T00:00:00Z", "bob", JSON.stringify({ on: true }));
  login.run("carol", 0);
  login.run("Dave", 0);
  audit.run("2026-01-01T00:00:00Z", "dave", JSON.stringify({ on: false }));
  workspacesOffSqlite(sync);
  workspacesOffSqlite(sync); // a second run changes nothing
  const off = (sync.prepare("SELECT login FROM main.access WHERE workspaces_off = 1 ORDER BY login").all() as { login: string }[]).map((r) => r.login);
  assert.deepEqual(off, ["alice", "Dave"]);
});
