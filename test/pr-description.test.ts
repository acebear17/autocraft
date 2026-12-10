// A fix's description-only parts on AutoCraft's own pull request (effect `pr-description`, src/effects/writers.ts): the writer
// reads the PR live and edits its title and body through the audited write (src/github/write.ts ghEditOwnPr). Only the edited
// text changes; a resend after the edit sends nothing, and a PR by someone else or an edit whose text is gone is skipped.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureItemRow, loadItemRow, writeItemRow } from "../src/data/item/index.ts";
import { saveSettings, SETTINGS, writeSetting } from "../src/data/control/index.ts";
import type { Effect, EffectRow } from "../src/effects/contract.ts";
import { coreWriters } from "../src/effects/writers.ts";
import { editedBody } from "../src/github/edited-body.ts";
import { appliedSuggestion } from "../src/item/view.ts";
import { descriptionOf, plainText } from "../src/task/kinds/report.ts";
import type { SessionReport } from "../src/task/contract.ts";
import type { Exec } from "../src/github/git.ts";
import { putRepos } from "./helpers/repos.ts";
import { testDatabase } from "./test-db.ts";

const item = { repo: "demo", number: 7 };
const AT = "2026-12-05T09:00:00.000Z";
const NOTE = "_Written by AutoCraft (implement, sonnet)._";
const BODY = `Decodes 16-bit PNGs.\r\n\r\nAlso fixes 8-bit images.\r\n\r\nCloses issue 4.\r\n\r\n${NOTE}`;

/** GitHub's pull request as a fake `gh`: the GET answers it, a PATCH applies the JSON it is given and is kept. */
function github(author: string) {
  const pr = { user: { login: author }, title: "Decode 16-bit PNGs", body: BODY };
  const patches: { title?: string; body?: string }[] = [];
  const exec: Exec = async (_cmd, args, opts) => {
    if (args.includes("PATCH")) {
      const patch = JSON.parse(String(opts?.input)) as { title?: string; body?: string };
      patches.push(patch);
      Object.assign(pr, patch);
      return { code: 0, stdout: "{}", stderr: "" };
    }
    return { code: 0, stdout: JSON.stringify(pr), stderr: "" };
  };
  return { pr, patches, exec };
}

async function world() {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await putRepos(db, { name: "demo", owner: "acme" });
  await db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES ('demo', 'op', ?, 1)").run(AT);
  await saveSettings(db, [{ key: SETTINGS.coreV2.name, value: "1" }], "test");
  await writeSetting(db, "app_slugs", JSON.stringify(["autocraft-app"]));
  await ensureItemRow(db, item, "pr", AT);
  const row0 = (await loadItemRow(db, item))!;
  const mira = { login: "mira", at: AT, via: "github" as const };
  await writeItemRow(db, { ...row0, state: "working", goal: "merge", started: mira, approved: mira }, row0.version);
  return { t, db };
}

const effect = (edits: { old: string; new: string }[], title?: string): Extract<Effect, { kind: "pr-description" }> =>
  ({ item, as: null, key: "pr-description:demo#7:3", kind: "pr-description", parts: [3], ...(title && { title }), edits });
const rowOf = (e: Effect, id: number): EffectRow => ({ id, effect: e, state: "pending", tries: 0, nextAt: AT, createdAt: AT, doneAt: null, error: null, result: null });

test("an own pull request's description gets the edit and nothing else, once, with an audit row", async () => {
  const { t, db } = await world();
  try {
    const gh = github("autocraft-app[bot]");
    const write = coreWriters({ exec: gh.exec })["pr-description"]!;
    const e = effect([{ old: "Also fixes 8-bit images.", new: "Only 16-bit images change." }], "Decode 16-bit PNGs only");
    await write(db, e, rowOf(e, 1));
    assert.equal(gh.patches.length, 1);
    const body = gh.pr.body;
    assert.ok(body.includes("Only 16-bit images change.") && !body.includes("8-bit images."));
    assert.ok(body.startsWith("Decodes 16-bit PNGs.") && body.includes("Closes issue 4.") && body.endsWith(NOTE), "the rest of the body and its note line stay");
    assert.equal(gh.pr.title, "Decode 16-bit PNGs only");
    const audit = await db.prepare("SELECT details FROM audit WHERE action = 'core-pr-description'").all() as { details: string }[];
    assert.equal(audit.length, 1);

    // The same effect sent again finds the edit made and sends nothing.
    await write(db, e, rowOf(e, 2));
    assert.equal(gh.patches.length, 1);
  } finally {
    await t.close();
  }
});

