// Request and reply with a worker thread, for synchronous work (native model runs, node:sqlite queries) that must not
// hold the calling thread's event loop. One worker per ThreadCall, started on the first call and kept; calls run on it
// one at a time. By default the calls queue in the worker; with `timeFrom: "start"` they queue here and the worker gets
// one call at a time. The worker keeps the process alive only while a call waits for its reply.
import { parentPort, Worker } from "node:worker_threads";

type Reply<R> = { n: number; ok: true; value: R } | { n: number; ok: false; error: string };
type Waiting<R> = { ok: (v: R) => void; fail: (e: Error) => void; timer?: NodeJS.Timeout };
/** A worker with the calls it still owes a reply, so a stopped worker fails only its own calls, never its replacement's. */
type Running<R> = { w: Worker; pending: Map<number, Waiting<R>> };

export class ThreadCall<Q, R> {
  private current: Running<R> | null = null;
  private seq = 0;
  private readonly url: URL;
  private readonly what: string;
  private readonly workerData: unknown;
  private readonly timeoutMs: number | undefined;
  private readonly timeFrom: "enqueue" | "start";
  /** With `timeFrom: "start"`, the calls not yet sent to the worker, oldest first. */
  private readonly queue: { n: number; q: Q; p: Waiting<R> }[] = [];

  /**
   * `what` names the worker in errors. With `timeoutMs`, a call without a reply by then fails, and the worker is replaced:
   * one stuck call would otherwise hold every call queued behind it.
   *
   * By default (`timeFrom: "enqueue"`) every call goes to the worker at once, its time counts from then, waiting behind
   * other calls included, and a timeout fails every call the worker holds. With `timeFrom: "start"`, the calls queue here
   * and the worker gets one at a time: a call's time counts only while it is on the worker (a replacement worker's start
   * included), and a timeout, a worker error or exit fails only the running call; the queued ones go on to a new worker.
   */
  constructor(url: URL, what: string, workerData?: unknown, opts: { timeoutMs?: number; timeFrom?: "enqueue" | "start" } = {}) {
    this.url = url;
    this.what = what;
    this.workerData = workerData;
    this.timeoutMs = opts.timeoutMs;
    this.timeFrom = opts.timeFrom ?? "enqueue";
  }

  call(q: Q): Promise<R> {
    if (this.timeFrom === "start") {
      return new Promise((ok, fail) => {
        this.queue.push({ n: ++this.seq, q, p: { ok, fail } });
        this.pump();
      });
    }
    return new Promise((ok, fail) => {
      const run = this.spawn();
      const n = ++this.seq;
      if (!run.pending.size) run.w.ref();
      const p: Waiting<R> = { ok, fail };
      this.arm(run, p);
      run.pending.set(n, p);
      run.w.postMessage({ n, q });
    });
  }

  /** Stops the worker; calls still waiting fail, those not yet sent to it too. */
  async close(): Promise<void> {
    const queued = this.queue.splice(0);
    const e = new Error(`the ${this.what} worker was closed`);
    for (const c of queued) c.p.fail(e);
    const run = this.current;
    this.current = null;
    await run?.w.terminate();
  }

  /** Starts the call's timer, if there is a timeout. */
  private arm(run: Running<R>, p: Waiting<R>): void {
    if (this.timeoutMs === undefined) return;
    const ms = this.timeoutMs;
    p.timer = setTimeout(() => this.stop(run, new Error(`the ${this.what} call got no reply within ${ms / 1000} s`)), ms);
  }

  /** With `timeFrom: "start"`: sends the oldest queued call to the worker, starting one if needed, unless it runs a call. */
  private pump(): void {
    if (!this.queue.length || this.current?.pending.size) return;
    const { n, q, p } = this.queue.shift()!;
    const run = this.spawn();
    run.w.ref();
    this.arm(run, p);
    run.pending.set(n, p);
    run.w.postMessage({ n, q });
  }

  /** Fails the worker's waiting calls with `e` and stops it. */
  private stop(run: Running<R>, e: Error): void {
    this.settleAll(run, e);
    void run.w.terminate();
  }

  /** Fails the worker's waiting calls with `e`; calls queued here go on to a new worker. */
  private settleAll(run: Running<R>, e: Error): void {
    if (this.current === run) this.current = null;
    for (const p of run.pending.values()) {
      clearTimeout(p.timer);
      p.fail(e);
    }
    run.pending.clear();
    this.pump();
  }

  private spawn(): Running<R> {
    if (this.current) return this.current;
    const run: Running<R> = { w: new Worker(this.url, { workerData: this.workerData }), pending: new Map() };
    run.w.on("message", (m: Reply<R>) => {
      const p = run.pending.get(m.n);
      run.pending.delete(m.n);
      if (!run.pending.size) run.w.unref();
      if (p) {
        clearTimeout(p.timer);
        if (m.ok) p.ok(m.value);
        else p.fail(new Error(m.error));
      }
      this.pump();
    });
    run.w.on("error", (e: Error) => this.settleAll(run, e));
    run.w.on("exit", (code) => this.settleAll(run, new Error(`the ${this.what} worker stopped (exit code ${code})`)));
    run.w.unref();
    return (this.current = run);
  }
}

/** The worker side: answers each call with `handle`'s result or its error message, one call at a time. */
export function serveCalls<Q, R>(handle: (q: Q) => R | Promise<R>): void {
  const port = parentPort;
  if (!port) throw new Error("serveCalls runs in a worker thread");
  let queue: Promise<void> = Promise.resolve();
  const answer = async (m: { n: number; q: Q }): Promise<void> => {
    try {
      port.postMessage({ n: m.n, ok: true, value: await handle(m.q) } satisfies Reply<R>);
    } catch (e) {
      port.postMessage({ n: m.n, ok: false, error: e instanceof Error ? e.message : String(e) } satisfies Reply<R>);
    }
  };
  port.on("message", (m: { n: number; q: Q }) => {
    // The error reply itself can throw (a message that cannot be cloned); the next call still runs.
    queue = queue.then(() => answer(m)).catch(() => undefined);
  });
}
