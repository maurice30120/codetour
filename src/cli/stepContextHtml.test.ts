import { test } from "node:test";
import * as assert from "node:assert/strict";
import { palette } from "./palette";
import { renderStepContextHtml } from "./stepContextHtml";

// The code the shared resolution produces: real line numbers in a five-column
// gutter, two spaces, then the source line (ticket #388).
const numbered = (...lines: string[]) =>
  lines.map((line, index) => String(index + 1).padStart(5, " ") + "  " + line).join("\n");

/** The rows of one rendered context, so a test can name the marked one. */
function rows(html: string): string[] {
  return [...html.matchAll(/<div class="[^"]*">[^<]*<\/div>/g)].map(match => match[0]);
}

test("the shared code rendering marks the Tour Anchor's line and no other", () => {
  const html = renderStepContextHtml({
    kind: "code",
    label: "src/a.ts",
    text: numbered("const alpha = 1;", "const beta = 2;", "const gamma = 3;"),
    anchorLine: 2
  });
  const rendered = rows(html);
  assert.equal(rendered.length, 3);
  const marked = rendered.filter(row => row.startsWith('<div class="code-line anchor-line">'));
  assert.deepEqual(
    marked.map(row => row.replace(/<[^>]*>/g, "")),
    ["    2  const beta = 2;"],
    "exactly the anchor's row carries the mark"
  );
  // The other rows keep their line number and their content untouched.
  assert.match(rendered[0], /^<div class="code-line">    1  const alpha = 1;<\/div>$/);
  assert.match(rendered[2], /^<div class="code-line">    3  const gamma = 3;<\/div>$/);
});

test("a Step without an anchor marks no line", () => {
  const html = renderStepContextHtml({
    kind: "code",
    label: "src/a.ts",
    text: numbered("const alpha = 1;", "const beta = 2;")
  });
  assert.doesNotMatch(html, /anchor-line/);
  assert.deepEqual(rows(html).map(row => row.replace(/<[^>]*>/g, "")), [
    "    1  const alpha = 1;",
    "    2  const beta = 2;"
  ]);
});

test("the anchor's mark is distinct from a diff's line backgrounds", () => {
  const diff = renderStepContextHtml({
    kind: "diff",
    label: "src/a.ts",
    text: "@@ -1 +1 @@\n-const old = 1;\n+const next = 1;"
  });
  // A unified diff keeps its own classes; its rows are not lines of the
  // displayed source, so an anchor line never marks one.
  assert.match(diff, /diff-line diff-add/);
  assert.match(diff, /diff-line diff-remove/);
  assert.doesNotMatch(diff, /anchor-line/);
  assert.doesNotMatch(renderStepContextHtml({
    kind: "diff", label: "src/a.ts", text: "@@ -1 +1 @@\n-a\n+b", anchorLine: 1
  }), /anchor-line/);

  // The mark is its own class and its own palette surface, never a diff tint.
  const background = palette.anchorBackground;
  for (const shared of [palette.diffAddedBackground, palette.diffRemovedBackground, palette.element]) {
    assert.notEqual(background, shared, "the anchor's surface is not a diff or raised surface");
  }
  assert.notEqual(palette.anchorBackground, palette.background);
});
