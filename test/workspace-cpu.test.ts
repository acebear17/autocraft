// A workspace pod's CPU request rises to the repository's build size while heavy commands run and falls back to the idle size
// only RESIZE_HOLD_MS after the last one ends; a resize the kubelet defers never holds the command up.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { KPod } from "../src/build/kube-api.ts";
import { DEFAULT_SETTINGS, quantity } from "../src/build/pods.ts";
import { heavyCpuM, isHeavyCommand, RESIZE_HOLD_MS, WorkspaceCpu, type CpuPlan } from "../src/build/workspace-cpu.ts";

test("heavy commands raise a workspace's CPU request to its build size, lowered only after the hold", async () => {
  assert.ok(isHeavyCommand("cd crates/core && cargo test -p core --lib"));
  assert.ok(isHeavyCommand("pnpm run build"));
  assert.ok(!isHeavyCommand("git diff --stat && cat Cargo.toml"));

  const s = { ...DEFAULT_SETTINGS, cpuRequest: "6", cpuLimit: "16", workspaceCpuRequest: "1", workspaceCpuLimit: "32" };
  const measured = heavyCpuM(s, { build: 11_000, lint: 2_000 });
  assert.ok(measured > heavyCpuM(s, {}), "the measured size wins over the environment's step request");
  assert.ok(heavyCpuM(s, {}) > quantity(s.workspaceCpuRequest) * 1000);
  assert.ok(heavyCpuM({ ...s, cpuLimit: "64" }, { build: 60_000 }) <= quantity(s.workspaceCpuLimit) * 1000);

  const plan: CpuPlan = { ns: "builds", pod: "ws-1", idle: s.workspaceCpuRequest, heavy: `${measured}m` };
  const resizes: string[] = [];
  const logs: string[] = [];
  let now = 0;
  const timers: { at: number; f: () => void }[] = [];
  const advance = async (ms: number) => {
    now += ms;
    for (const t of timers.filter((x) => x.at <= now)) {
      timers.splice(timers.indexOf(t), 1);
      t.f();
    }
    await new Promise((r) => setImmediate(r));
  };
  const cpu = new WorkspaceCpu({
    log: (line) => logs.push(line),
    schedule: (f, ms) => {
      const t = { at: now + ms, f };
      timers.push(t);
      return () => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); };
    },
  });
  const deferred: KPod = { metadata: { name: "ws-1" }, status: { conditions: [{ type: "PodResizePending", status: "True", reason: "Deferred" }] } };
  const io = { plan: async () => plan, resize: async (_ns: string, _pod: string, value: string) => (resizes.push(value), value === plan.heavy ? deferred : { metadata: { name: "ws-1" } }) };

  // Two overlapping heavy commands: each starts although the kubelet defers the raise, which is logged once.
  await cpu.start(1, io);
  await cpu.start(1, io);
  assert.equal(resizes.at(-1), plan.heavy);
  assert.equal(logs.filter((l) => /Deferred/.test(l)).length, 1);

  cpu.end(1);
  await advance(RESIZE_HOLD_MS * 2);
  assert.equal(resizes.at(-1), plan.heavy, "one heavy command still runs");

  cpu.end(1);
  await advance(RESIZE_HOLD_MS - 1);
  assert.equal(resizes.at(-1), plan.heavy, "lowered only after the hold");
  // A command within the hold keeps the raise, and the hold starts again when it ends.
  await cpu.start(1, io);
  cpu.end(1);
  await advance(RESIZE_HOLD_MS - 1);
  assert.equal(resizes.at(-1), plan.heavy);
  assert.equal(cpu.busy(1), false);
  await advance(1);
  assert.equal(resizes.at(-1), plan.idle);

  // A raise that fails is logged and the command still starts.
  await cpu.start(2, { plan: async () => ({ ...plan, pod: "ws-2" }), resize: async () => { throw new Error("HTTP 403 forbidden"); } });
  assert.ok(logs.some((l) => /workspace 2: .*raise failed/.test(l)));
});
