// Replays AutoCraft's full review of a pull request at a given head, the way production runs it, and saves the model's raw
// replies and the findings the review kind parsed from them as JSON. Nothing is written to GitHub or to the instance's
// database: the run uses a scratch SQLite database of its own, `gh` behind a guard that lets only reads through, and a
// workspace container on this machine in place of the workspace pod.
//
//   node --no-warnings scripts/review-replay.ts --repo <owner/name> --pr <n> --image <toolchain image> [--head <sha>]
//     [--base <sha>] [--facts <facts.json>] [--item-state] [--variant <name|json>] [--out <file>] [--cpus 8] [--memory 16g] [--keep]
//
// What runs as in production (imported, not copied): the review task (src/task/kinds/review.ts) through runTask
// (src/task/session.ts) with its prompt assembly, inputs, turn loop, report parsing and posted-text lint; the turn's workspace
// call and bundle (turnCallRequest, workspaceCallBundle); the Task Runner's Claude adapter, sandbox and harness
// (worker/autocraft.mjs) with the Task Runner's own Claude login; the workspace tools (WorkspaceSession) running the real `ws`
// helper; the item tools (callTaskTool) over a snapshot; the PR diff, discussion and maintainer documents read from GitHub.
// What differs is listed in the result's `gaps`. `--facts` takes the output of scripts/review-replay-facts.mjs (run against
// the instance's database) for what only the instance knows: who started or approved the item, its owner statements, its
// repo's guidance and prompt edits, AutoCraft's own logins (whose comments the review leaves out) and the maintainers.
// `--item-state` also takes its parts and open question, which are usually what earlier reviews left. `--variant` sets
// review_variant (src/task/review/variant.ts) after the facts' settings, so the review runs that variant; a value that names
// no variant is refused before the run starts.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { parseArgs } from "node:util";

const { values: a } = parseArgs({
  options: {
    repo: { type: "string" }, pr: { type: "string" }, head: { type: "string" }, base: { type: "string" }, image: { type: "string" },
    facts: { type: "string" }, "item-state": { type: "boolean" }, variant: { type: "string" }, out: { type: "string" }, cpus: { type: "string" }, memory: { type: "string" }, keep: { type: "boolean" },
  },
});
const usage = "usage: review-replay.ts --repo <owner/name> --pr <n> --image <toolchain image> [--head <sha>] [--base <sha>] [--facts <file>] [--item-state] [--variant <name|json>] [--out <file>] [--cpus n] [--memory size] [--keep]";
const [owner, name] = (a.repo ?? "").split("/");
const number = Number(a.pr);
if (!owner || !name || !Number.isInteger(number) || number <= 0 || !a.image) {
  console.error(usage);
  process.exit(2);
}
const SHA = /^[0-9a-f]{40}$/;
const log = (s: string): void => console.error(`[${new Date().toISOString().slice(11, 19)}] ${s}`);
const sh = (cmd: string, args: string[], o: { input?: string; timeoutMs?: number } = {}): { code: number | null; out: string; err: string } => {
  const r = spawnSync(cmd, args, { encoding: "utf8", input: o.input, timeout: o.timeoutMs ?? 120_000, maxBuffer: 64 * 1024 ** 2 });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? String(r.error ?? "") };
};
const must = (cmd: string, args: string[], o: { input?: string; timeoutMs?: number } = {}): string => {
  const r = sh(cmd, args, o);
  if (r.code !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(" ")}: ${r.err.trim().split("\n").pop() ?? `exit ${r.code}`}`);
  return r.out;
};

// ---- the run's directories and environment, set before any AutoCraft module reads them ------------------------------------

const ROOT = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "review-replay");
const live = JSON.parse(must("gh", ["api", `repos/${owner}/${name}/pulls/${number}`, "--jq", "{head: .head.sha, base: .base.sha, baseRef: .base.ref}"])) as { head: string; base: string; baseRef: string };
const head = a.head ?? live.head;
if (!SHA.test(head)) throw new Error(`--head must be a full commit sha, not ${head}`);
const runId = `${name}-${number}-${head.slice(0, 8)}-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}`;
const RUN = join(ROOT, "runs", runId);
for (const d of ["data", "bin", "sessions", "task"]) mkdirSync(join(RUN, d), { recursive: true, mode: 0o700 });
for (const k of Object.keys(process.env)) if (k.startsWith("AUTOCRAFT_") || k.startsWith("CRAFT_AUTO_")) delete process.env[k];
Object.assign(process.env, {
  AUTOCRAFT_DB: join(RUN, "replay.db"), AUTOCRAFT_DATA_DIR: join(RUN, "data"), AUTOCRAFT_DIFF_CACHE: join(RUN, "diffs"), AUTOCRAFT_SNAPSHOT_DIR: join(RUN, "snapshot"),
  AUTOCRAFT_FIXUP_DIR: join(ROOT, "clones"), AUTOCRAFT_CHECKOUT_DIR: join(ROOT, "checkouts"),
});
if (!process.env.DOCKER_HOST && process.getuid && existsSync(`/run/user/${process.getuid()}/docker.sock`)) process.env.DOCKER_HOST = `unix:///run/user/${process.getuid()}/docker.sock`;

