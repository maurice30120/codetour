import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  CONTEXT_WINDOW_LINES,
  STEP_CONTEXT_MAX_BYTES,
  sourceLineCount,
  stepContextWindow,
  stepSourceCode
} from "./stepContextWindow";
import { classifyStepContextTarget } from "./stepContextTarget";

/**
 * The one Step Context Window policy (ADR 0043): a hundred lines centred on
 * the step's Tour Anchor, lines missing at one edge of the file carried to
 * the other, each line numbered, under a `path:start-end` header with the
 * file's total line count. The sources below are the displayed text a host
 * supplies — the unsaved buffer in VS Code, the Git snapshot in the terminal.
 */

/** A source of `count` lines, each naming its own 1-based number. */
function source(count: number): string {
  return Array.from(
    { length: count },
    (_, index) => `const line${index + 1} = ${index + 1};`
  ).join("\n");
}

function rows(text: string): string[] {
  return text.split("\n");
}

test("the window is one hundred lines centred on the anchor, numbered under its header", () => {
  const window = stepContextWindow({
    path: "src/long.ts",
    source: source(500),
    lineCount: 500,
    anchors: { line: 250 }
  });

  assert.equal(window.diagnostic, undefined);
  assert.equal(CONTEXT_WINDOW_LINES, 100);
  const lines = rows(window.text);
  // Fifty lines before the anchor and forty-nine after it, numbered.
  assert.equal(lines[0], "src/long.ts:200-299 (total 500 lines)");
  assert.equal(lines[1], "  200  const line200 = 200;");
  assert.equal(lines[lines.length - 1], "  299  const line299 = 299;");
  assert.equal(lines.length, CONTEXT_WINDOW_LINES + 1);
});

test("the lines missing at the top of the file are carried to the bottom edge", () => {
  const window = stepContextWindow({
    path: "src/long.ts",
    source: source(500),
    lineCount: 500,
    anchors: { line: 10 }
  });

  const lines = rows(window.text);
  assert.equal(lines[0], "src/long.ts:1-100 (total 500 lines)");
  assert.equal(lines[1], "    1  const line1 = 1;");
  assert.equal(lines[lines.length - 1], "  100  const line100 = 100;");
  assert.equal(lines.length, CONTEXT_WINDOW_LINES + 1);
});

test("the lines missing at the bottom of the file are carried to the top edge", () => {
  const window = stepContextWindow({
    path: "src/long.ts",
    source: source(500),
    lineCount: 500,
    anchors: { line: 495 }
  });

  const lines = rows(window.text);
  assert.equal(lines[0], "src/long.ts:401-500 (total 500 lines)");
  assert.equal(lines[1], "  401  const line401 = 401;");
  assert.equal(lines[lines.length - 1], "  500  const line500 = 500;");
  assert.equal(lines.length, CONTEXT_WINDOW_LINES + 1);
});

test("an explicit selection larger than the window is sent whole", () => {
  const window = stepContextWindow({
    path: "src/long.ts",
    source: source(500),
    lineCount: 500,
    anchors: { selection: { start: { line: 100 }, end: { line: 349 } } }
  });

  assert.equal(window.diagnostic, undefined);
  const lines = rows(window.text);
  assert.equal(lines[0], "src/long.ts:100-349 (total 500 lines)");
  assert.equal(lines[1], "  100  const line100 = 100;");
  assert.equal(lines[lines.length - 1], "  349  const line349 = 349;");
  assert.equal(lines.length, 251);
});

test("a selection inside the window is centred like a single anchor", () => {
  const window = stepContextWindow({
    path: "src/long.ts",
    source: source(500),
    lineCount: 500,
    anchors: { selection: { start: { line: 200 }, end: { line: 210 } } }
  });

  const lines = rows(window.text);
  assert.equal(lines[0], "src/long.ts:155-254 (total 500 lines)");
  assert.equal(lines[1], "  155  const line155 = 155;");
  assert.equal(lines[lines.length - 1], "  254  const line254 = 254;");
  assert.equal(lines.length, CONTEXT_WINDOW_LINES + 1);
});

