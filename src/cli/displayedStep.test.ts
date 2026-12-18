import { test } from "node:test";
import * as assert from "node:assert/strict";
import type { CodeTourStep } from "../store";
import { VSCODE_ONLY_NOTE } from "../core/stepContextTarget";
import { getStepAnchorLabel, getStepTitle } from "../player/stepLabel";
import { describeDisplayedStep } from "./displayedStep";

/**
 * What a reading surface displays of one Tour Step — its target, the title a
 * Step without one falls back to, and the Step Context's note — is decided
 * once, here, and consumed by the terminal reader and the web server. The two
 * surfaces therefore cannot disagree about the Step the reader is looking at,
 * and the VS Code reading panel, which has always spelled the same two facts
 * its own way, is held to the same answer for the cases the three share.
 */

function step(overrides: Partial<CodeTourStep> = {}): CodeTourStep {
  return { description: "Explained.", ...overrides };
}

test("a Step reduced to a directory displays the folder as its target", () => {
  assert.equal(describeDisplayedStep(step({ directory: "src" }), 0, { kind: "directory" }).target, "src");
});

test("a Step reduced to a view displays the view as its target", () => {
  assert.equal(describeDisplayedStep(step({ view: "explorer" }), 0, { kind: "none" }).target, "explorer");
});

test("a Step without any target displays no target at all", () => {
  assert.equal(describeDisplayedStep(step(), 0, { kind: "none" }).target, "");
});

test("a file target carries the Step's own line", () => {
  assert.equal(
    describeDisplayedStep(step({ file: "src/a.ts", line: 3 }), 1, { kind: "code" }).target,
    "src/a.ts:3"
  );
});

test("a resolved anchor's line wins over the Step's declared one", () => {
  assert.equal(
    describeDisplayedStep(step({ file: "src/a.ts", line: 3 }), 1, { kind: "code", anchorLine: 7 }).target,
    "src/a.ts:7"
  );
});

test("a Step without a title falls back to its number, counting from one", () => {
  assert.equal(describeDisplayedStep(step({ file: "src/a.ts" }), 0, { kind: "code" }).title, "Step 1");
  assert.equal(describeDisplayedStep(step({ file: "src/a.ts" }), 11, { kind: "code" }).title, "Step 12");
});

test("a Step keeps the title its author gave it", () => {
  assert.equal(
    describeDisplayedStep(step({ title: "The entry point", file: "src/a.ts" }), 0, { kind: "code" }).title,
    "The entry point"
  );
});

test("a degraded code Step displays its diagnostic as the note", () => {
  assert.equal(
    describeDisplayedStep(step({ file: "src/a.ts" }), 0, {
      kind: "code",
      diagnostic: "The anchor was not found; the whole file is sent."
    }).note,
    "The anchor was not found; the whole file is sent."
  );
});

test("a Step only VS Code can run displays the shared note", () => {
  assert.equal(
    describeDisplayedStep(step({ view: "explorer" }), 0, { kind: "none", note: VSCODE_ONLY_NOTE }).note,
    VSCODE_ONLY_NOTE
  );
});

test("a Step with nothing to report displays no note", () => {
  assert.equal(describeDisplayedStep(step({ file: "src/a.ts" }), 0, { kind: "code" }).note, undefined);
});

test("the three readers agree on the target of a directory Step", () => {
  const folder = step({ directory: "src" });
  assert.equal(describeDisplayedStep(folder, 0, { kind: "directory" }).target, "src");
  assert.equal(getStepAnchorLabel(folder), "src");
});

test("the three readers agree on the target of a view Step", () => {
  const view = step({ view: "explorer" });
  assert.equal(describeDisplayedStep(view, 0, { kind: "none" }).target, "explorer");
  assert.equal(getStepAnchorLabel(view), "explorer");
});

test("the three readers agree on the title of a Step without one", () => {
  const untitled = step({ file: "src/a.ts" });
  assert.equal(describeDisplayedStep(untitled, 2, { kind: "code" }).title, "Step 3");
  assert.equal(getStepTitle(untitled, 2), "Step 3");
});
