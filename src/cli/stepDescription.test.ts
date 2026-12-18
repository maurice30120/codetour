import { test } from "node:test";
import * as assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { renderStepDescriptionMarkdown } from "./stepDescription";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lO0AAAAASUVORK5CYII=",
  "base64"
);

const FLOWCHART = [
  "flowchart TD",
  "    Client --> Gateway",
  "    Gateway --> Service"
].join("\n");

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

function workspace(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-step-description-"));
  mkdirSync(path.join(root, "images"));
  writeFileSync(path.join(root, "images", "tiny.png"), TINY_PNG);
  return root;
}

test("a host that draws the diagrams receives the author's Mermaid fence", async () => {
  const root = workspace();
  try {
    const markdown = await renderStepDescriptionMarkdown(root, DESCRIPTION, {
      diagramMode: "source"
    });

    assert.ok(
      markdown.includes("```mermaid\n" + FLOWCHART + "\n```"),
      `Expected the author's fenced source in:\n${markdown}`
    );
    assert.ok(markdown.includes("**Diagram — Request lifecycle**"));
    assert.ok(
      !markdown.includes("data:image/svg+xml"),
      "the host draws the diagram, so no image replaces the fence"
    );
    assert.ok(
      markdown.includes(
        "![Architecture](data:image/png;base64," + TINY_PNG.toString("base64") + ")"
      ),
      "a local image is still resolved against the Tour workspace"
    );
    assert.ok(
      markdown.includes("[the gateway](src/gateway.ts#L12)"),
      "the author's code link is left as written"
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the web reader and the static export keep the rasterized diagram", async () => {
  const root = workspace();
  try {
    const markdown = await renderStepDescriptionMarkdown(root, DESCRIPTION);

    assert.ok(
      markdown.includes("data:image/svg+xml;base64,"),
      "the reader's page carries the sanitized SVG, not the author's fence"
    );
    assert.ok(!markdown.includes("```mermaid"));
    assert.ok(markdown.includes("**Diagram — Request lifecycle**"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
