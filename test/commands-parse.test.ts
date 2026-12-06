import { test } from "node:test";
import assert from "node:assert/strict";
import { dropsWords } from "../src/commands/plan.ts";
import { classifyText, matchOption } from "../src/commands/classify.ts";
import { parse, statedWeight } from "../src/commands/parse.ts";
import { WEIGHT_WORDS, type Parsed } from "../src/commands/parsed.ts";

const words = (p: Parsed): string[] => (p.kind === "commands" ? p.parts.map((x) => x.word) : [p.kind]);
const fixText = (p: Parsed): string | undefined => {
  const fix = p.kind === "commands" ? p.parts.find((x) => x.word === "fix" && "text" in x) : undefined;
  return fix && "text" in fix ? fix.text : undefined;
};

test("everything after a command word's colon is its instructions, as written, whatever command words they hold", () => {
  const list = [
    "- Fold builds into workspaces: drop the separate build pipeline",
    "- Access: one workspaces permission per person, granted by an operator",
    "- Fix the review's remaining findings.",
    "- Merge main first and keep the author's commits.",
  ].join("\n");
  const fixUp = parse(`fix-up:\n${list}`);
  assert.deepEqual(words(fixUp), ["fix-up", "fix"]);
  assert.ok(fixText(fixUp)?.startsWith("- Fold builds into workspaces: drop") && fixText(fixUp)?.includes("findings.\n- Merge main first"), "line breaks and inner colons stay");

  const merged = parse(`fix-up and merge, urgent: rename the helper\nthen merge the two loaders into one`);
  assert.deepEqual(words(merged), ["fix-up", "merge", "fix", "weight"], "the command line before the colon sets the merge and the weight");
  assert.ok(fixText(merged)?.includes("merge the two loaders"));

  const impl = parse("implement:\nstore the setting per document\nclose the dialog after saving");
  assert.deepEqual(words(impl), ["implement", "fix"]);
  assert.ok(fixText(impl)?.includes("\nclose the dialog"));

  // A merge named only inside the instructions approves nothing.
  assert.ok(!words(parse("fix-up: rename the helper, then merge")).includes("merge"));
});

test("only a message that is commands in the registry's words is an exact match; any other words go to the router", () => {
  assert.deepEqual(words(parse("review and merge")), ["review", "merge"]);
  assert.deepEqual(words(parse("fix-up and merge")), ["fix-up", "merge"]);
  assert.deepEqual(words(parse("fix 1 and 3, drop 2, then merge")), ["fix", "fix", "drop", "merge"]);
  assert.deepEqual(words(parse("weight 8")), ["weight"]);
  for (const prose of ["fix the UV seam normals, then merge", "go ahead and merge this one", "The export path is wrong on Windows; fix the separator handling, then merge.", "sure, fix the typo", "do not close this"]) {
    assert.equal(parse(prose).kind, "ambiguous", prose);
  }
  // A model's own recommendation names parts by title words; a person's text never does.
  assert.deepEqual(words(parse("fix the UV seam normals, drop export dialog, then merge", { titles: true })), ["fix", "drop", "merge"]);
});

test("after a work word's colon, the tail is the instructions verbatim: no clause in it puts the merge off or runs nothing", () => {
  for (const clause of ["we'll merge it later", "wait for me before merging", "keep it open", "hold the merge until the release", "let me look before it goes in", "I'll review before merge", "then merge", "merge once CI is green", "don't wait for me", "ping me when it's done"]) {
    const p = parse(`fix-up: rename the helper, ${clause}`);
    assert.deepEqual(words(p), ["fix-up", "fix"], clause);
    assert.ok(fixText(p)?.includes(clause), `${clause}: the instructions stay as written`);
  }
  assert.deepEqual(words(parse("implement: store it per document, we'll merge it later")), ["implement", "fix"]);
  assert.deepEqual(words(parse("fix-up and merge: rename the helper, keep it open")), ["fix-up", "merge", "fix"], "only the head decides the merge");
  const rows = [
    "implement: fix the reader, then merge",
    "implement: candidates are merged PRs into the default branch",
    "implement: hold the lock while reading",
    "implement and merge: read a missing check run as pending until it lands, never as no check reported",
    "implement and merge: the train moves on once its checks read green",
  ];
  for (const row of rows) {
    const p = parse(row, { repo: "autocraft", titles: true });
    const head = row.slice(0, row.indexOf(":"));
    assert.deepEqual(words(p), [...head.split(" and "), "fix"], row);
    assert.equal(fixText(p), row.slice(row.indexOf(":") + 1).trim(), row);
  }
  // Clauses about the code pass, whatever command words they use.
  for (const code of ["merge main first", "merge the two layers", "close the dialog", "merge them into one entry"]) {
    assert.deepEqual(words(parse(`fix-up: rename the helper, ${code}`)), ["fix-up", "fix"], code);
  }
});

