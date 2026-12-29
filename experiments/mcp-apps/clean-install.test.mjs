/**
 * Clean-install build gate for the CodeTour MCP App (ticket #459).
 *
 * Seam: the experiment's documented npm entry points, observed through the
 * official MCP client. From a tree with NO pre-existing build artifacts,
 * `npm run build` must compile every transitive workspace package the server
 * imports (codetour-description-renderer and codetour-agent-management)
 * before the UI bundle, and the server must then boot and answer discovery
 * and resource reads. This guards the build-order invariant a clean checkout
 * and the CI mcp-apps job rely on: the server imports production TypeScript
 * whose `codetour-*` imports resolve to each package's built `dist/`.
 *
 * The test deletes packages/*\/dist and experiments/mcp-apps/dist, so run it
 * in a dedicated job, not beside suites that reuse those artifacts.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(packageDir, "..", "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const artifactDirs = [
  path.join(repoRoot, "packages", "description-renderer", "dist"),
  path.join(repoRoot, "packages", "agent-management", "dist"),
  path.join(packageDir, "dist")
];
const artifacts = [
  path.join(repoRoot, "packages", "description-renderer", "dist", "src", "index.js"),
  path.join(repoRoot, "packages", "agent-management", "dist", "src", "index.js"),
  path.join(packageDir, "dist", "mcp-app.html")
];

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
async function connectEventually(url, logs, child) {
  let latest;
  for (let attempt = 0; attempt < 20; attempt++) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `MCP HTTP server exited before ready (${child.exitCode ?? child.signalCode})\n${logs()}`
      );
    }
    const client = new Client({ name: "CodeTour clean-install smoke", version: "0.1.0" });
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

test("clean install: the build compiles transitive workspace packages before the server starts",
  { timeout: 600000 }, async () => {
    // Precondition: no pre-existing artifacts anywhere the server resolves.
    for (const dir of artifactDirs) rmSync(dir, { recursive: true, force: true });
    for (const file of artifacts) {
      assert.equal(existsSync(file), false, "precondition: " + file + " must be absent");
    }

    // The documented build entry point, run from the experiment directory.
    // Windows cannot spawn npm.cmd without a shell; the command is a fixed
    // string with no interpolated input.
    const build = spawnSync(npm, ["run", "build"], {
      cwd: packageDir, encoding: "utf8", shell: process.platform === "win32"
    });
    assert.equal(build.status, 0,
      "npm run build failed on a clean tree:\n" + (build.stdout ?? "") + "\n" + (build.stderr ?? ""));

    for (const file of artifacts) {
      assert.ok(existsSync(file), "npm run build must produce " + file + " from a clean tree");
    }

    // The server boots from those artifacts alone and answers the official client.
    const port = await unusedPort();
    let child;
    let closed;
    let client;
    let stderr = "";
    try {
      child = spawn(process.execPath, ["--import", "tsx", "main.ts", "--http"], {
        cwd: packageDir,
        env: { ...process.env, PORT: String(port), CODETOUR_WORKSPACE: repoRoot },
        stdio: ["ignore", "ignore", "pipe"]
      });
      closed = new Promise(resolve => child.once("close", resolve));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", chunk => { stderr += chunk; });
      const url = await waitForListening(child, () => stderr);
      client = await connectEventually(url, () => stderr, child);

      const tools = (await client.listTools()).tools;
      assert.deepEqual(
        tools.map(tool => tool.name).sort(),
        ["codetour_agent", "codetour_ask", "codetour_close", "codetour_reading", "codetour_release", "codetour_review_ask", "codetour_review_comment", "codetour_review_comments", "codetour_step", "codetour_stop", "show_codetour"],
        "the clean-install launch discovers the complete reader catalogue"
      );
      for (const tool of tools) {
        assert.deepEqual(tool._meta?.ui?.visibility, ["app"], tool.name + " is app-only");
        if (tool.name !== "show_codetour") {
          assert.equal(tool._meta?.ui?.entrypoints, undefined, tool.name + " declares no Entrypoint");
        }
      }

      const resource = await client.readResource({ uri: "ui://codetour/reader" });
      assert.equal(resource.contents[0]?.mimeType, RESOURCE_MIME_TYPE);
      assert.match(resource.contents[0]?.text ?? "", /CodeTour MCP App/);
    } finally {
      await client?.close().catch(() => {});
      if (child) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await closed;
      }
    }
  });
