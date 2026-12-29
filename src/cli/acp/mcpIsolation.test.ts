import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  CODETOUR_GRAPHICAL_MCP_SERVER_NAME,
  type AgentProfile
} from "codetour-agent-management";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createAcpStepConversation, type AcpStepConversation } from "./conversation";
import { createCodeTourAppServer } from "../mcpApp/server";
import { ReadingSessionManager } from "../readingSession";
import { connect, openSession, workspace, type Host } from "../../test/acpHost";
import { recordsOf } from "../../test/fakeAgentJournal";

/**
 * Ticket #461 (spec #457 decision 3) at the ACP façade seam: the graphical
 * CodeTour reader server is excluded from the MCP server configurations
 * relayed to answering ACP agents, every other server is preserved, and
 * reading navigation sends nothing to any model.
 *
 * Ticket #462 (spec #457 testing decision 2) composes the same seam with the
 * reader's own wire: navigation driven through the app-only MCP App tools
 * (#460/#461) over the one shared reading-session manager (#464), then the
 * next explicit question, observed through the same existing trace.
 *
 * The client is the repository's own ACP client connected in memory to the
 * façade; the answering agent is the repository's fake ACP agent as a real
 * child process keeping the journal every assertion reads. What is asserted
 * is what reached the agent on the wire — never an internal structure.
 */

/** The fake ACP agent the package ships as its test double, as a real child process. */
const fakeAgent = path.join(
  path.dirname(require.resolve("codetour-agent-management")),
  "fakeAcpAgent.js"
);

/** The one Agent Profile this machine is made to hold: the fake agent. */
function fakeProfile(log: string): AgentProfile {
  return {
    name: "Fake",
    rank: 0,
    entry: cwd => ({
      command: process.execPath,
      args: [fakeAgent, log],
      cwd
    })
  };
}

// Sentinel markers: unique strings planted in the Tour. Their presence in a
// place proves data really flowed there; their absence proves isolation. A
// test that never plants them could pass vacuously.
const SENTINEL_TOUR_TITLE = "SENTINEL_TOUR_TITLE_7f3a9b";
const SENTINEL_STEP_TITLE = "SENTINEL_STEP_TITLE_2c4d6e";
const SENTINEL_DESCRIPTION = "SENTINEL_DESCRIPTION_8a1b3c";
const SENTINEL_OTHER_STEP = "SENTINEL_OTHER_STEP_5e7f9a";
const SENTINEL_OTHER_DESCRIPTION = "SENTINEL_OTHER_DESCRIPTION_4d2e8f";

/**
 * The Tour the #462 trace navigates: the same sentinels as the #461 fixture,
 * with the second Step's description planted too, so its absence from the
 * next question's trace is asserted, not assumed.
 */
const NAVIGATION_TOUR = {
  title: SENTINEL_TOUR_TITLE,
  steps: [
    { title: SENTINEL_STEP_TITLE, description: SENTINEL_DESCRIPTION, file: "src/a.ts", line: 1 },
    { title: SENTINEL_OTHER_STEP, description: SENTINEL_OTHER_DESCRIPTION, file: "src/a.ts", line: 2 }
  ]
};

const SENTINEL_TOUR = {
  title: SENTINEL_TOUR_TITLE,
  steps: [
    { title: SENTINEL_STEP_TITLE, description: SENTINEL_DESCRIPTION, file: "src/a.ts", line: 1 },
    { title: SENTINEL_OTHER_STEP, description: "A second step.", file: "src/a.ts", line: 2 }
  ]
};

/** A workspace holding the sentinel Tour and the file it comments on. */
function sentinelFixture(): string {
  const root = workspace({ "sentinel.tour": SENTINEL_TOUR });
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "a.ts"), "const alpha = 1;\nconst beta = 2;\n");
  return root;
}

/** The graphical reader server, as a Host registers it (VSCODE.md). */
const graphicalServer: acp.McpServer = {
  name: CODETOUR_GRAPHICAL_MCP_SERVER_NAME,
  command: "/usr/bin/node",
  args: ["/abs/path/experiments/mcp-apps/main.ts", "--stdio"],
  env: []
};

/** An unrelated, model-intended server a Host relays beside the reader. */
const thirdPartyServer: acp.McpServer = {
  name: "filesystem",
  command: "/usr/bin/node",
  args: ["/abs/path/fs-server.js"],
  env: []
};

/**
 * Opens a Host Session relaying a custom MCP server configuration — the
 * shared `openSession` helper relays none, and this seam must be driven with
 * servers present to prove the exclusion is surgical, not a blanket removal.
 */
async function openSessionWithMcp(
  host: Host,
  cwd: string,
  mcpServers: acp.McpServer[]
): Promise<acp.NewSessionResponse> {
  const initialized = await host.connection.agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: true }, session: { configOptions: {} } }
  });
  assert.equal(initialized.protocolVersion, acp.PROTOCOL_VERSION);
  return host.connection.agent.request(acp.methods.agent.session.new, { cwd, mcpServers });
}

