// The runner's watchdog: a worker thread that reports a block of the main thread's event loop while it lasts. The stall
// watcher (src/runner/stalls.ts) logs a stall only once the loop runs again, so a block that ends in a liveness kill left no
// line at all. The main thread bumps a counter in shared memory on each turn of its loop and writes there the step it is in
// and the last labelled section it entered (src/loop-sections.ts). When the counter has not moved for stallMs, this thread
// writes a line straight to the file descriptor (stderr), and again every repeatMs while the block lasts: how long the loop
// has been blocked, the step and section, and the main thread's scheduler state and wait channel from /proc. A main thread
// in D state with a file system wait channel is stuck in a system call (a stalled network volume); R means it is running
// JavaScript or native code.
//
// The thread reads /proc and writes its lines with synchronous calls of its own, never through the libuv thread pool, which
// stuck file system calls of the main thread can fill. Once per block it can also send the process the signal of Node's
// diagnostic report (--report-on-signal); the report is written when the main loop runs again.
import { readFileSync, writeSync } from "node:fs";
import { parentPort, Worker, workerData } from "node:worker_threads";

export type WatchdogOptions = {
  /** A loop that has not turned for longer than this is reported (ms). */
  stallMs?: number;
  /** While the block lasts, the line is written again this often (ms). */
  repeatMs?: number;
  /** How often the thread looks at the counter (ms). */
  pollMs?: number;
  /** Where the lines go: stderr by default. */
  fd?: number;
  /** Put before each line (`runner: `). */
  prefix?: string;
  /** Sent to the process once per block; null sends nothing. Only a signal the process handles: SIGUSR2 without --report-on-signal ends Node. */
  reportSignal?: NodeJS.Signals | null;
};

export type Watchdog = {
  /** The loop turned. */
  beat(): void;
  /** The step the main thread is in now. */
  step(name: string): void;
  /** The labelled section the main thread just entered. */
  section(path: string): void;
  /** Resolves once the thread watches. */
  ready: Promise<void>;
  stop(): void;
};

type ThreadData = Required<WatchdogOptions> & { watchdogThread: true; shared: SharedArrayBuffer };

// The shared memory: Int32 slots, then the step's and the section's UTF-8 text. Each text sits behind a sequence number that is
// odd while the main thread writes it, so the thread never reads half of one.
const BEAT = 0, STEP_SEQ = 1, STEP_LEN = 2, SECTION_SEQ = 3, SECTION_LEN = 4;
const HEADER_BYTES = 32;
const TEXT_BYTES = 256;
const STEP_AT = HEADER_BYTES, SECTION_AT = HEADER_BYTES + TEXT_BYTES;
const SHARED_BYTES = HEADER_BYTES + 2 * TEXT_BYTES;

const s = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

if (parentPort && (workerData as { watchdogThread?: boolean } | null)?.watchdogThread) watch(workerData as ThreadData, parentPort);

export function startWatchdog(o: WatchdogOptions = {}): Watchdog {
  const shared = new SharedArrayBuffer(SHARED_BYTES);
  const ints = new Int32Array(shared, 0, HEADER_BYTES / 4);
  const enc = new TextEncoder();
  const put = (seq: number, len: number, at: number, text: string): void => {
    Atomics.add(ints, seq, 1);
    // encodeInto writes whole characters only, so a long path is cut at a character.
    const { written } = enc.encodeInto(text, new Uint8Array(shared, at, TEXT_BYTES));
    Atomics.store(ints, len, written);
    Atomics.add(ints, seq, 1);
  };
  const data: ThreadData = {
    watchdogThread: true, shared,
    stallMs: o.stallMs ?? 5_000, repeatMs: o.repeatMs ?? 10_000, pollMs: o.pollMs ?? 250, fd: o.fd ?? 2, prefix: o.prefix ?? "", reportSignal: o.reportSignal ?? null,
  };
  const thread = new Worker(new URL(import.meta.url), { workerData: data });
  thread.unref();
  let started = false, ended = false;
  const ready = new Promise<void>((resolve, reject) => {
    // A thread that fails or exits, at the start or later, leaves the runner without the watchdog; the stall watcher still
    // logs stalls once they end. Said once: an error is followed by the exit.
    const lost = (why: string): void => {
      if (ended) return;
      ended = true;
      try { writeSync(data.fd, `${data.prefix}the event loop watchdog ${started ? "stopped" : "did not start"}: ${why}\n`); } catch { /* nowhere to say it */ }
      reject(new Error(why));
    };
    thread.once("message", () => { started = true; resolve(); });
    thread.on("error", (e: Error) => lost(e.message));
    thread.on("exit", (code) => lost(`its thread exited with code ${code}`));
  });
  void ready.catch(() => { /* said above */ });
  return {
    beat: () => void Atomics.add(ints, BEAT, 1),
    step: (name) => put(STEP_SEQ, STEP_LEN, STEP_AT, name),
    section: (path) => put(SECTION_SEQ, SECTION_LEN, SECTION_AT, path),
    ready,
    stop: () => {
      ended = true;
      void thread.terminate();
    },
  };
}

