import { test } from "node:test";
import * as assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  GATEWAY,
  hostFileTargetPath,
  hostFileTargets,
  linkTarget,
  readHostFileTarget
} from "../../test/codeLinkTargets";
import { resolveWorkspaceCodeLinks } from "./codeLinks";

/** A real workspace holding `src/gateway.ts`, named by its physical path. */
function workspace(): string {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "codetour-code-links-")));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "gateway.ts"), GATEWAY);
  return root;
}

test("a workspace-relative code link resolves to the Host file URL of the file it names", () => {
  const root = workspace();
  try {
    const resolved = resolveWorkspaceCodeLinks(root, "See [the gateway](src/gateway.ts).");
    const target = linkTarget(resolved, "the gateway");
    assert.ok(target.startsWith("file://"), `expected a Host file URL in:\n${resolved}`);
    // Read back the way the agent panel's file handler decodes it (ticket #448):
    // the decoded target is the very file the author named, on every platform.
    const decoded = hostFileTargetPath(target);
    assert.ok(decoded.endsWith("/src/gateway.ts"), `expected the gateway's path in: ${decoded}`);
    assert.equal(readHostFileTarget(target), GATEWAY, "the click opens the file the author named");
    assert.equal(resolved, "See [the gateway](" + target + ").", "nothing else moved");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a declared line position travels in the Host contract's own form", () => {
  const root = workspace();
  try {
    const resolved = resolveWorkspaceCodeLinks(root, "See [the gateway](src/gateway.ts#L12).");
    const target = linkTarget(resolved, "the gateway");
    // The agent panel's measured file arm reads the position from the `#L…`
    // fragment, not from the OS listener's `:line` path suffix.
    assert.ok(target.endsWith("#L12"), `expected the declared position in: ${target}`);
    assert.equal(
      readHostFileTarget(target).split("\n")[11],
      "export const gateway = \"hop\";",
      "the click opens the file at the declared line"
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("external links, anchors and images are preserved byte for byte", () => {
  const root = workspace();
  try {
    // Both files exist, so what preserves these links is their shape, not a
    // missing target.
    mkdirSync(path.join(root, "docs"));
    writeFileSync(path.join(root, "docs", "page.md"), "# Page\n");
    mkdirSync(path.join(root, "images"));
    writeFileSync(path.join(root, "images", "tiny.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    const markdown = [
      "[the site](https://example.com/docs?a=1&b=2)",
      "[the list](mailto:tour@example.invalid)",
      "[top](#top)",
      "[a section](docs/page.md#section)",
      "![Architecture](images/tiny.png)"
    ].join("\n");
    assert.equal(resolveWorkspaceCodeLinks(root, markdown), markdown);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing target is left as written and never replaced by another file", () => {
  const root = workspace();
  try {
    const resolved = resolveWorkspaceCodeLinks(
      root,
      "[the ghost](src/ghost.ts) and [the gateway](src/gateway.ts)."
    );
    assert.ok(
      resolved.includes("[the ghost](src/ghost.ts)"),
      `expected the author's link untouched in:\n${resolved}`
    );
    // Exactly one link was resolved, and it opens the file that exists.
    const targets = hostFileTargets(resolved);
    assert.equal(targets.length, 1, `expected exactly one resolved target in:\n${resolved}`);
    assert.equal(readHostFileTarget(targets[0]), GATEWAY);
    assert.ok(!targets[0].includes("ghost"), "no target claims the missing file");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a link that escapes the workspace is left as written", () => {
  const root = workspace();
  const outside = mkdtempSync(path.join(os.tmpdir(), "codetour-code-links-outside-"));
  try {
    writeFileSync(path.join(outside, "outside.ts"), "export const outside = true;\n");
    const markdown = "See [the outside](../" + path.basename(outside) + "/outside.ts).";
    assert.equal(resolveWorkspaceCodeLinks(root, markdown), markdown);
  } finally {
    rmSync(outside, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("nothing inside a fenced code block is rewritten", () => {
  const root = workspace();
  try {
    const fence = [
      "```mermaid",
      "flowchart TD",
      "    Client --> Gateway",
      "    Note over Client: see [the gateway](src/gateway.ts#L12)",
      "```"
    ].join("\n");
    const resolved = resolveWorkspaceCodeLinks(
      root,
      fence + "\n\nSee [the gateway](src/gateway.ts#L12)."
    );
    assert.ok(
      resolved.includes(fence),
      `expected the author's fence byte-identical in:\n${resolved}`
    );
    // The one link outside the fence is the one link resolved.
    assert.equal(hostFileTargets(resolved).length, 1, `expected one resolved target in:\n${resolved}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an absolute destination and a line range stay as written, and a title survives resolution", () => {
  const root = workspace();
  try {
    const absolute = "See [the host file](/etc/hostname).";
    assert.equal(resolveWorkspaceCodeLinks(root, absolute), absolute);
    const range = "See [the range](src/gateway.ts#L12-L15).";
    assert.equal(resolveWorkspaceCodeLinks(root, range), range);
    const titled = resolveWorkspaceCodeLinks(root, "See [the gateway](src/gateway.ts \"The gateway\").");
    assert.ok(titled.includes("](file://"), `expected the destination resolved in:\n${titled}`);
    assert.ok(
      titled.endsWith(" \"The gateway\")."),
      `expected the title preserved in:\n${titled}`
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
