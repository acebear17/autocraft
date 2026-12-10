import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as helper from "../worker/autocraft.mjs";

test("the runner updates itself only to a newer version, and never from a git checkout or when switched off", () => {
  const o = { current: "1.4.0", inGit: false, enabled: true };
  assert.equal(helper.selfUpdateDecision({ ...o, served: "1.5.0" }), "update");
  assert.equal(helper.selfUpdateDecision({ ...o, served: "1.4.0" }), "current");
  assert.equal(helper.selfUpdateDecision({ ...o, served: "1.3.9" }), "current");
  assert.equal(helper.selfUpdateDecision({ ...o, served: "1.5.0", inGit: true }), "available");
  assert.equal(helper.selfUpdateDecision({ ...o, served: "1.5.0", enabled: false }), "available");

  const root = mkdtempSync(join(tmpdir(), "selfupdate-"));
  try {
    mkdirSync(join(root, "repo", "worker"), { recursive: true });
    mkdirSync(join(root, "plain"));
    writeFileSync(join(root, "repo", "worker", "a.mjs"), "");
    writeFileSync(join(root, "repo", "worker", "copied.mjs"), "");
    writeFileSync(join(root, "plain", "a.mjs"), "");
    const git = (...a: string[]) => spawnSync("git", ["-C", join(root, "repo"), ...a], { stdio: "ignore" });
    git("init", "-q"); git("add", "worker/a.mjs");
    assert.equal(helper.inGitCheckout(join(root, "repo", "worker", "a.mjs")), true, "a tracked runner updates by git");
    assert.equal(helper.inGitCheckout(join(root, "repo", "worker", "copied.mjs")), false, "an untracked copy inside a repository updates itself");
    assert.equal(helper.inGitCheckout(join(root, "plain", "a.mjs")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a held runner checks for an update only when the server's last reply named a newer runner", () => {
  assert.equal(helper.heldUpdateHint("1.16.2", "1.16.1"), "1.16.2", "a newer served runner is checked while held");
  assert.equal(helper.heldUpdateHint("1.16.1", "1.16.1"), undefined);
  assert.equal(helper.heldUpdateHint("1.15.9", "1.16.1"), undefined, "an older served runner is never installed");
  assert.equal(helper.heldUpdateHint(undefined, "1.16.1"), undefined, "never told, or a server without the field");
});

test("an interactive claim carries no other lane field, even with the own lane on", () => {
  assert.deepEqual(helper.claimLaneFlags(true, false, true, true), { interactiveLane: true });
  assert.deepEqual(helper.claimLaneFlags(false, false, true, false), { withOwnLane: true });
});
