/**
 * Unit tests for the bundle's diagram view state (ticket #467, criterion 1:
 * zoom, pan and return to the initial view). The seam is the public pure
 * module every control and pointer gesture goes through; the DOM wiring and
 * real-browser painting are verified separately and honestly.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  INITIAL_DIAGRAM_VIEW,
  MIN_DIAGRAM_SCALE,
  MAX_DIAGRAM_SCALE,
  zoomDiagramIn,
  zoomDiagramOut,
  panDiagramBy,
  resetDiagramView,
  diagramTransform
} from "../../src/cli/mcpApp/diagramView.ts";

test("the initial diagram view shows the diagram untransformed", () => {
  assert.deepEqual(INITIAL_DIAGRAM_VIEW, { scale: 1, x: 0, y: 0 });
  assert.equal(diagramTransform(INITIAL_DIAGRAM_VIEW), "translate(0px, 0px) scale(1)");
});

test("zoom in and out step the scale and clamp at the declared limits", () => {
  const zoomed = zoomDiagramIn(INITIAL_DIAGRAM_VIEW);
  assert.equal(zoomed.scale, 1.25, "one zoom-in step multiplies the scale");
  assert.equal(zoomDiagramOut(zoomed).scale, 1, "one zoom-out step divides it back");

  let state = INITIAL_DIAGRAM_VIEW;
  for (let index = 0; index < 50; index++) state = zoomDiagramIn(state);
  assert.equal(state.scale, MAX_DIAGRAM_SCALE, "zoom in clamps at the maximum scale");
  for (let index = 0; index < 50; index++) state = zoomDiagramOut(state);
  assert.equal(state.scale, MIN_DIAGRAM_SCALE, "zoom out clamps at the minimum scale");
});

test("view transitions never mutate the state they are given", () => {
  const before = { scale: 2, x: 10, y: -5 };
  zoomDiagramIn(before);
  zoomDiagramOut(before);
  panDiagramBy(before, 3, 4);
  assert.deepEqual(before, { scale: 2, x: 10, y: -5 });
});

test("pan translates the view without changing the scale", () => {
  const panned = panDiagramBy({ scale: 2, x: 0, y: 0 }, 30, -12);
  assert.deepEqual(panned, { scale: 2, x: 30, y: -12 });
  assert.equal(diagramTransform(panned), "translate(30px, -12px) scale(2)");
  const again = panDiagramBy(panned, -30, 12);
  assert.deepEqual(again, { scale: 2, x: 0, y: 0 }, "opposite drags cancel out");
});

test("reset returns any explored view to the initial one", () => {
  const explored = panDiagramBy(zoomDiagramIn(zoomDiagramIn(INITIAL_DIAGRAM_VIEW)), 40, 25);
  assert.notDeepEqual(explored, INITIAL_DIAGRAM_VIEW);
  const reset = resetDiagramView(explored);
  assert.deepEqual(reset, INITIAL_DIAGRAM_VIEW, "reset restores scale 1 at the origin");
  assert.equal(diagramTransform(reset), "translate(0px, 0px) scale(1)");
});
