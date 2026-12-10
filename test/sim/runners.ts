// Fake Task Runners (design 10.2). A connected runner is a runner token with a ready helper status and the login's
// settings in the kept runner tables; its turns return the reports a scenario scripted, after the scripted latency on the
// clock. A turn on a runner that went offline, or a scripted InfraLayer, throws that layer's InfraError.
import { itemId, refs, type ItemKey, type RecheckKey } from "../../src/item/contract.ts";
import { InfraError } from "../../src/effects/infra.ts";
import { saveUserSettings } from "../../src/data/runners/user-settings.ts";
import { taskChoiceOf } from "../../src/remote/my-tasks.ts";

const CORE_TASK_CHOICES = ["review", "fixup", "fix", "postmerge"];
import type { EarlierCall, SessionDeps, TurnReply, TurnRequest } from "../../src/task/session.ts";
import type { InfraLayer, SessionReport, TaskKind } from "../../src/task/contract.ts";
import type { FakeRunners, SessionWork, SimEnd } from "./contract.ts";
import type { SimPods } from "./pods.ts";
import { SESSION_LIMIT_DEFAULTS } from "../../src/task/contract.ts";
import { LOGIN_CUT_MIN_MS, LOGIN_ROOM_SLACK_MS } from "../../src/remote/view.ts";
import { GIVE_BACK_AFTER_MS, TURN_QUEUE_WAIT_MS } from "../../src/runner/core-route.ts";
import { markLoginRenewal } from "../../src/data/runners/index.ts";
import { claudeLoginRoom, claudeLoginToken } from "../../worker/autocraft.mjs";
import { pairKey, send, type SimState } from "./world.ts";

/** A Claude login that expires (`lifetimeMs` after each refresh), as the Task Runner's harness login; `gen` counts its schedules. */
export type LoginSim = { expiresAt: number; lifetimeMs: number; gen: number };

export type RunnerSim = { login: string; tokenId: number; slots: number; online: boolean; optIn: { repos: string[] | "all"; kinds?: TaskKind[] } | null; claude: LoginSim | null; busy: number };

export type SimRunners = FakeRunners & {
  turn: SessionDeps["turn"];
  /** Where a call is (SessionDeps.earlierCall): open until a live caller reads its reply, ended when its work failed. */
  earlierCall: NonNullable<SessionDeps["earlierCall"]>;
  runner(login: string): RunnerSim | undefined;
  /** Turns taken, by kind. */
  turns(): Partial<Record<TaskKind, number>>;
  /** Replaces what the next turns of `kind` on `item` return. */
  rescript(item: ItemKey, kind: TaskKind, ends: SimEnd[]): void;
  /**
   * The runner's Claude login ends in `inMs` and lasts `lifetimeMs` after each refresh (G10). The runner, the claim and the
   * routing then go as in production: the claim cuts a call to the login's room, the runner's claims note the renewal once
   * that room is under LOGIN_CUT_MIN_MS (the routing goes around it), and the login is refreshed only at its refresh point.
   */
  claudeLogin(login: string, inMs: number, lifetimeMs: number): void;
};

/** What a turn returns when the scenario scripted nothing for the kind: the work succeeds. */
export function defaultReport(kind: TaskKind, readOnly: boolean): SessionReport {
  if (kind === "review") return { outcome: "replied", summary: "The change does what it says.", findings: [], accepted: true, recommendation: { text: "Merge it.", commands: [{ word: "merge", fullReview: false }] } };
  if (kind === "plan") return { outcome: "replied", summary: "Planned.", plan: { approach: "Change the parser as the issue asks.", files: [{ path: "src/lib.rs", change: "the parser" }], tests: [{ change: "a parser test" }], risks: [], size: "S" } } as SessionReport;
  if (readOnly) return { outcome: "replied", summary: "Answered.", reply: "Answered." };
  return { outcome: "pushed", summary: "Made the change." };
}

