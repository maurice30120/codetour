import { test } from "node:test";
import * as assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MAIN_TOUR_FILES, SUB_TOUR_DIRECTORIES } from "../../core/tourDiscovery";
import type { CodeTour } from "../../store";
import { emptyWorkspaceBlock, stepBlock } from "./block";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lO0AAAAASUVORK5CYII=",
  "base64"
);

const FLOWCHART = ["flowchart TD", "    Client --> Gateway", "    Gateway --> Service"].join("\n");

const DESCRIPTION = [
  "The request flows through three layers:",
  "",
  "**Diagram — Request lifecycle**",
  "",
  "```mermaid",
  FLOWCHART,
  "```",
  "",
  "![Architecture](images/tiny.png)",
  "",
  "See [the gateway](src/gateway.ts#L12)."
].join("\n");

const ARCHITECTURE: CodeTour = {
  id: "file:///architecture.tour",
  title: "Architecture",
  description: "How the reader is built",
  steps: [
    { title: "Introduction", description: "Welcome." },
    { title: "The reader", description: DESCRIPTION },
    { description: "A Step with no title." }
  ]
};

/** A real workspace holding the image `DESCRIPTION` references. */
function workspace(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-step-block-"));
  mkdirSync(path.join(root, "images"));
  writeFileSync(path.join(root, "images", "tiny.png"), TINY_PNG);
  return root;
}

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

/**
 * The block a Step change writes into the panel. The reader learns where they
 * are and what the Step says in one read, with nothing to ask for and nothing
 * to click: the title, the position, then the description as the author wrote
 * it, because this Host draws the diagrams itself.
 */
test("a Step Block reads as its title, its position, then its description", async () => {
  const root = workspace();
  try {
    const block = await stepBlock(root, ARCHITECTURE, 1);

    const title = block.indexOf("## The reader");
    const position = block.indexOf("2 / 3");
    const description = block.indexOf("The request flows through three layers:");
    assert.ok(title >= 0, `Expected the Step's title in:\n${block}`);
    assert.ok(position > title, `Expected the position under the title in:\n${block}`);
    assert.ok(description > position, `Expected the description under the position in:\n${block}`);
    assert.equal(block.split("\n")[0], "## The reader", "the title heads the block");

    // The description is the author's, not a rendering of it: the Mermaid fence
    // is left for the Host to draw, and the code link is left as written.
    assert.ok(
      block.includes("```mermaid\n" + FLOWCHART + "\n```"),
      `Expected the author's fenced source in:\n${block}`
    );
    assert.ok(!block.includes("data:image/svg+xml"), "the Host draws the diagram itself");
    assert.ok(
      block.includes("[the gateway](src/gateway.ts#L12)"),
      "the author's code link reaches the panel as written"
    );

    // A local image no Host could read for itself is still resolved here.
    assert.ok(
      block.includes("![Architecture](data:image/png;base64," + TINY_PNG.toString("base64") + ")"),
      `Expected the local image resolved against the workspace in:\n${block}`
    );

    // Nothing of the machine, the moment or the reader enters the block.
    assert.ok(!block.includes(root), "the workspace path never reaches the panel");
    assert.equal(await stepBlock(root, ARCHITECTURE, 1), block, "the same Step reads the same block");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A Step the author left untitled, and one they left without a description,
 * still read as a block: the reader's fallback title, and the position with
 * nothing trailing under it.
 */
test("a Step with no title falls back to its number, and no description leaves nothing trailing", async () => {
  const root = workspace();
  try {
    const untitled = await stepBlock(root, ARCHITECTURE, 2);
    assert.equal(untitled.split("\n")[0], "## Step 3", "the reader's own fallback title");
    assert.ok(untitled.includes("3 / 3"));
    assert.ok(untitled.endsWith("A Step with no title."));

    const undescribed: CodeTour = {
      id: "file:///bare.tour",
      title: "Bare",
      steps: [{ title: "Nothing to say", description: "" }]
    };
    const bare = await stepBlock(root, undescribed, 0);
    assert.equal(bare, "## Nothing to say\n\n1 / 1", "an empty description adds no section");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
