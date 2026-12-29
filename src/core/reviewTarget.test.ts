import { test } from "node:test";
import * as assert from "node:assert/strict";
import { spellReviewTarget } from "./reviewTarget";

const baseRef = "a".repeat(40);
const ref = "b".repeat(40);

test("review-target spelling covers code locations and the no-file fallback", () => {
  assert.equal(
    spellReviewTarget({ tourId: "tour", stepIndex: 0, file: "src/a.ts", line: 2, endLine: 4 }),
    "src/a.ts:2-4"
  );
  assert.equal(spellReviewTarget({ tourId: "tour", stepIndex: 0 }), "this tour step");
});

test("review-target spelling keeps the comparison and its exact path semantics", () => {
  assert.equal(
    spellReviewTarget({
      tourId: "tour",
      stepIndex: 0,
      file: "src/a.ts",
      line: 14,
      comparison: { baseFile: "src/old-a.ts", baseRef, file: "src/a.ts", ref }
    }),
    `src/old-a.ts → src/a.ts:14 (Comparison ${"a".repeat(7)} → ${"b".repeat(7)})`
  );

  // The package-owned canonicalization treats separators and leading ./ as
  // spelling, not as a rename; the review formatter must retain that rule.
  assert.equal(
    spellReviewTarget({
      tourId: "tour",
      stepIndex: 0,
      comparison: { baseFile: "./src\\a.ts", baseRef, file: "src/a.ts", ref }
    }),
    `src/a.ts (Comparison ${"a".repeat(7)} → ${"b".repeat(7)})`
  );
});