/** Asks one question through the Host's prompt turn. */
function ask(host: Host, sessionId: string, text: string): Promise<acp.PromptResponse> {
  return host.connection.agent.request(acp.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: "text", text }]
  });
}

/** One reading of the sentinel workspace, served by the fake ACP agent. */
async function reading(): Promise<{
  root: string;
  log: string;
  conversation: AcpStepConversation;
  host: Host;
  sessionId: string;
  close(): Promise<void>;
}> {
  const root = sentinelFixture();
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-isolation-"));
  const log = path.join(agentHome, "agent.log");
  const conversation = createAcpStepConversation({ profiles: [fakeProfile(log)] });
  const host = connect({ conversation });
  const session = await openSessionWithMcp(host, root, [graphicalServer, thirdPartyServer]);
  return {
    root,
    log,
    conversation,
    host,
    sessionId: session.sessionId,
    close: async () => {
      await conversation.dispose();
    }
  };
}

test("the façade relays the Host's MCP configuration to the answering agent with the graphical reader excluded and other servers preserved (ticket #461)", { timeout: 30_000 }, async () => {
  const { log, host, sessionId, close } = await reading();
  try {
    const answered = await ask(host, sessionId, "What does this step do?");
    assert.equal(answered.stopReason, "end_turn");

    const newSessions = recordsOf(log).filter(record => record.method === "session/new");
    assert.ok(newSessions.length > 0, "the answering agent opened a session");

    // No session the agent opened — probe or conversation — ever carried the
    // graphical reader server.
    for (const record of newSessions) {
      const relayed = JSON.stringify((record.params as { mcpServers?: unknown } | undefined)?.mcpServers ?? []);
      assert.doesNotMatch(
        relayed,
        new RegExp(CODETOUR_GRAPHICAL_MCP_SERVER_NAME, "i"),
        "the graphical reader server is never relayed to an ACP agent"
      );
    }

    // The conversation session relayed the other server unchanged: the
    // exclusion is surgical, not a blanket removal of the Host's servers.
    const relayedLists = newSessions.map(
      record => (record.params as { mcpServers?: acp.McpServer[] } | undefined)?.mcpServers ?? []
    );
    const expected = JSON.stringify([thirdPartyServer]);
    assert.ok(
      relayedLists.some(list => JSON.stringify(list) === expected),
      "the answering agent received the Host's other server, preserved; relayed: " +
        JSON.stringify(relayedLists)
    );
  } finally {
    await close();
  }
});

test("reading navigation launches no agent and sends no prompt: no model call and no automatic context update (ticket #461)", { timeout: 30_000 }, async () => {
  const { log, host, sessionId, close } = await reading();
  try {
    // The opening block reaches the panel (the Host's UI), which is where the
    // sentinel description belongs during reading — not the model.
    await host.waitForBlocks(1);
    assert.ok(
      host.blocks.some(block => block.includes(SENTINEL_DESCRIPTION)),
      "the panel shows the step description while reading"
    );

    // Navigate: next Step, then back. A Host does this through config options.
    await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId,
      configId: "step",
      value: "1"
    });
    await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId,
      configId: "step",
      value: "0"
    });
    await host.settle();

    // Nothing reached any agent: no process launched, no session opened, no
    // prompt sent. Navigation is not a model call and pushes no context.
    assert.deepEqual(
      recordsOf(log),
      [],
      "navigation launched no agent and sent nothing to a model"
    );

    // An explicit question is the one action that opens a session and sends a
    // prompt — and it carries this Step's context by design (ADR 0042/0043).
    const answered = await ask(host, sessionId, "Explain this step.");
    assert.equal(answered.stopReason, "end_turn");
    const prompts = recordsOf(log).filter(record => record.method === "session/prompt");
    assert.equal(prompts.length, 1, "exactly one prompt reached the agent");
    const promptText = JSON.stringify(prompts[0].params);
    // The explicit question's Step Context carries this step's description…
    assert.match(promptText, new RegExp(SENTINEL_DESCRIPTION));
    // …and not another step's data: no catalogue or navigation leak.
    assert.doesNotMatch(promptText, new RegExp(SENTINEL_OTHER_STEP));
    assert.doesNotMatch(promptText, new RegExp(SENTINEL_TOUR_TITLE));
  } finally {
    await close();
  }
});

/** The reading fields this trace reads from a tool result's structuredContent. */
interface ReadingContent {
  selectedTourId?: string | null;
}

function contentOf(result: { structuredContent?: unknown }): ReadingContent {
  return (result.structuredContent ?? {}) as ReadingContent;
}

