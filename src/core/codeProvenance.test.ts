import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  capturedProvenance, codeUnavailable, comparisonProvenance, currentCodeProvenance,
  displayedCodeProvenance, shortRef, snapshotProvenance
} from "./codeProvenance";

const SHA = "abc1234def567890abc1234def567890abc12345";
const OTHER = "def567890abc1234def567890abc1234def56789";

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

test("only the Tour generation's local-changes sentence means local changes", () => {
  assert.equal(currentCodeProvenance({}), "Current code");
  assert.equal(currentCodeProvenance({ description: "A project tour" }), "Current code");
  assert.equal(
    currentCodeProvenance({
      description: "Generated, including uncommitted changes (non-reproducible local state)."
    }),
    "Local changes"
  );
});

test("the displayed version wins over the Tour's own refs", () => {
  const tour = { description: "Tour" };
  const refs = { ref: SHA, baseRef: OTHER };
  assert.equal(
    displayedCodeProvenance(tour, {
      comparison: { baseRef: OTHER, ref: SHA }, embedded: true, snapshotRef: OTHER, refs
    }),
    "Comparison def5678 → abc1234"
  );
  assert.equal(
    displayedCodeProvenance(tour, { embedded: true, snapshotRef: OTHER, refs }),
    "Embedded content"
  );
  assert.equal(
    displayedCodeProvenance(tour, { snapshotRef: OTHER, refs }),
    "Snapshot def5678"
  );
});

test("a step with no code still names the Tour's frozen version", () => {
  const tour = { description: "Tour" };
  assert.equal(
    displayedCodeProvenance(tour, { refs: { ref: SHA } }),
    "Snapshot abc1234"
  );
  assert.equal(
    displayedCodeProvenance(tour, { refs: { unavailableRef: SHA } }),
    "Code unavailable (abc1234 inaccessible)"
  );
  assert.equal(displayedCodeProvenance(tour, {}), "Current code");
});

test("the captured provenance names the label and the time it was captured", () => {
  assert.match(
    capturedProvenance("Snapshot abc1234", new Date(2026, 0, 2, 10, 42)),
    /^Context: Snapshot abc1234, captured at 10:42(?: [AP]M)?$/
  );
});
