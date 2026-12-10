#!/usr/bin/env node
// A stand-in for `claude` in sandbox tests: AUTOCRAFT_RUNNER_CLAUDE_BIN=<this file> autocraft try <bundle>. It reads the
// prompt, tries what the sandbox must allow (listing each --add-dir) and deny (the real home, ~/.ssh), and answers with the
// results as the reply, in claude's stream-json format.
// With `--input-format stream-json` it reads user messages as JSON lines on stdin, the prompt first. FAKE_CLAUDE_STEER_WAIT set: it
// prints one assistant event, then waits for one more user message (or the end of stdin) before its result, whose `steered`
// lists the texts of the user messages after the prompt. It exits once stdin ends, as claude does in that mode.
// FAKE_CLAUDE_LATER_TURN=<ms> (with FAKE_CLAUDE_STEER_WAIT): the user message it waited for gets a further turn: a first result
// without `steered`, an assistant event, <ms> of silence, then the result above.
// FAKE_CLAUDE_LINGER set: after its result it never exits, not even once stdin ends, until a signal stops it.
// FAKE_CLAUDE_RESULT_AT_EOF set: it prints an assistant event that ends its turn (stop_reason FAKE_CLAUDE_STOP_REASON, default
// "end_turn") and holds its result until stdin ends.
// With none of FAKE_CLAUDE_STEER_WAIT, FAKE_CLAUDE_LINGER and FAKE_CLAUDE_RESULT_AT_EOF set it behaves as claude does with stdin
// kept open: its main-session assistant events carry `stop_reason: null`, and it holds its result until stdin ends. It prints a
// text event, a tool_use event and the tool_result, waits FAKE_CLAUDE_TURN_MS (default 0), prints its final text event and reads
// user messages until stdin ends; the report's `inputEndedEarly` says whether stdin ended before that final text. Each further
// user message gets a text event as soon as it is read. Once stdin ended it prints the result of the prompt's turn, and for each
// further message FAKE_CLAUDE_LATER_TURN ms of silence when that is set and a result whose `steered` lists the texts of the
// further messages up to that one. Then it exits.
// The assistant events of every mode carry `stop_reason: null` unless they end the turn as above.
import { readdirSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("0.0.0 (fake)"); process.exit(0); }
const value = (flag) => args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []));
const probe = (f) => { try { return `allowed: ${String(f()).slice(0, 80)}`; } catch (e) { return `denied (${e.code ?? e.message})`; } };
const model = value("--model")[0] ?? "opus";
const session = "00000000-0000-4000-8000-000000000000";
const say = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const streamed = value("--input-format")[0] === "stream-json";

/** The text of one stream-json user message line, or null. */
const userText = (line) => {
  try {
    const m = JSON.parse(line);
    if (m?.type !== "user") return null;
    const c = m.message?.content;
    return typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text).join("") : null;
  } catch { return null; }
};

// The user messages as they come: next() gives the next text, or null once stdin ended.
const inbox = [];
let ended = false, waiter = null;
const next = () => (inbox.length || ended ? Promise.resolve(inbox.shift() ?? null) : new Promise((r) => { waiter = r; }));
if (streamed) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (l) => {
    const t = userText(l);
    if (t === null) return;
    if (waiter) { const w = waiter; waiter = null; w(t); } else inbox.push(t);
  });
  rl.on("close", () => { ended = true; if (waiter) { const w = waiter; waiter = null; w(null); } });
}

const stdin = streamed ? (await next()) ?? "" : readFileSync(0, "utf8");
// The account's home from the user database; a user without an entry there (some containers) falls back to $HOME.
const home = (() => { try { return userInfo().homedir; } catch { return homedir(); } })();
const report = {
  cwd: process.cwd(), home: process.env.HOME, promptChars: stdin.length,
  promptNamesAddDir: value("--add-dir").map((d) => `${d}: ${stdin.includes(d)}`),
  addDirs: value("--add-dir").map((d) => `${d}: ${probe(() => readdirSync(d).join(","))}`),
  realHome: probe(() => readdirSync(home).length), ssh: probe(() => readdirSync(join(home, ".ssh")).length),
  token: process.env.CLAUDE_CODE_OAUTH_TOKEN ? "set" : "missing",
};
say({ type: "system", subtype: "init", model: `claude-${model}-fake`, session_id: session });
if (streamed && process.env.FAKE_CLAUDE_STEER_WAIT) {
  say({ type: "assistant", session_id: session, message: { id: "msg_1", role: "assistant", content: [{ type: "text", text: "Working on it." }], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  const t = await next();
  const steered = [...(t === null ? [] : [t]), ...inbox.splice(0)];
  if (process.env.FAKE_CLAUDE_LATER_TURN) {
    say({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(report), session_id: session, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: stdin.length, output_tokens: 1 } });
    say({ type: "assistant", session_id: session, message: { id: "msg_2", role: "assistant", content: [{ type: "text", text: "On the new message." }], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    await new Promise((r) => setTimeout(r, Number(process.env.FAKE_CLAUDE_LATER_TURN)));
  }
  report.steered = steered;
}
if (streamed && process.env.FAKE_CLAUDE_RESULT_AT_EOF) {
  say({ type: "assistant", session_id: session, parent_tool_use_id: null, message: { id: "msg_1", role: "assistant", content: [{ type: "text", text: "Done." }], stop_reason: process.env.FAKE_CLAUDE_STOP_REASON || "end_turn", usage: { input_tokens: 1, output_tokens: 1 } } });
  while ((await next()) !== null) { /* the result comes once stdin ends */ }
}
const result = (r, turns) => say({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(r, null, 1), session_id: session, num_turns: turns, total_cost_usd: 0, usage: { input_tokens: stdin.length, output_tokens: 1 } });
if (streamed && !process.env.FAKE_CLAUDE_STEER_WAIT && !process.env.FAKE_CLAUDE_LINGER && !process.env.FAKE_CLAUDE_RESULT_AT_EOF) {
  // claude with stdin kept open: no stop_reason on the streamed events, and no result until stdin ends.
  const main = (id, content) => say({ type: "assistant", session_id: session, parent_tool_use_id: null, message: { id, role: "assistant", content, stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  main("msg_1", [{ type: "text", text: "Let me look." }]);
  main("msg_1", [{ type: "tool_use", id: "toolu_fake_1", name: "Read", input: { file_path: "/repo/README.md" } }]);
  say({ type: "user", session_id: session, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_fake_1", content: "# readme" }] } });
  await pause(Number(process.env.FAKE_CLAUDE_TURN_MS ?? 0));
  report.inputEndedEarly = ended;
  main("msg_2", [{ type: "text", text: "Done." }]);
  const further = [];
  for (let t = await next(); t !== null; t = await next()) {
    // A message read with stdin open starts a turn at once: its text comes now, its result once stdin ends.
    main(`msg_${3 + further.length}`, [{ type: "text", text: "On the new message." }]);
    further.push(t);
  }
  result(report, 1);
  for (let i = 0; i < further.length; i++) {
    if (process.env.FAKE_CLAUDE_LATER_TURN) await pause(Number(process.env.FAKE_CLAUDE_LATER_TURN));
    result({ ...report, steered: further.slice(0, i + 1) }, 2 + i);
  }
} else {
  result(report, 1);
  if (streamed) while ((await next()) !== null) { /* claude reads on until stdin ends */ }
  if (process.env.FAKE_CLAUDE_LINGER) setInterval(() => {}, 60_000);
}
