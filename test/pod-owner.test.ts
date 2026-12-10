// A build pod has no database: the owners it needs come with its task (slugIn), never from a guess.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { resetOwners, slugOf, UnknownOwnerError } from "../src/owners.ts";
import { podPhase } from "../src/worker/pod.ts";
import { SCRATCH } from "./scratch.ts";

test("a pod resolves the task's repo from the owners in its task file, and fails without them", async () => {
  const dir = mkdtempSync(join(SCRATCH, "pod-owner-"));
  const tree = join(dir, "tree", "app-1");
  mkdirSync(tree, { recursive: true });
  writeFileSync(join(tree, "a.txt"), "x");
  const tgz = execFileSync("tar", ["-czf", "-", "-C", join(dir, "tree"), "app-1"]);
  const urls: string[] = [];
  const fetchImpl = (async (u: URL) => {
    urls.push(String(u));
    return u.hostname === "codeload.github.com" ? new Response(tgz) : new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  const run = async (owners: Record<string, string> | undefined) => {
    const work = join(dir, owners ? "with" : "without");
    mkdirSync(work, { recursive: true });
    const message = join(work, "message");
    writeFileSync(join(work, "task.json"), JSON.stringify({ id: 1, repo: "designcraft", headSha: "a".repeat(40), baseSha: "b".repeat(40), sourceUrl: "https://codeload.github.com/acme/designcraft/tar.gz/x", steps: [], gateConfig: { workflow: "acme/shared/.github/workflows/gate.yml", checkouts: [] }, ...(owners ? { owners } : {}) }));
    resetOwners();
    const rc = await podPhase("source", { AUTOCRAFT_POD_WORK: work, AUTOCRAFT_POD_MESSAGE: message }, fetchImpl);
    return { rc, report: JSON.parse(readFileSync(message, "utf8")) as { ok: boolean; summary?: string } };
  };
  const ok = await run({ designcraft: "acme" });
  assert.equal(ok.rc, 0, ok.report.summary ?? "");
  assert.ok(urls.some((u) => u.includes("/acme/designcraft/")), "the gate is read under the task's owner");
  const bad = await run(undefined);
  assert.equal(bad.rc, 1);
  assert.match(bad.report.summary ?? "", /owner unknown/);
  resetOwners();
  assert.throws(() => slugOf("designcraft"), UnknownOwnerError);
});
