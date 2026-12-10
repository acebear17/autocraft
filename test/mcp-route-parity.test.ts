// The dashboard, the MCP server and the CLI offer the same actions: every mutating dashboard route a maintainer may call is
// served by an MCP tool (TOOL_ROUTES in src/dash/mcp/index.ts, which the CLI maps in turn, test/autocraft-cli-layout.test.ts),
// or is listed below with the reason it is not. A new route that is neither fails here.
// Routes with `operator: true` are refused to everyone else by the server and need no tool; so are the GitHub App routes
// (src/dash/server/github-app.ts), which are all operator routes and are not built here because they need the app's config.
import { test } from "node:test";
import assert from "node:assert/strict";
import { apiRoutes } from "../src/dash/api/index.ts";
import { ALL_TOOL_NAMES, TOOL_ROUTES } from "../src/dash/mcp/index.ts";

/** Routes without a tool on purpose: operator-only by a check in the handler, or a step that belongs in a signed-in browser. */
const EXEMPT: Record<string, string> = {
  // Operator-only, checked in the handler (requireOperator), not by the route's `operator` flag.
  "POST /api/contributors/rule": "operator-only: the whitelist rule",
  "POST /api/contributors/:login/override": "operator-only: a whitelist override",
  "POST /api/repos/track": "operator-only: which repositories are tracked",
  "POST /api/repos/untrack": "operator-only: which repositories are tracked",
  "POST /api/build/features": "operator-only parts: instance-wide features, PR build scope and daily cap; the per-repo part is set_build_feature",
  // A credential cannot approve, refuse or widen another one: a Task Runner's device login and its scopes are confirmed in the browser.
  "POST /api/runners/approve": "browser only: approving a Task Runner's device login",
  "POST /api/runners/deny": "browser only: refusing a Task Runner's device login",
  "POST /api/runners/scopes": "browser only: what a Task Runner credential may do",
  // Linking a Discord account to the GitHub login is an identity step of the signed-in user.
  "POST /api/account/discord/code": "browser only: the Discord link code",
  "POST /api/account/discord/unlink": "browser only: unlinking the Discord account",
  // The dashboard page reports its own errors; an agent has no page.
  "POST /api/web-errors": "browser only: the dashboard's own error reports",
};

test("every mutating dashboard route a maintainer may call has an MCP tool or a listed reason", () => {
  const routes = apiRoutes({});
  const key = (r: { method: string; pattern: string }) => `${r.method} ${r.pattern}`;
  const all = new Set(routes.map(key));
  const served = new Map(Object.entries(TOOL_ROUTES).flatMap(([tool, rs]) => rs.map((r) => [r, tool] as const)));
  const open = routes.filter((r) => r.method !== "GET" && r.pattern.startsWith("/api/") && !r.operator).map(key);
  const missing = open.filter((k) => !served.has(k) && !(k in EXEMPT));
  assert.deepEqual(missing, [], "add an MCP tool for each route (TOOL_ROUTES in src/dash/mcp/index.ts, and a CLI command), or list it in EXEMPT with the reason");
  // Every list names live routes and tools, and no route is both served and set aside.
  assert.deepEqual([...served.keys(), ...Object.keys(EXEMPT)].filter((k) => !all.has(k)), [], "a listed route no longer exists");
  assert.deepEqual([...served.values()].filter((t) => !ALL_TOOL_NAMES.includes(t)), [], "TOOL_ROUTES names a tool the server does not have");
  assert.deepEqual([...served.keys()].filter((k) => k in EXEMPT), [], "a route with a tool is also exempt");
});
