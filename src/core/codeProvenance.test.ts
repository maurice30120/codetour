import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  CAPTURED_PROVENANCE_SEPARATOR, capturedProvenance, codeUnavailable, comparisonProvenance,
  displayedCodeProvenance, isCodeTourArtifact, shortRef, snapshotProvenance,
  workspaceCodeProvenance
} from "./codeProvenance";

const SHA = "abc1234def567890abc1234def567890abc12345";
const OTHER = "def567890abc1234def567890abc1234def56789";

// The two descriptions a generated Tour can carry: the sentence the Tour
// Generator appends when it includes uncommitted changes, and the same Tour
// edited or translated by hand afterwards. Neither is state (ticket #407).
const GENERATED_DESCRIPTION =
  "Generated from the merge-base of `main` (`abc1234`) to `feature` (`def5678`), " +
  "including uncommitted changes (non-reproducible local state).";
const EDITED_DESCRIPTION = "Généré, modifications locales non reproductibles.";

test("a SHA is shortened to seven characters, any other ref is kept whole", () => {
  assert.equal(shortRef(SHA), "abc1234");
  assert.equal(shortRef("main"), "main");
  assert.equal(shortRef("v1.2.3"), "v1.2.3");
});

test("the labels name the version a reader displays", () => {
  assert.equal(snapshotProvenance(SHA), "Snapshot abc1234");
  assert.equal(comparisonProvenance(SHA, OTHER), "Comparison abc1234 → def5678");
  assert.equal(codeUnavailable(SHA), "Code unavailable (abc1234 inaccessible)");
  assert.equal(codeUnavailable("main"), "Code unavailable (main inaccessible)");
  assert.equal(codeUnavailable(), "Code unavailable");
});

test("the Tour Workspace's state labels the worktree, whatever the Tour says", () => {
  // The worktree carries uncommitted changes: that local state is what the
  // reader displays, and no wording of the Tour can claim otherwise.
  assert.equal(workspaceCodeProvenance({ localChanges: true }), "Local changes");
  // A worktree Git reports clean is the current code.
  assert.equal(workspaceCodeProvenance({ localChanges: false }), "Current code");
  assert.equal(workspaceCodeProvenance({}), "Current code");
  assert.equal(workspaceCodeProvenance(), "Current code");
});

test("a displayed Step takes the worktree's label from that state alone", () => {
  assert.equal(displayedCodeProvenance({ localChanges: true }, {}), "Local changes");
  assert.equal(displayedCodeProvenance({ localChanges: true }, { refs: {} }), "Local changes");
  assert.equal(displayedCodeProvenance({ localChanges: false }, {}), "Current code");
  assert.equal(displayedCodeProvenance({}, {}), "Current code");
});

test("a Tour's description is not an input of the derivation", () => {
  // Two Tours sharing one Tour Workspace but carrying different descriptions
  // are labelled by their workspace, never by their prose. The derivation
  // takes no description at all: if one of these ever compiles, a suffix of
  // the description has become a source of state again.
  // @ts-expect-error — the Tour's description is not part of the derivation.
  displayedCodeProvenance({ description: GENERATED_DESCRIPTION }, {});
  // @ts-expect-error — a hand-edited description is not a label input either.
  displayedCodeProvenance({ description: EDITED_DESCRIPTION }, {});
  // @ts-expect-error — prose never reaches the worktree label.
  workspaceCodeProvenance({ description: GENERATED_DESCRIPTION });
});

test("the displayed version wins over the Tour's own refs", () => {
  const refs = { ref: SHA, baseRef: OTHER };
  assert.equal(
    displayedCodeProvenance({}, {
      comparison: { baseRef: OTHER, ref: SHA }, embedded: true, snapshotRef: OTHER, refs
    }),
    "Comparison def5678 → abc1234"
  );
  assert.equal(
    displayedCodeProvenance({}, { embedded: true, snapshotRef: OTHER, refs }),
    "Embedded content"
  );
  assert.equal(
    displayedCodeProvenance({}, { snapshotRef: OTHER, refs }),
    "Snapshot def5678"
  );
});

test("a step with no code still names the Tour's frozen version", () => {
  assert.equal(
    displayedCodeProvenance({ localChanges: true }, { refs: { ref: SHA } }),
    "Snapshot abc1234"
  );
  assert.equal(
    displayedCodeProvenance({ localChanges: true }, { refs: { unavailableRef: SHA } }),
    "Code unavailable (abc1234 inaccessible)"
  );
  assert.equal(displayedCodeProvenance({ localChanges: true }, { refs: {} }), "Local changes");
});

test("the captured provenance names the label and the time it was captured", () => {
  assert.match(
    capturedProvenance("Snapshot abc1234", new Date(2026, 0, 2, 10, 42)),
    new RegExp(`^Context: Snapshot abc1234${CAPTURED_PROVENANCE_SEPARATOR}10:42(?: [AP]M)?$`)
  );
});

test("the label's separator is spelled once, for the three readers", () => {
  // VS Code, the terminal reader and the web reader all display the string
  // below: changing its shape is a change to this one constant.
  assert.equal(CAPTURED_PROVENANCE_SEPARATOR, ", captured at ");
  assert.equal(
    capturedProvenance("Current code", new Date(2026, 0, 2, 10, 42))
      .split(CAPTURED_PROVENANCE_SEPARATOR)
      .length - 1,
    1,
    "the separator appears exactly once"
  );
});

test("CodeTour's own artifact directory is one path rule, spelled once", () => {
  // The directory the reading surfaces exclude from the Tour Workspace's
  // state: the CLI's `git status` and the Git extension's cached changes both
  // ask this predicate, so a generated or hand-edited Tour never claims to be
  // the user's code (ticket #407).
  assert.equal(isCodeTourArtifact(".tours"), true);
  assert.equal(isCodeTourArtifact(".tours/project.tour"), true);
  assert.equal(isCodeTourArtifact(".tours\\project.tour"), true, "a Windows separator is normalized");
  assert.equal(isCodeTourArtifact(".tours-notes/project.tour"), false);
  assert.equal(isCodeTourArtifact("src/.tours/project.tour"), false);
  assert.equal(isCodeTourArtifact("src/a.ts"), false);
  assert.equal(isCodeTourArtifact("../elsewhere/.tours/project.tour"), false);
});