test("a pull request someone else opened, or an edit whose text is gone, is skipped without a write", async () => {
  const { t, db } = await world();
  try {
    const theirs = github("lee");
    const e = effect([{ old: "Also fixes 8-bit images.", new: "Only 16-bit images change." }]);
    const out = await coreWriters({ exec: theirs.exec })["pr-description"]!(db, e, rowOf(e, 1));
    assert.equal(typeof (out as { skipped?: unknown }).skipped, "string");
    assert.equal(theirs.patches.length, 0);

    const ours = github("autocraft-app[bot]");
    const gone = effect([{ old: "Fixes 12-bit images.", new: "Only 16-bit images change." }]);
    const missed = await coreWriters({ exec: ours.exec })["pr-description"]!(db, gone, rowOf(gone, 2));
    assert.equal(typeof (missed as { skipped?: unknown }).skipped, "string");
    assert.equal(ours.patches.length, 0);
    assert.equal(ours.pr.body, BODY);
  } finally {
    await t.close();
  }
});

test("an edit sent twice is made once, whether its new text holds the old one or deletes it", () => {
  const body = "intro\n\nAlso fixes images.\n\nend";
  const grow = [{ old: "Also fixes images.", new: "Also fixes images. Only 16-bit." }];
  const once = editedBody(body, grow);
  assert.deepEqual(once.skipped, []);
  assert.equal(editedBody(once.body, grow).body, once.body);
  const drop = [{ old: "Also fixes images.\n\n", new: "" }];
  const gone = editedBody(body, drop);
  assert.equal(gone.body, "intro\n\nend");
  assert.deepEqual(editedBody(gone.body, drop), { body: gone.body, skipped: [] });
});

test("a suggestion whose second edit rewrites the first's new text counts as applied only once both are made", () => {
  const edits = [{ old: "Fixes 8-bit images.", new: "Decodes 16-bit images." }, { old: "Decodes 16-bit images.", new: "Decodes 16-bit PNGs." }];
  const says = (body: string) => appliedSuggestion({ edits }, { title: null, body });
  assert.ok(says("Decodes 16-bit PNGs."));
  assert.ok(!says("Fixes 8-bit images."));
  assert.ok(!says("Decodes 16-bit images."), "only the first edit is made");
  // A chain that ends in a deletion: the text the first edit replaces must be gone too.
  const drop = [edits[0]!, { old: "Decodes 16-bit images.", new: "" }];
  assert.ok(!appliedSuggestion({ edits: drop }, { title: null, body: "Fixes 8-bit images." }));
});

test("edits splice into the body as it is: its line ends stay, an edit that does not fit is named and the others are made", () => {
  const body = "one\r\ntwo\r\n\r\nthree\r\nfour";
  const out = editedBody(body, [{ old: "two\n\nthree", new: "2\n\n3" }, { old: "missing", new: "x" }, { old: "four", new: "4" }]);
  assert.equal(out.body, "one\r\n2\r\n\r\n3\r\n4");
  assert.equal(out.skipped.length, 1);
  assert.match(out.skipped[0]!, /^edit 2/);
});

test("a description of an own pull request keeps what no edit touches unscrubbed, and one edit that does not fit does not stop the title or the others", async () => {
  const { t, db } = await world();
  try {
    const gh = github("autocraft-app[bot]");
    gh.pr.body = `${BODY}\r\n\r\nRepro id kJ8sLq2Vn0xRt7ZpWm3Yb9Hc4Gd6Fa1Es5Uo0IkQwE3rT7yU here.`;
    const before = gh.pr.body;
    const e = effect([{ old: "Not in the body.", new: "Some other wording." }, { old: "Also fixes 8-bit images.", new: "Only 16-bit images change." }], "Decode 16-bit PNGs only");
    const out = await coreWriters({ exec: gh.exec })["pr-description"]!(db, e, rowOf(e, 1)) as { edited?: number[]; skipped?: string[] };
    assert.deepEqual(out.edited, [3]);
    assert.equal(out.skipped?.length, 1);
    assert.equal(gh.pr.title, "Decode 16-bit PNGs only");
    assert.equal(gh.pr.body, before.replace("Also fixes 8-bit images.", "Only 16-bit images change."), "only the edited text differs, line ends and the long id included");
  } finally {
    await t.close();
  }
});

test("a description edit with a text over the limit is dropped, and a kept reference stays in the new text", () => {
  const report = (edits: { old: string; new: string }[]): SessionReport => ({ outcome: "pushed", summary: "s", description: { parts: [1], edits } });
  const huge = Array.from({ length: 2000 }, (_, i) => `w${i}`).join(" ");
  assert.equal(descriptionOf(report([{ old: huge, new: "NEW" }]), [1]), undefined);
  assert.equal(descriptionOf(report([{ old: "a", new: huge }]), [1]), undefined);
  const kept = descriptionOf(report([{ old: "Fixes #736 and more", new: "Fixes #736 and less, see #12 and @lee" }]), [1]);
  assert.equal(kept?.edits[0]?.new, "Fixes #736 and less, see issue 12 and lee");
  assert.equal(plainText("Fixes #736", "Fixes #736"), "Fixes #736");
});
