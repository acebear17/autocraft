#!/usr/bin/env node
// The `gh` stand-in of the scale load test (scripts/loadtest/scale.ts puts it first on PATH as `gh`). Nothing reaches GitHub:
// reads answer from the state file the load test wrote (RIG_GH_STATE: { owner, repos: { <repo>: { main, prs: { <n>: head } } } }),
// writes answer as GitHub would on success. Every call is logged as one JSON line to RIG_GH_LOG, so a run shows what it asked.
import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const state = (() => { try { return JSON.parse(readFileSync(process.env.RIG_GH_STATE ?? "", "utf8")); } catch { return { owner: "loadtest", repos: {} }; } })();
const log = (extra = {}) => { try { if (process.env.RIG_GH_LOG) appendFileSync(process.env.RIG_GH_LOG, `${JSON.stringify({ at: Date.now(), args: args.map((a) => a.slice(0, 160)), ...extra })}\n`); } catch { /* best effort */ } };
const out = (v) => { process.stdout.write(typeof v === "string" ? v : JSON.stringify(v)); log(); process.exit(0); };
const flag = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const fields = () => Object.fromEntries(args.flatMap((a, i) => ((args[i - 1] === "-f" || args[i - 1] === "-F") && a.includes("=") ? [[a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]] : [])));
const repoOf = (slug) => slug?.split("/").pop() ?? "";
const prOf = (repo, n) => ({ head: state.repos?.[repo]?.prs?.[n], base: state.repos?.[repo]?.main });
const author = { login: "lt-author", __typename: "User" };

if (args[0] === "--version") out("gh version 2.99.0 (load test)\n");
if (args[0] === "auth") out(args[1] === "token" ? "gho_loadtest\n" : "Logged in to github.com as loadtest\n");

if (args[0] === "api") {
  const path = args.slice(1).find((a, i) => !a.startsWith("-") && !["-H", "-X", "-f", "-F", "--jq", "-q", "--method", "--input", "--header"].includes(args[i]));
  const method = (flag("-X") ?? flag("--method") ?? (args.includes("-f") || args.includes("-F") || args.includes("--input") ? "POST" : "GET")).toUpperCase();
  if (path === "graphql") {
    const f = fields();
    const n = Number(f.number);
    const repo = f.name ?? "";
    if (/pullRequest\s*\(/.test(f.query ?? "") && n) {
      const { head } = prOf(repo, n);
      out({ data: { repository: { pullRequest: { number: n, author, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", headRefOid: head, comments: { nodes: [] }, reviews: { nodes: [] }, reviewThreads: { nodes: [] } } } } });
    }
    out({ data: {} });
  }
  if (path === "user") out({ login: "loadtest-bot", id: 1, type: "User" });
  if (path === "rate_limit") out({ resources: { core: { limit: 5000, remaining: 5000, reset: Math.floor(Date.now() / 1000) + 3600 }, graphql: { limit: 5000, remaining: 5000, reset: Math.floor(Date.now() / 1000) + 3600 } } });
  let m;
  if (method === "GET" && (m = /^\/?repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(path ?? ""))) {
    const repo = repoOf(m[1]); const n = Number(m[2]); const { head, base } = prOf(repo, n);
    if (!head) { log({ missing: true }); process.stderr.write("gh: Not Found (HTTP 404)\n"); process.exit(1); }
    if (flag("--jq")?.includes("join")) out(`${head} ${base} main 1 10 2\n`);
    out({ number: n, state: "open", draft: false, user: { login: author.login }, head: { sha: head, ref: `change-${n}`, repo: { full_name: m[1] } }, base: { sha: base, ref: "main" }, changed_files: 1, additions: 10, deletions: 2, mergeable: true });
  }
  if (method === "GET" && (m = /^\/?repos\/[^/]+\/[^/]+\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/.exec(path ?? ""))) {
    out(`diff --git a/src/change.txt b/src/change.txt\nindex 0000000..1111111 100644\n--- a/src/change.txt\n+++ b/src/change.txt\n@@ -1,2 +1,10 @@\n-old line\n-old line 2\n${Array.from({ length: 10 }, (_, i) => `+new line ${i} for ${m[2].slice(0, 8)}`).join("\n")}\n`);
  }
  if (method !== "GET") out({ id: Math.floor(Math.random() * 1e9), node_id: "LT", html_url: `https://github.com/${state.owner}/x/issues/1#issuecomment-${Math.floor(Math.random() * 1e9)}` });
  out(/s(\?|$)/.test(path ?? "") ? [] : {});
}

if ((args[0] === "pr" || args[0] === "issue") && args[1] === "comment") {
  const n = args.find((a, i) => i > 1 && /^\d+$/.test(a)) ?? "1";
  const slug = flag("--repo") ?? flag("-R") ?? `${state.owner}/x`;
  out(`https://github.com/${slug}/${args[0] === "pr" ? "pull" : "issues"}/${n}#issuecomment-${Math.floor(Math.random() * 1e9)}\n`);
}
if ((args[0] === "pr" || args[0] === "issue") && args[1] === "create") out(`https://github.com/${flag("--repo") ?? `${state.owner}/x`}/${args[0] === "pr" ? "pull" : "issues"}/${10000 + Math.floor(Math.random() * 1e5)}\n`);
if ((args[0] === "pr" || args[0] === "issue") && args[1] === "view") out({});
if ((args[0] === "pr" || args[0] === "issue") && args[1] === "list") out([]);
log({ unknown: true });
process.exit(0);
