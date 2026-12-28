/**
 * Real MCP protocol smoke test of the single CodeTour MCP App.
 * Uses the official MCP v2 Client and Streamable HTTP transport.
 * Browser rendering itself is tested with upstream ext-apps/basic-host.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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
