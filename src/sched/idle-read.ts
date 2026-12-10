// The reads of the idle-while-waiting check (src/sched/idle.ts), made by the runner leader beside each `scale` reading: the
// Task Runners and the model queue as the room reads them (src/remote/room.ts), the build environments, the rows of
// src/data/sched and the wait-park grace; only when a request waits on them, the build claim's own inputs and choice
// (src/build/choose.ts), the claim's workspace count and the GitHub write budgets. Task admission's part is the runner's start
// pass's (src/runner/admission.ts admissionIdle), the pending build pods the launcher's (src/build/launcher.ts pendingPodAges).
// A part that fails is named in `errors`; the others are still read.
import type { Db } from "../db/index.ts";
import { loadClaimInputs, loadEnvs, POD_STATES, type EnvRecord } from "../data/build/index.ts";
import { loadPaceRooms, readConfig, SETTINGS } from "../data/control/index.ts";
import { loadIdleRows, type IdleRows } from "../data/sched/index.ts";
import { chooseTasks, claimConfigKeys } from "../build/choose.ts";
import { envSettings, workspaceSlotsOf } from "../build/envs.ts";
import { gib } from "../build/sizing.ts";
import { pacedResultOf } from "../effects/paced.ts";
import { loadPromisedSlots } from "../build/slot-promises.ts";
import { itemSessionOf } from "../build/workspaces.ts";
import { workspacePool } from "../item/facts.ts";
import { CALLER_STALE_MS, roomState } from "../remote/room.ts";
import { freeTakerTestIn, takerTestIn } from "../remote/takers.ts";
import { freeSlotsOf, isActive, takersIn } from "../remote/view.ts";
import {
  entryOf, heldOf, heldWorkspaces, HELD_POD_MS, HELD_ROUTE_MS, IDLE_WAIT_MS, withSince, workspaceEntry,
  type IdleEntry, type IdleReading, type IdleRequest, type Resource, type WorkspaceEnv,
} from "./idle.ts";

/** Task admission's part, from the runner's last start pass: requests the job processes' cap keeps from free in-flight places. */
export type AdmissionIdle = { free: number; requests: IdleRequest[] };