// Every gh the run starts goes through this guard: `api` reads (GET without fields, or a GraphQL query) and `auth` reads only.
const realGh = (process.env.PATH ?? "").split(delimiter).map((d) => join(d, "gh")).find((p) => existsSync(p));
if (!realGh) throw new Error("gh is not on PATH");
writeFileSync(join(RUN, "bin", "gh"), `#!/bin/sh
refuse() { echo "review replay: gh $* refused: only reads run" >&2; exit 97; }
case "$1" in
  api)
    graphql=0 input=0 prev=
    for x in "$@"; do [ "$x" = graphql ] && graphql=1; done
    for x in "$@"; do
      [ "$prev" = --input ] && [ "$x" != - ] && refuse "$@"
      prev=$x
      case "$x" in
        -X|-X*|--method|--method=*|--input=*) refuse "$@" ;;
        --input) [ $graphql = 1 ] || refuse "$@"; input=1 ;;
        -f|-F|--field|--raw-field|--field=*|--raw-field=*) [ $graphql = 1 ] || refuse "$@" ;;
        *mutation*) refuse "$@" ;;
      esac
    done
    if [ $input = 1 ]; then
      body=$(cat)
      case "$body" in *mutation*) refuse "$@" ;; esac
      printf '%s' "$body" | ${JSON.stringify(realGh)} "$@"
      exit $?
    fi ;;
  auth) case "$2" in token|status) ;; *) refuse "$@" ;; esac ;;
  *) refuse "$@" ;;
esac
exec ${JSON.stringify(realGh)} "$@"
`);
chmodSync(join(RUN, "bin", "gh"), 0o755);
process.env.PATH = `${join(RUN, "bin")}${delimiter}${process.env.PATH}`;

// ---- AutoCraft's own modules -------------------------------------------------------------------------------------------

const [
  { connectDb }, { queryDb }, { reloadRepoOwners }, { Client, ONE_QUERY, writeItemNode }, { writeSetting }, { createEnv }, { createWorkspace, execWs, moveWorkspace },
  { sourceArchive }, { workspaceEnv }, { POD_UID }, { WS_POD_PATH }, { WorkspaceSession, WORKSPACE_SERVER }, { addWorkspaceCalls }, { callTaskTool, TASK_TOOLS },
  { mcpReply }, { acceptsEvents, progressTokenOf, toolWaiter }, { writeSnapshot, snapshotFile }, { updateSession }, session, { workspaceCallBundle },
  { reviewKind }, { reviewContext, reviewContextDeps }, { placeInputs, PR_DIFF_PATH }, { InfraError }, { cachedDiff }, helperModule, { variantOf },
] = await Promise.all([
  import("../src/db/open.ts"), import("../src/db/query-db.ts"), import("../src/repos.ts"), import("../src/mirror.ts"), import("../src/data/control/index.ts"),
  import("../src/build/envs.ts"), import("../src/build/workspaces.ts"), import("../src/build/workspace-launch.ts"), import("../src/build/workspace-pods.ts"),
  import("../src/build/pods.ts"), import("../src/build/workspace.ts"), import("../src/build/workspace-tools.ts"), import("../src/data/build/index.ts"),
  import("../src/remote/tools.ts"), import("../src/dash/mcp/index.ts"), import("../src/dash/mcp/progress.ts"), import("../src/itemtools/snapshot.ts"),
  import("../src/data/task/index.ts"), import("../src/task/session.ts"), import("../src/build/workspace-call.ts"), import("../src/task/kinds/review.ts"),
  import("../src/task/review/context.ts"), import("../src/task/workspace.ts"), import("../src/effects/infra.ts"), import("../src/task/review/diff.ts"),
  import("../worker/autocraft.mjs"), import("../src/task/review/variant.ts"),
]);
// The review falls back to auto on a value that names no variant; an eval run must not, so a bad --variant stops here.
if (a.variant !== undefined) {
  const v = variantOf(a.variant);
  if ("error" in v) {
    console.error(`--variant: ${v.error}\n${usage}`);
    process.exit(2);
  }
}
type Task = import("../src/task/contract.ts").Task;
type TaskRun = import("../src/task/contract.ts").TaskRun;
type RunEnd = import("../src/task/contract.ts").RunEnd;
type TurnReply = import("../src/task/session.ts").TurnReply;
type TurnRequest = import("../src/task/session.ts").TurnRequest;
type KubeApi = import("../src/build/kube-api.ts").KubeApi;
type ExecOptions = import("../src/build/kube-api.ts").ExecOptions;
type ExecResult = import("../src/build/kube-api.ts").ExecResult;
type KPod = import("../src/build/kube-api.ts").KPod;
type WorkspaceToolResult = import("../src/build/workspace-tools.ts").WorkspaceToolResult;