test("instructions that open with merging the default branch run the command, inner colons, paths and line numbers and all", () => {
  for (const sent of [
    "fix-up: after merging current main, the test cmd::retouch_cmds::heal::tests::normal_mode_keeps_edges panics at src/cmd/retouch_cmds/heal.rs:112 with an index out of range. Update the branch to main and make the test pass.",
    "update: after merging main, the test cmd::retouch_cmds::history_brush::tests::dissolve_keeps_alpha panics at src/cmd/retouch_cmds/history_brush.rs:112. Make it pass.",
    "update: after merging main, the History Brush dissolve test fails at src/cmd/retouch_cmds/history_brush.rs line 112 with the alpha off by one. Make it pass.",
    "implement: after merging current main, store the heal radius per document in cmd::retouch_cmds::heal and keep line 112's clamp.",
  ]) {
    const p = parse(sent);
    assert.deepEqual(words(p), [sent.slice(0, sent.indexOf(":")), "fix"], sent);
    assert.equal(fixText(p), sent.slice(sent.indexOf(":") + 1).trim(), `${sent}: the instructions stay as written`);
  }
  // A merge of the pull request after a condition word is still a wait.
  assert.deepEqual(words(parse("fix-up: rename the helper, hold it until after merging the PR")), ["fix-up", "fix"]);
  // Only the before/until/till/after alternative catches this one; no hold word is in it.
  assert.deepEqual(words(parse("fix-up: rename the helper, only after merging the PR")), ["fix-up", "fix"]);
});

test("`do after merging main, …` runs as a do task with the instructions as sent", () => {
  const instructions = "after merging main, the test x::y panics at a.rs:112. Make it pass.";
  assert.deepEqual(classifyText(`do ${instructions}`), { kind: "do", instructions, form: "push" });
});

test("ask author keeps the person's words for the author, unless they speak about the process", () => {
  const p = parse("ask the author to wire the group editor into the tab bar");
  assert.deepEqual(p.kind === "commands" && p.parts, [{ word: "ask-author", args: "wire the group editor into the tab bar" }]);
  assert.equal(parse("ask the author to rebase, then merge when they push").kind, "ambiguous");
});

test("politeness around a whole command keeps it an exact match; a leading no or a trailing for now only beside a hold", () => {
  for (const hold of ["please stop", "hold please", "hold for now", "no, wait", "stop, thanks", "Please hold for now."]) {
    assert.deepEqual(words(parse(hold)), ["hold"], hold);
  }
  for (const yes of ["yes please", "lgtm, thanks", "go ahead, thanks", "Yes, thank you!"]) assert.equal(parse(yes).kind, "yes", yes);
  for (const merge of ["merge please", "merge, thanks", "please merge", "please merge it", "ship it", "looks good, land it"]) assert.deepEqual(words(parse(merge)), ["merge"], merge);
  for (const not of ["no, merge", "merge for now", "no, yes", "merge this one please", "thanks"]) assert.equal(parse(not).kind, "ambiguous", not);
});

test("work and merge before a colon keep the instructions whole, doubt words and all; a lone merge's colon still hands doubt to the router", () => {
  const text = "Keep read_item as written, but don't change the tests. Make search_items run on the server query if the page allows.";
  for (const [head, work] of [["fix-up and merge", "fix-up"], ["review and merge", "review"], ["implement and merge", "implement"], ["review and implement", "review"]] as const) {
    const p = parse(`${head}: ${text}`);
    assert.equal(p.kind, "commands", head);
    assert.ok(words(p).includes(work) && words(p).includes("fix"), head);
    assert.equal(fixText(p), text, head);
  }
  assert.ok(words(parse(`fix-up and merge: ${text}`)).includes("merge"));
  assert.equal(parse("merge: but don't change the tests").kind, "ambiguous");
  const back = parse("fix-up and merge: actually, cancel that");
  assert.deepEqual(words(back), ["fix-up", "merge", "fix"]);
  assert.equal(fixText(back), "actually, cancel that");
});