function watch(d: ThreadData, port: NonNullable<typeof parentPort>): void {
  const ints = new Int32Array(d.shared, 0, HEADER_BYTES / 4);
  const dec = new TextDecoder();
  const read = (seq: number, len: number, at: number): string => {
    for (let i = 0; i < 8; i++) {
      const before = Atomics.load(ints, seq);
      if (before & 1) continue;
      // A copy: TextDecoder does not read shared memory.
      const bytes = new Uint8Array(d.shared, at, Math.min(TEXT_BYTES, Atomics.load(ints, len))).slice();
      if (Atomics.load(ints, seq) === before) return dec.decode(bytes);
    }
    return "?";
  };
  let last = Atomics.load(ints, BEAT), movedAt = performance.now(), lineAt = Number.NEGATIVE_INFINITY, signalled = false;
  const poll = (): void => {
    const count = Atomics.load(ints, BEAT), now = performance.now();
    if (count !== last) {
      last = count;
      movedAt = now;
      lineAt = Number.NEGATIVE_INFINITY;
      signalled = false;
      return;
    }
    const blocked = now - movedAt;
    if (blocked <= d.stallMs) return;
    if (now - lineAt >= d.repeatMs) {
      lineAt = now;
      const step = Atomics.load(ints, STEP_SEQ) ? read(STEP_SEQ, STEP_LEN, STEP_AT) : "startup";
      const section = Atomics.load(ints, SECTION_SEQ) ? `last section entered ${read(SECTION_SEQ, SECTION_LEN, SECTION_AT)}` : "no labelled section entered";
      const line = `${d.prefix}the event loop has been blocked for ${s(blocked)} so far (during ${step}; ${section}${mainThreadState()})\n`;
      try { writeSync(d.fd, line); } catch { /* nowhere to write */ }
    }
    if (!signalled && d.reportSignal) {
      signalled = true;
      try { process.kill(process.pid, d.reportSignal); } catch { /* the report is only extra */ }
    }
  };
  setInterval(poll, d.pollMs);
  port.postMessage("ready");
}

/**
 * The main thread's scheduler state and wait channel, from /proc (Linux; the main thread's id is the process id), as text to
 * add to the line; empty without /proc. The wait channel reads 0 where the kernel hides it (an unprivileged container).
 */
function mainThreadState(): string {
  const task = `/proc/self/task/${process.pid}`;
  let stat: string;
  try {
    stat = readFileSync(`${task}/stat`, "utf8");
  } catch {
    return "";
  }
  // The command name in parentheses may hold spaces: the state follows the last ')'.
  const state = stat.slice(stat.lastIndexOf(")") + 1).trim().split(" ")[0] ?? "?";
  let wchan = "";
  try { wchan = readFileSync(`${task}/wchan`, "utf8").trim(); } catch { /* not readable here */ }
  return `; main thread state ${state}${wchan && wchan !== "0" ? `, wchan ${wchan}` : ""}`;
}