/** The Task Runner helper's parts the replay runs, as the helper's JSDoc declares them loosely. */
type Bundle = { callId: number; tier: string; mcpServers: string[]; keepSession: boolean; resume?: { parentCallId: number }; timeoutSeconds: number; capSeconds?: number };
type Reply = { ok: boolean; text: string; error?: string; subtype?: string; costUsd?: number; usage?: unknown; turns?: number; sessionId?: string; model?: string };
type Harnessed = { code: number | null; stdout: string; stamps: string[]; stderr: string; timedOut: boolean; unexpected?: string; limit?: "idle" | "cap"; lastText?: string };
type Adapter = {
  defaultTiers: Record<string, string>;
  detect(cfg: unknown): { bin: string | null; version: string | null };
  tokenFor(cfg: unknown, timeoutSeconds: number): { token: string } | { problem: string };
  command(t: object): { cmd: string; args: string[]; env: Record<string, string> };
  parse(stdout: string, model: string): Reply;
  tools(stdout: string, stamps: string[]): unknown[];
};
const helper = helperModule as unknown as {
  loadConfig(): { tiers?: Record<string, string> } & Record<string, unknown>; claudeAdapter: Adapter; HELPER_VERSION: string; capOf(b: Bundle): number;
  harness(c: object, b: object, beat: null, signal: AbortSignal | undefined, adapter: Adapter, root: string, live: null): Promise<Harnessed>;
  mcpConfig(server: string, names: string[], secret: string): object;
};

// ---- facts -------------------------------------------------------------------------------------------------------------

type PromptRow = { promptId: string; scope: string; rev: number; kind: string; body: string; version: string; defaultHash: string | null; follows: boolean; fromRev: number | null; active: boolean; author: string; at: string; note: string };
type Facts = {
  repo: string; number: number; readAt: string;
  standing: import("../src/task/contract.ts").ItemStanding | null; parts: import("../src/item/contract.ts").Part[]; question: import("../src/item/contract.ts").Question | null;
  ownerStatements: string[]; upstreams: string[]; ownLogins: string[]; staff: string[]; settings: Record<string, number>; promptRevisions: PromptRow[]; reference: boolean;
};
const facts: Facts | null = a.facts ? JSON.parse(readFileSync(a.facts, "utf8")) as Facts : null;
if (facts && (facts.repo !== name || facts.number !== number)) throw new Error(`the facts are of ${facts.repo}#${facts.number}, not ${name}#${number}`);
const gaps: string[] = [];
if (!facts) {
  gaps.push("No facts file: the review runs without the item's start or approval, owner statements, the repo's guidance and prompt edits, the upstream repos, and AutoCraft's own logins, so AutoCraft's own comments stay in the discussion and no commenter counts as a dashboard maintainer.");
} else {
  gaps.push(`Facts read at ${facts.readAt}: the item's start, approval and owner statements are as they were then, not as they were when production reviewed this head.`);
  if (!a["item-state"] && (facts.parts.length || facts.question)) gaps.push("The item's parts and open question in the facts were left out (they come from earlier reviews); --item-state includes them.");
  if (facts.reference) gaps.push("The repo has reference documentation in production: production's review gets the reference_search and reference_around tools, a prompt section naming them, and a posted-text lint that also asks Jev and Haiku about outside references. The replay has none of them.");
}

// ---- the scratch database ------------------------------------------------------------------------------------------------

const db = await connectDb(process.env.AUTOCRAFT_DB!);
const q = queryDb(db);
const meta = JSON.parse(must("gh", ["api", `repos/${owner}/${name}`, "--jq", "{visibility: .visibility, default_branch: .default_branch}"])) as { visibility: string; default_branch: string };
await q.run(q.k.insertInto("repos").values({ name, owner, visibility: meta.visibility, default_branch: meta.default_branch })
  .onConflict((oc) => oc.column("name").doUpdateSet({ owner, visibility: meta.visibility, default_branch: meta.default_branch })));
