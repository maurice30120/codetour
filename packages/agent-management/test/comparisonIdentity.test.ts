import { test } from "node:test";
import * as assert from "node:assert/strict";
import { canonicalComparisonPath, sameComparisonPath } from "../src/comparisonIdentity";

/**
 * The canonical spelling of a Tour-declared comparison path (ticket #448):
 * the one form two spellings are compared in, so a Windows-authored Tour
 * that spells separators as backslashes, or prefixes "./", is not read as
 * declaring a rename it never declared.
 */

test("identical spellings name the same path", () => {
  assert.equal(sameComparisonPath("src/player.ts", "src/player.ts"), true);
  assert.equal(canonicalComparisonPath("src/player.ts"), "src/player.ts");
});

test("backslash separators spell the same POSIX-separated Git path", () => {
  assert.equal(sameComparisonPath("src\\player.ts", "src/player.ts"), true);
  assert.equal(sameComparisonPath("src\\deep\\player.ts", "src/deep/player.ts"), true);
  assert.equal(canonicalComparisonPath("src\\player.ts"), "src/player.ts");
});

test("leading ./ segments are spelling, not path", () => {
  assert.equal(sameComparisonPath("./src/player.ts", "src/player.ts"), true);
  assert.equal(sameComparisonPath("././src/player.ts", "src/player.ts"), true);
  assert.equal(canonicalComparisonPath("./src/player.ts"), "src/player.ts");
});

test("genuinely different paths stay different", () => {
  assert.equal(sameComparisonPath("src/old.ts", "src/new.ts"), false);
  assert.equal(sameComparisonPath("src/player.ts", "other/player.ts"), false);
  assert.equal(sameComparisonPath("src/player.ts", "src/player.tsx"), false);
});

test("case is not folded: a Git tree entry is case-sensitive on every platform", () => {
  // Folding case could turn an honest "unavailable" comparison into a wrong
  // one — a base side read at a spelling its commit does not hold — so the
  // canonical form keeps case distinct, and the readers that look a path up
  // in a commit keep answering for the spelling they were given.
  assert.equal(sameComparisonPath("Src/Player.ts", "src/player.ts"), false);
  assert.equal(canonicalComparisonPath("Src/Player.ts"), "Src/Player.ts");
});