export async function readIdle(db: Db, o: { nowMs: number; prev: IdleReading | null; admission?: AdmissionIdle | null; pendingPods?: readonly number[] | null }): Promise<IdleReading> {
  const nowMs = o.nowMs, at = new Date(nowMs).toISOString();
  const out: IdleReading = { at, idle: {}, held: {} };
  const kept = (k: Resource, e: IdleEntry): void => { if (e.waiting) (out.kept ??= {})[k] = e; };
  const fail = (k: Resource, e: unknown): void => { (out.errors ??= {})[k] = ((e as Error)?.message ?? String(e)).slice(0, 200); };
  const [rows, envs, cfg, room] = await Promise.allSettled([
    loadIdleRows(db, { waitedBefore: new Date(nowMs - IDLE_WAIT_MS).toISOString() }),
    loadEnvs(db, { nowMs }),
    readConfig(db, [SETTINGS.workspaceWaitParkGraceSec.name]),
    roomState(db, nowMs),
  ]);
  const r = rows.status === "fulfilled" ? rows.value : null;
  const e = envs.status === "fulfilled" ? envs.value : null;
  if (!r || !e) for (const k of ["workspace", "build", "github"] as const) fail(k, rows.status === "rejected" ? rows.reason : envs.status === "rejected" ? envs.reason : null);
  const claims = (r?.podWaits ?? []).filter((w) => w.ref.startsWith("workspace:") && !waitsOnWorkspace(w.detail));
  const session = e ? sessionEnv(e) : null;
  const claimRoom = session ? workspaceSlotsOf(session) - (r?.workspaces ?? []).filter((w) => w.envId === session.id).length : 0;

  // Task Runner slots: the queued calls whose caller still waits, but a conversation's own slot and the interactive lane's. A call
  // a free runner would take is idle-while-waiting; one no free runner takes is kept by the runners' rules.
  if (room.status === "fulfilled") {
    const st = room.value, v = st.v, free = takersIn(v).filter((x) => isActive(x.row, v.now)).reduce((n, x) => n + freeSlotsOf(x.row), 0);
    const freeTaker = freeTakerTestIn(v), anyTaker = takerTestIn(v);
    const idle: IdleRequest[] = [], ruled: IdleRequest[] = [], bound: number[] = [];
    for (const c of st.queue.all) {
      if (c.seen_at < nowMs - CALLER_STALE_MS || c.boundSlot || c.lane === "interactive") continue;
      const waitedMs = nowMs - (c.queuedSince ?? c.since);
      if (c.forLogin) bound.push(waitedMs);
      if (free <= 0 || waitedMs <= IDLE_WAIT_MS) continue;
      const picked = c.pickedBy !== null && c.pickUntil !== null && c.pickUntil > nowMs ? c.pickedBy : null;
      const call = { prompt_id: c.prompt_id, repos: c.repos, step: c.step, refs: c.refs, tier: c.tier, forLogin: picked ?? c.forLogin, refusedToken: c.refusedToken, fallbackLogin: c.fallbackLogin };
      if (freeTaker(call)) {
        idle.push({ waitedMs, rule: "a free Task Runner takes it and has not claimed it" });
        continue;
      }
      const what = `${c.step} calls on ${c.repos.join(", ") || "no repo"}`;
      ruled.push({ waitedMs, rule: call.forLogin ? "bound to one person's Task Runner, which has no free slot" : anyTaker(call) ? `no free Task Runner takes ${what}` : `no Task Runner takes ${what}` });
    }
    out.idle.inference = entryOf(free, idle);
    kept("inference", entryOf(free, ruled));
    const h = heldOf(bound, HELD_ROUTE_MS, "calls bound to one person's Task Runner and not leased");
    if (h) out.held.inference = h;
    // Claims that wait for a workspace slot while runner slots are free: the acquire order, not an idle pool.
    const waited = claims.map((c) => nowMs - Date.parse(c.since)).filter((ms) => ms > IDLE_WAIT_MS);
    if (free > 0 && claimRoom <= 0 && waited.length) out.order = { waiting: waited.length, oldestMs: Math.max(...waited), rule: `claims wait for a workspace slot while ${free} Task Runner slots are free` };
  } else fail("inference", room.reason);

  if (r && e) {
    try {
      const wsEnvs: WorkspaceEnv[] = e.filter((x) => x.kind === "kubernetes" && !envSettings(x).warmWriter && envSettings(x).workspaceSlots > 0)
        .map((x) => ({ id: x.id, enabled: x.enabled, slots: workspaceSlotsOf(x), health: x.health?.state === "fail" ? x.health.text : null }));
      const claimActive = session && claimRoom > 0 && claims.length ? (await workspacePool(db, e.filter((x) => x.enabled), nowMs)).active : null;
      const rows = r.workspaces.map((w) => ({ ...w, session: itemSessionOf(w) !== null }));
      // The launcher's hold on other requests: read only when a request of the session environment has waited, as the launcher does.
      const sessionRows = rows.filter((w) => w.envId === session?.id);
      const promised = session && sessionRows.some((w) => w.state === "requested" && !w.session)
        ? await loadPromisedSlots(db, sessionRows.filter((w) => w.state === "requested" || (POD_STATES as string[]).includes(w.state))) : null;
      const ws = workspaceEntry({ nowMs, envs: wsEnvs, rows, session: session?.id ?? null, claims, claimActive, promised });
      out.idle.workspace = ws.idle;
      kept("workspace", ws.kept);
      const grace = cfg.status === "fulfilled" ? cfg.value.workspaceWaitParkGraceSec * 1000 : 60_000;
      const h = heldWorkspaces(r.workspaces, nowMs, grace);
      if (h) out.held.workspace = h;
    } catch (err) { fail("workspace", err); }
    try {
      const b = await buildEntry(db, nowMs, e, r.build.n);
      out.idle.build = b.idle;
      kept("build", b.kept);
    } catch (err) { fail("build", err); }
    try {
      out.idle.github = await githubEntry(db, nowMs, r.paced);
    } catch (err) { fail("github", err); }
  }
  const pods = o.pendingPods ? heldOf(o.pendingPods, HELD_POD_MS, "build pods with no container started") : null;
  if (pods) out.held.build = pods;
  if (o.admission) kept("admission", entryOf(o.admission.free, o.admission.requests));
  return withSince(out, o.prev, at);
}

/** A pod wait whose workspace exists (it waits for it to get ready) or whose environment is unhealthy: not a wait for a slot. */
function waitsOnWorkspace(detail: string | null): boolean {
  try {
    const d = JSON.parse(detail ?? "{}") as { workspaceId?: unknown; unhealthy?: unknown };
    return d.workspaceId != null || d.unhealthy != null;
  } catch { return false; }
}

/** The one environment item sessions run in (src/build/slot-promises.ts sessionEnvs), or null when not exactly one. */
function sessionEnv(envs: readonly EnvRecord[]): EnvRecord | null {
  const s = envs.filter((x) => x.enabled && x.kind === "kubernetes" && !x.confidential && !envSettings(x).warmWriter);
  return s.length === 1 ? s[0]! : null;
}

