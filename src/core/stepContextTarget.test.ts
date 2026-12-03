import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  BINARY_NOT_DISPLAYABLE,
  FILE_NOT_FOUND,
  VSCODE_ONLY_NOTE,
  classifyStepContextTarget,
  type StepContextTarget,
  type StepContextTargetContent
} from "./stepContextTarget";
import { STEP_CONTEXT_MAX_BYTES, stepSourceCode } from "./stepContextWindow";

/** A probe over in-memory bytes, counting the reads the classifier asks for. */
function probeOf(bytes: Uint8Array | string | undefined): StepContextTargetContent & {
  reads: number;
} {
  const probe = {
    reads: 0,
    byteLength: () => bytes === undefined
      ? undefined
      : typeof bytes === "string"
        ? new TextEncoder().encode(bytes).length
        : bytes.length,
    read: () => {
      probe.reads += 1;
      return bytes;
    }
  };
  return probe;
}

const step = (target: Partial<StepContextTarget>): StepContextTarget => ({
  ...target
});

test("a binary target is reported, never returned as text", () => {
  const probe = probeOf(new Uint8Array([0x61, 0x00, 0x62]));
  const result = classifyStepContextTarget(step({ file: "assets/logo.bin" }), probe);
  assert.equal(result.kind, "binary");
  assert.equal(result.label, "assets/logo.bin");
  assert.equal(result.text, undefined);
  assert.equal(result.diagnostic, BINARY_NOT_DISPLAYABLE);
});

test("a target over the ceiling is read and windowed, never rejected whole", () => {
  let reads = 0;
  const result = classifyStepContextTarget(step({ file: "dist/bundle.js" }), {
    byteLength: () => STEP_CONTEXT_MAX_BYTES + 1,
    read: () => {
      reads += 1;
      return "const bundled = true;";
    }
  });

  // The file's own size decides nothing: the anchor still gets its window,
  // and the ceiling is applied to what is transmitted (#388, ADR 0043).
  assert.equal(reads, 1, "the target is read whatever its size");
  assert.equal(result.kind, "code");
  assert.equal(result.text, "const bundled = true;");
  const code = stepSourceCode({ path: "dist/bundle.js", source: result.text ?? "" });
  assert.equal(code.kind, "code");
});

test("a probe that cannot answer for an absent target reports it as missing", () => {
  const result = classifyStepContextTarget(step({ file: "src/gone.ts" }), {
    byteLength: () => undefined,
    read: () => "const gone = true;"
  });
  assert.equal(result.kind, "missing");
  assert.equal(result.diagnostic, FILE_NOT_FOUND);
  assert.equal(result.text, undefined);
});

test("invalid UTF-8 decodes to the one replacement character", () => {
  const result = classifyStepContextTarget(
    step({ file: "src/latin1.ts" }),
    probeOf(new Uint8Array([0x61, 0xff, 0x62]))
  );
  assert.equal(result.kind, "code");
  assert.equal(result.text, "a\uFFFDb");
});

test("a current file that is absent is file not found, with no substitute", () => {
  const absent = classifyStepContextTarget(step({ file: "src/gone.ts" }), probeOf(undefined));
  assert.equal(absent.kind, "missing");
  assert.equal(absent.diagnostic, FILE_NOT_FOUND);
  assert.equal(absent.text, undefined);

  const unread = classifyStepContextTarget(step({ file: "src/gone.ts" }), {
    byteLength: () => 10,
    read: () => undefined
  });
  assert.equal(unread.kind, "missing");
  assert.equal(unread.diagnostic, FILE_NOT_FOUND);
});

test("a host that cannot probe the size classifies the content it holds", () => {
  const result = classifyStepContextTarget(step({ file: "src/a.ts" }), {
    read: () => "const a = 1;"
  });
  assert.equal(result.kind, "code");
  assert.equal(result.text, "const a = 1;");
});

test("a directory is its path alone", () => {
  const result = classifyStepContextTarget(step({ directory: "src/player" }));
  assert.deepEqual(result, { kind: "directory", label: "src/player" });
});

test("a step without a target presents no code", () => {
  assert.deepEqual(classifyStepContextTarget(step({})), { kind: "none" });
});

test("embedded contents is classified as a file with embedded-content provenance", () => {
  const result = classifyStepContextTarget(step({
    file: "src/snippet.ts",
    contents: "const embedded = true;\nrun(embedded);\n"
  }));
  assert.equal(result.kind, "code");
  assert.equal(result.label, "src/snippet.ts");
  assert.equal(result.text, "const embedded = true;\nrun(embedded);\n");
  assert.equal(result.provenance, "embedded content");
  assert.equal(result.diagnostic, undefined);
});

test("a non-file URI is an action only VS Code runs", () => {
  const result = classifyStepContextTarget(step({ uri: "https://example.com/doc" }));
  assert.equal(result.kind, "vscode-only");
  assert.equal(result.label, "https://example.com/doc");
  assert.equal(result.note, VSCODE_ONLY_NOTE);
  assert.equal(result.text, undefined);
});

test("a non-file URI the host displays is ordinary text, without the note", () => {
  // VS Code opens the URI, so what it displays is what it sends: the note
  // only exists for the readers that cannot open it.
  const result = classifyStepContextTarget(
    step({ uri: "untitled:notes.md" }),
    probeOf("const shown = true;")
  );
  assert.equal(result.kind, "code");
  assert.equal(result.label, "untitled:notes.md");
  assert.equal(result.text, "const shown = true;");
  assert.equal(result.note, undefined);
});

test("a file URI is an ordinary file", () => {
  const result = classifyStepContextTarget(
    step({ uri: "file:///workspace/src/a.ts" }),
    probeOf("const a = 1;")
  );
  assert.equal(result.kind, "code");
  assert.equal(result.label, "file:///workspace/src/a.ts");
  assert.equal(result.text, "const a = 1;");
});

test("view and command targets are actions only VS Code runs", () => {
  assert.equal(
    classifyStepContextTarget(step({ view: "explorer" })).kind,
    "vscode-only"
  );
  const commands = classifyStepContextTarget(step({ commands: ["codetourIA.startTour"] }));
  assert.equal(commands.kind, "vscode-only");
  assert.equal(commands.note, VSCODE_ONLY_NOTE);
  assert.equal(commands.diagnostic, undefined);
});
