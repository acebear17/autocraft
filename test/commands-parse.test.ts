import { test } from "node:test";
import assert from "node:assert/strict";
import { dropsWords } from "../src/commands/plan.ts";
import { classifyText } from "../src/commands/classify.ts";
import { parse, parseComment, statedWeight } from "../src/commands/parse.ts";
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
  // A model's recommendation means its words for the author as written, conditions and questions included.
  for (const words of ["Once lib#12 merges, point the rev at it", "Which version do you run?"]) {
    const r = parse(`ask author ${words}`, { titles: true, repo: "org/app" });
    assert.deepEqual(r.kind === "commands" && r.parts, [{ word: "ask-author", args: words }], words);
  }
  // A command after a model's words, or on a later addressed line after a person's colon, is not part of the author's message.
  for (const text of ["ask author Which version do you run?, close", "ask author, then merge", "ask author Which?, implement"]) {
    assert.equal(parse(text, { titles: true, repo: "org/app" }).kind, "ambiguous", text);
  }
  assert.equal(parseComment("@app ask author: rebase please\n@app merge", "app", { repo: "org/app" })?.kind, "ambiguous");
  // A person's colon form: the words after the colon are the author's, unscanned.
  const colon = parse("ask the author: once #12 merges, rebase, maybe?");
  assert.deepEqual(colon.kind === "commands" && colon.parts, [{ word: "ask-author", args: "once #12 merges, rebase, maybe?" }]);
});

