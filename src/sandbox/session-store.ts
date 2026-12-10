// The host directory that holds the session store of one sandboxed call. The directories sit beside the checkouts, on a shared
// volume, so every file system call here is asynchronous: a slow one must not hold the runner's event loop.
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkoutRoot } from "./checkout.ts";

const storesRoot = (): string => join(dirname(checkoutRoot()), "sessions");

/**
 * The host directory that holds the session store of one sandboxed call, bound over the sandbox's
 * `projects` directory (the sandbox's own config directory is a tmpfs, gone when the call ends).
 * One directory per call under the checkout root's parent (the app's cache), never shared; the caller removes it.
 */
export async function sessionStore(): Promise<string> {
  const root = storesRoot();
  await mkdir(root, { recursive: true });
  return await mkdtemp(join(root, "call-"));
}

/** The prune now running: one at a time, so prunes started by many calls at once do not pile up on a slow volume. */
let pruning: Promise<number> | null = null;

/** Removes session stores older than `maxAgeMs` (a crash leaves one behind; a live call is far younger). Returns how many went. */
export function pruneSessionStores(maxAgeMs: number, now = Date.now()): Promise<number> {
  return pruning ??= prune(maxAgeMs, now).finally(() => { pruning = null; });
}

async function prune(maxAgeMs: number, now: number): Promise<number> {
  const root = storesRoot();
  let names: string[];
  try {
    names = await readdir(root);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw e;
  }
  let n = 0;
  for (const d of names) {
    if (!d.startsWith("call-")) continue;
    const p = join(root, d);
    try {
      if (now - (await stat(p)).mtimeMs > maxAgeMs) { await rm(p, { recursive: true, force: true }); n++; }
    } catch { /* gone already */ }
  }
  return n;
}
