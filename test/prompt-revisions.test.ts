// A stored prompt revision reaches the model call that a Task Runner takes, with the version the call records; unedited prompts
// keep the version of their code text (without the guidance line), and the fixed system prompt stays the same for every repo.
// The repository's guidance reaches the item session's turns (test/task-review.test.ts).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { askClaude, promptVersion } from "../src/classify/run.ts";
import { ensurePrompts } from "../src/data/prompts/index.ts";
import { CLAUDE_PROMPTS, GUIDANCE_PROMPTS, JEV_PROMPTS, codeBody, type ClaudePromptId, type JevPromptId } from "../src/prompts/index.ts";
import { stripLocks } from "../src/prompts/locks.ts";
import { SAMPLE_ITEMS } from "../src/prompts/samples.ts";
import { fakeTaskRunner } from "./fake-runner.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const db = await connectDb(join(mkdtempSync(join(SCRATCH, "prompt-revisions-")), "t.db"));

const hash = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 10);
/**
 * The version of a prompt's code text, the formula every recorded version had before revisions existed; the guidance line is
 * left out, so a template that got the line kept the version it recorded before.
 */
const codeVersion = (id: ClaudePromptId | JevPromptId): string =>
  id in CLAUDE_PROMPTS ? hash(CLAUDE_PROMPTS[id as ClaudePromptId].template.replace("{{repo_guidance}}\n", "")) : hash(JSON.stringify(JEV_PROMPTS[id as JevPromptId].request));

test("an active edit reaches the Task Runner; versions and the system prompt follow", async () => {
  // Before any revision is read, every prompt runs its code default; a guidance prompt's version leaves its guidance line out.
  assert.deepEqual(GUIDANCE_PROMPTS.filter((id) => promptVersion(id) !== codeVersion(id)), []);
  const code = codeBody("classify.haiku");
  const edited = `Read the tests the change touches before anything else.\n\n${code}`;
  const row = { scope: "base", at: "2026-11-28T00:00:00Z", default_hash: codeVersion("classify.haiku"), follows: 0, from_rev: null };
  await db.run(db.k.insertInto("prompt_revisions").values([
    { ...row, prompt_id: "classify.haiku", rev: 1, kind: "release", body: code, version: codeVersion("classify.haiku"), follows: 1, active: 0, author: "release", note: "the release default" },
    { ...row, prompt_id: "classify.haiku", rev: 2, kind: "edit", body: edited, version: hash(stripLocks(edited).replace("{{repo_guidance}}\n", "")), active: 1, author: "maintainer", note: "tests first" },
  ]));

  const runner = await fakeTaskRunner(db, () => "{}");
  const pr = (repo: string) => SAMPLE_ITEMS.map((p) => ({ ...p, repo }));
  try {
    await askClaude("classify.haiku", "haiku", pr("alpha"), db);
    await askClaude("classify.haiku", "haiku", pr("beta"), db);
  } finally {
    await runner.stop();
  }
  const [a, b] = runner.calls;
  assert.ok(a && b, "both calls reached the Task Runner");
  assert.ok(a.system?.startsWith("Read the tests the change touches"), "the edited text runs");
  assert.equal(a.system, b.system, "the fixed system prompt is the same for every repo");

  const recorded = (await db.all(db.k.selectFrom("remote_calls").select(["id", "prompt_version"]).orderBy("id"))).map((r) => r.prompt_version);
  const editedVersion = hash(stripLocks(edited).replace("{{repo_guidance}}\n", ""));
  assert.notEqual(editedVersion, codeVersion("classify.haiku"));
  assert.deepEqual(recorded, [editedVersion, editedVersion], "the calls record the edit's version");

  // Every other prompt not edited keeps the version of its code text.
  await ensurePrompts(db);
  const ids = [...Object.keys(CLAUDE_PROMPTS), ...Object.keys(JEV_PROMPTS)].filter((id) => id !== "classify.haiku") as (ClaudePromptId | JevPromptId)[];
  assert.deepEqual(ids.filter((id) => promptVersion(id) !== codeVersion(id)), []);
});
