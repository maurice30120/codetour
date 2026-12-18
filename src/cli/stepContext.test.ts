import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, renameSync, writeFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildStepChatContext } from "./stepChatSupport";
import {
  freezeReadonlyTourRefs, resolveReadonlyStepContext, stepCodeProvenance, tourCodeProvenance
} from "./stepContext";
import type { CodeTour } from "../store";
import {
  BINARY_NOT_DISPLAYABLE,
  FILE_NOT_FOUND,
  VSCODE_ONLY_NOTE
} from "../core/stepContextTarget";
import { STEP_CONTEXT_MAX_BYTES } from "../core/stepContextWindow";

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

const LONG_LINES = Array.from(
  { length: 200 },
  (_, index) => `const line${index + 1} = ${index + 1};`
);

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-diff-e2e-"));
  git(root, "init", "-q");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.invalid");
  mkdirSync(path.join(root, "src"));
  const original = [
    "// shared header",
    "const alpha = 1;",
    "const beta = 2;",
    "const gamma = 3;",
    "const delta = 4;",
    "const epsilon = 5;",
    "const answer = 42;"
  ].join("\n") + "\n";
  writeFileSync(path.join(root, "src", "old.ts"), original);
  writeFileSync(path.join(root, "src", "long.ts"), LONG_LINES.join("\n") + "\n");
  writeFileSync(path.join(root, "src", "removed.ts"), "const removed = 1;\nconst kept = 2;\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const baseRef = git(root, "rev-parse", "HEAD");
  renameSync(path.join(root, "src", "old.ts"), path.join(root, "src", "new.ts"));
  writeFileSync(path.join(root, "src", "new.ts"), original + "const newlyAdded = 1;\n");
  writeFileSync(path.join(root, "src", "added.ts"), "export const added = true;\nconst second = 2;\n");
  rmSync(path.join(root, "src", "removed.ts"));
  // Two changes far apart: a window around one of them would hide the other.
  const long = LONG_LINES.slice();
  long[1] = "const line2 = 2002;";
  long[149] = "const line150 = 150150;";
  writeFileSync(path.join(root, "src", "long.ts"), long.join("\n") + "\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "head");
  const ref = git(root, "rev-parse", "HEAD");
  return { root, baseRef, ref };
}

function changesTour(baseRef: string, ref: string): CodeTour {
  return { id: "changes", title: "Changes", baseRef, ref, steps: [] };
}

test("Project Tour anchors use current files, ranges, patterns and unanchored steps", () => {
  const { root } = fixture();
  try {
    const tour: CodeTour = { id: "test", title: "Project", steps: [] };
    const pattern = resolveReadonlyStepContext(root, tour, {
      description: "explain", file: "src/new.ts", pattern: "gamma"
    });
    assert.equal(pattern.kind, "code");
    assert.match(pattern.text || "", /gamma/);
    const embedded = resolveReadonlyStepContext(root, tour, {
      description: "inline", contents: "const inline = true;", line: 1
    });
    assert.equal(embedded.kind, "code");
    assert.match(embedded.text || "", /inline/);
    assert.equal(resolveReadonlyStepContext(root, tour, { description: "only" }).kind, "none");
    assert.equal(resolveReadonlyStepContext(root, tour, {
      description: "folder", directory: "src"
    }).kind, "directory");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an explicit SHA equal to HEAD reads the commit instead of the modified worktree", () => {
  const { root, ref } = fixture();
  try {
    writeFileSync(path.join(root, "src", "long.ts"), "uncommitted content\n");
    const context = resolveReadonlyStepContext(root, changesTour("", ref), {
      description: "Snapshot", file: "src/long.ts"
    });
    assert.match(context.source ?? "", /const line2 = 2002;/);
    assert.equal(context.provenance, `Snapshot ${ref.slice(0, 7)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a declared branch is frozen to its commit when the Tour opens", () => {
  const { root, ref } = fixture();
  try {
    const branch = git(root, "rev-parse", "--abbrev-ref", "HEAD");
    const tour: CodeTour = { id: "frozen", title: "Frozen", ref: branch, steps: [] };
    const refs = freezeReadonlyTourRefs(root, tour);
    assert.equal(refs.ref, ref, "the branch resolves to the commit it points at");
    const step = { description: "Snapshot", file: "src/long.ts", line: 2 };
    const opened = resolveReadonlyStepContext(root, tour, step, refs);
    assert.equal(opened.provenance, `Snapshot ${ref.slice(0, 7)}`);
    assert.match(opened.source ?? "", /const line2 = 2002;/);

    // The branch moves on while the reader is still reading: the frozen
    // commit, not the new tip, stays displayed.
    writeFileSync(path.join(root, "src", "long.ts"), LONG_LINES.join("\n") + "\n");
    git(root, "commit", "-qam", "moved");
    assert.notEqual(git(root, "rev-parse", "HEAD"), ref);
    const later = resolveReadonlyStepContext(root, tour, step, refs);
    assert.equal(later.provenance, opened.provenance);
    assert.equal(later.source, opened.source);
    assert.match(later.source ?? "", /const line2 = 2002;/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the file view of a snapshot serves the frozen commit, never the worktree", async () => {
  const { root, ref } = fixture();
  try {
    const context = resolveReadonlyStepContext(root, changesTour("", ref), {
      description: "Snapshot", file: "src/long.ts", line: 2
    });
    assert.ok(context.readFile);
    writeFileSync(path.join(root, "src", "new.ts"), "WRONG WORKTREE CONTENT\n");
    const other = await context.readFile!(path.join(root, "src", "new.ts"));
    assert.match(other, /const newlyAdded = 1;/);
    assert.doesNotMatch(other, /WRONG WORKTREE CONTENT/);
    await assert.rejects(
      () => context.readFile!("/etc/passwd"),
      /outside the workspace/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function plainRoot(): { root: string; tour: CodeTour } {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-read-cases-"));
  return { root, tour: { id: "read", title: "Read cases", steps: [] } };
}

test("a binary current file is reported and never displayed", () => {
  const { root, tour } = plainRoot();
  try {
    mkdirSync(path.join(root, "assets"));
    writeFileSync(path.join(root, "assets", "logo.bin"),
      Buffer.from([0x61, 0x00, 0x62]));
    const context = resolveReadonlyStepContext(root, tour, {
      description: "The binary is only mentioned.", file: "assets/logo.bin"
    });
    assert.equal(context.kind, "unavailable");
    assert.equal(context.diagnostic, BINARY_NOT_DISPLAYABLE);
    assert.equal(context.text, undefined);
    assert.equal(context.source, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a current file over the Git and transport limit is reported, never truncated", () => {
  const { root, tour } = plainRoot();
  try {
    writeFileSync(path.join(root, "bundle.js"),
      Buffer.alloc(STEP_CONTEXT_MAX_BYTES + 1, 0x61));
    const context = resolveReadonlyStepContext(root, tour, {
      description: "The bundle is too large to send.", file: "bundle.js", line: 1
    });
    assert.equal(context.kind, "unavailable");
    assert.match(context.diagnostic || "", /context too large/);
    assert.equal(context.text, undefined);
    assert.equal(context.source, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("invalid UTF-8 displays and sends the one replacement character", () => {
  const { root, tour } = plainRoot();
  try {
    writeFileSync(path.join(root, "latin1.ts"),
      Buffer.from([0x61, 0x0a, 0xff, 0x0a, 0x62]));
    const context = resolveReadonlyStepContext(root, tour, {
      description: "The file carries a stray byte.", file: "latin1.ts", line: 3
    });
    assert.equal(context.kind, "code");
    assert.equal(context.source, "a\n\uFFFD\nb");
    assert.match(context.text || "", /\uFFFD/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a current file that is absent is file not found, with no substitute", () => {
  const { root, tour } = plainRoot();
  try {
    writeFileSync(path.join(root, "present.ts"), "const present = true;\n");
    const context = resolveReadonlyStepContext(root, tour, {
      description: "The file is mentioned, not displayed.", file: "gone.ts", line: 1
    });
    assert.equal(context.kind, "unavailable");
    assert.equal(context.diagnostic, FILE_NOT_FOUND);
    assert.equal(context.label, "gone.ts");
    assert.equal(context.text, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a directory step presents its path alone", () => {
  const { root, tour } = plainRoot();
  try {
    mkdirSync(path.join(root, "src"));
    const context = resolveReadonlyStepContext(root, tour, {
      description: "The src directory is the target.", directory: "src"
    });
    assert.deepEqual(context, { kind: "directory", label: "src" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a step without a target presents no code", () => {
  const context = resolveReadonlyStepContext(process.cwd(),
    { id: "t", title: "T", steps: [] }, { description: "An orientation step." });
  assert.deepEqual(context, { kind: "none" });
});

test("the terminal preview and prompt clamp the same anchor past the end of a file", () => {
  const tour: CodeTour = { id: "t", title: "T", steps: [] };
  const step = { description: "The anchor is past the end.",
    contents: Array.from({ length: 140 }, (_, index) => `Line ${index + 1}`).join("\n"),
    line: 200 };
  const displayed = resolveReadonlyStepContext(process.cwd(), tour, step);
  assert.equal(displayed.text?.split("\n").length, 6);
  assert.match(displayed.text ?? "", /140  Line 140$/);
  assert.match(displayed.diagnostic ?? "", /line 140 is used/);
  const prompt = buildStepChatContext(step, displayed);
  assert.ok(prompt.available && "code" in prompt);
  assert.equal(prompt.diagnostic, displayed.diagnostic);
  assert.match(prompt.code ?? "", /41-140 \(total 140 lines\)/);
});

test("embedded contents is a file with the same anchors and embedded-content provenance", () => {
  const context = resolveReadonlyStepContext(process.cwd(),
    { id: "t", title: "T", steps: [] }, {
      description: "The snippet is embedded.",
      file: "src/snippet.ts",
      contents: ["const first = 1;", "const second = 2;", "const third = 3;"].join("\n"),
      line: 2
    });
  assert.equal(context.kind, "code");
  assert.equal(context.label, "src/snippet.ts");
  assert.equal(context.source,
    ["const first = 1;", "const second = 2;", "const third = 3;"].join("\n"));
  assert.equal(context.provenance, "Embedded content");
  // The anchor window is the ordinary one: the third line is inside it.
  assert.match(context.text || "", /const third = 3;/);
});

test("a non-file URI, a view and commands are actions only VS Code runs", () => {
  const tour: CodeTour = { id: "t", title: "T", steps: [] };
  const uri = resolveReadonlyStepContext(process.cwd(), tour, {
    description: "Opens a web page.", uri: "https://example.com/doc"
  });
  assert.deepEqual(uri,
    { kind: "none", label: "https://example.com/doc", note: VSCODE_ONLY_NOTE });
  assert.deepEqual(resolveReadonlyStepContext(process.cwd(), tour, {
    description: "Focuses a view.", view: "explorer"
  }), { kind: "none", note: VSCODE_ONLY_NOTE });
  assert.deepEqual(resolveReadonlyStepContext(process.cwd(), tour, {
    description: "Runs commands.", commands: ["codetourIA.startTour"]
  }), { kind: "none", note: VSCODE_ONLY_NOTE });
});

test("a modified file sends every hunk of its complete unified diff, never a window", () => {
  const { root, baseRef, ref } = fixture();
  try {
    const context = resolveReadonlyStepContext(root, changesTour(baseRef, ref), {
      description: "modified", file: "src/long.ts", display: "diff"
    });
    assert.equal(context.kind, "diff");
    const rows = (context.text || "").split("\n");
    assert.equal(rows[0], "diff --git a/src/long.ts b/src/long.ts");
    assert.equal(rows[1], "--- a/src/long.ts");
    assert.equal(rows[2], "+++ b/src/long.ts");
    // Both changes travel, three lines of context around each: the diff of
    // a two-hundred-line file is not cut to the lines nearest an anchor.
    assert.ok(rows.includes("@@ -1,5 +1,5 @@"), rows.slice(0, 4).join("\n"));
    assert.ok(rows.includes("-const line2 = 2;"));
    assert.ok(rows.includes("+const line2 = 2002;"));
    assert.ok(rows.includes("@@ -147,7 +147,7 @@"));
    assert.ok(rows.includes("-const line150 = 150;"));
    assert.ok(rows.includes("+const line150 = 150150;"));
    assert.match(context.label || "", new RegExp(`src/long\\.ts \\(${baseRef} ↔ ${ref}\\)`));
    assert.deepEqual(context.comparison, {
      baseFile: "src/long.ts", baseRef, file: "src/long.ts", ref
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a created file is a diff whose every line is an addition", () => {
  const { root, baseRef, ref } = fixture();
  try {
    const context = resolveReadonlyStepContext(root, changesTour(baseRef, ref), {
      description: "new", file: "src/added.ts", display: "diff"
    });
    assert.equal(context.kind, "diff");
    assert.equal(context.text, [
      "diff --git a/src/added.ts b/src/added.ts",
      "--- /dev/null",
      "+++ b/src/added.ts",
      "@@ -0,0 +1,2 @@",
      "+export const added = true;",
      "+const second = 2;"
    ].join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a deleted file is a diff whose every line is a deletion", () => {
  const { root, baseRef, ref } = fixture();
  try {
    const context = resolveReadonlyStepContext(root, changesTour(baseRef, ref), {
      description: "gone", file: "src/removed.ts", display: "diff"
    });
    assert.equal(context.kind, "diff");
    assert.equal(context.text, [
      "diff --git a/src/removed.ts b/src/removed.ts",
      "--- a/src/removed.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-const removed = 1;",
      "-const kept = 2;"
    ].join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a renamed file is one diff of both declared paths, with its change", () => {
  const { root, baseRef, ref } = fixture();
  try {
    const context = resolveReadonlyStepContext(root, changesTour(baseRef, ref), {
      description: "renamed", file: "src/new.ts",
      baseFile: "src/old.ts", display: "diff"
    });
    assert.equal(context.kind, "diff");
    const rows = (context.text || "").split("\n");
    assert.equal(rows[0], "diff --git a/src/old.ts b/src/new.ts");
    assert.equal(rows[1], "rename from src/old.ts");
    assert.equal(rows[2], "rename to src/new.ts");
    assert.equal(rows[3], "--- a/src/old.ts");
    assert.equal(rows[4], "+++ b/src/new.ts");
    assert.ok(rows.includes("+const newlyAdded = 1;"));
    assert.match(context.label || "", /src\/old\.ts → src\/new\.ts/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the displayed diff and the sent diff are the same bytes, for every kind of change", () => {
  const { root, baseRef, ref } = fixture();
  try {
    const tour = changesTour(baseRef, ref);
    for (const step of [
      { description: "modified", file: "src/long.ts", display: "diff" as const },
      { description: "new", file: "src/added.ts", display: "diff" as const },
      { description: "gone", file: "src/removed.ts", display: "diff" as const },
      {
        description: "renamed", file: "src/new.ts",
        baseFile: "src/old.ts", display: "diff" as const
      }
    ]) {
      const displayed = resolveReadonlyStepContext(root, tour, step);
      const sent = buildStepChatContext(step, displayed);
      assert.ok(sent.available && "diff" in sent, step.description);
      assert.equal(sent.diff.text, displayed.text, step.description);
      // The sends carry the commits and paths the reader displayed.
      assert.deepEqual({
        baseFile: sent.diff.baseFile, baseRef: sent.diff.baseRef,
        file: sent.diff.file, ref: sent.diff.ref
      }, displayed.comparison);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the persisted snapshots are sent, never a later worktree version", () => {
  const { root, baseRef, ref } = fixture();
  try {
    const tour = changesTour(baseRef, ref);
    const step = {
      description: "modified", file: "src/long.ts", display: "diff" as const
    };
    const persisted = resolveReadonlyStepContext(root, tour, step);
    writeFileSync(path.join(root, "src", "long.ts"), "WRONG WORKTREE CONTENT\n");
    const replayed = resolveReadonlyStepContext(root, tour, step);
    assert.equal(replayed.text, persisted.text);
    assert.doesNotMatch(replayed.text || "", /WRONG WORKTREE CONTENT/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an inaccessible commit leaves the comparison unavailable, never another file", () => {
  const { root, baseRef } = fixture();
  try {
    const step = {
      description: "modified", file: "src/long.ts", display: "diff" as const
    };
    const missing = "f".repeat(40);
    const context = resolveReadonlyStepContext(root, changesTour(baseRef, missing), step);
    assert.equal(context.kind, "unavailable");
    assert.equal(context.text, undefined);
    assert.equal(context.source, undefined);
    assert.equal(context.diagnostic,
      `The comparison of src/long.ts between ${baseRef} and ${missing} is unavailable: ` +
      `Invalid persisted Git commit ${missing}.`);
    assert.deepEqual(context.comparison, {
      baseFile: "src/long.ts", baseRef, file: "src/long.ts", ref: missing
    });

    // A ref Git cannot resolve is the same unavailable comparison: a read
    // error is never reported as a created or deleted file.
    const symbolic = resolveReadonlyStepContext(root, changesTour(baseRef, "no-such-ref"), step);
    assert.equal(symbolic.kind, "unavailable");
    assert.match(symbolic.diagnostic || "", /Invalid persisted Git commit no-such-ref\./);

    const blob = git(root, "rev-parse", "HEAD:src/long.ts");
    const notACommit = resolveReadonlyStepContext(root, changesTour(baseRef, blob), step);
    assert.equal(notACommit.kind, "unavailable");
    assert.match(notACommit.diagnostic || "", new RegExp(`Invalid persisted Git commit ${blob}\\.`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a comparison the Tour does not declare is unavailable, with both commit slots named", () => {
  const { root } = fixture();
  try {
    const context = resolveReadonlyStepContext(root, { id: "t", title: "T", steps: [] }, {
      description: "modified", file: "src/long.ts", display: "diff"
    });
    assert.equal(context.kind, "unavailable");
    assert.equal(context.text, undefined);
    assert.equal(context.diagnostic,
      "The comparison of src/long.ts between no base commit and no arrival commit " +
      "is unavailable: the tour declares no base and arrival commit.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a declared base file missing from the base commit is unavailable, not a creation", () => {
  const { root, baseRef, ref } = fixture();
  try {
    const context = resolveReadonlyStepContext(root, changesTour(baseRef, ref), {
      description: "renamed", file: "src/added.ts",
      baseFile: "src/never.ts", display: "diff"
    });
    assert.equal(context.kind, "unavailable");
    assert.match(context.diagnostic || "",
      /The comparison of src\/never\.ts → src\/added\.ts .* is unavailable: the declared base file src\/never\.ts is not in /);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a file in neither commit is an unavailable comparison, not an empty diff", () => {
  const { root, baseRef, ref } = fixture();
  try {
    const context = resolveReadonlyStepContext(root, changesTour(baseRef, ref), {
      description: "nowhere", file: "src/never.ts", display: "diff"
    });
    assert.equal(context.kind, "unavailable");
    assert.match(context.diagnostic || "",
      /neither src\/never\.ts in .* nor src\/never\.ts in .* is a file\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a step without a displayed diff inside a Changes Tour uses the ordinary file", () => {
  const { root, baseRef, ref } = fixture();
  try {
    const context = resolveReadonlyStepContext(root, changesTour(baseRef, ref), {
      description: "snapshot", file: "src/new.ts", line: 1
    });
    assert.equal(context.kind, "code");
    assert.match(context.text || "", /shared header/);
    assert.match(context.source || "", /shared header/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the Tour Workspace's state labels the Tour, whatever its description says", () => {
  const { root } = fixture();
  try {
    // One Tour Workspace, two Tours: the sentence the Tour Generator appends
    // when it includes uncommitted changes, and the same Tour edited or
    // translated by hand afterwards (ticket #407).
    const generated: CodeTour = {
      id: "generated", title: "Generated", steps: [],
      description:
        "Generated from the merge-base of `main` (`aaaaaaaa`) to `feature` (`bbbbbbbb`), " +
        "including uncommitted changes (non-reproducible local state)."
    };
    const translated: CodeTour = {
      id: "translated", title: "Translated", steps: [],
      description: "Généré, modifications locales non reproductibles."
    };
    const step = { description: "Le fichier courant.", file: "src/new.ts", line: 1 };

    // The fixture is committed: both Tours read the current code, and the
    // generator's sentence does not turn that into a local state.
    assert.equal(resolveReadonlyStepContext(root, generated, step).provenance, "Current code");
    assert.equal(tourCodeProvenance(root, generated), "Current code");
    assert.equal(tourCodeProvenance(root, translated), "Current code");

    // CodeTour's own artifacts are not the user's code: a generated Tour left
    // untracked under `.tours/` never makes the workspace modified.
    mkdirSync(path.join(root, ".tours"));
    writeFileSync(path.join(root, ".tours", "generated.tour"), "{}\n");
    assert.equal(tourCodeProvenance(root, translated), "Current code");

    // One uncommitted edit, and both Tours name it — the description that
    // carries the sentence and the one that lost it alike.
    writeFileSync(path.join(root, "src", "new.ts"), "const locallyEdited = 1;\n");
    assert.equal(resolveReadonlyStepContext(root, generated, step).provenance, "Local changes");
    assert.equal(resolveReadonlyStepContext(root, translated, step).provenance, "Local changes");
    assert.equal(tourCodeProvenance(root, generated), "Local changes");
    assert.equal(tourCodeProvenance(root, translated), "Local changes");

    // A Tour that froze a ref still reads its snapshot: the worktree's state
    // never overrides a version the Tour declared.
    const frozen: CodeTour = { id: "frozen", title: "Frozen", ref: git(root, "rev-parse", "HEAD"), steps: [] };
    assert.match(tourCodeProvenance(root, frozen), /^Snapshot [a-f0-9]{7}$/);
    assert.equal(stepCodeProvenance(root, frozen, undefined, { kind: "none" }),
      tourCodeProvenance(root, frozen));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A source over the ceiling, one padded line each: the anchor is one line. */
function paddedSource(count: number): string {
  const padding = "x".repeat(1500);
  return Array.from(
    { length: count },
    (_, index) => `const line${index + 1} = ${index + 1}; ${padding}`
  ).join("\n");
}

test("an anchor inside a file over the ceiling is displayed and sent as its window", () => {
  const { root, tour } = plainRoot();
  try {
    writeFileSync(path.join(root, "bundle.js"), paddedSource(3000));
    const step = {
      description: "The bundle is large; the anchor is one line.",
      file: "bundle.js",
      line: 1500
    };

    // The file is over the ceiling and still readable: the reader previews
    // the five lines around the anchor it always previewed (#388, ADR 0043).
    const displayed = resolveReadonlyStepContext(root, tour, step);
    assert.equal(displayed.kind, "code");
    assert.equal(displayed.diagnostic, undefined);
    assert.equal(displayed.source?.split("\n").length, 3000);
    assert.equal(displayed.text?.split("\n").length, 11);

    // What the agent receives is the Context Window of that source.
    const sent = buildStepChatContext(step, displayed);
    assert.ok(sent.available && !("diff" in sent));
    const rows = sent.code.split("\n");
    assert.equal(rows[0], "bundle.js:1450-1549 (total 3000 lines)");
    assert.equal(rows.length, 101);
    assert.equal(sent.diagnostic, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a diff over the ceiling is reported, never cut into a partial diff", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-large-diff-"));
  try {
    git(root, "init", "-q");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.invalid");
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src", "kept.ts"), "const kept = 1;\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "base");
    const baseRef = git(root, "rev-parse", "HEAD");
    writeFileSync(path.join(root, "src", "big.ts"),
      "a".repeat(STEP_CONTEXT_MAX_BYTES + 1));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "big");
    const ref = git(root, "rev-parse", "HEAD");

    const step = { description: "The created file is huge.", file: "src/big.ts",
      display: "diff" as const };
    const context = resolveReadonlyStepContext(root, changesTour(baseRef, ref), step);

    // The complete diff is the transmitted content; over the ceiling it is
    // reported as such, with the comparison it would have shown (ADR 0043).
    assert.equal(context.kind, "unavailable");
    assert.match(context.diagnostic ?? "", /is unavailable: context too large/);
    assert.equal(context.text, undefined);
    assert.deepEqual(context.comparison, {
      baseFile: "src/big.ts", baseRef, file: "src/big.ts", ref
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
