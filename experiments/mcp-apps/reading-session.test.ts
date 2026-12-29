/**
 * Ticket #464 — one reading-session authority, verified from both interfaces.
 *
 * The ACP façade and the MCP App server are two adapters over the same
 * ReadingSessionManager (spec #457 decision 5). This test composes both in one
 * process over one manager and drives each through its own wire — the
 * repository's in-memory ACP Host and the official MCP client over a linked
 * in-memory transport — then asserts that a selection made through one
 * interface is the selection the other interface reads, revision included.
 *
 * Run with: npm run test:session (node --import tsx --test).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { ReadingSessionManager } from "../../src/cli/readingSession";
import { createCodeTourAppServer } from "./server";
import { connect, currentValueOf, openSession, workspace } from "../../src/test/acpHost";

const ARCHITECTURE = {
  title: "Architecture",
  description: "How the reader is built",
  steps: [
    { title: "Introduction", description: "Welcome.", file: "src/first.ts", line: 1 },
    { title: "The reader", description: "The reader loop.", file: "src/second.ts", line: 2 }
  ]
};

const CHANGES = {
  title: "Changes",
  description: "What the branch changes",
  steps: [{ title: "The diff", description: "The change.", file: "src/diff.ts", line: 3 }]
};

/** The official MCP client, connected in memory to an MCP App server. */
async function connectMcp(server: ReturnType<typeof createCodeTourAppServer>): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "cross-interface-test", version: "0.1.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

/** The reading fields this test asserts, from a tool result's structuredContent. */
interface ReadingContent {
  sessionId?: string;
  revision?: number;
  workspace?: string;
  selectedTourId?: string | null;
  selectedIndex?: number;
  step?: { title?: string } | null;
}

function contentOf(result: { structuredContent?: unknown }): ReadingContent {
  return (result.structuredContent ?? {}) as ReadingContent;
}

/**
 * Restores a session and fetches its reading through the app-only
 * codetour_reading tool (#461 + #464): the opening result is the minimal
 * acknowledgement carrying only the session identity, so the reading itself
 * is fetched separately, exactly as the View does.
 */
async function viewReading(mcp: Client, sessionId: string): Promise<ReadingContent> {
  const opened = await mcp.callTool({ name: "show_codetour", arguments: { sessionId } });
  assert.notEqual(opened.isError, true);
  const id = contentOf(opened).sessionId;
  assert.ok(id, "the opening returned the session identity");
  const reading = await mcp.callTool({ name: "codetour_reading", arguments: { sessionId: id } });
  assert.notEqual(reading.isError, true);
  return contentOf(reading);
}

