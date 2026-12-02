import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, renameSync, writeFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveReadonlyStepContext } from "./stepContext";
import type { CodeTour } from "../store";
import {
  BINARY_NOT_DISPLAYABLE,
  FILE_NOT_FOUND,
  STEP_CONTEXT_MAX_BYTES,
  VSCODE_ONLY_NOTE
} from "../core/stepContextTarget";

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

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
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const baseRef = git(root, "rev-parse", "HEAD");
  renameSync(path.join(root, "src", "old.ts"), path.join(root, "src", "new.ts"));
  writeFileSync(path.join(root, "src", "new.ts"), original + "const newlyAdded = 1;\n");
  writeFileSync(path.join(root, "src", "added.ts"), "export const added = true;\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "head");
  const ref = git(root, "rev-parse", "HEAD");
  return { root, baseRef, ref };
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
  assert.equal(context.provenance, "embedded content");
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

test("Changes Tour uses exact base/head snapshots for rename and added file", () => {
  const { root, baseRef, ref } = fixture();
  try {
    const tour: CodeTour = { id: "changes", title: "Changes",
      baseRef, ref, steps: [] };
    const renamedStep = { description: "renamed", file: "src/new.ts",
      baseFile: "src/old.ts", display: "diff" as const };
    const renamed = resolveReadonlyStepContext(root, tour, renamedStep);
    assert.equal(renamed.kind, "diff");
    assert.match(renamed.label || "", /old.ts → src\/new.ts/);
    assert.match(renamed.text || "", /newlyAdded/);

    const added = resolveReadonlyStepContext(root, tour, {
      description: "new", file: "src/added.ts", display: "diff"
    });
    assert.equal(added.kind, "diff");
    assert.match(added.text || "", /\+export const added = true/);

    // The persisted head must not be replaced by a later dirty buffer.
    writeFileSync(path.join(root, "src", "new.ts"), "WRONG WORKTREE CONTENT\n");
    const replayed = resolveReadonlyStepContext(root, tour, renamedStep);
    assert.equal(replayed.text, renamed.text);
    assert.doesNotMatch(replayed.text || "", /WRONG WORKTREE CONTENT/);

    // Missing revisions use the existing fallback, not fake additions.
    const broken: CodeTour = { ...tour, ref: "f".repeat(40) };
    const fallback = resolveReadonlyStepContext(root, broken, renamedStep);
    assert.notEqual(fallback.kind, "diff");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