test("after a merge's colon, words that doubt or take it back leave the message to the router, and a bare yes or thanks adds nothing", () => {
  for (const back of ["actually, don't — CI is flaky", "hmm, no", "cancel that", "wrong PR sorry", "not this one", "rename `cancel` first, but wait"]) {
    assert.equal(parse(`merge: ${back}`).kind, "ambiguous", back);
  }
  // A branch named after merge's colon may mean update, and an update's take-back is no instruction.
  for (const branch of ["merge: main", "merge: master", "merge: the default branch", "merge: main and rework the builds"]) {
    assert.equal(parse(branch).kind, "ambiguous", branch);
  }
  const upd = parse("merge main: cancel that");
  assert.deepEqual(words(upd), ["update", "fix"]);
  assert.equal(fixText(upd), "cancel that");
  for (const empty of ["ok", "thanks", "ok, thanks"]) assert.deepEqual(words(parse(`merge: ${empty}`)), ["merge"], empty);
  // Inline code is the person's words about the code.
  assert.deepEqual(words(parse("fix-up and merge: rename `dont_wait` to `eager`")), ["fix-up", "merge", "fix"]);
});

test("after a close's colon, the words are its closing comment; words that doubt it, take it back or set a condition are the router's", () => {
  const closeOf = (text: string) => {
    const p = parse(text, { repo: "photocraft" });
    return p.kind === "commands" && p.items.length === 0 && p.parts.length === 1 && p.parts[0]!.word === "close" ? p.parts[0]! : null;
  };
  const fixed = closeOf("close: fixed by #121 (the loader rewrite)");
  assert.deepEqual(fixed, { word: "close", comment: "fixed by #121 (the loader rewrite)" });
  const scoped = closeOf("close as not planned: out of scope for 1.0");
  assert.deepEqual(scoped, { word: "close", reason: { as: "not-planned" }, comment: "out of scope for 1.0" });
  // A reason after the colon is the reason, as without the colon; words after it are the comment.
  assert.deepEqual(closeOf("close: duplicate of #12"), { word: "close", reason: { as: "duplicate", of: { repo: null, number: 12 } } });
  assert.deepEqual(closeOf("close: duplicate of #12: same loader bug"), { word: "close", reason: { as: "duplicate", of: { repo: null, number: 12 } }, comment: "same loader bug" });
  for (const unclear of ["sorry, wrong issue", "not yet", "once #121 is merged"]) {
    assert.equal(parse(`close: ${unclear}`).kind, "ambiguous", unclear);
  }
  assert.deepEqual(closeOf("close: thanks"), { word: "close" }, "a tail of only thanks adds no comment");
  // A list after the colon is still the items to close.
  const listed = parse("close: photocraft#12 #15");
  assert.deepEqual(listed.kind === "commands" && listed.items.map((i) => i.number), [12, 15]);
});

test("a first sentence that is only an entry command opens its instructions; yes but, and a command on it, stay plain commands", () => {
  const fixUp = parse("Fix-up please. The loader should resume from the last chunk instead of restarting.");
  assert.deepEqual(words(fixUp), ["fix-up", "fix"]);
  assert.equal(fixText(fixUp), "The loader should resume from the last chunk instead of restarting.");
  // The sentence form reads the rest as the colon form does: a merge beside words that doubt it is the router's.
  assert.equal(parse("Merge. Actually wait for Dylan").kind, "ambiguous");
  assert.equal(parse("Sure. Fix the typo").kind, "ambiguous");
  // A review or a plan comes back anyway: asking it to tell the person something is what it reports.
  assert.deepEqual(words(parse("plan: how would we support PDF/A? Tell me which modules change.")), ["plan", "fix"]);
  assert.deepEqual(words(parse("fix-up: rename the helper and tell me when it's done")), ["fix-up", "fix"]);
  const yesBut = parse("yes but drop 3");
  assert.deepEqual(yesBut.kind === "commands" && { words: words(yesBut), yes: yesBut.yes }, { words: ["drop"], yes: true });
  assert.equal(parse("yes but leave the merge to me").kind, "ambiguous");
  assert.deepEqual(words(parse("plan it, then implement it and merge")), ["plan", "implement", "merge"]);
  assert.equal(parse("merge it, then review it").kind, "ambiguous", "work after the merge is no order the workflow runs");
});

test("a plan of work that carries none of a long message's words is never run as the bare command", () => {
  const long = "Keep read_item as written. ".repeat(10);
  const bare = { kind: "skills", skills: [{ skill: "fix-up" }, { skill: "merge" }], weight: null } as never;
  const kept = { kind: "skills", skills: [{ skill: "fix-up", instructions: "Keep read_item as written." }, { skill: "merge" }], weight: null } as never;
  assert.equal(dropsWords(bare, long), true);
  assert.equal(dropsWords(kept, long), false);
  assert.equal(dropsWords(bare, "fix-up and merge please"), false);
});