test("politeness around a whole command keeps it an exact match; a leading no or a trailing for now only beside a hold", () => {
  for (const hold of ["please stop", "hold please", "hold for now", "no, wait", "stop, thanks", "Please hold for now."]) {
    assert.deepEqual(words(parse(hold)), ["hold"], hold);
  }
  for (const yes of ["yes please", "lgtm, thanks", "go ahead, thanks", "Yes, thank you!", "sure", "sure thing", "👍", "lgtm 👍"]) assert.equal(parse(yes).kind, "yes", yes);
  assert.deepEqual(words(parse("implement this")), ["implement"]);
  assert.notEqual(parse("fix this").kind, "commands");
  const great = parse("great, implement");
  assert.deepEqual([great.kind, words(great), great.kind === "commands" && great.yes], ["commands", ["implement"], true]);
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
  // The `not` of a not-planned reason doubts nothing; only the comment after the reason is checked.
  for (const notPlanned of ["close: not planned", "close: as not planned"]) {
    assert.deepEqual(closeOf(notPlanned), { word: "close", reason: { as: "not-planned" } }, notPlanned);
  }
  assert.deepEqual(closeOf("close: not planned: out of scope"), { word: "close", reason: { as: "not-planned" }, comment: "out of scope" });
  // A reason may end with a full stop or exclamation mark.
  for (const ended of ["close: not planned.", "close: Not planned!"]) {
    assert.deepEqual(closeOf(ended), { word: "close", reason: { as: "not-planned" } }, ended);
  }
  assert.deepEqual(closeOf("close: completed."), { word: "close", reason: { as: "completed" } });
  assert.deepEqual(closeOf("close: not planned.: out of scope"), { word: "close", reason: { as: "not-planned" }, comment: "out of scope" });
  assert.equal(parse("close: not planned: maybe later").kind, "ambiguous");
  // The reason may also end at a comma or a space, and `dupe` or `dup` names a duplicate as `duplicate` does.
  const dup12 = { as: "duplicate", of: { repo: null, number: 12 } };
  assert.deepEqual(closeOf("close: duplicate of #12, same bug"), { word: "close", reason: dup12, comment: "same bug" });
  assert.deepEqual(closeOf("close: duplicate of #12 same bug"), { word: "close", reason: dup12, comment: "same bug" });
  assert.deepEqual(closeOf("close: dupe of #12"), { word: "close", reason: dup12 });
  assert.deepEqual(closeOf("close: dup of photocraft#12"), { word: "close", reason: { as: "duplicate", of: { repo: "photocraft", number: 12 } } });
  // A space after `completed` starts a sentence: the whole tail stays the comment.
  for (const said of ["completed by #99", "completed the migration, see notes", "completed - shipped"]) {
    assert.deepEqual(closeOf(`close: ${said}`), { word: "close", comment: said }, said);
  }
  // A comment after a duplicate's reason that names more items is the router's.
  for (const many of ["duplicate of #12 and #13 too", "duplicate of #12, see #13", "duplicate of #12: see #13", "dup of #12 see issue 13"]) {
    assert.equal(parse(`close: ${many}`).kind, "ambiguous", many);
  }
  for (const unclear of ["sorry, wrong issue", "not yet", "once #121 is merged", "duplicate of the loader issue"]) {
    assert.equal(parse(`close: ${unclear}`).kind, "ambiguous", unclear);
  }
  assert.deepEqual(closeOf("close: thanks"), { word: "close" }, "a tail of only thanks adds no comment");
  // A command on a later line is the router's, not part of the comment; a line of prose stays in it.
  for (const twoCommands of ["close: fixed by #121\nmerge photocraft#5", "close: fixed by #121\n\nmerge photocraft#5", "close as not planned: out of scope\nreview photocraft#5", "close: fixed by #121\nplease merge photocraft#5", "close: fixed by #121\nmerge photocraft#5 please", "close: fixed by #121\nmerge photocraft#5, thanks", "close:\nmerge photocraft#5", "close as completed:\nmerge photocraft#5", "close:\n\nmerge photocraft#5"]) {
    assert.equal(parse(twoCommands, { repo: "photocraft" }).kind, "ambiguous", twoCommands);
  }
  for (const second of ["merge photocraft#5", "please merge photocraft#5"]) {
    assert.equal(parseComment(`@autocraft close: fixed by #121\n@autocraft ${second}`, "autocraft", { repo: "photocraft" })?.kind, "ambiguous", second);
  }
  assert.deepEqual(closeOf("close:\nThe loader resumes correctly now."), { word: "close", comment: "The loader resumes correctly now." });
  assert.deepEqual(closeOf("close: fixed by #121\nThe loader resumes correctly now."), { word: "close", comment: "fixed by #121\nThe loader resumes correctly now." });
  // A sign-off of only thanks stays in the comment; a later line that is a yes or a weight is the router's.
  assert.deepEqual(closeOf("close: fixed by #121\nThanks!"), { word: "close", comment: "fixed by #121\nThanks!" });
  for (const line of ["ok", "LGTM", "lgtm, thanks", "low"]) {
    assert.equal(parse(`close: fixed by #121\n${line}`, { repo: "photocraft" }).kind, "ambiguous", line);
  }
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

  // Numbered plan parts with a weight after them, in the same list item, and bare numbers that continue them.
  const numbered = (p: Parsed): string[] => (p.kind === "commands" ? p.parts.flatMap((x) => ("part" in x ? [`${x.word} ${x.part}`] : [])) : []);
  for (const [text, parts, weight] of [
    ["fix 1 urgent", ["fix 1"], WEIGHT_WORDS.urgent], ["drop 2 low", ["drop 2"], WEIGHT_WORDS.low],
    ["fix 1 and 3 urgent", ["fix 1", "fix 3"], WEIGHT_WORDS.urgent], ["fix parts 1 2 weight 3", ["fix 1", "fix 2"], 3],
  ] as const) {
    const p = parse(text);
    assert.deepEqual(numbered(p), parts, text);
    assert.equal(weightOf(p), weight, text);
    assert.equal(statedWeight(text), weight, text);
  }
  // Words other than part numbers before the weight, two different weights, or numbers that continue no numbered fix stay unread.
  for (const unread of ["fix the contrast low", "fix 1 in the header low", "fix 1 urgent, low", "fix 1 weight 11", "merge, 2 high", "fix 1, yes urgent, 3 low"]) {
    assert.equal(parse(unread).kind, "ambiguous", unread);
    assert.equal(statedWeight(unread), null, unread);
  }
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