await q.run(q.k.insertInto("tracked_repos").values({ name, pipeline: 1 }).onConflict((oc) => oc.doNothing()));
await reloadRepoOwners(db);
const node = (await new Client(0).query(ONE_QUERY, { owner, name, number })).repository?.issueOrPullRequest;
if (!await writeItemNode(db, name, node)) throw new Error(`${owner}/${name}#${number} could not be read into the mirror`);
if (facts) {
  await writeSetting(db, "app_slugs", JSON.stringify([...new Set(facts.ownLogins.map((l) => l.replace(/\[bot\]$/, "")))]));
  for (const [k, v] of Object.entries(facts.settings)) await writeSetting(db, k, String(v));
  for (const login of facts.staff) await q.run(q.k.insertInto("access").values({ login, role: "maintainer", added_by: "replay", added_at: facts.readAt }).onConflict((oc) => oc.doNothing()));
  for (const r of facts.promptRevisions) {
    await q.run(q.k.deleteFrom("prompt_revisions").where("prompt_id", "=", r.promptId).where("scope", "=", r.scope));
    await q.run(q.k.insertInto("prompt_revisions").values({
      prompt_id: r.promptId, scope: r.scope, rev: r.rev, kind: r.kind, body: r.body, version: r.version, default_hash: r.defaultHash, follows: r.follows ? 1 : 0, from_rev: r.fromRev, active: 1, author: r.author, at: r.at, note: r.note,
    }));
  }
}
if (a.variant !== undefined) await writeSetting(db, "review_variant", a.variant);
writeSnapshot(process.env.AUTOCRAFT_DB!, snapshotFile());
gaps.push("The item tools read a snapshot of this run's own mirror, which holds only the reviewed pull request; production's snapshot holds every tracked item.");

// ---- the workspace: a container on this machine in place of the pod -----------------------------------------------------

const ENV_ID = "replay";
await createEnv(db, { id: ENV_ID, label: "Review replay", kind: "kubernetes", slots: 1, settings: { image: a.image } }, "replay");
const CONTAINER = `review-replay-${randomBytes(4).toString("hex")}`;
const WORK_VOLUME = `${CONTAINER}-work`;
const repoKey = `${owner}-${name}`.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
const CARGO_VOLUME = `review-replay-cargo-${repoKey}`, TARGET_VOLUME = `review-replay-target-${repoKey}`;
const WS_HELPER = new URL("../deploy/container/ws", import.meta.url).pathname;
const uid = `${POD_UID}:${POD_UID}`;
const mounts = ["-v", `${WORK_VOLUME}:/work`, "-v", `${CARGO_VOLUME}:/work/cargo`, "-v", `${TARGET_VOLUME}:/work/target`];
let podName: string | null = null;

/** The workspace pod's container, as `docker`: the same toolchain image, user, env, mounts, read-only root and no network. */
function startContainer(pod: string): void {
  must("docker", ["run", "--rm", "--user", "0", "--network", "none", "--entrypoint", "sh", ...mounts, a.image!, "-c", `chown ${uid} /work /work/cargo /work/target`], { timeoutMs: 300_000 });
  const env = Object.entries(workspaceEnv("x86_64")).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  must("docker", ["run", "-d", "--name", CONTAINER, "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", uid,
    // A quarter of a default container's CPU weight: the machine's own services come first when CPUs are short.
    "--cpus", a.cpus ?? "8", "--cpu-shares", "256", "--memory", a.memory ?? "16g", "--tmpfs", "/tmp:rw,exec,size=8g", "--tmpfs", "/run/user:rw,size=64m", ...mounts,
    "-v", `${WS_HELPER}:${WS_POD_PATH}:ro`, "-w", "/work", ...env, "--entrypoint", WS_POD_PATH, a.image!, "init"], { timeoutMs: 300_000 });
  for (let i = 0; i < 60; i++) {
    if (sh("docker", ["logs", CONTAINER]).out.includes("WS ok init")) { podName = pod; return; }
    spawnSync("sleep", ["0.5"]);
  }
  throw new Error(`the workspace container did not start: ${sh("docker", ["logs", CONTAINER]).out.slice(-500)}`);
}

/** The crates of the tree, fetched with network in a container of their own (production fetches through its crate mirror). */
function fetchCrates(): string {
  const r = sh("docker", ["run", "--rm", "--user", uid, "--cap-drop", "ALL", "--security-opt", "no-new-privileges", ...mounts, "-e", "CARGO_HOME=/work/cargo", "-e", "HOME=/tmp",
    "--entrypoint", "sh", a.image!, "-c", "cd /work/src && if [ -f Cargo.toml ]; then timeout 900 cargo fetch 2>&1 | tail -5; else echo no Cargo.toml; fi"], { timeoutMs: 960_000 });
  return `${r.out}${r.err}`.trim();
}