test("a weight word after a command word sets the weight with the command; the router finds only the exact match's weight forms", () => {
  const weightOf = (p: Parsed): number | undefined => (p.kind === "commands" ? p.parts.flatMap((x) => (x.word === "weight" ? [x.weight] : []))[0] : undefined);
  for (const [text, commands, weight] of [
    ["review and implement low", ["review", "implement"], WEIGHT_WORDS.low], ["merge urgent", ["merge"], WEIGHT_WORDS.urgent], ["implement weight 3", ["implement"], 3],
    ["review photocraft#12 urgent", ["review"], WEIGHT_WORDS.urgent],
  ] as const) {
    const p = parse(text);
    assert.deepEqual(words(p).filter((w) => w !== "weight"), commands, text);
    assert.equal(weightOf(p), weight, text);
  }
  // Two different weights, a weight out of range, and a weight word in prose leave the message to the router.
  for (const unread of ["merge urgent, low", "merge weight 11", "fix the low contrast"]) assert.equal(parse(unread).kind, "ambiguous", unread);

  assert.equal(statedWeight("please review and implement this, low"), WEIGHT_WORDS.low);
  // A yes word with a weight after it keeps the weight, as `yes, urgent` does.
  for (const [yes, weight] of [["yes urgent", WEIGHT_WORDS.urgent], ["go high", WEIGHT_WORDS.high], ["yes, urgent", WEIGHT_WORDS.urgent]] as const) {
    const p = parse(yes);
    assert.equal(p.kind, "yes", yes);
    assert.equal(p.kind === "yes" ? p.weight : undefined, weight, yes);
  }
  assert.equal(statedWeight("yes urgent"), WEIGHT_WORDS.urgent);
  assert.equal(statedWeight("go high"), WEIGHT_WORDS.high);
  assert.equal(statedWeight("could you merge this one urgent"), null, "a weight word inside a sentence is prose");
  assert.equal(statedWeight("fix the low contrast"), null);
  assert.equal(statedWeight("please implement this, low, then urgent"), null, "two different weights state none");
  assert.equal(statedWeight("support three levels: high, medium, low"), null, "a list after a colon is the message's own words");
});

test("an after clause at the end of goal work names the items it waits for, and no other after is read", () => {
  const after = (p: Parsed) => (p.kind === "commands" ? p.parts.find((x) => x.word === "after") : undefined);
  const series = parse("review, implement and merge after #443", { repo: "autocraft" });
  assert.deepEqual(words(series), ["review", "implement", "merge", "after"]);
  assert.deepEqual(series.kind === "commands" ? series.items : null, [], "the items after `after` are not the items the commands are for");
  assert.deepEqual(after(series), { word: "after", on: [{ repo: null, number: 443 }] });
  assert.deepEqual(after(parse("implement after #3, storytold/craft-libs#12 and #5")), { word: "after", on: [{ repo: null, number: 3 }, { repo: "storytold/craft-libs", number: 12 }, { repo: null, number: 5 }] });
  assert.deepEqual(words(parse("merge urgent after #3")), ["merge", "after", "weight"]);
  // Anything else is the router's: a condition, a repo written without its owner, no goal work beside it, a model's own words.
  for (const text of ["merge after CI", "merge after repo#12", "urgent after #3", "hold after #3", "yes after #3"]) assert.equal(parse(text).kind, "ambiguous", text);
  assert.equal(after(parse("review and merge after #3", { titles: true })), undefined);
});

test("matchOption recognizes option labels and failed-twice retry words the same way for request() and the composer", () => {
  const failedTwice = { kind: "failed-twice" as const, options: [{ label: "Try again", commands: [{ word: "yes" as const }] }, { label: "Hold", commands: [{ word: "hold" as const }] }] };
  for (const text of ["try again", "Retry", "please try it again!", "@autocraftbot run it again, thanks"]) {
    assert.deepEqual(matchOption(text, failedTwice, "autocraftbot")?.commands, [{ word: "yes" }], text);
  }
  const decision = { kind: "decision" as const, options: [{ label: "Keep both", commands: [{ word: "do" as const, form: "push" as const, instructions: "keep both" }] }] };
  assert.equal(matchOption("Keep both, please.", decision)?.option.label, "Keep both");
  assert.equal(matchOption("try again", decision), null, "retry words only match failed-twice questions");
  assert.equal(matchOption("try again", null), null);
});
