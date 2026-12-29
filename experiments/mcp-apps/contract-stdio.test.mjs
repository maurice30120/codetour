/**
 * Stdio transport contract tests of the CodeTour MCP App (ticket #463).
 *
 * VS Code connects to this server over stdio (see the `.mcp.json` template in
 * VSCODE.md), so the official-client contract pinned over Streamable HTTP in
 * contract.test.mjs is pinned here over the exact VS Code transport. These
 * are automated protocol tests: they are NOT a manual VS Code host
 * validation — the honest per-host matrix lives in VSCODE.md.
 *
 * Seams (spec #457 testing decision 1, ticket #463): tool discovery and
 * metadata, resource read, navigation on a real two-step Tour, restoration on
 * reopen, refusal without selection mutation, and the experimental
 * default-off model-opening fallback (spec #457 decision 4), and the declared
 * per-surface editor adapter with a real fake CLI process (ADR 0056).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

const packageDir = path.dirname(fileURLToPath(import.meta.url));

/** The real two-step Tour fixture the contract navigates (same as the HTTP suite). */
const twoStepTour = {
  title: "Protocol fixture",
  steps: [
    { title: "Beginning", description: "First description", file: "src/first.ts", line: 1 },
    { title: "Next", description: "Second description", file: "src/second.ts", line: 2 }
  ]
};

/** The identifier discovery assigns to a Tour file of the fixture workspace. */
function tourId(root, name) {
  const canonicalRoot = realpathSync.native(root);
  return pathToFileURL(path.join(canonicalRoot, ".tours", name)).toString();
}

/**
 * Boots the MCP App server on stdio — the transport VS Code uses — against a
 * real Git workspace fixture holding `tourFiles` (file name → Tour JSON, or
 * null for a workspace without any Tour), connects the official MCP client
 * through StdioClientTransport (which spawns and owns the server process) and
 * runs `fn({ client, root })`. `env` adds explicit server environment
 * variables (e.g. the experimental opt-in). Server, client and fixture are
 * always cleaned up. One shared seam for every stdio contract test (#463).
 */
