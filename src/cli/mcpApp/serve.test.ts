import { test } from "node:test";
import * as assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  Client,
  LATEST_PROTOCOL_VERSION,
  StreamableHTTPClientTransport
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { ACP_AGENT_CHILD_ENV } from "codetour-agent-management";
import { MCP_APP_LOOPBACK_HOST, startMcpAppHttpServer } from "./serve";

/**
 * `codetour mcp-app serve`, launched the way a Host launches it: the shipped
 * CLI bundle, an explicit local transport, and the official MCP client
 * (ticket #471).
 *
 * The experiment's contract test (experiments/mcp-apps/contract.test.mjs)
 * proves the protocol content from a development checkout through `tsx`; this
 * suite proves the command a Host actually runs from the bundle — that the
 * subcommand exists in dist/cli.js, that the single-file UI ships next to it,
 * that standard output carries protocol bytes and nothing else, that the HTTP
 * transport binds the loopback interface only, and that the server goes away
 * when its Host closes the channel.
 */

/** The bundle the standalone archive ships: `dist/cli.js`. */
const cli = path.resolve(__dirname, "../../../cli.js");

/** A real Git workspace with one two-step Tour, as a Host would open it. */
function workspace(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-serve-"));
  spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" });
  mkdirSync(path.join(root, ".tours"));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "first.ts"), "export const first = 1;\n");
  writeFileSync(path.join(root, "src", "second.ts"), "export const second = 2;\n");
  writeFileSync(
    path.join(root, ".tours", "sample.tour"),
    JSON.stringify({
      title: "Protocol fixture",
      steps: [
        { title: "Beginning", description: "First description", file: "src/first.ts", line: 1 },
        { title: "Next", description: "Second description", file: "src/second.ts", line: 2 }
      ]
    })
  );
  return root;
}

/** The Host's environment: the workspace it opened, named explicitly. */
function envWith(workspaceRoot: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.CODETOUR_WORKSPACE = workspaceRoot;
  return env;
}

/** The reading the tools project into structuredContent, as the UI reads it. */
interface ReadingShape {
  sessionId?: string;
  revision?: number;
  selectedTourId?: string;
  selectedIndex?: number;
  step?: {
    title?: string;
    description?: string;
    descriptionHtml?: string;
    provenance?: string;
    code?: { kind?: string };
  } | null;
}

function readingOf(result: { structuredContent?: unknown }): ReadingShape {
  return (result.structuredContent ?? {}) as ReadingShape;
}

/**
 * The reading flow of the View since ticket #461: a user action opens the
 * reader (`show_codetour`, whose minimal result carries no reading data), then
 * the View fetches the current reading itself through the app-only
 * `codetour_reading` tool. Returns the reading the View renders.
 */
async function openAndRead(client: Client, sessionId?: string): Promise<ReadingShape> {
  const opened = await client.callTool({
    name: "show_codetour",
    arguments: sessionId ? { sessionId } : {}
  });
  assert.notEqual(opened.isError, true);
  // The opening result is the minimal acknowledgement (#461): the opaque
  // session identity, not reading data. The reading is fetched through the
  // app-only codetour_reading tool, presenting that identity (#464).
  const id = (opened.structuredContent as { sessionId?: string } | undefined)?.sessionId;
  assert.ok(id, "the minimal opening returned a session identity");
  const reading = await client.callTool({ name: "codetour_reading", arguments: { sessionId: id } });
  assert.notEqual(reading.isError, true);
  return readingOf(reading);
}

/** The text of a resource's first content item (the UI is always text/html). */
function resourceTextOf(resource: { contents?: unknown }): { mimeType?: string; text: string } {
  const content = ((resource.contents ?? []) as { mimeType?: string; text?: string }[])[0];
  return { mimeType: content?.mimeType, text: content?.text ?? "" };
}

function uiOf(tool: { _meta?: unknown } | undefined): {
  resourceUri?: string;
  visibility?: string[];
  entrypoints?: { type?: string }[];
} | undefined {
  return (tool?._meta as {
    ui?: { resourceUri?: string; visibility?: string[]; entrypoints?: { type?: string }[] };
  } | undefined)?.ui;
}

