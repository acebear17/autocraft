// The cluster and workspace health checks (src/effects/infra.ts) against a fake cluster (src/build/kube-fake.ts): what they
// find ends or keeps infra waits.
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { KPod } from "../src/build/kube-api.ts";
import { moveWorkspaces, requestWorkspaces } from "../src/data/build/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { probeLayers } from "../src/effects/infra.ts";
import { testDatabase } from "./test-db.ts";

const AT = "2026-01-01T00:00:00.000Z";

/** What the fake cluster does with one workspace's pod. `unreachable`: the exec never connects. `silent`: it never answers. */
type Pod = "runs" | "oom" | "evicted" | "unreachable" | "silent";

/** A session environment with one ready workspace per entry of `pods`, oldest first, and a fake cluster that holds them. */
async function cluster(pods: Pod[]) {
  const t = await testDatabase("", "sqlite");
  const db = await t.open({ app: true });
  const q = queryDb(db);
  await q.run(q.k.insertInto("main.build_envs").values({ id: "kube", label: "kube", kind: "kubernetes", slots: 4, key_hash: "x", created_at: AT, settings: "{}" }));
  const ids = pods.length ? await requestWorkspaces(db, pods.map(() => ({ repo: "app", baseSha: "a".repeat(40), envId: "kube", owner: "me", ciCheckout: false, toolchain: "rust-stable" })), AT) : [];
  await moveWorkspaces(db, ids.map((id) => ({ id, from: ["requested"], to: "ready" as const, set: { pod: `ws-${id}` } })), AT);
  const held = new Map(ids.map((id, i) => [`ws-${id}`, { id, does: pods[i]! }]));
  const may = { createPods: true };

  const podOf = (name: string): KPod => {
    const { id, does } = held.get(name)!;
    const metadata = { name, labels: { "craft.build/workspace": String(id) } };
    if (does === "oom") return { metadata, status: { phase: "Failed", containerStatuses: [{ name: "ws", state: { terminated: { exitCode: 137, reason: "OOMKilled" } } }] } };
    if (does === "evicted") return { metadata, status: { phase: "Failed", reason: "Evicted" } };
    return { metadata, status: { phase: "Running" } };
  };
  const answer = (res: ServerResponse, body: object) => res.end(JSON.stringify(body));
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => (text += chunk));
    req.on("end", () => {
      const { method, args } = JSON.parse(text) as { method: string; args: string[] };
      if (method === "canI") return answer(res, { ok: args[1] === "create" && args[2] === "pods" ? may.createPods : true });
      if (method === "listPods") return answer(res, { ok: [...held.keys()].filter((name) => args[1]!.split(",").includes(`craft.build/workspace=${held.get(name)!.id}`)).map(podOf) });
      const does = held.get(args[1]!)?.does;
      if (does === "silent") return;
      if (does === "unreachable") return answer(res, { error: { status: 0, message: "connect timed out" } });
      return answer(res, { ok: { exitCode: 0, stdout: "", stderr: "" } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const before = { fake: process.env.AUTOCRAFT_KUBE_FAKE, host: process.env.KUBERNETES_SERVICE_HOST };
  process.env.AUTOCRAFT_KUBE_FAKE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  delete process.env.KUBERNETES_SERVICE_HOST;

  return {
    may,
    check: async (layer: "cluster" | "workspace") => (await probeLayers(db, [layer])).get(layer),
    close: async () => {
      for (const [name, value] of [["AUTOCRAFT_KUBE_FAKE", before.fake], ["KUBERNETES_SERVICE_HOST", before.host]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      server.closeAllConnections();
      server.close();
      await t.close();
    },
  };
}

/** The workspace check's result with these ready workspaces, oldest first. */
async function workspaceCheck(pods: Pod[]): Promise<boolean | undefined> {
  const c = await cluster(pods);
  try {
    return await c.check("workspace");
  } finally {
    await c.close();
  }
}

test("the workspace check passes with no ready workspace and fails with no cluster client", async () => {
  assert.equal(await workspaceCheck([]), true);
  const c = await cluster(["runs"]);
  try {
    delete process.env.AUTOCRAFT_KUBE_FAKE;
    assert.equal(await c.check("workspace"), false);
  } finally {
    await c.close();
  }
});

test("the workspace check falls back to the second newest workspace, and fails when neither can be reached", async () => {
  assert.equal(await workspaceCheck(["runs", "unreachable"]), true);
  assert.equal(await workspaceCheck(["unreachable", "unreachable"]), false);
});

test("a workspace that never answers leaves the second its turn within the check's time limit", async () => {
  assert.equal(await workspaceCheck(["runs", "silent"]), true);
});

test("a workspace pod that died from its workload does not fail the workspace layer, and hides no infrastructure failure", async () => {
  assert.equal(await workspaceCheck(["oom", "evicted"]), true);
  assert.equal(await workspaceCheck(["unreachable", "oom"]), false);
});

test("the cluster check fails when AutoCraft may not create pods", async () => {
  const c = await cluster([]);
  try {
    assert.equal(await c.check("cluster"), true);
    c.may.createPods = false;
    assert.equal(await c.check("cluster"), false);
  } finally {
    await c.close();
  }
});
