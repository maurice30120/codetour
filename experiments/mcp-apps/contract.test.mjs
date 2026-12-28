/**
 * Real MCP protocol smoke test of the single CodeTour MCP App.
 * Uses the official MCP v2 Client and Streamable HTTP transport.
 * Browser rendering itself is tested with upstream ext-apps/basic-host.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function git(root, ...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

// A real 1x1 PNG, written into the fixture workspace like a Tour author's image.
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lO0AAAAASUVORK5CYII=";

/** Boots the experiment server against `root` and connects the official client. */
async function startServer(root) {
  const port = await unusedPort();
  let stderr = "";
  const child = spawn(process.execPath, ["--import", "tsx", "main.ts", "--http"], {
    cwd: packageDir,
    env: { ...process.env, PORT: String(port), CODETOUR_WORKSPACE: root },
    stdio: ["ignore", "ignore", "pipe"]
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { stderr += chunk; });
  const client = await connectEventually("http://127.0.0.1:" + port + "/mcp", () => stderr);
  return { client, child };
}

/**
 * A Git workspace with one committed source file and a Tour that reads it:
 * the fixture every code-reading contract test below shares (ticket #468).
 */
function codeReadingFixture(tour) {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-code-"));
  git(root, "init", "-q");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.invalid");
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(path.join(root, "src", "first.ts"), [
    "// shared header",
    "const alpha = 1;",
    "const beta = 2;",
    "const gamma = 3;",
    "const delta = 4;"
  ].join("\n") + "\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  mkdirSync(path.join(root, ".tours"), { recursive: true });
  writeFileSync(path.join(root, ".tours", "code.tour"), JSON.stringify(tour));
  return root;
}

async function unusedPort() {
  const net = createServer();
  await new Promise(resolve => net.listen(0, "127.0.0.1", resolve));
  const port = net.address().port;
  await new Promise(resolve => net.close(resolve));
  return port;
}

async function connectEventually(url, logs) {
  let latest;
  for (let attempt = 0; attempt < 40; attempt++) {
    const client = new Client({ name: "CodeTour MCP smoke", version: "0.1.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(url)));
      return client;
    } catch (error) {
      latest = error;
      await client.close().catch(() => {});
      await sleep(100);
    }
  }
  throw new Error("Cannot connect MCP HTTP server: " + String(latest) + "\n" + logs());
}

test("official MCP client can load the same UI and navigate a real Tour", { timeout: 20000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-"));
  const port = await unusedPort();
  let child;
  let client;
  let stderr = "";
  try {
    execFileSync("git", ["init", "-q", root]);
    mkdirSync(path.join(root, ".tours"));
    writeFileSync(path.join(root, ".tours", "sample.tour"), JSON.stringify({
      title: "Protocol fixture",
      steps: [
        { title: "Beginning", description: "First description", file: "src/first.ts", line: 1 },
        { title: "Next", description: "Second description", file: "src/second.ts", line: 2 }
      ]
    }));
    child = spawn(process.execPath, ["--import", "tsx", "main.ts", "--http"], {
      cwd: packageDir,
      env: { ...process.env, PORT: String(port), CODETOUR_WORKSPACE: root },
      stdio: ["ignore", "ignore", "pipe"]
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { stderr += chunk; });
    client = await connectEventually("http://127.0.0.1:" + port + "/mcp", () => stderr);

    const tools = (await client.listTools()).tools;
    const opening = tools.find(t => t.name === "show_codetour");
    const selection = tools.find(t => t.name === "codetour_step");
    assert.equal(opening?._meta?.ui?.resourceUri, "ui://codetour/reader");
    assert.deepEqual(selection?._meta?.ui?.visibility, ["app"]);

    const resource = await client.readResource({ uri: "ui://codetour/reader" });
    assert.equal(resource.contents[0]?.mimeType, RESOURCE_MIME_TYPE);
    assert.match(resource.contents[0]?.text ?? "", /CodeTour MCP App/);

    const first = await client.callTool({ name: "show_codetour", arguments: {} });
    assert.notEqual(first.isError, true);
    const id = first.structuredContent?.selectedTourId;
    assert.equal(typeof id, "string");
    assert.equal(first.structuredContent?.step?.title, "Beginning");

    const second = await client.callTool({
      name: "codetour_step", arguments: { tourId: id, stepIndex: 1 }
    });
    assert.notEqual(second.isError, true);
    assert.equal(second.structuredContent?.selectedIndex, 1);
    assert.equal(second.structuredContent?.step?.title, "Next");
    assert.equal(second.structuredContent?.step?.description, "Second description");

    const missing = await client.callTool({
      name: "codetour_step", arguments: { tourId: id, stepIndex: 123 }
    });
    assert.equal(missing.isError, true);

    // A refused step leaves the current selection intact (ticket #459): the
    // next opening still reads the last validly selected step — no reset, no
    // mutation by the failed call.
    const afterMissing = await client.callTool({ name: "show_codetour", arguments: {} });
    assert.notEqual(afterMissing.isError, true);
    assert.equal(afterMissing.structuredContent?.selectedTourId, id);
    assert.equal(afterMissing.structuredContent?.selectedIndex, 1);
    assert.equal(afterMissing.structuredContent?.step?.title, "Next");

    // A Tour identifier from outside this workspace is refused the same way,
    // without mutating the selection either (workspace confinement).
    const foreignRoot = mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-foreign-"));
    try {
      execFileSync("git", ["init", "-q", foreignRoot]);
      mkdirSync(path.join(foreignRoot, ".tours"));
      writeFileSync(path.join(foreignRoot, ".tours", "foreign.tour"), JSON.stringify({
        title: "Foreign fixture",
        steps: [{ title: "Foreign step", description: "Not in this workspace", file: "src/x.ts", line: 1 }]
      }));
      const foreignId = pathToFileURL(path.join(foreignRoot, ".tours", "foreign.tour")).toString();
      const foreign = await client.callTool({
        name: "codetour_step", arguments: { tourId: foreignId, stepIndex: 0 }
      });
      assert.equal(foreign.isError, true);
      const afterForeign = await client.callTool({ name: "show_codetour", arguments: {} });
      assert.notEqual(afterForeign.isError, true);
      assert.equal(afterForeign.structuredContent?.selectedTourId, id);
      assert.equal(afterForeign.structuredContent?.selectedIndex, 1);
      assert.equal(afterForeign.structuredContent?.step?.title, "Next");
    } finally {
      rmSync(foreignRoot, { force: true, recursive: true });
    }
  } finally {
    await client?.close().catch(() => {});
    child?.kill();
    rmSync(root, { force: true, recursive: true });
  }
});

test("a file step reading surfaces the target, Tour Anchor, Code Provenance and code", { timeout: 20000 }, async () => {
  const root = codeReadingFixture({
    title: "Code reading",
    steps: [
      { title: "Beginning", description: "First description", file: "src/first.ts", line: 2 }
    ]
  });
  let server;
  try {
    server = await startServer(root);
    const opening = await server.client.callTool({ name: "show_codetour", arguments: {} });
    assert.notEqual(opening.isError, true);
    const step = opening.structuredContent?.step;
    // The cible and the Tour Anchor: the target with the anchor line the
    // shared resolution settled on, spelled the way every reader spells it.
    assert.equal(step?.target, "src/first.ts:2");
    assert.equal(step?.line, 2);
    // The Code Provenance of the displayed version: a clean Tour Workspace
    // reads as the current code.
    assert.equal(step?.provenance, "Current code");
    // The code the shared Step Context resolution displays: the numbered
    // preview around the Tour Anchor.
    assert.equal(step?.code?.kind, "code");
    assert.equal(step?.code?.anchorLine, 2);
    // Line 2 of the fixture file is `const alpha = 1;`, numbered 1-based.
    assert.match(step?.code?.text ?? "", /^\s*2\s+const alpha = 1;/m);
    assert.match(step?.code?.text ?? "", /const gamma = 3;/);
    // The description travels with the code, never instead of it.
    assert.equal(step?.description, "First description");

    // A local edit changes the provenance label, not the reading flow.
    writeFileSync(path.join(root, "src", "first.ts"), "const locallyEdited = 1;\n");
    const id = opening.structuredContent?.selectedTourId;
    const edited = await server.client.callTool({
      name: "codetour_step", arguments: { tourId: id, stepIndex: 0 }
    });
    assert.notEqual(edited.isError, true);
    assert.equal(edited.structuredContent?.step?.provenance, "Local changes");
    assert.equal(edited.structuredContent?.step?.description, "First description");
  } finally {
    await server?.client.close().catch(() => {});
    server?.child.kill();
    rmSync(root, { force: true, recursive: true });
  }
});

test("an invalid anchor and unavailable code keep the description visible", { timeout: 20000 }, async () => {
  const root = codeReadingFixture({
    title: "Edge cases",
    steps: [
      { title: "Clamped anchor", description: "Anchor past the end.", file: "src/first.ts", line: 999 },
      { title: "Invalid pattern", description: "A broken pattern.", file: "src/first.ts", pattern: "([invalid" },
      { title: "Missing file", description: "The file is gone.", file: "src/gone.ts", line: 1 },
      { title: "Binary file", description: "A binary target.", file: "src/logo.bin", line: 1 }
    ]
  });
  // A committed binary target: a NUL byte makes it undisplayable, and the
  // commit keeps the Tour Workspace clean for the other steps.
  writeFileSync(path.join(root, "src", "logo.bin"), Buffer.from([0x61, 0x00, 0x62]));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "binary");
  let server;
  try {
    server = await startServer(root);
    const opening = await server.client.callTool({ name: "show_codetour", arguments: {} });
    const id = opening.structuredContent?.selectedTourId;
    const read = async index => {
      const result = await server.client.callTool({
        name: "codetour_step", arguments: { tourId: id, stepIndex: index }
      });
      assert.notEqual(result.isError, true, "step " + index + " must not error");
      return result.structuredContent?.step;
    };

    // An anchor past the end of the file is clamped with its diagnostic shown;
    // the code and the description both stay readable (ADR 0043).
    const clamped = await read(0);
    assert.equal(clamped?.target, "src/first.ts:5");
    assert.equal(clamped?.line, 5);
    assert.match(clamped?.note ?? "", /beyond the file's 5 lines; line 5 is used/);
    assert.equal(clamped?.code?.kind, "code");
    assert.equal(clamped?.code?.anchorLine, 5);
    assert.equal(clamped?.description, "Anchor past the end.");

    // An invalid anchor pattern sends the whole file with its diagnostic; the
    // description is not masked.
    const pattern = await read(1);
    assert.equal(pattern?.note, "The anchor pattern is invalid; the whole file is sent.");
    assert.equal(pattern?.code?.kind, "code");
    assert.match(pattern?.code?.text ?? "", /const delta = 4;/);
    assert.equal(pattern?.description, "A broken pattern.");

    // A missing file is reported as unavailable, never substituted by another
    // version; the description stays visible.
    const missing = await read(2);
    assert.equal(missing?.code?.kind, "unavailable");
    assert.equal(missing?.code?.diagnostic, "file not found");
    assert.equal(missing?.code?.text, undefined);
    assert.equal(missing?.provenance, "Code unavailable");
    assert.equal(missing?.description, "The file is gone.");

    // A binary target is reported, never displayed.
    const binary = await read(3);
    assert.equal(binary?.code?.kind, "unavailable");
    assert.equal(binary?.code?.diagnostic, "binary file not displayable");
    assert.equal(binary?.description, "A binary target.");
  } finally {
    await server?.client.close().catch(() => {});
    server?.child.kill();
    rmSync(root, { force: true, recursive: true });
  }
});

/**
 * A Changes Tour workspace: two commits (base, arrival) holding a modified, a
 * created, a deleted and a renamed file, and a Tour whose Steps display the
 * comparison of each (ADR 0018).
 */
function changesFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-changes-"));
  git(root, "init", "-q");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.invalid");
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\nconst beta = 2;\n");
  writeFileSync(path.join(root, "src", "removed.ts"), "const removed = 1;\n");
  writeFileSync(path.join(root, "src", "old.ts"), "const before = 1;\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const baseRef = git(root, "rev-parse", "HEAD");
  writeFileSync(path.join(root, "src", "example.ts"),
    "const alpha = 1;\nconst beta = 22;\nconst gamma = 3;\n");
  rmSync(path.join(root, "src", "removed.ts"));
  renameSync(path.join(root, "src", "old.ts"), path.join(root, "src", "new.ts"));
  writeFileSync(path.join(root, "src", "new.ts"), "const before = 1;\nconst after = 2;\n");
  writeFileSync(path.join(root, "src", "created.ts"), "export const created = true;\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "arrival");
  const ref = git(root, "rev-parse", "HEAD");
  mkdirSync(path.join(root, ".tours"), { recursive: true });
  writeFileSync(path.join(root, ".tours", "changes.tour"), JSON.stringify({
    title: "Changes",
    baseRef,
    ref,
    steps: [
      { title: "Modified", description: "The modification.", file: "src/example.ts", display: "diff", line: 2 },
      { title: "Created", description: "The creation.", file: "src/created.ts", display: "diff" },
      { title: "Deleted", description: "The deletion.", file: "src/removed.ts", display: "diff" },
      { title: "Renamed", description: "The rename.", file: "src/new.ts", baseFile: "src/old.ts", display: "diff" }
    ]
  }));
  return { root, baseRef, ref };
}

test("a Changes Tour reads its diffs and Step Diff Links from the persisted snapshots, never the modified worktree",
  { timeout: 20000 }, async () => {
    const { root, baseRef, ref } = changesFixture();
    // Local, uncommitted modifications that must not leak into the reading:
    // the persisted snapshots are the only version a diff Step displays
    // (ADR 0018, ADR 0043 — no silent substitution).
    writeFileSync(path.join(root, "src", "example.ts"), "WRONG WORKTREE CONTENT\n");
    writeFileSync(path.join(root, "src", "new.ts"), "WRONG RENAME CONTENT\n");
    writeFileSync(path.join(root, "src", "removed.ts"), "WRONG RESURRECTED CONTENT\n");
    rmSync(path.join(root, "src", "created.ts"));
    let server;
    try {
      server = await startServer(root);
      const opening = await server.client.callTool({ name: "show_codetour", arguments: {} });
      const id = opening.structuredContent?.selectedTourId;
      const read = async index => {
        const result = await server.client.callTool({
          name: "codetour_step", arguments: { tourId: id, stepIndex: index }
        });
        assert.notEqual(result.isError, true, "step " + index + " must not error");
        return result.structuredContent?.step;
      };
      const base7 = baseRef.slice(0, 7);
      const ref7 = ref.slice(0, 7);

      // The modified file: the complete unified diff of the two commits.
      const modified = await read(0);
      assert.equal(modified?.code?.kind, "diff");
      const rows = (modified?.code?.text ?? "").split("\n");
      assert.equal(rows[0], "diff --git a/src/example.ts b/src/example.ts");
      assert.ok(rows.includes("-const beta = 2;"), rows.join("\n"));
      assert.ok(rows.includes("+const beta = 22;"), rows.join("\n"));
      assert.ok(rows.includes("+const gamma = 3;"), rows.join("\n"));
      assert.doesNotMatch(modified?.code?.text ?? "", /WRONG WORKTREE CONTENT/);
      assert.deepEqual(modified?.code?.comparison, {
        baseFile: "src/example.ts", baseRef, file: "src/example.ts", ref
      });
      assert.equal(modified?.provenance, "Comparison " + base7 + " → " + ref7);
      assert.equal(modified?.target, "src/example.ts:2");
      assert.equal(modified?.description, "The modification.");
      // The Step Diff Link names the file and both commits, and its sides are
      // the materialised snapshots — the commits' bytes, not the worktree's.
      const link = modified?.diffLink;
      assert.equal(link?.kind, "ready");
      assert.equal(
        link?.label,
        "Step Diff Link — src/example.ts: base `" + base7 + "` → arrival `" + ref7 + "`"
      );
      assert.equal(link?.baseAbsent, false);
      assert.equal(link?.arrivalAbsent, false);
      assert.equal(link?.targetUrl, link?.arrivalUrl);
      assert.equal(
        link?.command,
        "Native diff: `codetour --internal-open-step-diff .tours/changes.tour 1`"
      );
      const pair = base7 + ".." + ref7;
      const arrivalPath = fileURLToPath(link?.arrivalUrl ?? "");
      assert.ok(
        arrivalPath.endsWith(path.join(pair, "arrival", "src", "example.ts")),
        arrivalPath
      );
      assert.equal(readFileSync(arrivalPath, "utf8"),
        "const alpha = 1;\nconst beta = 22;\nconst gamma = 3;\n");
      const basePath = fileURLToPath(link?.baseUrl ?? "");
      assert.ok(basePath.endsWith(path.join(pair, "base", "src", "example.ts")), basePath);
      assert.equal(readFileSync(basePath, "utf8"), "const alpha = 1;\nconst beta = 2;\n");

      // The created file: every line an addition, the empty base side named.
      const created = await read(1);
      assert.equal(created?.code?.kind, "diff");
      assert.match(created?.code?.text ?? "", /--- \/dev\/null/);
      assert.match(created?.code?.text ?? "", /\+export const created = true;/);
      assert.doesNotMatch(created?.code?.text ?? "", /WRONG/);
      assert.equal(created?.diffLink?.baseAbsent, true);
      assert.equal(created?.diffLink?.arrivalAbsent, false);
      assert.match(created?.diffLink?.label ?? "", / — created in the arrival commit$/);
      assert.equal(created?.description, "The creation.");

      // The deleted file: every line a deletion, the empty arrival side named,
      // and the link opening the side that exists.
      const deleted = await read(2);
      assert.equal(deleted?.code?.kind, "diff");
      assert.match(deleted?.code?.text ?? "", /\+\+\+ \/dev\/null/);
      assert.match(deleted?.code?.text ?? "", /-const removed = 1;/);
      assert.doesNotMatch(deleted?.code?.text ?? "", /WRONG RESURRECTED CONTENT/);
      assert.equal(deleted?.diffLink?.arrivalAbsent, true);
      assert.equal(deleted?.diffLink?.targetUrl, deleted?.diffLink?.baseUrl);
      assert.match(deleted?.diffLink?.label ?? "", / — absent from the arrival commit$/);
      assert.equal(
        readFileSync(fileURLToPath(deleted?.diffLink?.baseUrl ?? ""), "utf8"),
        "const removed = 1;\n"
      );
      assert.equal(deleted?.description, "The deletion.");

      // The renamed file: one diff of both declared paths, each side read at
      // its own path in its own commit.
      const renamed = await read(3);
      assert.equal(renamed?.code?.kind, "diff");
      const renamedRows = (renamed?.code?.text ?? "").split("\n");
      assert.equal(renamedRows[0], "diff --git a/src/old.ts b/src/new.ts");
      assert.ok(renamedRows.includes("rename from src/old.ts"), renamedRows.join("\n"));
      assert.ok(renamedRows.includes("rename to src/new.ts"), renamedRows.join("\n"));
      assert.ok(renamedRows.includes("+const after = 2;"), renamedRows.join("\n"));
      assert.doesNotMatch(renamed?.code?.text ?? "", /WRONG RENAME CONTENT/);
      assert.deepEqual(renamed?.code?.comparison, {
        baseFile: "src/old.ts", baseRef, file: "src/new.ts", ref
      });
      assert.equal(
        readFileSync(fileURLToPath(renamed?.diffLink?.baseUrl ?? ""), "utf8"),
        "const before = 1;\n"
      );
      assert.equal(
        readFileSync(fileURLToPath(renamed?.diffLink?.arrivalUrl ?? ""), "utf8"),
        "const before = 1;\nconst after = 2;\n"
      );
      assert.equal(renamed?.description, "The rename.");
    } finally {
      await server?.client.close().catch(() => {});
      server?.child.kill();
      rmSync(root, { force: true, recursive: true });
    }
  });

test("an inaccessible commit is reported as unavailable, never substituted, and the description stays",
  { timeout: 20000 }, async () => {
    const { root, baseRef } = changesFixture();
    // The Tour names an arrival commit Git cannot read; the worktree holds a
    // file of the same name that must never be shown in its place (ADR 0043).
    const missing = "f".repeat(40);
    writeFileSync(path.join(root, ".tours", "broken.tour"), JSON.stringify({
      title: "Broken changes",
      baseRef,
      ref: missing,
      steps: [
        { title: "Modified", description: "The modification.", file: "src/example.ts", display: "diff" }
      ]
    }));
    let server;
    try {
      server = await startServer(root);
      const opening = await server.client.callTool({ name: "show_codetour", arguments: {} });
      // The broken Tour is discovered and listed; selecting it reads the
      // unavailable comparison rather than failing the whole reading.
      const tours = opening.structuredContent?.tours ?? [];
      const broken = tours.find(tour => tour.title === "Broken changes");
      assert.ok(broken, "the broken Tour is discovered: " + JSON.stringify(tours.map(t => t.title)));
      const result = await server.client.callTool({
        name: "codetour_step", arguments: { tourId: broken.id, stepIndex: 0 }
      });
      assert.notEqual(result.isError, true);
      const step = result.structuredContent?.step;
      const reason =
        "The comparison of src/example.ts between " + baseRef + " and " + missing +
        " is unavailable: Invalid persisted Git commit " + missing + ".";
      assert.equal(step?.code?.kind, "unavailable");
      assert.equal(step?.code?.diagnostic, reason);
      assert.equal(step?.code?.text, undefined, "no other version of the code is substituted");
      assert.doesNotMatch(JSON.stringify(step?.code ?? {}), /const alpha = 1;/);
      assert.equal(step?.provenance, "Code unavailable (" + missing.slice(0, 7) + " inaccessible)");
      assert.equal(step?.diffLink?.kind, "unavailable");
      assert.equal(step?.diffLink?.label, "Step Diff Link — " + reason);
      assert.equal(step?.diffLink?.targetUrl, undefined, "an unavailable comparison opens no link");
      assert.equal(step?.description, "The modification.");
    } finally {
      await server?.client.close().catch(() => {});
      server?.child.kill();
      rmSync(root, { force: true, recursive: true });
    }
  });

test("the step target carries a Host file URL the host adapter can open, and states the limit when it cannot",
  { timeout: 20000 }, async () => {
    const root = codeReadingFixture({
      title: "Targets",
      steps: [
        { title: "File", description: "A file target.", file: "src/first.ts", line: 3 },
        { title: "Missing", description: "A missing target.", file: "src/gone.ts", line: 1 },
        { title: "View", description: "A view target.", view: "explorer" },
        { title: "External", description: "A web URI.", uri: "https://example.com/doc" }
      ]
    });
    let server;
    try {
      server = await startServer(root);

      // The reading tools stay away from the model: the selection tool is
      // app-only and read-only, so everything below is reading without LLM.
      const tools = (await server.client.listTools()).tools;
      const selection = tools.find(t => t.name === "codetour_step");
      assert.deepEqual(selection?._meta?.ui?.visibility, ["app"]);
      assert.equal(selection?.annotations?.readOnlyHint, true);
      assert.equal(tools.find(t => t.name === "show_codetour")?._meta?.ui?.resourceUri, "ui://codetour/reader");

      const opening = await server.client.callTool({ name: "show_codetour", arguments: {} });
      const id = opening.structuredContent?.selectedTourId;
      const read = async index => {
        const result = await server.client.callTool({
          name: "codetour_step", arguments: { tourId: id, stepIndex: index }
        });
        assert.notEqual(result.isError, true, "step " + index + " must not error");
        return result.structuredContent?.step;
      };

      // An existing workspace file: the Host file URL of the target, its
      // anchor line travelling as the #L fragment the Host parses.
      const file = await read(0);
      assert.equal(typeof file?.targetUrl, "string");
      const url = file.targetUrl;
      assert.ok(url.startsWith("file://"), url);
      assert.ok(url.endsWith("#L3"), url);
      assert.equal(
        realpathSync(fileURLToPath(url.slice(0, url.indexOf("#")))),
        realpathSync(path.join(root, "src", "first.ts"))
      );

      // A missing file, a view and a non-file URI name no openable target:
      // the limit is stated, never a substituted target.
      const missing = await read(1);
      assert.equal(missing?.targetUrl, undefined);
      assert.equal(missing?.code?.diagnostic, "file not found");
      const view = await read(2);
      assert.equal(view?.targetUrl, undefined);
      assert.equal(view?.note, "action available only in VS Code");
      assert.equal(view?.description, "A view target.");
      const external = await read(3);
      assert.equal(external?.targetUrl, undefined);
      assert.equal(external?.note, "action available only in VS Code");

      // The bundled UI carries the surfaces these facts render into.
      const resource = await server.client.readResource({ uri: "ui://codetour/reader" });
      const html = resource.contents[0]?.text ?? "";
      for (const id of ["provenance", "note", "code", "diffLinkLabel", "openTarget"]) {
        assert.ok(html.includes(`id="${id}"`), "the bundle carries #" + id);
      }
    } finally {
      await server?.client.close().catch(() => {});
      server?.child.kill();
      rmSync(root, { force: true, recursive: true });
    }
  });
test("rich Markdown and embedded images reach the reader through the shared ADR 0007 pipeline", { timeout: 20000 }, async () => {
  // Ticket #466, criterion 1: headings, lists, links, code blocks and embedded
  // images on a real Tour, produced by the one shared rendering pipeline —
  // observed at the MCP seam, not through internal structures.
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-rich-"));
  let child;
  let client;
  try {
    execFileSync("git", ["init", "-q", root]);
    mkdirSync(path.join(root, ".tours"));
    mkdirSync(path.join(root, "images"));
    writeFileSync(path.join(root, "images", "tiny.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
    writeFileSync(path.join(root, ".tours", "rich.tour"), JSON.stringify({
      title: "Rich fixture",
      steps: [
        {
          title: "Rich step",
          description: [
            "# Overview",
            "",
            "First paragraph with [a link](https://example.com/docs).",
            "",
            "- First idea",
            "- Second idea",
            "",
            "```ts",
            "const answer = 42;",
            "```",
            "",
            "![Architecture](images/tiny.png)"
          ].join("\n"),
          file: "src/first.ts",
          line: 1
        },
        { title: "Plain step", description: "Second description", file: "src/second.ts", line: 2 }
      ]
    }));
    ({ child, client } = await startServer(root));

    const opened = await client.callTool({ name: "show_codetour", arguments: {} });
    assert.notEqual(opened.isError, true);
    const step = opened.structuredContent?.step;
    assert.equal(step?.title, "Rich step");

    const html = step?.descriptionHtml;
    assert.equal(typeof html, "string", "the reading carries the shared pipeline's sanitized HTML");
    assert.match(html, /<h1>Overview<\/h1>/, "headings render");
    assert.match(html, /<ul>/, "lists render");
    assert.match(html, /<li>First idea<\/li>/);
    assert.match(html, /<a[^>]+href="https:\/\/example\.com\/docs"/, "links render");
    assert.match(html, /<pre><code/, "code blocks render");
    assert.match(html, /const answer = 42;/);
    assert.match(html, /<img[^>]+src="data:image\/png;base64,/, "the embedded image is inlined as a data: URI");
    assert.match(html, /alt="Architecture"/);

    // The prepared Markdown stays available for text-only fallbacks.
    assert.match(step?.description ?? "", /!\[Architecture\]\(data:image\/png;base64,/);
  } finally {
    await client?.close().catch(() => {});
    child?.kill();
    rmSync(root, { force: true, recursive: true });
  }
});

test("dangerous markup is filtered and the served bundle loads nothing external", { timeout: 20000 }, async () => {
  // Ticket #466, criterion 2: scripts, attributes and dangerous URIs are
  // filtered by the shared sanitizer, and the bundle's own CSP allows no
  // external loading — observed through the official client, not internals.
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-hostile-"));
  let child;
  let client;
  try {
    execFileSync("git", ["init", "-q", root]);
    mkdirSync(path.join(root, ".tours"));
    writeFileSync(path.join(root, ".tours", "hostile.tour"), JSON.stringify({
      title: "Hostile fixture",
      steps: [
        {
          title: "Hostile step",
          description: [
            "# Safe heading",
            "",
            "<script>alert(1)</script>",
            "",
            "<img src=\"x\" onerror=\"alert(1)\">",
            "",
            "[Bad link](javascript:alert(1))",
            "",
            "<a href=\"javascript:alert(1)\">Bad raw link</a>",
            "",
            "Surviving text."
          ].join("\n"),
          file: "src/first.ts",
          line: 1
        }
      ]
    }));
    ({ child, client } = await startServer(root));

    const opened = await client.callTool({ name: "show_codetour", arguments: {} });
    assert.notEqual(opened.isError, true);
    const html = opened.structuredContent?.step?.descriptionHtml ?? "";
    assert.doesNotMatch(html, /<script|onerror=|href="javascript:/i, "scripts, event handlers and dangerous URI hrefs are filtered");
    assert.match(html, /<h1>Safe heading<\/h1>/, "filtering keeps the readable markup");
    assert.match(html, /Surviving text\./, "filtering keeps the readable text");

    // The served bundle declares a CSP that allows no external origin: the
    // single file inlines its script and styles, and images are data: URIs.
    const resource = await client.readResource({ uri: "ui://codetour/reader" });
    const bundle = resource.contents[0]?.text ?? "";
    const csp = bundle.match(/<meta[^>]+http-equiv="Content-Security-Policy"[^>]+content="([^"]+)"/i)?.[1];
    assert.ok(csp, "the bundle declares a Content-Security-Policy");
    assert.match(csp, /default-src 'none'/, "everything is denied by default");
    assert.match(csp, /img-src data:/, "images load from data: URIs only");
    assert.doesNotMatch(csp, /img-src[^;]*https?:/i, "no external image origin");
    assert.doesNotMatch(bundle, /<script[^>]+src="https?:/i, "no external script");
    assert.doesNotMatch(bundle, /<link[^>]+href="https?:/i, "no external stylesheet");

    // Scripts run under a fresh per-read nonce, never 'unsafe-inline': inline
    // event-handler attributes stay blocked by the CSP itself, so the bundle
    // keeps its script filtering even if the shared sanitizer ever regressed.
    const nonce = csp.match(/script-src 'nonce-([A-Za-z0-9_-]+)'/)?.[1];
    assert.ok(nonce, "script-src requires a nonce");
    assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/, "no unsafe-inline script source");
    assert.ok(
      bundle.includes(`<script type="module" crossorigin nonce="${nonce}">`),
      "the inlined module script carries the same nonce as the policy"
    );
  } finally {
    await client?.close().catch(() => {});
    child?.kill();
    rmSync(root, { force: true, recursive: true });
  }
});

test("an unavailable image leaves the text and navigation usable without a model call", { timeout: 20000 }, async () => {
  // Ticket #466, criterion 3. The reading path exposes only read-only
  // discovery/rendering tools and imports no agent or model client, so no
  // model call is possible in this flow; the test exercises the complete
  // read-and-navigate flow with no agent configured.
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-missing-image-"));
  let child;
  let client;
  try {
    execFileSync("git", ["init", "-q", root]);
    mkdirSync(path.join(root, ".tours"));
    writeFileSync(path.join(root, ".tours", "missing-image.tour"), JSON.stringify({
      title: "Missing image fixture",
      steps: [
        {
          title: "Step with missing image",
          description: [
            "# Before the image.",
            "",
            "![Ghost](images/missing.png)",
            "",
            "After the image."
          ].join("\n"),
          file: "src/first.ts",
          line: 1
        },
        { title: "Plain step", description: "Second description", file: "src/second.ts", line: 2 }
      ]
    }));
    // Deliberately no images/missing.png: the reference is unavailable.
    ({ child, client } = await startServer(root));

    const opened = await client.callTool({ name: "show_codetour", arguments: {} });
    assert.notEqual(opened.isError, true);
    const html = opened.structuredContent?.step?.descriptionHtml ?? "";
    assert.match(html, /could not be loaded/, "the shared compact warning replaces the image");
    assert.match(html, /Before the image\./, "the text before the image survives");
    assert.match(html, /After the image\./, "the text after the image survives");
    assert.doesNotMatch(html, /<img/, "no broken image element is emitted");

    // Navigation on the same reading still works, in both directions.
    const id = opened.structuredContent?.selectedTourId;
    const second = await client.callTool({
      name: "codetour_step", arguments: { tourId: id, stepIndex: 1 }
    });
    assert.notEqual(second.isError, true);
    assert.equal(second.structuredContent?.selectedIndex, 1);
    assert.equal(second.structuredContent?.step?.title, "Plain step");
    const back = await client.callTool({
      name: "codetour_step", arguments: { tourId: id, stepIndex: 0 }
    });
    assert.notEqual(back.isError, true);
    assert.equal(back.structuredContent?.selectedIndex, 0);
    assert.match(back.structuredContent?.step?.descriptionHtml ?? "", /could not be loaded/);
  } finally {
    await client?.close().catch(() => {});
    child?.kill();
    rmSync(root, { force: true, recursive: true });
  }
});