/** The cluster API as the workspace code uses it: the one pod is the container, and an exec is a `docker exec`. */
const api = {
  async listPods(_ns: string, selector: string): Promise<KPod[]> {
    const id = /craft\.build\/workspace=(\d+)/.exec(selector)?.[1];
    if (!podName || !id || sh("docker", ["inspect", "-f", "{{.State.Running}}", CONTAINER]).out.trim() !== "true") return [];
    return [{ metadata: { name: podName, labels: { "craft.build/workspace": id } }, status: { phase: "Running" } } as KPod];
  },
  async exec(_ns: string, _pod: string, _c: string, argv: string[], o: ExecOptions): Promise<ExecResult> {
    return await new Promise((resolve) => {
      const p = spawn("docker", ["exec", "-i", "-w", "/work", CONTAINER, ...argv], { stdio: ["pipe", "pipe", "pipe"] });
      const out: Buffer[] = [], err: Buffer[] = [];
      let bytes = 0, truncated = false, error: string | undefined;
      const take = (into: Buffer[]) => (b: Buffer) => {
        if (truncated) return;
        bytes += b.length;
        if (bytes > o.maxOut) { truncated = true; p.kill(); return; }
        into.push(b);
      };
      p.stdout.on("data", take(out));
      p.stderr.on("data", take(err));
      const timer = setTimeout(() => { error = `timed out after ${o.timeoutMs} ms`; p.kill(); }, o.timeoutMs);
      p.stdin.on("error", () => {});
      void (async () => {
        if (Buffer.isBuffer(o.stdin)) p.stdin.write(o.stdin);
        else if (o.stdin) for await (const chunk of o.stdin) if (!p.stdin.write(chunk)) await new Promise((r) => p.stdin.once("drain", r));
        p.stdin.end();
      })().catch((e: unknown) => { error = `stdin: ${(e as Error).message}`; p.kill(); });
      p.on("close", (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code, stdout: Buffer.concat(out), stderr: Buffer.concat(err), truncated, ...(error !== undefined && { error }) });
      });
    });
  },
} as unknown as KubeApi;

let tools: InstanceType<typeof WorkspaceSession> | null = null;
let workspaceId = 0;
const workspace: import("../src/task/workspace.ts").WorkspaceDeps = {
  async workspaceFor(db2, s, seed) {
    const at = seed.ref!;
    workspaceId = await createWorkspace(db2, { repo: name, baseSha: at, envId: ENV_ID, owner: `replay ${s.id}` });
    const pod = `ws-${workspaceId}`;
    await moveWorkspace(db2, workspaceId, ["requested"], "seeding", { pod });
    log(`starting the workspace container ${CONTAINER}`);
    startContainer(pod);
    const src = await sourceArchive(name, at, 2 * 1024 ** 3);
    const r = await execWs(db2, api, workspaceId, ["untar"], { tool: "seed", args: { repo: name, sha: at, bytes: src.bytes }, stdin: src.open(), timeoutMs: 600_000 });
    const commit = r.header?.kind === "ok" ? r.header.fields[0] : undefined;
    if (!commit || !SHA.test(commit)) throw new InfraError("workspace", `ws untar: ${r.error ?? JSON.stringify(r.header)} ${r.stderr}`);
    log("fetching crates");
    fetched = fetchCrates();
    await moveWorkspace(db2, workspaceId, ["seeding"], "ready", { base_commit: commit, volume_fresh: 0 });
    await updateSession(db2, s.id, { workspaceId: String(workspaceId), head: at });
    tools = new WorkspaceSession(db2, api, workspaceId);
    return { id: String(workspaceId), repo: name, head: at };
  },
  placeInputs: (db2, ws, input, files) => placeInputs(db2, ws, input, files, api),
  readChange: async () => null,
  releaseWorkspace: async () => {},
};
let fetched = "";

// ---- the MCP servers the session's harness reaches, as the dashboard serves them for a lease ------------------------------

const secret = randomBytes(24).toString("hex");
let lease: { id: number; runId: number | null; login: string; servers: string[]; mounts: []; referenceRepo: null; repo: string | null } | null = null;
const TICK_MS = 15_000;

async function workCall(tool: unknown, args: unknown, opts: { signal: AbortSignal; tick: () => void }): Promise<WorkspaceToolResult> {
  if (!tools || typeof tool !== "string") return { text: "refused: no workspace", isError: true };
  const now = new Date().toISOString();
  const row = (await addWorkspaceCalls(db, [{ workspace_id: workspaceId, n: null, run_id: lease?.runId ?? null, tool, args: JSON.stringify(args ?? {}), state: "queued", result: null, created_at: now, started_at: null, deadline_at: null, finished_at: null }]))[0]!;
  const ticker = setInterval(opts.tick, TICK_MS);
  try {
    return await tools.call(tool, args, row);
  } finally {
    clearInterval(ticker);
  }
}