async function withMcpAppServerStdio(tourFiles, fn, env = {}) {
  // Canonical spelling: the server resolves the workspace through its native
  // real path (macOS /private/... and the Windows long form, not an 8.3 alias).
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-stdio-")));
  let client;
  try {
    execFileSync("git", ["init", "-q", root]);
    if (tourFiles) {
      mkdirSync(path.join(root, ".tours"));
      for (const [name, tour] of Object.entries(tourFiles)) {
        writeFileSync(path.join(root, ".tours", name), JSON.stringify(tour));
      }
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "main.ts", "--stdio"],
      cwd: packageDir,
      env: { ...process.env, CODETOUR_WORKSPACE: root, ...env },
      stderr: "pipe"
    });
    let stderr = "";
    transport.stderr?.setEncoding("utf8");
    transport.stderr?.on("data", chunk => { stderr += chunk; });
    client = new Client({ name: "CodeTour stdio contract", version: "0.1.0" });
    try {
      await client.connect(transport);
    } catch (error) {
      throw new Error("Cannot connect MCP stdio server: " + String(error) + "\n" + stderr);
    }
    await fn({ client, root });
  } finally {
    await client?.close().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/**
 * The reading flow of the View since ticket #461: a user action opens the
 * reader (`show_codetour`, whose minimal result carries no reading data), then
 * the View fetches the current reading itself through the app-only
 * `codetour_reading` tool. Returns the reading result the View renders.
 */
async function openAndRead(client, sessionId) {
  const opened = await client.callTool({
    name: "show_codetour",
    arguments: sessionId ? { sessionId } : {}
  });
  assert.notEqual(opened.isError, true);
  // The opening result is the minimal acknowledgement (#461): the opaque
  // session identity, not reading data. The View fetches the reading itself
  // through the app-only codetour_reading tool (#464 explicit session).
  const id = opened.structuredContent?.sessionId;
  assert.ok(id, "the minimal opening returned a session identity");
  const reading = await client.callTool({ name: "codetour_reading", arguments: { sessionId: id } });
  assert.notEqual(reading.isError, true);
  return reading;
}

test("stdio transport discovers the same app tools, Entrypoints and UI resource as HTTP (ticket #463)", { timeout: 60000 }, async () => {
  await withMcpAppServerStdio({ "sample.tour": twoStepTour }, async ({ client }) => {
    const tools = (await client.listTools()).tools;
    assert.deepEqual(
      tools.map(tool => tool.name).sort(),
      ["codetour_agent", "codetour_ask", "codetour_close", "codetour_reading", "codetour_release", "codetour_review_ask", "codetour_review_comment", "codetour_review_comments", "codetour_step", "codetour_stop", "show_codetour"],
      "stdio discovers the complete reader catalogue"
    );
    for (const tool of tools) {
      assert.deepEqual(tool._meta?.ui?.visibility, ["app"], tool.name + " is app-only by default");
      if (tool.name !== "show_codetour") {
        assert.equal(tool._meta?.ui?.entrypoints, undefined, tool.name + " declares no Entrypoint");
      }
    }
    const opening = tools.find(t => t.name === "show_codetour");
    const selection = tools.find(t => t.name === "codetour_step");
    const reading = tools.find(t => t.name === "codetour_reading");
    assert.ok(opening, "show_codetour is discovered over stdio");
    assert.ok(selection, "codetour_step is discovered over stdio");
    // Ticket #461: the View's own data tool is discovered too, and app-only.
    assert.ok(reading, "codetour_reading is discovered over stdio");
    assert.deepEqual(reading._meta?.ui?.visibility, ["app"]);
    assert.equal(reading._meta?.ui?.entrypoints, undefined);
    assert.equal(opening._meta?.ui?.resourceUri, "ui://codetour/reader");
    assert.deepEqual(opening._meta?.ui?.entrypoints, [{ type: "global" }, { type: "thread" }]);
    assert.deepEqual(opening._meta?.ui?.visibility, ["app"]);
    assert.deepEqual(selection._meta?.ui?.visibility, ["app"]);
    assert.equal(selection._meta?.ui?.resourceUri, "ui://codetour/reader");
    assert.equal(selection._meta?.ui?.entrypoints, undefined);

    // The same self-contained bundle is served over stdio, with its CSP and
    // per-read script nonce intact (ticket #466 behavior on the VS Code transport).
    const resource = await client.readResource({ uri: "ui://codetour/reader" });
    assert.equal(resource.contents[0]?.mimeType, RESOURCE_MIME_TYPE);
    const html = resource.contents[0]?.text ?? "";
    assert.match(html, /CodeTour MCP App/);
    const csp = html.match(/<meta[^>]+http-equiv="Content-Security-Policy"[^>]+content="([^"]+)"/i)?.[1];
    assert.ok(csp, "the bundle declares a Content-Security-Policy over stdio");
    assert.match(csp, /default-src 'none'/);
    const nonce = csp.match(/script-src 'nonce-([A-Za-z0-9_-]+)'/)?.[1];
    assert.ok(nonce, "script-src requires a nonce over stdio");
    assert.ok(
      html.includes(`<script type="module" crossorigin nonce="${nonce}">`),
      "the inlined module script carries the same nonce as the policy over stdio"
    );
  });
});