test("a step without any anchor is sent whole, numbered", () => {
  const window = stepContextWindow({
    path: "src/file.ts",
    source: source(40),
    lineCount: 40
  });

  assert.equal(window.diagnostic, undefined);
  const lines = rows(window.text);
  assert.equal(lines[0], "src/file.ts:1-40 (total 40 lines)");
  assert.equal(lines[1], "    1  const line1 = 1;");
  assert.equal(lines[lines.length - 1], "   40  const line40 = 40;");
  assert.equal(lines.length, 41);
});

test("a file shorter than the window is sent whole, whichever line it anchors", () => {
  const window = stepContextWindow({
    path: "src/short.ts",
    source: source(30),
    lineCount: 30,
    anchors: { line: 15 }
  });

  assert.equal(window.diagnostic, undefined);
  const lines = rows(window.text);
  assert.equal(lines[0], "src/short.ts:1-30 (total 30 lines)");
  assert.equal(lines.length, 31);
  assert.equal(lines[lines.length - 1], "   30  const line30 = 30;");
});

test("the header counts the file's lines as the host reports them, not the final newline", () => {
  // The displayed text ends with the line terminator every text file has;
  // the count the host displays is a line count, not a split of the text.
  const text = source(20) + "\n";

  assert.equal(sourceLineCount(text), 20);
  const window = stepContextWindow({
    path: "src/file.ts",
    source: text,
    lineCount: sourceLineCount(text),
    anchors: { line: 12 }
  });
  assert.equal(rows(window.text)[0], "src/file.ts:1-20 (total 20 lines)");
  assert.equal(rows(window.text).length, 21);
  const trailingAnchor = { line: 21 };
  const anchored = stepContextWindow({ source: text, anchors: trailingAnchor,
    lineCount: sourceLineCount(text, trailingAnchor) });
  assert.equal(anchored.diagnostic, undefined);
  assert.equal(rows(anchored.text).pop(), "   21  ");
});

test("a path-less context (embedded content) keeps the header's range and total", () => {
  const window = stepContextWindow({
    source: source(3),
    lineCount: 3
  });

  assert.equal(rows(window.text)[0], "1-3 (total 3 lines)");
});

test("a pattern resolves the window on its first matching line", () => {
  const window = stepContextWindow({
    path: "src/pattern.ts",
    source: source(500),
    lineCount: 500,
    anchors: { pattern: "line250" }
  });

  assert.equal(window.diagnostic, undefined);
  assert.equal(rows(window.text)[0], "src/pattern.ts:200-299 (total 500 lines)");
});

test("an invalid pattern sends the whole file with a diagnostic", () => {
  const window = stepContextWindow({
    path: "src/pattern.ts",
    source: source(30),
    lineCount: 30,
    anchors: { pattern: "(" }
  });

  assert.equal(
    window.diagnostic,
    "The anchor pattern is invalid; the whole file is sent."
  );
  const lines = rows(window.text);
  assert.equal(lines[0], "src/pattern.ts:1-30 (total 30 lines)");
  assert.equal(lines.length, 31);
});

test("an unmatched pattern sends the whole file with a diagnostic", () => {
  const window = stepContextWindow({
    path: "src/pattern.ts",
    source: source(30),
    lineCount: 30,
    anchors: { pattern: "nowhere" }
  });

  assert.equal(window.diagnostic, "The anchor was not found; the whole file is sent.");
  assert.equal(rows(window.text)[0], "src/pattern.ts:1-30 (total 30 lines)");
});

test("an ambiguous pattern uses the first occurrence and says so", () => {
  const lines = source(300).split("\n");
  lines[4] = "const shared = true;";
  lines[249] = "const shared = true;";

  const window = stepContextWindow({
    path: "src/pattern.ts",
    source: lines.join("\n"),
    lineCount: 300,
    anchors: { pattern: "shared" }
  });

  // The first occurrence (line 5) wins; the window is the file's head.
  assert.equal(rows(window.text)[0], "src/pattern.ts:1-100 (total 300 lines)");
  assert.equal(
    window.diagnostic,
    "The anchor pattern matches 2 lines; the first match (line 5) is used."
  );
});

test("an anchor line past the end of the file is clamped with a diagnostic", () => {
  const window = stepContextWindow({
    path: "src/long.ts",
    source: source(500),
    lineCount: 500,
    anchors: { line: 900 }
  });

  const rows_ = rows(window.text);
  assert.equal(rows_[0], "src/long.ts:401-500 (total 500 lines)");
  assert.equal(
    window.diagnostic,
    "The anchor line 900 is beyond the file's 500 lines; line 500 is used."
  );
});