const readBody = async (req: IncomingMessage): Promise<string> => {
  const parts: Buffer[] = [];
  for await (const c of req) parts.push(c as Buffer);
  return Buffer.concat(parts).toString("utf8");
};
const mcp = createServer((req, res) => void (async () => {
  const fail = (status: number, message: string): void => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } })); };
  if (req.method !== "POST") return fail(405, "POST one JSON-RPC message");
  if (req.headers.authorization !== `Bearer ${secret}` || !lease) return fail(401, "no live lease");
  const server = (req.url ?? "").replace(/^\/mcp\/task\//, "");
  const defs = TASK_TOOLS[server];
  if (!defs || !lease.servers.includes(server)) return fail(403, `this call has no ${server} tools`);
  const msg = JSON.parse(await readBody(req)) as import("../src/dash/mcp/index.ts").Msg;
  const token = acceptsEvents(req.headers.accept) ? progressTokenOf(msg) : undefined;
  const w = toolWaiter(res, (type) => ({ "cache-control": "no-store", "content-type": type }), token);
  const l = lease;
  const call = (tool: unknown, args: unknown) => (server === WORKSPACE_SERVER ? workCall(tool, args, w.opts) : callTaskTool(db, l, secret, server, tool, args, { local: true, ...w.opts }));
  const out = await mcpReply({ name: `autocraft-${server}`, title: `AutoCraft ${server}`, tools: defs, call }, msg);
  if (!out) { res.writeHead(202); res.end(); return; }
  w.send(out);
})().catch((e: unknown) => { log(`mcp: ${(e as Error).stack ?? e}`); if (!res.headersSent) res.writeHead(500); res.end(); }));
mcp.requestTimeout = 0;
mcp.headersTimeout = 0;
await new Promise<void>((r) => mcp.listen(0, "127.0.0.1", r));
const mcpUrl = `http://127.0.0.1:${(mcp.address() as { port: number }).port}`;

// ---- the turn: what the Task Runner does with a claimed workspace call ---------------------------------------------------

const cfg = helper.loadConfig();
const adapter = helper.claudeAdapter;
const bin = adapter.detect(cfg).bin;
if (!bin) throw new Error("claude is not installed where the Task Runner finds it");
const harnessSessions = new Map<number, { dir: string; sessionId: string }>();
type TurnRecord = {
  callId: number; prompt: string; resumed: boolean; model: string; startedAt: string; ms: number; ok: boolean; text: string; error?: string;
  costUsd: number | null; usage?: unknown; harnessTurns?: number; stopped?: string; tools: unknown[]; transcript: string;
};
const turnsDone: TurnRecord[] = [];
let system: string | null = null, callArgs: string[] = [], callMeta: Record<string, unknown> = {};
// Turns can run at the same time (a variant's parallel passes): each gets its own call id, and the lease stays while any runs.
let callsMade = 0, liveCalls = 0;

