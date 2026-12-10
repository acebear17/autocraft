import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Readable } from "node:stream";
import { SourceArchiveError, missingObjects, type RepairFetch } from "../src/build/clone-repair.ts";
import { exec, Git } from "../src/github/git.ts";
import { archiveOf, type TaskLease } from "../src/remote/tools.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "remote-archive-"));
process.env.AUTOCRAFT_FIXUP_DIR = join(dir, "fixups");
process.env.AUTOCRAFT_DIFF_CACHE = join(dir, "cache", "diffs");

const read = async (s: Readable): Promise<Buffer> => {
  const parts: Buffer[] = [];
  for await (const c of s) parts.push(c as Buffer);
  return Buffer.concat(parts);
};

describe("tarball archives", () => {
  it("serves git archive output, caches it per commit and refuses commits the bundle does not list", async () => {
    const repo = join(process.env.AUTOCRAFT_FIXUP_DIR!, "r");
    mkdirSync(repo, { recursive: true });
    const git = (...a: string[]): string => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
    git("init", "-q", "--bare", ".");
    const work = join(dir, "work");
    execFileSync("git", ["init", "-q", work]);
    writeFileSync(join(work, "f.txt"), "hello");
    const wg = (...a: string[]): string => execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
    wg("add", "."); wg("commit", "-qm", "c");
    const sha = wg("rev-parse", "HEAD");
    wg("push", "-q", repo, "HEAD:refs/heads/main");
    const lease = { mounts: [{ kind: "tarball", repo: "r", sha }] } as unknown as TaskLease;
    assert.equal(await archiveOf(lease, "r", "0".repeat(40)), null);
    const first = await read((await archiveOf(lease, "r", sha))!);
    assert.match(first.toString("latin1"), /f\.txt/);
    await new Promise((r) => setTimeout(r, 200));
    const cached = readdirSync(join(dir, "cache", "archives"));
    assert.deepEqual(cached, [`r@${sha}.tar`]);
    assert.ok(existsSync(join(dir, "cache", "archives", cached[0]!)));
    const second = await read((await archiveOf(lease, "r", sha))!);
    assert.ok(first.equals(second));
  });

  it("fails a stream whose git archive fails with git's reason and repairs the clone, so the next request gets the whole tree", async () => {
    const fixups = process.env.AUTOCRAFT_FIXUP_DIR!;
    const clone = join(fixups, "r2");
    const src = join(dir, "src2");
    const plain = (cwd: string, ...a: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
    mkdirSync(src, { recursive: true });
    plain(src, "init", "-q");
    writeFileSync(join(src, "g.txt"), "lost blob\n");
    plain(src, "add", "."); plain(src, "commit", "-qm", "c");
    const sha = plain(src, "rev-parse", "HEAD");
    const blob = plain(src, "rev-parse", `${sha}:g.txt`);
    // The clone holds the commit as loose objects, then loses the blob, as a fetch cut off partway leaves it.
    mkdirSync(clone, { recursive: true });
    plain(clone, "init", "-q", "--bare", ".");
    execFileSync("sh", ["-c", `echo HEAD | git -C "$SRC" pack-objects --stdout --revs -q | GIT_DIR="$CLONE" git unpack-objects -q`], { env: { ...process.env, SRC: src, CLONE: clone, GIT_CONFIG_GLOBAL: "/dev/null" } });
    rmSync(join(clone, "objects", blob.slice(0, 2), blob.slice(2)));
    const g = new Git(exec, fixups, "r2");
    assert.deepEqual(await missingObjects(g, sha), [blob]);

    const fetches: string[] = [];
    const repairFetch: RepairFetch = async (to, _repo, want) => {
      fetches.push(want);
      execFileSync("git", ["-c", "protocol.file.allow=always", "fetch", "-q", "--depth=1", "--no-tags", `file://${src}`, `+${want}:refs/repair/head`], { env: { ...process.env, GIT_DIR: to, GIT_CONFIG_GLOBAL: "/dev/null" } });
    };
    const lease = { mounts: [{ kind: "tarball", repo: "r2", sha }] } as unknown as TaskLease;
    const failure = await read((await archiveOf(lease, "r2", sha, { repairFetch }))!).then(() => null, (e: unknown) => e);
    assert.ok(failure instanceof SourceArchiveError && failure.message.includes(blob), String(failure));

    // The repair runs in the background.
    for (let i = 0; i < 100 && (await missingObjects(g, sha)).length; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(await missingObjects(g, sha), []);
    assert.deepEqual(fetches, [sha]);
    const again = await read((await archiveOf(lease, "r2", sha, { repairFetch }))!);
    assert.match(again.toString("latin1"), /g\.txt/);
  });
});