test("navigation through the reader's app-only tools connects no model, and the next explicit question carries no automatically attached navigation data (ticket #462)", { timeout: 30_000 }, async () => {
  // Ticket #462, on the reading path of #460/#461 driven on its own wire: the
  // official MCP client calls the production MCP App server, which shares the
  // ONE reading-session manager the ACP façade serves (#464). The trace is
  // the fake ACP agent's existing journal — no instrumentation is added, and
  // what is asserted is what reached the agent on the wire.
  const root = workspace({ "sentinel.tour": NAVIGATION_TOUR });
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "a.ts"), "const alpha = 1;\nconst beta = 2;\n");
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-navigation-"));
  const log = path.join(agentHome, "agent.log");
  const readingSessions = new ReadingSessionManager();
  const conversation = createAcpStepConversation({ profiles: [fakeProfile(log)] });
  const host = connect({ conversation, readingSessions });
  // The production MCP App server over the same manager. The UI bundle itself
  // is out of this seam — its content is the contract suite's — so the loader
  // is a stub; the workspace the server resolves is the Host Session's own.
  const previousWorkspace = process.env.CODETOUR_WORKSPACE;
  process.env.CODETOUR_WORKSPACE = root;
  const server = createCodeTourAppServer({
    readingSessions,
    loadReaderHtml: async () => "<!doctype html><title>CodeTour</title>"
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "navigation-trace-test", version: "0.1.0" });
  await Promise.all([mcp.connect(clientTransport), server.connect(serverTransport)]);
  try {
    const session = await openSession(host, root);
    const sessionId = session.sessionId;

    // Open a real Tour through the reader's own opening control, change Step
    // and return — every move through the app-only tools, presenting the one
    // session identity (#464). No model is connected anywhere in this flow.
    const opened = await mcp.callTool({ name: "show_codetour", arguments: { sessionId } });
    assert.notEqual(opened.isError, true);
    assert.doesNotMatch(
      JSON.stringify(opened),
      /SENTINEL_/,
      "the opening result carries no reading data a Host could re-inject"
    );
    const reading = await mcp.callTool({ name: "codetour_reading", arguments: { sessionId } });
    assert.notEqual(reading.isError, true);
    assert.match(
      JSON.stringify(reading),
      new RegExp(SENTINEL_DESCRIPTION),
      "the view's own fetch carries the live sentinels"
    );
    const tourId = contentOf(reading).selectedTourId;
    assert.ok(tourId, "the reading names the selected Tour");
    const stepped = await mcp.callTool({
      name: "codetour_step",
      arguments: { sessionId, tourId, stepIndex: 1 }
    });
    assert.notEqual(stepped.isError, true);
    assert.match(
      JSON.stringify(stepped),
      new RegExp(SENTINEL_OTHER_STEP),
      "the step change really moved the reading"
    );
    const returned = await mcp.callTool({
      name: "codetour_step",
      arguments: { sessionId, tourId, stepIndex: 0 }
    });
    assert.notEqual(returned.isError, true);
    assert.match(
      JSON.stringify(returned),
      new RegExp(SENTINEL_DESCRIPTION),
      "the return really came back to the first Step"
    );

    // The existing trace, before any question: nothing reached any agent. No
    // process launched, no session opened, no prompt sent, no context pushed.
    assert.deepEqual(
      recordsOf(log),
      [],
      "opening, stepping and returning connected no model and sent nothing"
    );

    // The next explicit question — the one action that connects a model.
    const answered = await ask(host, sessionId, "Explain this step.");
    assert.equal(answered.stopReason, "end_turn");
    const prompts = recordsOf(log).filter(record => record.method === "session/prompt");
    assert.equal(prompts.length, 1, "exactly one prompt reached the agent");
    const promptText = JSON.stringify(prompts[0].params);
    // The explicit question itself travelled…
    assert.match(promptText, /Explain this step\./);
    // …with the designed Step Context of the Step the reader returned to
    // (ADR 0042/0043) — proof the trace is live, not vacuous…
    assert.match(promptText, new RegExp(SENTINEL_DESCRIPTION));
    // …and no navigation data attached automatically: not the Step visited
    // and left behind…
    assert.doesNotMatch(promptText, new RegExp(SENTINEL_OTHER_STEP));
    assert.doesNotMatch(promptText, new RegExp(SENTINEL_OTHER_DESCRIPTION));
    // …not the Tour catalogue…
    assert.doesNotMatch(promptText, new RegExp(SENTINEL_TOUR_TITLE));
    // …and no reading-tool result a Host could re-inject into the next
    // message, structuredContent included (spec #457 decision 3).
    assert.doesNotMatch(
      promptText,
      /selectedTourId|selectedIndex|descriptionHtml|targetUrl|"tours"|"revision"/,
      "no reading or navigation fields travelled with the question"
    );
  } finally {
    await mcp.close().catch(() => {});
    await conversation.dispose();
    if (previousWorkspace === undefined) {
      delete process.env.CODETOUR_WORKSPACE;
    } else {
      process.env.CODETOUR_WORKSPACE = previousWorkspace;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(agentHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