/**
 * Build pods: each environment's free slots (its slots, under cluster capacity the ones that fit, less its claimed and running
 * tasks), or, where the head of the queue did not fit at the launcher's last pass (EnvHeadWait), the default-size pods that would
 * within its slots. Only while tasks have waited over IDLE_WAIT_MS, an environment with free units runs the claim's own choice
 * (src/build/choose.ts chooseTasks) over its own inputs: a task it would take now and has not is idle-while-waiting. Behind a head
 * that did not fit, the tasks after the head are `kept`, not idle: the launcher backfills every task that fits in the room left (beside
 * the head's room once it holds it, after build_head_reserve_minutes), so the ones left queued are those its fit rule keeps out. A task the claim's rules pass over is
 * not counted. The warm producer's environments are left out: their builds wait for their repo's interval.
 */
async function buildEntry(db: Db, nowMs: number, envs: readonly EnvRecord[], waiting: number): Promise<{ idle: IdleEntry; kept: IdleEntry }> {
  let free = 0;
  const requests: IdleRequest[] = [], keptReqs: IdleRequest[] = [];
  for (const env of envs) {
    if (!env.enabled || !env.online || env.pausedReason || !env.capabilities || (env.kind === "kubernetes" && envSettings(env).warmWriter)) continue;
    const head = env.health?.headWait ?? null, room = env.slots - env.running;
    const units = room > 0 ? room : head ? Math.min(head.fits, Math.max(0, env.operatorSlots - env.running)) : 0;
    if (units <= 0) continue;
    free += units;
    if (!waiting) continue;
    const inputs = await loadClaimInputs(db, env.id, nowMs);
    if (!inputs.env) continue;
    if (room <= 0) inputs.env = { ...inputs.env, slots: inputs.env.operatorSlots };
    const cfg = await readConfig(db, [...claimConfigKeys(inputs), "warm_min_interval_minutes"]);
    const chosen = await chooseTasks(inputs, { free: units + (head ? 1 : 0), nowMs, config: cfg, warmMinIntervalMinutes: cfg.warmMinIntervalMinutes });
    const queuedAt = new Map(inputs.candidates.map((t) => [t.id, t.queuedAt]));
    const waitedMs = (id: number): number => nowMs - Date.parse(queuedAt.get(id) ?? new Date(nowMs).toISOString());
    if (head) {
      const rule = `does not fit beside the head of the build queue at the launcher's last pass (the head needs ${Math.round(head.cpuM / 100) / 10} CPU, ${gib(head.memBytes)})`;
      for (const p of chosen.picks.slice(1)) keptReqs.push({ waitedMs: waitedMs(p.id), rule });
      continue;
    }
    const rule = env.health?.state === "fail" ? `pod launcher: ${env.health.text.slice(0, 100)}` : "the claim would take it and the launcher has not";
    for (const p of chosen.picks) requests.push({ waitedMs: waitedMs(p.id), rule });
  }
  return { idle: entryOf(free, requests), kept: entryOf(free, keptReqs) };
}

/**
 * The GitHub write budget: pending effects a budget held back (src/effects/paced.ts), each against its key's room now. A held
 * write's wait counts from when it was due again (its next try), so only a write past its retry time while the budget has room
 * counts. GitHub's own rate limit has no room to read and is left out.
 */
async function githubEntry(db: Db, nowMs: number, paced: IdleRows["paced"]): Promise<IdleEntry> {
  const held = paced.flatMap((p) => {
    let ref: string | undefined;
    try { ref = pacedResultOf(JSON.parse(p.result ?? "null"))?.ref; } catch { /* not a paced result */ }
    const m = ref ? /^budget:(.+?) on (.+)$/.exec(ref) : null;
    if (!m) return [];
    return [{ key: { identity: m[1]!, owner: m[2] === "all owners" ? "" : m[2]! }, text: ref!.slice("budget:".length), waitedMs: nowMs - Math.max(Date.parse(p.createdAt), Date.parse(p.nextAt)) }];
  });
  const due = held.filter((h) => h.waitedMs > IDLE_WAIT_MS);
  if (!due.length) return entryOf(0, []);
  const rooms = await loadPaceRooms(db, due.map((h) => h.key), nowMs);
  const room = (h: (typeof held)[number]): number => rooms.get(`${h.key.identity}\t${h.key.owner}`) ?? 0;
  const free = [...new Set(due.map((h) => `${h.key.identity}\t${h.key.owner}`))].reduce((n, k) => n + (rooms.get(k) ?? 0), 0);
  return entryOf(free, due.map((h) => ({ waitedMs: h.waitedMs, rule: room(h) > 0 ? `due and not sent while the budget for ${h.text} has room` : null })));
}
