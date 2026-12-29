import test from "node:test";
import assert from "node:assert/strict";
import {
  reconcileReviewSelection,
  setReviewCommentChecked
} from "../../src/cli/mcpApp/reviewSelection.ts";

const emptySelection = () => ({ known: new Set(), checked: new Set() });

test("a review-list refresh preserves unchecked comments and checks only new ones", () => {
  const initial = reconcileReviewSelection(emptySelection(), ["c1", "c2"]);
  assert.deepEqual(initial.checked, new Set(["c1", "c2"]), "new comments start checked");

  const unchecked = setReviewCommentChecked(initial, "c1", false);
  const refreshed = reconcileReviewSelection(unchecked, ["c1", "c2", "c3"]);
  assert.deepEqual(
    refreshed.checked,
    new Set(["c2", "c3"]),
    "the refresh does not silently re-check c1; only new c3 starts checked"
  );
  assert.deepEqual(initial.checked, new Set(["c1", "c2"]), "the previous state is not mutated");
  assert.deepEqual(unchecked.checked, new Set(["c2"]), "reconciliation does not mutate its input");
});

test("comments outside the displayed list leave the current selection", () => {
  const initial = reconcileReviewSelection(emptySelection(), ["c1", "c2"]);
  const unchecked = setReviewCommentChecked(initial, "c1", false);
  const navigated = reconcileReviewSelection(unchecked, ["c2"]);
  assert.deepEqual(navigated.known, new Set(["c2"]));
  assert.deepEqual(navigated.checked, new Set(["c2"]), "no comment from the old list remains selected");

  const returned = reconcileReviewSelection(navigated, ["c1", "c2"]);
  assert.deepEqual(
    returned.checked,
    new Set(["c1", "c2"]),
    "comments entering a newly displayed list start checked by default"
  );
});