/** Reads a child process's standard error while its standard output is the wire. */
function collect(stream: NodeJS.ReadableStream): () => string {
  let text = "";
  stream.setEncoding("utf8");
  stream.on("data", chunk => {
    text += chunk;
  });
  return () => text;
}

/** The exit code after stdio closes, under a deadline: a hung server fails one test. */
function exitOf(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("the server did not exit when its Host closed the channel")),
      15_000
    );
    child.once("close", code => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

interface JsonRpcResponse {
  id?: number;
  result?: { serverInfo?: { name?: string } };
  error?: unknown;
}

/** The first JSON-RPC response with this id on an NDJSON stream, under a deadline. */
function readResponse(stream: NodeJS.ReadableStream, id: number): Promise<JsonRpcResponse> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no initialize response on stdout")), 10_000);
    let buffer = "";
    stream.setEncoding("utf8");
    stream.on("data", chunk => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line.trim()) continue;
        try {
          const message = JSON.parse(line) as JsonRpcResponse;
          if (message.id === id) {
            clearTimeout(timer);
            resolve(message);
            return;
          }
        } catch {
          // Not a JSON line: stdout hygiene is asserted separately.
        }
      }
    });
  });
}

async function unusedPort(): Promise<number> {
  const net = createServer();
  await new Promise<void>(resolve => net.listen(0, "127.0.0.1", () => resolve()));
  const port = (net.address() as AddressInfo).port;
  await new Promise<void>(resolve => net.close(() => resolve()));
  return port;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function connectEventually(url: string, logs: () => string): Promise<Client> {
  let latest: unknown;
  for (let attempt = 0; attempt < 40; attempt++) {
    const client = new Client({ name: "CodeTour MCP App serve test", version: "0.1.0" });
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

test("codetour mcp-app serve --stdio answers the official MCP client from the shipped bundle",
  { timeout: 60_000 }, async () => {
    const root = workspace();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli, "mcp-app", "serve", "--stdio"],
      env: envWith(root),
      stderr: "pipe",
      cwd: root
    });
    const diagnostics = collect(transport.stderr! as unknown as NodeJS.ReadableStream);
    const client = new Client({ name: "codetour-mcp-app-serve-test", version: "0.1.0" });
    try {
      await client.connect(transport);

      const tools = (await client.listTools()).tools;
      // The reading-only exception of ADR 0038: the reader tools and no
      // generation tool is served. Ticket #461 added the View's own app-only
      // data tool (codetour_reading) beside the opening and navigation tools;
      // ticket #465 added the app-only conversation tools (codetour_ask,
      // codetour_stop, codetour_close), and review-sync added codetour_release
      // for technical release without ReadingSession disposal; ticket #469 added the app-only review
      // comment tools (codetour_review_comments, codetour_review_comment,
      // codetour_review_ask); the spec #457 follow-up added the app-only
      // agent picker (codetour_agent).
      assert.deepEqual(
        tools.map(tool => tool.name).sort(),
        [
          "codetour_agent",
          "codetour_ask",
          "codetour_close",
          "codetour_reading",
          "codetour_release",
          "codetour_review_ask",
          "codetour_review_comment",
          "codetour_review_comments",
          "codetour_step",
          "codetour_stop",
          "show_codetour"
        ]
      );
      const opening = tools.find(tool => tool.name === "show_codetour");
      const selection = tools.find(tool => tool.name === "codetour_step");
      const reading = tools.find(tool => tool.name === "codetour_reading");
      assert.equal(uiOf(opening)?.resourceUri, "ui://codetour/reader");
      // Ticket #460 ships in the bundle too: the opening tool is app-only
      // with global and thread Entrypoints, so the model neither sees nor
      // calls it — the reader opens on a user action from the Host's own UI.
      assert.deepEqual(uiOf(opening)?.visibility, ["app"]);
      assert.deepEqual(uiOf(opening)?.entrypoints, [{ type: "global" }, { type: "thread" }]);
      assert.deepEqual(uiOf(selection)?.visibility, ["app"]);
      assert.deepEqual(uiOf(reading)?.visibility, ["app"]);
      assert.equal(uiOf(reading)?.entrypoints, undefined);
      // Ticket #465: the conversation tools stay app-only with no Entrypoint,
      // so the model neither sees nor calls them. Ticket #469: the review
      // comment tools stay app-only too. Spec #457 follow-up: the agent
      // picker stays app-only too.
      for (const name of [
        "codetour_agent",
        "codetour_ask",
        "codetour_stop",
        "codetour_close",
        "codetour_release",
        "codetour_review_comments",
        "codetour_review_comment",
        "codetour_review_ask"
      ]) {
        const tool = tools.find(candidate => candidate.name === name);
        assert.ok(tool, name + " ships in the bundle");
        assert.deepEqual(uiOf(tool)?.visibility, ["app"], name + " stays app-only");
        assert.equal(uiOf(tool)?.resourceUri, "ui://codetour/reader");
        assert.equal(uiOf(tool)?.entrypoints, undefined, name + " declares no Entrypoint");
      }

      // The single-file UI ships next to the bundle and is served as the resource.
      const resource = await client.readResource({ uri: "ui://codetour/reader" });
      const resourceContent = resourceTextOf(resource);
      assert.equal(resourceContent.mimeType, RESOURCE_MIME_TYPE);
      assert.match(resourceContent.text, /CodeTour MCP App/);
      // Ticket #466 ships in the bundle too: the served UI carries its CSP
      // with a fresh per-read nonce stamped on the inlined module script.
      assert.doesNotMatch(resourceContent.text, /__CSP_NONCE__/);
      const nonce = /script-src 'nonce-([A-Za-z0-9_-]+)'/.exec(resourceContent.text)?.[1];
      assert.ok(nonce, "script-src requires a nonce");
      assert.ok(
        resourceContent.text.includes(`<script type="module" crossorigin nonce="${nonce}">`),
        "the inlined module script carries the same nonce as the policy"
      );

      const opened = await openAndRead(client);
      const sessionId = opened.sessionId;
      assert.equal(typeof sessionId, "string", "the opening issues the reading-session identity (ticket #464)");
      assert.equal(typeof opened.selectedTourId, "string");
      assert.equal(opened.step?.title, "Beginning");
      // Ticket #468 ships in the bundle too: the step carries the shared Step
      // Context resolution and the Code Provenance of the displayed version.
      assert.equal(opened.step?.code?.kind, "code");
      assert.equal(typeof opened.step?.provenance, "string");
      assert.ok((opened.step?.provenance ?? "").length > 0);

      const second = await client.callTool({
        name: "codetour_step",
        arguments: { sessionId, tourId: opened.selectedTourId, stepIndex: 1 }
      });
      assert.notEqual(second.isError, true);
      const navigated = readingOf(second);
      assert.equal(navigated.selectedIndex, 1);
      assert.equal(navigated.step?.title, "Next");
      assert.equal(navigated.step?.description, "Second description");
      // Tickets #466/#467 ship in the bundle too: the step carries the
      // sanitized HTML of the shared ADR 0007 pipeline beside the Markdown.
      assert.match(navigated.step?.descriptionHtml ?? "", /Second description/);

      // A refused Step leaves the current selection intact (ticket #459).
      const missing = await client.callTool({
        name: "codetour_step",
        arguments: { sessionId, tourId: opened.selectedTourId, stepIndex: 123 }
      });
      assert.equal(missing.isError, true);
      const afterMissing = await openAndRead(client, sessionId);
      assert.equal(afterMissing.selectedTourId, opened.selectedTourId);
      assert.equal(afterMissing.selectedIndex, 1);

      assert.equal(diagnostics(), "", "a healthy stdio session writes no diagnostic");
    } finally {
      await client.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });

test("the experimental model-opening opt-in is default-off in the shipped bundle (ticket #463)",
  { timeout: 60_000 }, async () => {
    const root = workspace();
    // The explicit opt-in exposes ONLY show_codetour to the model;
    // codetour_step stays app-only, so step navigation remains model-free.
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli, "mcp-app", "serve", "--stdio"],
      env: { ...envWith(root), CODETOUR_EXPERIMENTAL_MODEL_OPENING: "1" },
      stderr: "pipe",
      cwd: root
    });
    const client = new Client({ name: "codetour-mcp-app-optin-test", version: "0.1.0" });
    try {
      await client.connect(transport);
      const tools = (await client.listTools()).tools;
      assert.deepEqual(
        tools.map(tool => tool.name).sort(),
        [
          "codetour_agent",
          "codetour_ask",
          "codetour_close",
          "codetour_reading",
          "codetour_release",
          "codetour_review_ask",
          "codetour_review_comment",
          "codetour_review_comments",
          "codetour_step",
          "codetour_stop",
          "show_codetour"
        ]
      );
      const opening = tools.find(tool => tool.name === "show_codetour");
      const selection = tools.find(tool => tool.name === "codetour_step");
      assert.deepEqual(uiOf(opening)?.visibility, ["model", "app"]);
      assert.deepEqual(uiOf(selection)?.visibility, ["app"]);
      assert.deepEqual(uiOf(opening)?.entrypoints, [{ type: "global" }, { type: "thread" }]);
      for (const tool of tools) {
        if (tool.name === "show_codetour") continue;
        assert.deepEqual(uiOf(tool)?.visibility, ["app"], tool.name + " stays app-only under the opt-in");
        assert.equal(uiOf(tool)?.entrypoints, undefined, tool.name + " declares no Entrypoint");
      }
    } finally {
      await client.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });

