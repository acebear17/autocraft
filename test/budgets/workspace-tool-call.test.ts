// The round-trip budget of a workspace tool call (src/build/workspace-relay.ts): the dashboard queues the call for the lease's
// workspace and wakes the job, the job's workspace server claims it, runs it on its session and settles the row with the
// result, and the dashboard's wake reads that result with the lease's liveness and settles the result's images. Each further
// tool call of the session costs the same, so the budget per unit is what one tool call costs; K screenshots also cross the
// session's kept-image limit, whose stubbing is part of a call's end.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { allocation } from "../../src/agents/call.ts";
import { addLogin } from "../../src/access.ts";
import { queueWorkspaceCall } from "../../src/build/workspace-call.ts";
import { CALL_CHANNEL, REPLY_CHANNEL, relayWorkspaceCall, WorkspaceServer, type ToolSession } from "../../src/build/workspace-relay.ts";
import { createToken } from "../../src/dash/mcp/tokens.ts";
import { loadLiveLease } from "../../src/data/runners/index.ts";
import type { Db, Subscription } from "../../src/db/index.ts";
import { claimCall } from "../../src/remote/calls.ts";
import { PROTOCOL_VERSION } from "../../src/remote/protocol.ts";
import { connectDb } from "../helpers/raw-db.ts";
import { withLocalNotify, withoutListen } from "../helpers/local-notify.ts";
import { putRepos } from "../helpers/repos.ts";
import { tmpdir } from "../world-db.ts";
import { expectBudget } from "./budget.ts";

let claims = 0;
const PNG = Buffer.from("not really a png").toString("base64");
/**
 * Statements one tool call costs on Postgres: its queueing (the stream lock and the insert with its NOTIFY), its claim, its settle
 * with its NOTIFY and the dashboard's read of its result, plus the image stubs past the session's kept images (40 of 100 calls).
 */
const PER_CALL = 6.5;
/** Round trips one tool call costs on Postgres: the queueing, the claim with its COMMIT, the settle and the read, plus the stubs. */
const TRIPS_PER_CALL = 5.5;

/** Resolves once `channel` is listened on, so no notification of the run is lost to a LISTEN still on its way. */
async function listened(db: Db, channel: string): Promise<Subscription | null> {
  const sub = db.listen(channel, () => {});
  for (let i = 0; i < 500 && sub && !sub.listening(); i++) await new Promise((r) => setTimeout(r, 10));
  return sub;
}

test("each tool call of a workspace session costs a fixed number of round trips", { timeout: 600_000 }, async () => {
  allocation.pollMs = 5_000;
  const subs: (Subscription | null)[] = [];
  try {
    await expectBudget("workspace tool call", async (k) => {
      const file = join(tmpdir("budget-tool-call"), "t.db");
      const raw = await connectDb(file);
      const db = withLocalNotify(raw);
      await addLogin(db, "cli", "bob", "maintainer", null);
      await putRepos(db, { name: "photocraft", owner: "storytold", visibility: "public" });
      const now = new Date().toISOString();
      await db.run(db.k.insertInto("items").values({ repo: "photocraft", number: 7, kind: "issue", state: "OPEN", title: "t", body: "b", author: "alice", created_at: now, updated_at: now }));
      const caller = { tokenId: (await createToken(db, "bob", "helper", { kind: "runner" })).row.id, login: "bob", role: "maintainer" as const };
      const ws = Number((await db.get(db.k.insertInto("workspaces").values({ repo: "photocraft", base_sha: "a".repeat(40), env_id: "k", state: "ready", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
      await queueWorkspaceCall(db, { workspaceId: ws, promptId: "workspace.try", promptVersion: "1", model: "opus", tier: "top", effort: "medium", stdin: "x", timeoutSeconds: 600, maxTurns: 50, items: [{ repo: "photocraft", number: 7 }] });
      const r = await claimCall(db, caller, { requestId: `budget-tool-call-${++claims}`, protocol: PROTOCOL_VERSION, helperVersion: "1.3.7", harness: "claude", harnessVersion: "2", tiers: { top: "opus" } }, async () => true);
      assert.ok(r.lease, JSON.stringify(r));
      const lease = r.lease;
      const runId = (await db.get(db.k.selectFrom("remote_calls").select("run_id").where("id", "=", lease.id)))!.run_id;
      const session: ToolSession = { call: async (name) => ({ text: `${name} ran`, images: [{ data: PNG, mimeType: "image/png" }] }) };
      let server: WorkspaceServer | null = null;
      return {
        db, file,
        // The job's server serves when the run tells it to, in the run's meter; its own wake would serve outside it.
        warm: async (on) => {
          server = await WorkspaceServer.open(withoutListen(on), lease.id, () => session);
          for (const c of [CALL_CHANNEL, REPLY_CHANNEL]) subs.push(await listened(on, c));
        },
        run: async (on) => {
          const live = async (): Promise<boolean> => (await on.fresh(() => loadLiveLease(on, lease.secret, Date.now())))?.id === lease.id;
          for (let i = 0; i < k; i++) {
            let queued: () => void = () => {};
            const wake = new Promise<void>((res) => { queued = res; });
            const sub = on.listen(CALL_CHANNEL, () => queued());
            try {
              const out = relayWorkspaceCall(on, { id: lease.id, runId }, "screenshot", {}, { live, secret: lease.secret });
              await wake;
              await server!.serve();
              const res = await out;
              assert.equal(res.text, "screenshot ran");
              assert.equal(res.images?.length, 1, "the session gets the image");
            } finally {
              sub?.off();
            }
          }
          await server!.end();
        },
        close: () => raw.close(),
      };
    }, { perUnit: PER_CALL, tripsPerUnit: TRIPS_PER_CALL });
  } finally {
    for (const s of subs) s?.off();
  }
});
