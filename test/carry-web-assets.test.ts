// scripts/carry-web-assets.ts carries the previous image's hashed dashboard files only from a build of the same branding.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SCRATCH } from "./scratch.ts";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "carry-web-assets.ts");
mkdirSync(SCRATCH, { recursive: true });

/** A web dir with one hashed file, and its branding record unless `branding` is null. */
function webDir(asset: string, branding: string | null): string {
  const dir = mkdtempSync(join(SCRATCH, "web-"));
  mkdirSync(join(dir, "dist", "assets"), { recursive: true });
  writeFileSync(join(dir, "dist", "assets", asset), "x");
  if (branding) writeFileSync(join(dir, "dist", "branding.json"), JSON.stringify({ branding }));
  return dir;
}

function carry(next: string, previous: string): string[] {
  execFileSync(process.execPath, ["--no-warnings", SCRIPT, next, previous], { stdio: "pipe" });
  return readdirSync(join(next, "dist", "assets")).sort();
}

test("a build carries the files of a previous build of its branding", () => {
  assert.deepEqual(carry(webDir("new.js", "neutral"), webDir("old.js", "neutral")), ["new.js", "old.js"]);
  // A previous image from before the record was branded.
  assert.deepEqual(carry(webDir("new.js", "artcraft"), webDir("old.js", null)), ["new.js", "old.js"]);
});

test("a build carries nothing from a previous build of the other branding", () => {
  assert.deepEqual(carry(webDir("new.js", "neutral"), webDir("old.js", "artcraft")), ["new.js"]);
  assert.deepEqual(carry(webDir("new.js", "neutral"), webDir("old.js", null)), ["new.js"]);
  assert.deepEqual(carry(webDir("new.js", "artcraft"), webDir("old.js", "neutral")), ["new.js"]);
});