async function turn(o: TurnRequest): Promise<TurnReply> {
  const p = await session.itemSessionPrompt(o.db, o.task, o.as);
  const { bundle } = workspaceCallBundle(await session.turnCallRequest(o.db, p, o, o.resume));
  const b = { ...bundle, callId: ++callsMade } as Bundle & typeof bundle;
  const model = ({ ...adapter.defaultTiers, ...cfg.tiers } as Record<string, string>)[b.tier]!;
  system ??= p.system;
  callArgs = (bundle.hints.claude?.args ?? []) as string[];
  callMeta = { promptId: p.id, promptVersion: p.version, askedModel: p.model, model, effort: p.effort, tier: b.tier, servers: b.mcpServers, capSeconds: b.capSeconds, idleSeconds: (bundle as { idleSeconds?: number }).idleSeconds, maxTurns: (bundle as { maxTurns?: number }).maxTurns };
  // The helper takes no call that would outlast its login. The replay shortens the cap down to 30 min; a login with less room
  // than that waits up to 40 min for its refresh (claude refreshes it in its last minutes).
  for (const until = Date.now() + 40 * 60_000; "problem" in adapter.tokenFor(cfg, 1800) && Date.now() < until;) await new Promise((r) => setTimeout(r, 30_000));
  let tok = adapter.tokenFor(cfg, helper.capOf(b));
  for (const cap of [3600, 2700, 1800]) {
    if (!("problem" in tok) || cap >= helper.capOf(b)) continue;
    const shorter = adapter.tokenFor(cfg, cap);
    if ("problem" in shorter) continue;
    gaps.push(`Turn ${b.callId} ran with a ${cap / 60} min cap instead of ${helper.capOf(b) / 60} min: the Task Runner's Claude login expires before the longer cap.`);
    b.capSeconds = cap;
    tok = shorter;
    break;
  }
  if ("problem" in tok) throw new InfraError("runner", `the Task Runner's Claude login: ${tok.problem}`);
  const parent = b.resume ? harnessSessions.get(b.resume.parentCallId) : undefined;
  if (b.resume && !parent) throw new InfraError("runner", `the harness session of call ${b.resume.parentCallId} is not held`);
  const sessionDir = parent?.dir ?? (b.keepSession ? mkdtempSync(join(RUN, "sessions", "store-")) : undefined);
  const taskDir = mkdtempSync(join(RUN, "task", `call-${b.callId}-`));
  const mcpFile = join(taskDir, "mcp.json");
  writeFileSync(mcpFile, JSON.stringify(helper.mcpConfig(mcpUrl, b.mcpServers, secret)), { mode: 0o600 });
  lease = { id: b.callId, runId: o.run.id, login: o.run.runner!.login, servers: b.mcpServers, mounts: [], referenceRepo: null, repo: o.task.item.repo };
  const c = adapter.command({ bundle: b, model, bin, token: tok.token, mounts: [], taskDir, mcpFile, sessionDir, ...(parent && { resumeId: parent.sessionId }), lease: { server: mcpUrl, secret } });
  const started = Date.now();
  log(`turn ${b.callId}: ${model}, effort ${p.effort}${parent ? `, resuming call ${b.resume!.parentCallId}` : ""}`);
  liveCalls++;
  const r = await helper.harness(c, b, null, undefined, adapter, "", null).finally(() => { if (--liveCalls === 0) lease = null; });
  const reply = adapter.parse(r.stdout, model);
  if (sessionDir && reply.sessionId) harnessSessions.set(b.callId, { dir: sessionDir, sessionId: reply.sessionId });
  const transcript = join(RUN, `transcript-${b.callId}.jsonl`);
  writeFileSync(transcript, r.stdout);
  const stopped = r.limit ?? (reply.subtype === "error_max_turns" ? "turns" : undefined);
  turnsDone.push({
    callId: b.callId, prompt: o.prompt, resumed: !!parent, model: reply.model ?? model, startedAt: new Date(started).toISOString(), ms: Date.now() - started, ok: reply.ok, text: reply.text,
    ...(reply.error && { error: reply.error }), costUsd: reply.costUsd ?? null, usage: reply.usage, harnessTurns: reply.turns, ...(stopped && { stopped }), tools: adapter.tools(r.stdout, r.stamps), transcript,
  });
  log(`turn ${b.callId}: ${reply.ok ? "replied" : `failed (${stopped ?? reply.error ?? r.unexpected ?? "no result"})`} after ${Math.round((Date.now() - started) / 1000)} s, $${(reply.costUsd ?? 0).toFixed(2)}`);
  if (r.unexpected) throw new InfraError("call", `call ${b.callId} failed: ${r.unexpected}`);
  if (stopped) return { callId: String(b.callId), cost: null, model: p.model, report: null, stopped: { limit: stopped, error: reply.error ?? `stopped at the ${stopped} limit`, lastText: r.lastText ?? null } };
  if (!reply.ok) throw new InfraError("call", `call ${b.callId} failed: ${(reply.error ?? r.stderr).slice(0, 300)}`);
  const parsed = session.parseReport(reply.text);
  return { callId: String(b.callId), cost: reply.costUsd ?? 0, model: p.model, ...("report" in parsed ? { report: parsed.report } : { report: null, error: parsed.error }) };
}

// ---- the review --------------------------------------------------------------------------------------------------------