export function fakeRunners(state: SimState, pods: SimPods): SimRunners {
  const { q, clock } = state;
  const runners = new Map<string, RunnerSim>();
  const scripts = new Map<string, SimEnd[]>();
  const taken: Partial<Record<TaskKind, number>> = {};
  let latencyMs = 0;
  const scriptKey = (item: ItemKey, kind: TaskKind) => `${itemId(item)}|${kind}`;

  const keysOf = (r: RunnerSim): RecheckKey[] => {
    const repos = r.optIn ? (r.optIn.repos === "all" ? [...state.repos.keys()] : r.optIn.repos) : [];
    return [{ kind: "runner", ref: refs.login(r.login) }, ...repos.map((repo): RecheckKey => ({ kind: "runner", ref: refs.repo(repo) }))];
  };

  const writeHelper = async (r: RunnerSim): Promise<void> => {
    // A connected runner offers every tier and claims all the time (its last empty claim never ages while it is online); its
    // `slots` are its calls at once, and a real runner reports one more for its fast lane.
    const row = {
      token_id: r.tokenId, login: r.login, readiness: r.online ? "ready" : "paused", reason: r.online ? null : "offline", harness: "claude",
      models: JSON.stringify({ top: "claude-opus-4-5", mid: "claude-sonnet-4-5", small: "claude-haiku-4-5" }), reserve: "{}", reported_at: clock.ms(), slots: r.slots + 1, busy: 0, max_calls: r.slots,
      idle_claim_at: r.online ? clock.ms() + 365 * 24 * 3_600_000 : null,
    };
    const { token_id: _t, ...set } = row;
    await q.run(q.k.insertInto("main.remote_helpers").values(row).onConflict((oc) => oc.column("token_id").doUpdateSet(set)));
  };

  const creds = (c: LoginSim) => ({ claudeAiOauth: { accessToken: "sim", expiresAt: c.expiresAt } });
  /** Milliseconds of the login's room at `atMs` (worker/autocraft.mjs claudeLoginRoom), the most its claims let a call take. */
  const roomMs = (c: LoginSim, atMs: number): number => claudeLoginRoom(creds(c), atMs)!.room * 1000;

  /**
   * The renewal the server notes from the runner's claims (src/remote/calls.ts noteLoginRoom), which the routing reads: from
   * the first claim whose room is under LOGIN_CUT_MIN_MS (the runner claims all the time) until the refresh, which the worker
   * has run at the login's refresh point; each change re-checks the items that wait on the runner, as runnerChanged does.
   */
  const scheduleLogin = (r: RunnerSim): void => {
    const c = r.claude!, gen = ++c.gen;
    const refreshAt = claudeLoginRoom(creds(c), clock.ms())!.refreshAt;
    // The room at the refresh point is less the worker's slack for preparing and ending a call.
    const slack = -roomMs(c, refreshAt);
    const note = async (at: number | null): Promise<void> => {
      await markLoginRenewal(state.db, r.tokenId, at);
      await send(state, { kind: "runner-changed", at: clock.now(), login: r.login, keys: keysOf(r) });
    };
    clock.at(Math.max(clock.ms(), refreshAt - slack - LOGIN_CUT_MIN_MS + 1000), async () => {
      if (c.gen === gen) await note(refreshAt - slack + LOGIN_ROOM_SLACK_MS);
    });
    clock.at(refreshAt, async () => {
      if (c.gen !== gen) return;
      c.expiresAt = clock.ms() + c.lifetimeMs;
      await note(null);
      scheduleLogin(r);
    });
  };

  /**
   * A turn on a runner whose login expires, as the claim and the core take it: while the login's room is at least
   * LOGIN_CUT_MIN_MS the claim cuts the call to it and it starts at once; with less the call stays queued: the core keeps it for
   * a refresh that comes within TURN_QUEUE_WAIT_MS, else gives it back after GIVE_BACK_AFTER_MS unless the refresh comes first
   * (src/runner/core-route.ts giveBackCheck), as infra on the runner layer. A call that waited is recorded with the runner's free
   * slots meanwhile.
   */
  const loginWait = async (r: RunnerSim, item: ItemKey): Promise<void> => {
    const c = r.claude!, from = clock.ms();
    const fits = () => roomMs(c, clock.ms()) >= Math.min(SESSION_LIMIT_DEFAULTS.capMinutes * 60_000, LOGIN_CUT_MIN_MS);
    if (fits()) return;
    const refreshAt = claudeLoginRoom(creds(c), from)!.refreshAt;
    await clock.sleep(Math.min(refreshAt, from + (refreshAt - from <= TURN_QUEUE_WAIT_MS ? TURN_QUEUE_WAIT_MS : GIVE_BACK_AFTER_MS)) - from);
    state.classEvents.push({ kind: "idle", at: new Date(from).toISOString(), item, login: r.login, ms: clock.ms() - from, why: `the call waited for the Claude login's refresh with ${r.slots - r.busy} of ${r.slots} slots free` });
    if (!fits()) throw new InfraError("runner", `call given back: ${r.login}'s Task Runner can no longer take it (login-refresh)`);
  };

  /**
   * One turn of session work in `wsId` (the turn's latency already passed): a stall takes the idle limit and adds nothing; else
   * the turn works until the work is done or the cap stops it, and the workspace keeps what was done. Null when the work is done.
   */
  const sessionWork = async (w: SessionWork, wsId: string): Promise<{ limit: "idle" | "cap"; error: string; lastText: string } | null> => {
    if (w.stalls) {
      w.stalls--;
      await clock.sleep(SESSION_LIMIT_DEFAULTS.idleMinutes * 60_000);
      return { limit: "idle", error: "stopped without progress", lastText: "Waiting for the build." };
    }
    const left = w.minutes * 60_000 - pods.worked(wsId);
    const cap = SESSION_LIMIT_DEFAULTS.capMinutes * 60_000;
    const ms = Math.min(left, cap);
    await clock.sleep(ms);
    pods.work(wsId, ms);
    return left > cap ? { limit: "cap", error: "timed out at the cap", lastText: "Running the tests again." } : null;
  };

  /**
   * The calls the turns queued: the Task Runner works on each to its end whatever becomes of the process that asked (a restart moves
   * `state.process`). A caller of a stopped process never gets the reply; the task's next run takes it (`adopt`).
   */
  const calls = new Map<string, { work: Promise<TurnReply>; state: EarlierCall }>();
  let callSeq = 0;
  const never = (): Promise<never> => new Promise<never>(() => {});
  const take = async (c: { work: Promise<TurnReply>; state: EarlierCall }, process: number): Promise<TurnReply> => {
    let r: TurnReply;
    try {
      r = await c.work;
    } catch (e) {
      if (process !== state.process) return await never();
      throw e;
    }
    if (process !== state.process) return await never();
    c.state = "read";
    return r;
  };

  const sim: SimRunners = {
    async connect(login, o = {}) {
      let r = runners.get(login);
      if (!r) {
        const expires = new Date(clock.ms() + 365 * 24 * 3_600_000).toISOString();
        const tok = await q.get(q.k.insertInto("main.mcp_tokens").values({ login, token_hash: `sim-runner-${login}-${state.seq++}`, label: "sim", created_at: clock.now(), expires_at: expires, kind: "runner", can_run: 1, can_agent: 1 }).returning("id"));
        r = { login, tokenId: Number(tok!.id), slots: o.slots ?? 4, online: true, optIn: o.optIn ?? null, claude: null, busy: 0 };
        runners.set(login, r);
      }
      r.online = true;
      if (o.slots !== undefined) r.slots = o.slots;
      if (o.optIn !== undefined) r.optIn = o.optIn;
      const repos = r.optIn ? (r.optIn.repos === "all" ? [...state.repos.keys()] : r.optIn.repos) : [];
      // An opt-in for some kinds leaves the other kinds' task choices unticked.
      const kinds = r.optIn?.kinds, ticked = new Set(kinds?.map((k) => taskChoiceOf(k, null)) ?? []);
      if (ticked.has("review")) ticked.add("postmerge");
      const skipTasks = kinds ? CORE_TASK_CHOICES.filter((c) => !ticked.has(c)) : [];
      await saveUserSettings(state.db, login, { repos, manualOnly: r.optIn === null, skipTasks }, login);
      await writeHelper(r);
      await send(state, { kind: "runner-changed", at: clock.now(), login, keys: keysOf(r) });
    },
    async disconnect(login) {
      const r = runners.get(login);
      if (!r || !r.online) return;
      r.online = false;
      await writeHelper(r);
      await send(state, { kind: "runner-changed", at: clock.now(), login, keys: keysOf(r) });
    },
    script(item, kind, ends) {
      const k = scriptKey(item, kind);
      scripts.set(k, [...(scripts.get(k) ?? []), ...ends]);
    },
    rescript(item, kind, ends) {
      scripts.set(scriptKey(item, kind), [...ends]);
    },
    latency(ms) {
      latencyMs = ms;
    },
    claudeLogin(login, inMs, lifetimeMs) {
      const r = runners.get(login);
      if (!r) return;
      r.claude = { expiresAt: clock.ms() + inMs, lifetimeMs, gen: r.claude?.gen ?? 0 };
      scheduleLogin(r);
    },
    runner: (login) => runners.get(login),
    turns: () => ({ ...taken }),

    async earlierCall(_db, id) {
      return calls.get(id)?.state ?? "ended";
    },

    async turn(o) {
      const process = state.process;
      if (o.adopt !== undefined) {
        const c = calls.get(o.adopt);
        if (!c) throw new InfraError("call", `sim: no call ${o.adopt}`);
        return await take(c, process);
      }
      const id = `sim-call-${++callSeq}`;
      await o.queued?.(id);
      if (process !== state.process) return await never();
      const c = { work: work(o, id), state: "open" as EarlierCall };
      void c.work.catch(() => { c.state = "ended"; });
      calls.set(id, c);
      return await take(c, process);
    },
  };

  /** One call's work on its Task Runner: the scripted report after the scripted latency, or the layer's InfraError. */
  async function work({ session, readOnly, workspace }: TurnRequest, callId: string): Promise<TurnReply> {
    const k = session.item;
    const task = await q.get(q.k.selectFrom("main.tasks").select(["id", "kind"]).where("repo", "=", k.repo).where("number", "=", k.number).where("state", "=", "running").where("pushes", "=", readOnly ? 0 : 1).orderBy("id", "desc"));
    if (!task) throw new Error(`sim: a turn on ${itemId(k)} with no running ${readOnly ? "read-only" : "pushing"} task`);
    const kind = task.kind as TaskKind;
    const run = await q.get(q.k.selectFrom("main.task_runs").select("runner_login").where("task_id", "=", task.id).where("ended_at", "is", null).orderBy("id", "desc"));
    const login = run?.runner_login ?? null;
    const r = login ? runners.get(login) : undefined;
    if (r?.claude) await loginWait(r, k);
    if (r) r.busy++;
    try {
      await clock.sleep(latencyMs);
    } finally {
      if (r) r.busy--;
    }
    if (login && !runners.get(login)?.online) throw new InfraError("runner", `${login}'s Task Runner went offline`);
    taken[kind] = (taken[kind] ?? 0) + 1;
    const queue = scripts.get(scriptKey(k, kind));
    const first = queue?.[0];
    let end: SessionReport | InfraLayer | undefined;
    if (first !== undefined && typeof first === "object" && "minutes" in first) {
      const stop = await sessionWork(first, workspace.id);
      // A turn's end advances the commit sequence, so a seed's history keeps its commit ids.
      if (stop) return (state.seq++, { callId, report: null, cost: null, stopped: stop });
      queue!.shift();
      end = defaultReport(kind, readOnly);
    } else end = queue?.shift() as SessionReport | InfraLayer | undefined;
    if (typeof end === "string") throw new InfraError(end, `simulated ${end} failure`);
    const it = state.items.get(itemId(k));
    // A failure that shows only merged with the default branch (G12) reproduces only in a workspace seeded at that merge.
    let fixes = false;
    if (kind === "ci-fix" && it?.mergeOnly) {
      const seed = pods.seedOf(k);
      fixes = seed?.at === "merge-commit";
      state.classEvents.push({ kind: "seed", at: clock.now(), item: k, seed: seed?.at ?? "none", reproduces: fixes });
    }
    const report = end ?? (kind === "ci-fix" && it?.mergeOnly && !fixes
      ? { outcome: "nothing-to-do", summary: "At this head the check passes; the tree has no cause for the failure.", notThePrs: true }
      : defaultReport(kind, readOnly));
    if (report.outcome === "pushed") {
      if (fixes && it) it.mergeOnly = null;
      // A push whose CI the simulator runs green at the new head, after a partner it fails with landed (G9): the push fixed the
      // combination, since that run tests the PR merged with the default branch holding the partner.
      if (it) {
        const id = itemId(k);
        for (const x of state.repos.get(k.repo)?.landed.keys() ?? []) state.semantic.delete(pairKey(id, x));
      }
      pods.change(k);
    }
    state.seq++;
    return { callId, report, cost: 0.01 };
  }
  return sim;
}
