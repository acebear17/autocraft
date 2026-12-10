// How a repo's optional-check list matches check names (src/core/optional-checks.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { optionalMatcher, workflowPrefixes } from "../src/core/optional-checks.ts";

test("an optional entry matches its exact name, or every name it prefixes when it ends in *, and a bare * matches nothing", () => {
  const optional = optionalMatcher(["sonarcloud / *", "SonarCloud"]);
  assert.equal(optional("sonarcloud / Tests 1/4"), true);
  assert.equal(optional("sonarcloud / Plan coverage shards"), true);
  assert.equal(optional("SonarCloud"), true);
  assert.equal(optional("SonarCloud Code Analysis"), false, "an entry without * is exact");
  assert.equal(optional("gate / test"), false);
  const bare = optionalMatcher(["*", " *"]);
  assert.equal(bare("build"), false);
  assert.equal(bare("*"), false);
});

test("the workflow prefixes of check names are each workflow's part before the first separator, once each", () => {
  assert.deepEqual(workflowPrefixes(["sonarcloud / Tests 1/4", "sonarcloud / Tests 2/4", "gate / test", "build", "Tests 1/4"]).sort(), ["gate / *", "sonarcloud / *"]);
});
