#!/usr/bin/env node
// A stand-in for `claude` for the load rig. It reads a `RIG {json}` line from the prompt ({ nonce, delayMs, ledger }), reports
// "start" and "answered" for the nonce to the rig's ledger (so the report can tell finished work from lost work), sleeps
// delayMs and answers in claude's stream-json format. It is a single file: the helper bind-mounts it into its sandbox.
// The rig copies it with ALWAYS_FAIL flipped for the helper whose harness must always fail. The scale test's copy sets SCALE
// instead: { reply, delayMs: [min, max], ledger, toolsPerMin } for prompts without a RIG line (real task sessions); a session
// whose --mcp-config names the `work` server calls its workspace tools meanwhile and reports their count to the ledger.
import { readFileSync } from "node:fs";

const ALWAYS_FAIL = false;
const SCALE = null;
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.0 (rig fake)"); process.exit(0); }
const value = (flag) => args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []));
const stdin = readFileSync(0, "utf8");
const marker = /^RIG (\{.*\})$/m.exec(stdin);
const nonceOf = () => `s${process.pid}-${Date.now().toString(36)}`;
const rig = marker ? JSON.parse(marker[1]) : SCALE
  ? { nonce: nonceOf(), delayMs: SCALE.delayMs[0] + Math.random() * (SCALE.delayMs[1] - SCALE.delayMs[0]), ledger: SCALE.ledger }
  : { nonce: "none", delayMs: 100, ledger: null };
const model = value("--model")[0] ?? "opus";
const session = value("--resume")[0] ?? `00000000-0000-4000-8000-${String(rig.nonce).replace(/\W/g, "").padStart(12, "0").slice(-12)}`;
/** The `work` MCP server of --mcp-config ({ url, headers }), or null. */
function workServer() {
  const path = value("--mcp-config")[0];
  if (!path) return null;
  try { return JSON.parse(readFileSync(path, "utf8")).mcpServers?.work ?? null; } catch { return null; }
}
/** One tool call of production's mix (shell, read, grep, edit); whether it answered without an error. */
async function toolCall(server, i) {
  const r = Math.random();
  const [name, args] = r < 0.45 ? ["shell", { command: `cargo check --workspace # ${i}`, timeout_sec: 600 }]
    : r < 0.7 ? ["read", { path: "src/main.rs" }]
    : r < 0.87 ? ["grep", { pattern: "compute_something", path: "src" }]
    : ["edit", { path: "src/main.rs", old_string: "fn main() {}", new_string: `fn main() { /* ${i} */ }` }];
  try {
    const res = await fetch(server.url, {
      method: "POST", headers: { ...server.headers, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name, arguments: args } }), signal: AbortSignal.timeout(15 * 60_000),
    });
    const body = await res.json();
    if (res.ok && !body.error && !body.result?.isError) return null;
    return `${name}: ${!res.ok ? `HTTP ${res.status}` : body.error ? `rpc ${body.error.message ?? body.error.code}` : body.result?.content?.[0]?.text ?? "error"}`;
  } catch (e) { return `${name}: ${e instanceof Error ? e.message : String(e)}`; }
}
const say = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const note = async (ev) => {
  if (!rig.ledger) return;
  try { await fetch(`${rig.ledger}/ledger`, { method: "POST", body: JSON.stringify({ nonce: rig.nonce, ev, pid: process.pid, at: Date.now() }), signal: AbortSignal.timeout(3000) }); } catch { /* the ledger is best effort */ }
};

await note("start");
say({ type: "system", subtype: "init", model: `claude-${model}-fake`, session_id: session });
const until = Date.now() + Math.max(0, rig.delayMs ?? 0);
const work = SCALE && !marker ? workServer() : null;
let tools = 0, toolErrors = 0;
// A session with workspace tools calls them one at a time while it "thinks", at SCALE.toolsPerMin on average (real time).
if (work && SCALE.toolsPerMin > 0) {
  for (let i = 0; ; i++) {
    const gap = (-Math.log(1 - Math.random()) * 60_000) / SCALE.toolsPerMin;
    if (Date.now() + gap >= until) break;
    await new Promise((r) => setTimeout(r, gap));
    const failed = await toolCall(work, i);
    tools++;
    if (failed) {
      toolErrors++;
      await note(`toolerr ${failed.slice(0, 160)}`);
    }
  }
}
await new Promise((r) => setTimeout(r, Math.max(0, until - Date.now())));
if (work) await note(`tools ${tools} ${toolErrors}`);
if (ALWAYS_FAIL || rig.fail) {
  await note("failed");
  say({ type: "result", subtype: "error_during_execution", is_error: true, result: "rig: the harness fails", session_id: session, num_turns: 0, total_cost_usd: 0 });
  process.exit(1);
}
await note("answered");
say({ type: "result", subtype: "success", is_error: false, result: SCALE && !marker ? SCALE.reply : `RIG-OK ${rig.nonce}`, session_id: session, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: stdin.length, output_tokens: 5 } });
