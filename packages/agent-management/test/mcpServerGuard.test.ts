import { test } from "node:test";
import * as assert from "node:assert";
import type * as acp from "@agentclientprotocol/sdk";

import {
  CODETOUR_GRAPHICAL_MCP_SERVER_NAME,
  excludeGraphicalMcpServers,
  isGraphicalCodeTourMcpServer
} from "../src/mcpServerGuard";

/**
 * Ticket #461 (spec #457 decision 3): the graphical CodeTour reader server is
 * excluded from the MCP server configurations relayed to ACP agents, and every
 * other server is preserved unchanged. These tests pin the guard itself; the
 * relay through `session/new` is pinned at the wire in acpSession.test.ts.
 */

/** The graphical reader server, as a Host registers it (VSCODE.md). */
const graphicalStdio: acp.McpServer = {
  name: CODETOUR_GRAPHICAL_MCP_SERVER_NAME,
  command: "/usr/bin/node",
  args: ["/abs/path/experiments/mcp-apps/main.ts", "--stdio"],
  env: []
};

/** An unrelated third-party server a Host may relay beside the reader. */
const thirdPartyStdio: acp.McpServer = {
  name: "filesystem",
  command: "/usr/bin/node",
  args: ["/abs/path/fs-server.js"],
  env: [{ name: "ROOT", value: "/workspace" }]
};

const thirdPartyHttp: acp.McpServer = {
  type: "http",
  name: "remote-search",
  url: "https://mcp.example.com/search",
  headers: []
};

test("the graphical reader server is recognized by its canonical registration name", () => {
  assert.equal(isGraphicalCodeTourMcpServer(graphicalStdio), true);
  // The match is case-insensitive: a Host's spelling may differ in case.
  assert.equal(
    isGraphicalCodeTourMcpServer({ ...graphicalStdio, name: CODETOUR_GRAPHICAL_MCP_SERVER_NAME.toUpperCase() }),
    true
  );
});

test("other servers are not mistaken for the graphical reader", () => {
  assert.equal(isGraphicalCodeTourMcpServer(thirdPartyStdio), false);
  assert.equal(isGraphicalCodeTourMcpServer(thirdPartyHttp), false);
});

test("excluding the graphical server preserves every other server unchanged and in order", () => {
  const filtered = excludeGraphicalMcpServers([thirdPartyStdio, graphicalStdio, thirdPartyHttp]);
  assert.deepEqual(filtered, [thirdPartyStdio, thirdPartyHttp]);
  // Preservation is by reference, not a rebuild: nothing about the other
  // servers is rewritten.
  assert.equal(filtered[0], thirdPartyStdio);
  assert.equal(filtered[1], thirdPartyHttp);
});

test("a configuration of only graphical servers relays nothing", () => {
  assert.deepEqual(excludeGraphicalMcpServers([graphicalStdio]), []);
  assert.deepEqual(
    excludeGraphicalMcpServers([
      graphicalStdio,
      { ...graphicalStdio, name: CODETOUR_GRAPHICAL_MCP_SERVER_NAME.toLowerCase() }
    ]),
    []
  );
});

test("an empty or absent configuration relays nothing and never throws", () => {
  assert.deepEqual(excludeGraphicalMcpServers([]), []);
  assert.deepEqual(excludeGraphicalMcpServers(undefined), []);
});
