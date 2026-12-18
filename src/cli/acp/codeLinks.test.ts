import { test } from "node:test";
import * as assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { localHostPathStyle, parseHostFileUrl } from "../../test/hostFileUrl";
import { resolveWorkspaceCodeLinks } from "./codeLinks";

/** Twelve lines, so the twelfth is a position a link can declare. */
const GATEWAY = [
  "const alpha = 1;",
  "const beta = 2;",
  "const gamma = 3;",
  "const delta = 4;",
  "const epsilon = 5;",
  "const zeta = 6;",
  "const eta = 7;",
  "const theta = 8;",
  "const iota = 9;",
  "const kappa = 10;",
  "const lambda = 11;",
  "export const gateway = \"hop\";"
].join("\n");

/** A real workspace holding `src/gateway.ts`, named by its physical path. */
function workspace(): string {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "codetour-code-links-")));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "gateway.ts"), GATEWAY);
  return root;
}

/** The destination of the link `[text](…)`, as the Markdown carries it. */
function linkTarget(markdown: string, text: string): string {
  const open = markdown.indexOf("[" + text + "](");
  assert.ok(open >= 0, `expected the link [${text}](…) in:\n${markdown}`);
  const start = open + text.length + 3;
  return markdown.slice(start, markdown.indexOf(")", start));
}

/** Every Host file URL target the Markdown carries. */
function hostFileTargets(markdown: string): string[] {
  return [ ...markdown.matchAll(/zed:\/\/file[^)\s]*/g) ].map(match => match[0]);
}

test("a workspace-relative code link resolves to the Host file URL of the file it names", () => {
  const root = workspace();
  try {
    const resolved = resolveWorkspaceCodeLinks(root, "See [the gateway](src/gateway.ts).");
    const target = linkTarget(resolved, "the gateway");
    assert.ok(target.startsWith("zed://file"), `expected a Host file URL in:\n${resolved}`);
    // Read back the way the Host's open listener decodes it (ticket #448):
    // the decoded target is the very file the author named, on every platform.
    const decoded = parseHostFileUrl(target, localHostPathStyle());
    assert.ok(decoded.endsWith("/src/gateway.ts"), `expected the gateway's path in: ${decoded}`);
    assert.equal(readFileSync(decoded, "utf8"), GATEWAY, "the click opens the file the author named");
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
    // The Host contract — Zed's `PathWithPosition::parse_str`, measured —
    // reads the position as a `:line` suffix on the decoded path.
    assert.ok(target.endsWith(":12"), `expected the declared position in: ${target}`);
    const decoded = parseHostFileUrl(target, localHostPathStyle());
    const file = decoded.slice(0, -":12".length);
    assert.equal(
      readFileSync(file, "utf8").split("\n")[11],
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
    assert.equal(readFileSync(parseHostFileUrl(targets[0], localHostPathStyle()), "utf8"), GATEWAY);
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
    assert.ok(titled.includes("](zed://file"), `expected the destination resolved in:\n${titled}`);
    assert.ok(
      titled.endsWith(" \"The gateway\")."),
      `expected the title preserved in:\n${titled}`
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