test("stdio transport navigates a real two-step Tour, restores the selection on reopen and refuses invalid steps without mutation (ticket #463)", { timeout: 60000 }, async () => {
  await withMcpAppServerStdio({ "sample.tour": twoStepTour }, async ({ client, root }) => {
    // Opening on a user action selects the first Tour's first step; the View
    // fetches the reading itself through the app-only codetour_reading tool (#461).
    const first = await openAndRead(client);
    const id = first.structuredContent?.selectedTourId;
    const sessionId = first.structuredContent?.sessionId;
    assert.equal(id, tourId(root, "sample.tour"));
    assert.equal(first.structuredContent?.selectedIndex, 0);
    assert.equal(first.structuredContent?.step?.title, "Beginning");
    // Since ticket #468 the target is the Tour Anchor spelled by the shared
    // display decision, anchor line included (same assertion as the HTTP suite).
    assert.equal(first.structuredContent?.step?.target, "src/first.ts:1");

    // Next, then Previous: quick navigation without any model involved.
    const second = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 1 }
    });
    assert.notEqual(second.isError, true);
    assert.equal(second.structuredContent?.selectedIndex, 1);
    assert.equal(second.structuredContent?.step?.title, "Next");
    assert.equal(second.structuredContent?.step?.target, "src/second.ts:2");
    const previous = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 0 }
    });
    assert.notEqual(previous.isError, true);
    assert.equal(previous.structuredContent?.selectedIndex, 0);

    // Direct selection, then close and reopen the view presenting the same
    // session identity (ticket #464): the reading selection is restored, not
    // reset to the first step.
    const direct = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 1 }
    });
    assert.notEqual(direct.isError, true);
    const reopened = await openAndRead(client, sessionId);
    assert.equal(reopened.structuredContent?.selectedTourId, id);
    assert.equal(reopened.structuredContent?.selectedIndex, 1);
    assert.equal(reopened.structuredContent?.step?.title, "Next");

    // A refused step leaves the current selection intact on stdio too.
    const missing = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 123 }
    });
    assert.equal(missing.isError, true);
    const afterMissing = await openAndRead(client, sessionId);
    assert.equal(afterMissing.structuredContent?.selectedTourId, id);
    assert.equal(afterMissing.structuredContent?.selectedIndex, 1);
    assert.equal(afterMissing.structuredContent?.step?.title, "Next");
  });
});

test("the experimental model-opening fallback stays off by default on stdio (ticket #463)", { timeout: 60000 }, async () => {
  // No opt-in variable: the #460 app-only contract is unchanged.
  await withMcpAppServerStdio({ "sample.tour": twoStepTour }, async ({ client }) => {
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.find(t => t.name === "show_codetour")?._meta?.ui?.visibility, ["app"]);
    assert.deepEqual(tools.find(t => t.name === "codetour_step")?._meta?.ui?.visibility, ["app"]);
  });
  // Only the exact opt-in value "1" may enable the fallback; any other value
  // keeps the default app-only contract.
  await withMcpAppServerStdio({ "sample.tour": twoStepTour }, async ({ client }) => {
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.find(t => t.name === "show_codetour")?._meta?.ui?.visibility, ["app"]);
    assert.deepEqual(tools.find(t => t.name === "codetour_step")?._meta?.ui?.visibility, ["app"]);
  }, { CODETOUR_EXPERIMENTAL_MODEL_OPENING: "true" });
});