test("an anchor line before the first line is clamped with a diagnostic", () => {
  const window = stepContextWindow({
    path: "src/long.ts",
    source: source(500),
    lineCount: 500,
    anchors: { line: 0 }
  });

  assert.equal(rows(window.text)[0], "src/long.ts:1-100 (total 500 lines)");
  assert.equal(
    window.diagnostic,
    "The anchor line 0 is before the file's first line; line 1 is used."
  );
});

test("a selection reaching past the end of the file is clamped with a diagnostic", () => {
  const window = stepContextWindow({
    path: "src/long.ts",
    source: source(500),
    lineCount: 500,
    anchors: { selection: { start: { line: 480 }, end: { line: 700 } } }
  });

  assert.equal(rows(window.text)[0], "src/long.ts:401-500 (total 500 lines)");
  assert.equal(
    window.diagnostic,
    "The selected lines 480-700 extend outside the file's 500 lines; lines 480-500 are used."
  );
});

test("a selection entirely past the end of the file keeps its last line", () => {
  const window = stepContextWindow({
    path: "src/long.ts",
    source: source(500),
    lineCount: 500,
    anchors: { selection: { start: { line: 600 }, end: { line: 700 } } }
  });

  assert.equal(rows(window.text)[0], "src/long.ts:401-500 (total 500 lines)");
  assert.equal(
    window.diagnostic,
    "The selected lines 600-700 extend outside the file's 500 lines; lines 500-500 are used."
  );
});

/**
 * The ceiling and the Context Window. The ceiling is the size of what a Step
 * Context transmits — the window, never the file that holds the anchor — so a
 * file over it still sends the anchor's window, and only a window that cannot
 * travel is reported.
 */

/** A source whose bytes are over the ceiling, one padded line each. */
function paddedSource(count: number): string {
  const padding = "x".repeat(1500);
  return Array.from({ length: count }, (_, index) => `const line${index + 1} = ${index + 1}; ${padding}`)
    .join("\n");
}

test("an anchor inside a file over the ceiling still receives its Context Window", () => {
  const source = paddedSource(3000);
  assert.ok(new TextEncoder().encode(source).length > STEP_CONTEXT_MAX_BYTES);

  // The file is over the ceiling; the window the anchor produces is not.
  const target = classifyStepContextTarget({ file: "build/bundle.js" },
    { read: () => source });
  assert.equal(target.kind, "code");

  const window = stepContextWindow({
    path: "build/bundle.js",
    source: target.text ?? "",
    lineCount: sourceLineCount(target.text ?? ""),
    anchors: { line: 1500 }
  });
  const lines = rows(window.text);
  // Fifty lines before the anchor (1500 - 50) and forty-nine after it.
  assert.equal(lines[0], "build/bundle.js:1450-1549 (total 3000 lines)");
  assert.equal(lines.length, CONTEXT_WINDOW_LINES + 1);
  assert.ok(lines[1].startsWith(" 1450  const line1450 = 1450;"), lines[1].slice(0, 40));
});

test("a window that cannot fit the transport is reported, never truncated", () => {
  // One line over the ceiling: the anchor's window is that line, and no
  // hundred-line rule can shrink it. The whole context is refused, and the
  // agent is told why instead of receiving a cut-down file.
  const line = "a".repeat(STEP_CONTEXT_MAX_BYTES);
  const code = stepSourceCode({ path: "dist/min.js", source: line, anchors: { line: 1 } });

  assert.equal(code.kind, "too-large");
  assert.match(code.kind === "too-large" ? code.diagnostic : "", /context too large/);
  assert.equal("text" in code, false);
});

test("an explicit selection larger than the window is still sent whole", () => {
  const code = stepSourceCode({
    path: "src/long.ts",
    source: source(500),
    anchors: { selection: { start: { line: 100 }, end: { line: 349 } } }
  });

  assert.equal(code.kind, "code");
  const lines = code.kind === "code" ? rows(code.text) : [];
  // The ceiling caps nothing: 250 numbered lines travel, not the window's 100.
  assert.equal(lines.length, 251);
  assert.equal(lines[0], "src/long.ts:100-349 (total 500 lines)");
  assert.equal(lines[lines.length - 1], "  349  const line349 = 349;");
});