test("codetour mcp-app serve --stdio exits when the Host closes the channel",
  { timeout: 30_000 }, async () => {
    const root = workspace();
    const child = spawn(process.execPath, [cli, "mcp-app", "serve", "--stdio"], {
      cwd: root,
      env: envWith(root),
      stdio: ["pipe", "pipe", "pipe"]
    });
    const diagnostics = collect(child.stderr!);
    try {
      // One raw JSON-RPC initialize on the NDJSON stdio binding: standard
      // output must carry protocol bytes and nothing else.
      child.stdin!.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "raw-host", version: "0.1.0" }
        }
      }) + "\n");
      const response = await readResponse(child.stdout!, 1);
      assert.equal(response.error, undefined);
      assert.equal(response.result?.serverInfo?.name, "codetour");
      assert.equal(diagnostics(), "", "a healthy session writes no diagnostic");
    } finally {
      // The Host closes the channel; the server owns nothing to keep alive.
      child.stdin!.end();
    }
    assert.equal(await exitOf(child), 0, "the server exits once the channel is closed");
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

test("the HTTP transport binds the loopback interface only", { timeout: 30_000 }, async () => {
  // No public server (ticket #471): the bind host is the IPv4 loopback, and
  // the module offers no way to name another interface.
  assert.equal(MCP_APP_LOOPBACK_HOST, "127.0.0.1");
  const server = startMcpAppHttpServer({
    port: 0,
    // The stub carries the built bundle's module-script shape: the server
    // stamps the per-read CSP nonce on that tag and fails closed without it.
    loadReaderHtml: async () =>
      "<!doctype html><title>CodeTour MCP App</title><script type=\"module\" crossorigin></script>"
  });
  try {
    await new Promise<void>(resolve => server.once("listening", () => resolve()));
    const address = server.address() as AddressInfo;
    assert.equal(address.address, "127.0.0.1");

    // The official client reads the resource over this loopback server.
    const client = new Client({ name: "codetour-loopback-test", version: "0.1.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`))
      );
      const resource = await client.readResource({ uri: "ui://codetour/reader" });
      const resourceContent = resourceTextOf(resource);
      assert.equal(resourceContent.mimeType, RESOURCE_MIME_TYPE);
      assert.match(resourceContent.text, /CodeTour MCP App/);
    } finally {
      await client.close().catch(() => {});
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("codetour mcp-app serve --http serves the official client on loopback",
  { timeout: 60_000 }, async () => {
    const root = workspace();
    const port = await unusedPort();
    const child = spawn(
      process.execPath,
      [cli, "mcp-app", "serve", "--http", "--port", String(port)],
      { cwd: root, env: envWith(root), stdio: ["ignore", "ignore", "pipe"] }
    );
    const closed = once(child, "close");
    const diagnostics = collect(child.stderr!);
    let client: Client | undefined;
    try {
      client = await connectEventually(`http://127.0.0.1:${port}/mcp`, diagnostics);
      const resource = await client.readResource({ uri: "ui://codetour/reader" });
      const resourceContent = resourceTextOf(resource);
      assert.equal(resourceContent.mimeType, RESOURCE_MIME_TYPE);
      assert.match(resourceContent.text, /CodeTour MCP App/);
      const first = await openAndRead(client);
      assert.equal(first.step?.title, "Beginning");
    } finally {
      await client?.close().catch(() => {});
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

test("codetour mcp-app serve refuses a missing or ambiguous transport", () => {
  const root = workspace();
  try {
    for (const args of [
      ["mcp-app", "serve"],
      ["mcp-app", "serve", "--stdio", "--http"]
    ]) {
      const result = spawnSync(process.execPath, [cli, ...args], {
        cwd: root, encoding: "utf8", env: envWith(root)
      });
      assert.notEqual(result.status, 0, args.join(" "));
      assert.match(result.stderr, /--stdio or --http/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("codetour mcp-app serve refuses to start under the ACP-agent child marker",
  { timeout: 60_000 }, async () => {
    // Spec #457 follow-up to #461 (defense in depth): every ACP agent CodeTour
    // launches carries the child marker, so a reader server an agent discovered
    // and spawned itself — outside the #461 relay guard's reach, under any
    // registration name — inherits the marker and refuses to start. The marker
    // name is the wire contract between processes: the imported constant is its
    // one owner, and this pin keeps the wire spelling honest.
    assert.equal(ACP_AGENT_CHILD_ENV, "CODETOUR_ACP_AGENT_CHILD");
    const root = workspace();
    try {
      const refused = spawnSync(process.execPath, [cli, "mcp-app", "serve", "--stdio"], {
        cwd: root,
        encoding: "utf8",
        timeout: 30_000,
        env: { ...envWith(root), [ACP_AGENT_CHILD_ENV]: "1" }
      });
      assert.notEqual(refused.status, 0, "the marked server refuses to start");
      assert.match(refused.stderr, /CODETOUR_ACP_AGENT_CHILD/, "the diagnostic names the marker");
      assert.equal(refused.stdout, "", "no protocol byte is served");

      // The refusal precedes transport dispatch, so the HTTP transport refuses
      // under the marker too: no port is ever bound, whatever the transport.
      const refusedHttp = spawnSync(
        process.execPath,
        [cli, "mcp-app", "serve", "--http", "--port", String(await unusedPort())],
        {
          cwd: root,
          encoding: "utf8",
          timeout: 30_000,
          env: { ...envWith(root), [ACP_AGENT_CHILD_ENV]: "1" }
        }
      );
      assert.notEqual(refusedHttp.status, 0, "the marked HTTP server refuses to start");
      assert.match(refusedHttp.stderr, /CODETOUR_ACP_AGENT_CHILD/);

      // The same spawn without the marker — a Host's own launch — serves
      // normally. The CLI self-stamps CODETOUR_CLI_ENTRY at every startup, so
      // this also pins that the entry stamp never triggers the refusal.
      const child = spawn(process.execPath, [cli, "mcp-app", "serve", "--stdio"], {
        cwd: root,
        env: envWith(root),
        stdio: ["pipe", "pipe", "pipe"]
      });
      const diagnostics = collect(child.stderr!);
      try {
        child.stdin!.write(JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: LATEST_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "raw-host", version: "0.1.0" }
          }
        }) + "\n");
        const response = await readResponse(child.stdout!, 1);
        assert.equal(response.error, undefined);
        assert.equal(response.result?.serverInfo?.name, "codetour");
      } finally {
        // The Host closes the channel; the server owns nothing to keep alive.
        child.stdin!.end();
      }
      assert.equal(await exitOf(child), 0, "the unmarked Host launch serves and exits cleanly");
      assert.equal(diagnostics(), "", "a healthy session writes no diagnostic");
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

test("codetour mcp-app serve --http refuses an invalid port", () => {
  const root = workspace();
  try {
    for (const port of ["notaport", "70000", "-1"]) {
      const result = spawnSync(
        process.execPath,
        [cli, "mcp-app", "serve", "--http", "--port", port],
        { cwd: root, encoding: "utf8", env: envWith(root) }
      );
      assert.notEqual(result.status, 0, port);
      assert.match(result.stderr, /valid TCP port/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