test("the experimental opt-in exposes only show_codetour to the model on stdio (ticket #463)", { timeout: 60000 }, async () => {
  // Spec #457 decision 4: where the Host offers no direct (Entrypoint)
  // opening, an explicitly activated experimental option may expose ONLY
  // show_codetour to the model. This is the fallback, not the default, and it
  // does not validate model-free opening.
  await withMcpAppServerStdio({ "sample.tour": twoStepTour }, async ({ client, root }) => {
    const tools = (await client.listTools()).tools;
    const opening = tools.find(t => t.name === "show_codetour");
    const selection = tools.find(t => t.name === "codetour_step");
    assert.deepEqual(opening?._meta?.ui?.visibility, ["model", "app"],
      "the opt-in makes show_codetour model-visible");
    // The same interface is kept: Entrypoints and the resource are unchanged.
    assert.deepEqual(opening?._meta?.ui?.entrypoints, [{ type: "global" }, { type: "thread" }]);
    assert.equal(opening?._meta?.ui?.resourceUri, "ui://codetour/reader");
    // Navigation stays app-only: the model never sees codetour_step.
    assert.deepEqual(selection?._meta?.ui?.visibility, ["app"]);
    assert.equal(selection?._meta?.ui?.entrypoints, undefined);
    assert.deepEqual(
      tools.map(tool => tool.name).sort(),
      ["codetour_agent", "codetour_ask", "codetour_close", "codetour_reading", "codetour_release", "codetour_review_ask", "codetour_review_comment", "codetour_review_comments", "codetour_step", "codetour_stop", "show_codetour"]
    );
    for (const tool of tools) {
      if (tool.name === "show_codetour") continue;
      assert.deepEqual(tool._meta?.ui?.visibility, ["app"], tool.name + " stays app-only under the opt-in");
      assert.equal(tool._meta?.ui?.entrypoints, undefined, tool.name + " declares no Entrypoint");
    }

    // Ticket #461: even under the opt-in, the model-called opening returns only
    // a minimal acknowledgement — no reading data and no structuredContent — so
    // the model gains nothing graphical from calling it. The reading reaches the
    // View alone, through the app-only codetour_reading tool.
    const opened = await client.callTool({ name: "show_codetour", arguments: {} });
    assert.notEqual(opened.isError, true);
    // The model-called opening returns only the opaque session identity — no
    // reading data — so the model gains nothing graphical (#461). The reading
    // reaches the View alone, through the app-only codetour_reading tool.
    const sessionId = opened.structuredContent?.sessionId;
    assert.ok(sessionId, "the model-called opening returns the session identity");
    assert.equal(opened.structuredContent?.selectedTourId, undefined, "the model-called opening leaks no reading data");
    assert.equal(opened.structuredContent?.step, undefined, "no step data in the model-called opening");
    const reading = await client.callTool({ name: "codetour_reading", arguments: { sessionId } });
    assert.notEqual(reading.isError, true);
    const id = reading.structuredContent?.selectedTourId;
    assert.equal(id, tourId(root, "sample.tour"));
    assert.equal(reading.structuredContent?.step?.title, "Beginning");
    // App-side navigation is unchanged under the opt-in.
    const next = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 1 }
    });
    assert.notEqual(next.isError, true);
    assert.equal(next.structuredContent?.selectedIndex, 1);
    assert.equal(next.structuredContent?.step?.title, "Next");
  }, { CODETOUR_EXPERIMENTAL_MODEL_OPENING: "1" });
});

test("stdio opens the current target through the declared VS Code CLI adapter", { timeout: 60000 }, async () => {
  const adapter = JSON.stringify({
    type: "vscode-cli",
    command: process.execPath,
    args: ["fake-editor.cjs", "--goto"]
  });
  await withMcpAppServerStdio({ "sample.tour": twoStepTour }, async ({ client, root }) => {
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src", "first.ts"), "export const first = 1;\n");
    writeFileSync(path.join(root, "src", "second.ts"), "export const second = 2;\n");
    writeFileSync(path.join(root, "fake-editor.cjs"),
      "const fs = require('node:fs');\n" +
      "const path = require('node:path');\n" +
      "fs.writeFileSync(path.join(process.cwd(), 'editor.json'), JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\n"
    );

    const tools = (await client.listTools()).tools;
    const open = tools.find(tool => tool.name === "codetour_open");
    assert.deepEqual(open?._meta?.ui?.visibility, ["app"]);
    assert.equal(open?._meta?.ui?.entrypoints, undefined);
    const reading = await openAndRead(client);
    assert.equal(reading.structuredContent?.editorOpen, true);
    assert.equal(JSON.stringify(reading).includes(process.execPath), false, "the trusted command stays server-side");
    const sessionId = reading.structuredContent?.sessionId;
    const result = await client.callTool({
      name: "codetour_open",
      arguments: {
        sessionId,
        revision: reading.structuredContent?.revision,
        target: "target"
      }
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const invocation = JSON.parse(readFileSync(path.join(root, "editor.json"), "utf8"));
    assert.deepEqual(invocation.argv, [
      "--goto",
      `${realpathSync.native(path.join(root, "src", "first.ts"))}:1`
    ]);
    assert.equal(invocation.cwd, root);
  }, { CODETOUR_EDITOR_ADAPTER: adapter });
});
