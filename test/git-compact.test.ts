// Compaction of the cached clones (src/github/compact.ts): a clone past the pack limit is rolled up into a few packs with a commit
// graph, keeps every object (also a commit no ref reaches), and a failed compaction waits out its backoff.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { cloneShape, COMPACT_BACKOFF_MS, COMPACT_RECORD, compactClone, groupExec, PACK_LIMIT } from "../src/github/compact.ts";
import { exec, Git, NETWORK_GIT_TIMEOUT_MS, type Exec } from "../src/github/git.ts";
import { SCRATCH } from "./scratch.ts";

const ENV = { GIT_AUTHOR_NAME: "dev", GIT_AUTHOR_EMAIL: "dev@invalid", GIT_COMMITTER_NAME: "dev", GIT_COMMITTER_EMAIL: "dev@invalid" };

/** A clone under a new root with `packs` packs, one commit each, the first `kept` held by a fetch's .keep file; the last commit has no ref. */
async function manyPacks(packs: number, kept = 0): Promise<{ root: string; git: Git; commits: string[]; keeps: string[] }> {
  const root = mkdtempSync(join(SCRATCH, "git-compact-"));
  const git = new Git(exec, root, "app");
  await git.init();
  const commits: string[] = [];
  const keeps: string[] = [];
  let tree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  for (let i = 0; i < packs; i++) {
    tree = await git.withFiles(tree, [{ path: `f${i}.txt`, mode: "100644", content: `${i}\n` }], join(git.dir, `index-${i}`));
    const parent = commits.at(-1);
    const date = `${1_700_000_000 + i} +0000`;
    const c = (await git.must(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", `c${i}`], { env: { ...ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })).trim();
    const objects = await git.must(["rev-list", "--objects", c, ...(parent ? ["--not", parent] : [])]);
    const name = (await git.must(["pack-objects", "-q", join(git.dir, "objects", "pack", "pack")], { input: objects })).trim();
    if (i < kept) {
      keeps.push(join(git.dir, "objects", "pack", `pack-${name}.keep`));
      await writeFile(keeps.at(-1)!, `fetch-pack ${1000 + i} on host\n`);
    }
    commits.push(c);
  }
  await git.must(["prune-packed"]);
  await git.must(["update-ref", "refs/heads/main", commits.at(-2)!]);
  return { root, git, commits, keeps };
}

test("a clone past the pack limit is rolled up with a commit graph and keeps every object; a failed compaction waits out its backoff", async () => {
  const { root, git, commits } = await manyPacks(PACK_LIMIT + 4);
  const before = await cloneShape(git.dir);
  assert.ok(before.packs > PACK_LIMIT, "the clone starts past the limit");

  const c = await compactClone(root, "app");
  assert.equal(c?.error, undefined, "the compaction succeeds");
  assert.ok(c!.after!.packs < PACK_LIMIT / 4, `the packs are rolled up (${c!.after!.packs} left)`);
  assert.equal((await git.git(["cat-file", "-e", `${commits.at(-1)}^{commit}`])).code, 0, "a commit no ref reaches stays");
  assert.equal((await git.git(["rev-list", "--count", "refs/heads/main"])).stdout.trim(), String(commits.length - 1), "the history stays whole");
  assert.equal((await git.git(["commit-graph", "verify"])).code, 0, "a commit graph is written");
  assert.equal(await compactClone(root, "app"), null, "a compacted clone is left alone");

  // A failure is recorded in the clone and not retried until its backoff has passed, also by another process.
  const second = await manyPacks(PACK_LIMIT + 2);
  await writeFile(join(second.git.dir, "gc.pid"), "999999 some-other-host\n");
  const failing: Exec = async (cmd, args, o) => (args.includes("repack") ? { code: 1, stdout: "", stderr: "fatal: out of space" } : exec(cmd, args, o));
  let now = Date.now();
  const failed = await compactClone(second.root, "app", { run: failing, now: () => now });
  assert.match(failed?.error ?? "", /out of space/, "the failure is reported");
  assert.equal(await compactClone(second.root, "app", { now: () => now }), null, "not tried again within the backoff");
  now += COMPACT_BACKOFF_MS + 1;
  const retried = await compactClone(second.root, "app", { now: () => now });
  assert.ok(retried && !retried.error && retried.after!.packs < before.packs, "tried again once the backoff has passed");
  assert.equal(await stat(join(second.git.dir, "gc.pid")).then(() => true, () => false), false, "a gc.pid left by a gc long gone is removed");
});

test("packs a fetch's .keep holds do not count until the keep is a leftover, and a compaction its process never finished counts as failed", async () => {
  // Packs a repack cannot roll up do not make a clone due: it would be compacted every round to no effect.
  const { root, git, keeps } = await manyPacks(PACK_LIMIT + 3, 20);
  assert.equal((await cloneShape(git.dir)).packs, PACK_LIMIT + 3 - 20, "kept packs are not counted");
  assert.equal(await compactClone(root, "app"), null, "under the limit without the kept packs");

  // A keep older than any fetch runs was left by a killed fetch: its pack counts, and the compaction removes the keep and rolls
  // the pack up. A keep not written by a fetch stays.
  const old = new Date(Date.now() - NETWORK_GIT_TIMEOUT_MS - 60_000);
  for (const k of keeps) await utimes(k, old, old);
  const byHand = keeps.pop()!;
  await writeFile(byHand, "held by hand\n");
  await utimes(byHand, old, old);
  assert.equal((await cloneShape(git.dir)).packs, PACK_LIMIT + 3 - 1, "a leftover keep's pack counts");
  const c = await compactClone(root, "app");
  assert.ok(c && !c.error && c.after!.packs < PACK_LIMIT, "the clone is compacted");
  for (const k of keeps) assert.equal(await stat(k).then(() => true, () => false), false, "a leftover fetch keep is removed");
  assert.equal(await stat(byHand).then(() => true, () => false), true, "a keep not written by a fetch stays");

  // A compaction whose process ended mid-run leaves its start record: that counts as a failure, inside the backoff and in the run of failures.
  const killed = await manyPacks(PACK_LIMIT + 2);
  let now = Date.now();
  await writeFile(join(killed.git.dir, COMPACT_RECORD), JSON.stringify({ startedAt: now, failures: 2 }));
  assert.equal(await compactClone(killed.root, "app", { now: () => now }), null, "not started again within the backoff");
  now += COMPACT_BACKOFF_MS + 1;
  const faults: { failures: number; error: string }[] = [];
  const again = await compactClone(killed.root, "app", { now: () => now, fault: async (_repo, failures, error) => void faults.push({ failures, error }) });
  assert.equal(faults[0]?.failures, 2, "two compactions in a row that never ended are reported as a fault");
  assert.ok(again && !again.error, "the next compaction runs and succeeds");
  assert.equal(await readFile(join(killed.git.dir, COMPACT_RECORD), "utf8").catch(() => null), null, "a success clears the record");
});

test("a compaction's time limit ends the whole process group, and a git command that met a removed pack is run once more", async () => {
  const r = await groupExec("sh", ["-c", "sleep 30 & echo $!; wait"], { timeoutMs: 300 });
  assert.ok(r.signal, "ended at its limit");
  const child = Number(r.stdout.trim());
  const alive = (): boolean => { try { process.kill(child, 0); return true; } catch { return false; } };
  // An ended child may stay a zombie for a moment until it is reaped.
  for (let i = 0; i < 40 && alive(); i++) await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(alive(), false, "the command's own child is ended too");

  let calls = 0;
  const flaky: Exec = async () => (++calls === 1 ? { code: 128, stdout: "", stderr: "error: packfile ./objects/pack/pack-1.pack cannot be accessed" } : { code: 0, stdout: "ok", stderr: "" });
  const git = new Git(flaky, mkdtempSync(join(SCRATCH, "git-compact-")), "app");
  assert.equal((await git.git(["rev-parse", "HEAD"])).stdout, "ok");
  assert.equal(calls, 2);
});