const at = new Date().toISOString();
const task: Task = {
  id: 1, item: { repo: name, number }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: head,
  state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null, createdAt: at, endedAt: null,
};
const run: TaskRun = { id: 1, taskId: 1, try: 1, runner: { login: "replay", helper: helper.HELPER_VERSION }, callId: null, workspaceId: null, claimedAt: at, endedAt: null, end: null, gate: [], turns: 0, cost: 0, transcript: null };
// A head that is no longer the PR's: its diff against the base the PR has now (production reads it only at the live head).
const prDiff = head === live.head ? undefined : async () => await cachedDiff(name, number, head, async () => {
  const base = a.base ?? live.base;
  const r = sh("gh", ["api", "-H", "Accept: application/vnd.github.diff", `repos/${owner}/${name}/compare/${base}...${head}`], { timeoutMs: 120_000 });
  return r.code === 0 ? { ok: true, text: r.out } : { ok: false, tooLarge: /too_large|406/.test(r.err), error: r.err.trim().slice(0, 300) };
});
if (prDiff) gaps.push(`The head is not the PR's current head (${live.head.slice(0, 8)}): its diff is compared against ${a.base ? "the given base" : "the PR's current base"} ${(a.base ?? live.base).slice(0, 8)}, and the discussion is read as it is now.`);
const kind = { ...reviewKind, context: (d: Parameters<typeof reviewContext>[0], t: Task) => reviewContext(d, t, { ...reviewContextDeps, ...(facts && { upstreams: async () => facts.upstreams }) }) };
const deps: import("../src/task/session.ts").SessionDeps = {
  turn, workspace, taskState: async () => "running",
  inputs: {
    standing: async () => facts?.standing ?? null,
    ownerStatements: async () => facts?.ownerStatements ?? [],
    parts: async () => (a["item-state"] ? facts?.parts ?? [] : []),
    question: async () => (a["item-state"] ? facts?.question ?? null : null),
    reference: async () => false,
    quiet: async () => false,
    ...(prDiff && { prDiff }),
  },
};
gaps.push(
  "The replay has no downstream consumers: its scratch database has no repo_deps rows, so the review gets no Downstream consumers section and no consumer_uses tool, and cannot report `breaks`, though production's review of a repo that other tracked repos depend on does.",
  "The workspace is a container on this machine (same toolchain image, user, environment, read-only root and no network) in place of a pod: the tree sits at /work/src (production's CI layout and its warm target, compile cache and opt-level config for the repo's own crates are not set up), the target and cargo home persist per repo across replays, crates are fetched at seed with network instead of through the crate mirror, the fetch_dependencies tool cannot run, and CPU and memory are this run's limits.",
  "The harness is the Task Runner's Claude Code with its sandbox and login, started directly: no claim, lease or heartbeats, and only the cap and idle limits apply (the dashboard's call deadlines and give-back rules do not).",
);

let end: RunEnd | null = null, failure: string | null = null;
const startedMs = Date.now();
try {
  log(`replaying the full review of ${owner}/${name}#${number} at ${head.slice(0, 8)} in ${RUN}`);
  end = await session.runTask(db, task, run, kind, deps);
} catch (e) {
  failure = (e as Error).stack ?? String(e);
  log(`the replay failed: ${(e as Error).message}`);
} finally {
  mcp.close();
  if (!a.keep) {
    sh("docker", ["rm", "-f", CONTAINER]);
    sh("docker", ["volume", "rm", WORK_VOLUME]);
  }
}

const result = end?.end === "outcome" ? (end as Extract<RunEnd, { end: "outcome" }> & { result?: import("../src/task/contract.ts").TaskResult }).result : undefined;
const findings = (result?.findings ?? []).map((f) => ({ ...f, severity: f.class ?? (f.blocking ? "blocking" : "non-blocking") }));
const outFile = a.out ?? join(RUN, "result.json");
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, `${JSON.stringify({
  replay: { repo: `${owner}/${name}`, number, head, liveHead: live.head, base: a.base ?? live.base, baseRef: live.baseRef, startedAt: at, ms: Date.now() - startedMs, runDir: RUN, container: a.keep ? CONTAINER : null, image: a.image, facts: a.facts ?? null },
  call: { ...callMeta, claudeArgs: callArgs, system, cratesFetched: fetched },
  gaps,
  costUsd: turnsDone.reduce((n, t) => n + (t.costUsd ?? 0), 0),
  turns: turnsDone,
  end, failure,
  summary: result?.summary ?? null, findings, recommendation: result?.recommendation ?? null, question: result?.question ?? null, conflicts: result?.conflicts ?? null,
  passes: result?.passes ?? null, variant: a.variant ?? null,
  posted: result?.reply ?? null,
  inputs: { prDiffPath: PR_DIFF_PATH },
}, null, 1)}\n`);
if (a.out && a.out !== join(RUN, "result.json")) copyFileSync(outFile, join(RUN, "result.json"));
log(`${failure ? "failed" : end?.end === "outcome" ? `${end.outcome}, ${findings.length} findings` : end?.end ?? "no end"}; $${turnsDone.reduce((n, t) => n + (t.costUsd ?? 0), 0).toFixed(2)} in ${Math.round((Date.now() - startedMs) / 1000)} s; ${outFile}`);
await Promise.race([db.close(), new Promise((r) => setTimeout(r, 3000))]);
process.exit(failure ? 1 : 0);
