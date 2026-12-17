import { test } from "node:test";
import * as assert from "node:assert/strict";
import { MAIN_TOUR_FILES, SUB_TOUR_DIRECTORIES } from "../../core/tourDiscovery";
import { emptyWorkspaceBlock } from "./block";

/**
 * The block a Host reads when the workspace it opened holds no Tour. It is the
 * only content of the session in that case, so it carries the whole answer: it
 * names every place CodeTour looks and points at the one documented way of
 * generating a Tour, without restating it.
 */
test("the empty-workspace block names every Tour location and the generation path", () => {
  const block = emptyWorkspaceBlock();

  // The locations come from the discovery constants, so the block cannot drift
  // from what discovery actually reads.
  for (const directory of SUB_TOUR_DIRECTORIES) {
    assert.ok(block.includes("`" + directory + "/`"), `the block names ${directory}`);
  }
  for (const file of MAIN_TOUR_FILES) {
    assert.ok(block.includes("`" + file + "`"), `the block names ${file}`);
  }

  // How to generate one: the shipped skill, its two creation commands, and the
  // ADR that decides why that is the method.
  assert.match(block, /`codetour-generate` skill/);
  assert.match(block, /create-project-tour/);
  assert.match(block, /create-changes-tour/);
  assert.match(block, /ADR 0038/);

  // Nothing about the machine, the moment or the reader leaks in: the same
  // workspace always reads the same block, on every platform and every run.
  assert.equal(emptyWorkspaceBlock(), block);
  assert.doesNotMatch(block, /\/Users\/|\/home\/|[A-Za-z]:\\/);
  assert.doesNotMatch(block, /\d{4}-\d{2}-\d{2}T\d{2}:/);
});