test("a selection made through the ACP façade is the selection the MCP view reads, and back", { timeout: 30_000 }, async () => {
  const root = workspace({ "architecture.tour": ARCHITECTURE, "changes.tour": CHANGES });
  // One authority, shared by both adapters in this process.
  const readingSessions = new ReadingSessionManager();
  const previousWorkspace = process.env.CODETOUR_WORKSPACE;
  process.env.CODETOUR_WORKSPACE = root;
  const host = connect({ readingSessions });
  const mcp = await connectMcp(createCodeTourAppServer({ readingSessions }));
  try {
    // The ACP façade opens a Host Session; the manager holds it under the ACP
    // session identity.
    const session = await openSession(host, root);
    const held = readingSessions.current(session.sessionId);
    assert.ok(held, "the manager holds the Host Session");
    assert.equal(held.selection?.tour.title, "Architecture");
    assert.equal(held.revision, 0);

    // A selection made on the ACP wire...
    await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: session.sessionId,
      configId: "step",
      value: "1"
    });
    assert.equal(readingSessions.current(session.sessionId)?.revision, 1);

    // ...is the selection the MCP view reads when it presents that identity.
    const viewed = await viewReading(mcp, session.sessionId);
    assert.equal(viewed.sessionId, session.sessionId);
    assert.equal(viewed.selectedIndex, 1, "the MCP view reads the ACP-driven selection");
    assert.equal(viewed.step?.title, "The reader");
    assert.equal(viewed.revision, 1, "the same revision, from the same authority");
    assert.equal(viewed.workspace, held.workspace, "the same canonical Tour Workspace");

    // A selection made on the MCP wire...
    const tourId = viewed.selectedTourId;
    const stepped = await mcp.callTool({
      name: "codetour_step",
      arguments: { sessionId: session.sessionId, tourId, stepIndex: 0 }
    });
    assert.notEqual(stepped.isError, true);
    assert.equal(contentOf(stepped).revision, 2);

    // ...is what the ACP façade announces next (re-selecting the same Step
    // bumps nothing, ADR 0049, so the reply simply echoes the manager's state).
    const echoed = await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: session.sessionId,
      configId: "step",
      value: "0"
    });
    assert.equal(currentValueOf(echoed.configOptions[1]), "0");
    assert.equal(currentValueOf(echoed.configOptions[0]), tourId);
    assert.equal(
      readingSessions.current(session.sessionId)?.revision,
      2,
      "both interfaces moved one selection through one authority"
    );

    // A second Host Session stays isolated from the first across both wires.
    const other = await openSession(host, root);
    const otherView = await viewReading(mcp, other.sessionId);
    assert.equal(otherView.selectedIndex, 0, "a new session starts isolated");
    assert.equal(otherView.revision, 0);

    // Zed's local commands must use the same authority as selector changes.
    await host.connection.agent.request(acp.methods.agent.session.prompt, {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "/next" }]
    });
    const afterNext = await viewReading(mcp, session.sessionId);
    assert.equal(afterNext.selectedIndex, 1);
    assert.equal(afterNext.revision, 3);
    await host.connection.agent.request(acp.methods.agent.session.prompt, {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "/prev" }]
    });
    const afterPrev = await viewReading(mcp, session.sessionId);
    assert.equal(afterPrev.selectedIndex, 0);
    assert.equal(afterPrev.revision, 4);
    assert.equal((await viewReading(mcp, other.sessionId)).revision, 0,
      "local commands leave the other reader isolated");
  } finally {
    await mcp.close().catch(() => {});
    if (previousWorkspace === undefined) {
      delete process.env.CODETOUR_WORKSPACE;
    } else {
      process.env.CODETOUR_WORKSPACE = previousWorkspace;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("the MCP view cannot drive a Host Session of a different workspace", { timeout: 30_000 }, async () => {
  const rootA = workspace({ "architecture.tour": ARCHITECTURE });
  const rootB = workspace({ "architecture.tour": ARCHITECTURE });
  const readingSessions = new ReadingSessionManager();
  const previousWorkspace = process.env.CODETOUR_WORKSPACE;
  const host = connect({ readingSessions });
  try {
    const session = await openSession(host, rootA);

    // The MCP server pointed at workspace B refuses the identity held for A:
    // identical Tour files, different Tour Workspaces, no cross-talk.
    process.env.CODETOUR_WORKSPACE = rootB;
    const mcp = await connectMcp(createCodeTourAppServer({ readingSessions }));
    try {
      const foreign = await mcp.callTool({
        name: "show_codetour",
        arguments: { sessionId: session.sessionId }
      });
      assert.equal(foreign.isError, true, "a session identity held for another workspace is refused");

      const held = readingSessions.current(session.sessionId)!;
      const tourId = held.selection!.tour.id;
      const refused = await mcp.callTool({
        name: "codetour_step",
        arguments: { sessionId: session.sessionId, tourId, stepIndex: 1 }
      });
      assert.equal(refused.isError, true, "even a valid Tour id cannot cross workspaces");
      assert.equal(readingSessions.current(session.sessionId)?.revision, 0, "nothing mutated");
    } finally {
      await mcp.close().catch(() => {});
    }
  } finally {
    if (previousWorkspace === undefined) {
      delete process.env.CODETOUR_WORKSPACE;
    } else {
      process.env.CODETOUR_WORKSPACE = previousWorkspace;
    }
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  }
});
