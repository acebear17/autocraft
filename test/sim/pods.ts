// Fake workspace and build pods (design 10.2): the workspace seam of the item session and the gate's lint. A pool that is
// not ready, or a scripted failure, throws that layer's InfraError; a pool coming back sends `pod-ready`.
import { itemId, refs, type ItemKey, type RecheckKey } from "../../src/item/contract.ts";
import { InfraError } from "../../src/effects/infra.ts";
import type { GateDeps } from "../../src/task/gate.ts";
import type { Seed, WorkspaceDeps } from "../../src/task/workspace.ts";
import type { InfraLayer } from "../../src/task/contract.ts";
import type { FakePods } from "./contract.ts";
import { send, sha, type SimState } from "./world.ts";

type Pool = "workspace" | "build";

export type SimPods = FakePods & {
  workspace: WorkspaceDeps;
  gate: Omit<GateDeps, "push">;
  /** The session made a change in the item's workspace: the next readChange returns a commit. */
  change(item: ItemKey): void;
  /** Pod starts, by pool. */
  starts(): Record<Pool, number>;
  /** The seed of the item's last workspace. */
  seedOf(item: ItemKey): Seed | undefined;
  /** Session time worked in a workspace (its tree keeps the work), and adding to it. */
  worked(wsId: string): number;
  work(wsId: string, ms: number): void;
  /** Whether the workspace was released (a run cannot go on in it). */
  released(wsId: string): boolean;
};

export function fakePods(state: SimState): SimPods {
  const down = new Set<string>();
  const failures: Record<Pool, InfraLayer[]> = { workspace: [], build: [] };
  const changes = new Set<string>();
  const owners = new Map<string, ItemKey>();
  const seeds = new Map<string, Seed>();
  const heads = new Map<string, string>();
  const worked = new Map<string, number>();
  const released = new Set<string>();
  const started: Record<Pool, number> = { workspace: 0, build: 0 };
  const poolKey = (pool: Pool, repo: string) => `${pool}:${repo}`;

  const start = (pool: Pool, repo: string): void => {
    const layer = failures[pool].shift();
    if (layer) throw new InfraError(layer, `simulated ${layer} failure starting a ${pool} pod`);
    if (down.has(poolKey(pool, repo))) throw new InfraError("pod", `no ${pool} pod for ${repo} can start`);
    started[pool]++;
  };

  const workspace: WorkspaceDeps = {
    async workspaceFor(_db, session, seed) {
      start("workspace", session.item.repo);
      const head = state.items.get(itemId(session.item))?.head ?? seed.ref ?? "";
      const id = `sim-ws-${state.seq++}`;
      owners.set(id, session.item);
      seeds.set(itemId(session.item), seed);
      // The tree's commit, as a run that goes on reads it: the seed's (a merge commit for a conflict), else the head.
      heads.set(id, (seed as { ref?: string }).ref ?? head);
      return { id, repo: session.item.repo, head };
    },
    async workspaceAsIs(_db, session, id) {
      return owners.has(id) && !released.has(id) ? { id, repo: session.item.repo, head: heads.get(id) ?? "" } : null;
    },
    async placeInputs() {},
    async readChange(_db, ws) {
      const item = owners.get(ws.id);
      if (!item || !changes.delete(itemId(item))) return null;
      return { commit: sha(state, `${itemId(item)}:change`), diff: [{ path: "src/lib.rs", status: "modified", patch: "@@ -1 +1 @@\n-old\n+new\n" }] };
    },
    async releaseWorkspace(_db, ws) {
      owners.delete(ws.id);
      released.add(ws.id);
    },
  };

  return {
    async ready(pool, repo, ready) {
      const k = poolKey(pool, repo);
      if (ready === !down.has(k)) return;
      if (ready) down.delete(k);
      else down.add(k);
      // The cluster probe reports the session environment's health (src/build/launcher.ts): a workspace pool that cannot
      // start pods fails it, so next() waits on the pool before it claims a run.
      if (pool === "workspace") {
        const health = ready ? null : JSON.stringify({ state: "fail", text: `no workspace pod for ${repo} can start`, since: state.clock.now() });
        await state.q.run(state.q.k.updateTable("main.build_envs").set({ health }).where("id", "=", "sim"));
      }
      if (!ready) return;
      const keys: RecheckKey[] = [{ kind: "pod", ref: refs.pool(pool, repo) }];
      if (pool === "workspace") keys.push({ kind: "infra", ref: "workspace" });
      await send(state, { kind: "pod-ready", at: state.clock.now(), repo, pool, keys });
    },
    fail(pool, layer, n) {
      for (let i = 0; i < n; i++) failures[pool].push(layer);
    },
    workspace,
    gate: {
      // The fake change touches no manifest, so the clone shows no Cargo.toml and no build script.
      async tree() {
        return { git: async () => ({ code: 0, stdout: "" }), file: async () => ({ ok: false as const }) };
      },
      async lint(input) {
        start("build", input.repo);
        return [];
      },
      async pushCheck() {
        return [];
      },
      async licences(_input, crates) {
        return new Map(crates.map((c) => [c, "MIT"]));
      },
      async npmLicences(_input, packages) {
        return new Map(packages.map((p) => [p.name, "MIT"]));
      },
    },
    change(item) {
      changes.add(itemId(item));
    },
    starts: () => ({ ...started }),
    seedOf: (item) => seeds.get(itemId(item)),
    worked: (id) => worked.get(id) ?? 0,
    work: (id, ms) => void worked.set(id, (worked.get(id) ?? 0) + ms),
    released: (id) => released.has(id),
  };
}
