import { test } from "node:test";
import * as assert from "node:assert/strict";
import type { ComparisonIdentity } from "codetour-agent-management";
import {
  comparisonPaths,
  comparisonUnavailable,
  stepContextUnifiedDiff
} from "./stepContextDiff";

/**
 * The complete unified diff of a comparison (ADR 0043): the one construction
 * both readers display and send, so a step that shows a diff never carries
 * two whole files and is never cut by the Context Window.
 */

const BASE_REF = "a".repeat(40);
const HEAD_REF = "b".repeat(40);

function comparison(overrides: Partial<ComparisonIdentity> = {}): ComparisonIdentity {
  return {
    baseFile: "src/player.ts",
    baseRef: BASE_REF,
    file: "src/player.ts",
    ref: HEAD_REF,
    ...overrides
  };
}

function source(lines: string[]): string {
  return lines.map(line => line + "\n").join("");
}

test("a modification carries every changed line with its context, never a window", () => {
  const before = source(Array.from({ length: 40 }, (_, index) => `const line${index + 1} = ${index + 1};`));
  const after = before
    .replace("const line2 = 2;", "const line2 = 22;")
    .replace("const line38 = 38;", "const line38 = 3838;");

  const diff = stepContextUnifiedDiff(
    comparison(),
    { present: true, text: before },
    { present: true, text: after }
  );

  const rows = diff.split("\n");
  assert.equal(rows[0], "diff --git a/src/player.ts b/src/player.ts");
  assert.equal(rows[1], "--- a/src/player.ts");
  assert.equal(rows[2], "+++ b/src/player.ts");
  // Two changes far apart are two hunks, each with three context lines.
  assert.equal(rows[3], "@@ -1,5 +1,5 @@");
  assert.equal(rows[4], " const line1 = 1;");
  assert.equal(rows[5], "-const line2 = 2;");
  assert.equal(rows[6], "+const line2 = 22;");
  assert.equal(rows.filter(row => row === "@@ -35,6 +35,6 @@").length, 1);
  assert.ok(rows.includes("-const line38 = 38;"));
  assert.ok(rows.includes("+const line38 = 3838;"));
});

test("a created file is a diff whose every line is an addition", () => {
  const diff = stepContextUnifiedDiff(
    comparison({ baseFile: "src/added.ts", file: "src/added.ts" }),
    { present: false },
    { present: true, text: source(["export const added = true;", "const second = 2;"]) }
  );

  assert.equal(diff, [
    "diff --git a/src/added.ts b/src/added.ts",
    "--- /dev/null",
    "+++ b/src/added.ts",
    "@@ -0,0 +1,2 @@",
    "+export const added = true;",
    "+const second = 2;"
  ].join("\n"));
});

test("a deleted file is a diff whose every line is a deletion", () => {
  const diff = stepContextUnifiedDiff(
    comparison({ baseFile: "src/gone.ts", file: "src/gone.ts" }),
    { present: true, text: source(["const gone = 1;", "const kept = 2;"]) },
    { present: false }
  );

  assert.equal(diff, [
    "diff --git a/src/gone.ts b/src/gone.ts",
    "--- a/src/gone.ts",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-const gone = 1;",
    "-const kept = 2;"
  ].join("\n"));
});

test("a rename carries both declared paths and the change between them", () => {
  const diff = stepContextUnifiedDiff(
    comparison({ baseFile: "src/old.ts", file: "src/new.ts" }),
    { present: true, text: source(["const kept = 1;", "const old = 2;"]) },
    { present: true, text: source(["const kept = 1;", "const fresh = 2;"]) }
  );

  const rows = diff.split("\n");
  assert.equal(rows[0], "diff --git a/src/old.ts b/src/new.ts");
  assert.equal(rows[1], "rename from src/old.ts");
  assert.equal(rows[2], "rename to src/new.ts");
  assert.equal(rows[3], "--- a/src/old.ts");
  assert.equal(rows[4], "+++ b/src/new.ts");
  assert.equal(comparisonPaths({ baseFile: "src/old.ts", file: "src/new.ts", baseRef: BASE_REF, ref: HEAD_REF }),
    "src/old.ts → src/new.ts");
});

test("a spelling variant of one declared path is not a rename", () => {
  // A Windows-authored Tour spells separators as backslashes and may prefix
  // "./"; Git paths are POSIX-separated on every platform, so both spellings
  // name the one path the Step comments — not a rename (ticket #448).
  for (const baseFile of ["src\\player.ts", "./src/player.ts"]) {
    const diff = stepContextUnifiedDiff(
      comparison({ baseFile, file: "src/player.ts" }),
      { present: true, text: source(["const kept = 1;"]) },
      { present: true, text: source(["const kept = 1;", "const fresh = 2;"]) }
    );
    assert.ok(
      !diff.split("\n").some(row => row.startsWith("rename ")),
      `Expected no rename lines for ${baseFile} in:\n${diff}`
    );
    assert.equal(
      comparisonPaths({ baseFile, file: "src/player.ts", baseRef: BASE_REF, ref: HEAD_REF }),
      "src/player.ts"
    );
  }
});

test("a side without a trailing newline says so, exactly as Git does", () => {
  const diff = stepContextUnifiedDiff(
    comparison(),
    { present: true, text: "const kept = 1;\nconst old = 2;" },
    { present: true, text: "const kept = 1;\nconst fresh = 2;" }
  );

  assert.equal(diff.split("\n").slice(3).join("\n"), [
    "@@ -1,2 +1,2 @@",
    " const kept = 1;",
    "-const old = 2;",
    "\\ No newline at end of file",
    "+const fresh = 2;",
    "\\ No newline at end of file"
  ].join("\n"));
});

test("an unavailable comparison names the paths and the commits it would compare", () => {
  assert.equal(
    comparisonUnavailable(comparison({ baseFile: "src/old.ts", file: "src/new.ts" }),
      "Invalid persisted Git commit " + HEAD_REF + "."),
    `The comparison of src/old.ts → src/new.ts between ${BASE_REF} and ${HEAD_REF} ` +
    `is unavailable: Invalid persisted Git commit ${HEAD_REF}.`
  );
  assert.equal(
    comparisonUnavailable({ baseFile: "src/a.ts", baseRef: "", file: "src/a.ts", ref: "" },
      "the tour declares no base and arrival commit."),
    "The comparison of src/a.ts between no base commit and no arrival commit " +
    "is unavailable: the tour declares no base and arrival commit."
  );
});
