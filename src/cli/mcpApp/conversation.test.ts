import { test } from "node:test";
import * as assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { AgentProfile } from "codetour-agent-management";
import { ReadingSessionManager } from "../readingSession";
import { discoverWorkspaceTours } from "../workspaceTours";
import { createCodeTourAppServer } from "./server";
import { createMcpAppConversation, type McpAppConversation } from "./conversation";
import { workspace } from "../../test/acpHost";
import { processAlive, recordsOf } from "../../test/fakeAgentJournal";

/**
 * Ticket #465 — explicit Tour Step questions on the MCP App reader, asserted
 * on the wire a reader and its agent observe.
 *
 * The server is the production `createCodeTourAppServer` driven by the official
 * MCP client over a linked in-memory transport; the agent that answers is the
 * repository's deterministic fake ACP agent behind the real Agent Controller,
 * keeping the journal every assertion reads. Nothing here is a stubbed
 * protocol: the questions travel the shipped path — reading-session manager,
 * conversation composition, shared StepConversations engine, Agent Controller,
 * ACP session — and what is asserted is what the View observes in tool results
 * plus what the agent was really sent and when its process was released
 * (spec #457 testing decision 2, ADR 0027, ADR 0042, ADR 0043).
 */

/** The fake ACP agent the package ships as its test double, as a real child process. */
const fakeAgent = path.join(
  path.dirname(require.resolve("codetour-agent-management")),
  "fakeAcpAgent.js"
);

/** The one Agent Profile this machine is made to hold: the fake agent. */
function fakeProfile(log: string, behavior?: string): AgentProfile {
  return {
    name: "Fake",
    rank: 0,
    entry: cwd => ({
      command: process.execPath,
      args: behavior ? [fakeAgent, log, behavior] : [fakeAgent, log],
      cwd
    })
  };
}

/** A named fake ACP profile with its own journal: two of them make a catalogue. */
function namedFakeProfile(name: string, rank: number, log: string, behavior?: string): AgentProfile {
  return {
    name,
    rank,
    entry: cwd => ({
      command: process.execPath,
      args: behavior ? [fakeAgent, log, behavior] : [fakeAgent, log],
      cwd
    })
  };
}

/** A profile whose journal lives inside the workspace it answers for. */
function workspaceJournalProfile(behavior?: string): AgentProfile {
  return {
    name: "Fake",
    rank: 0,
    entry: cwd => ({
      command: process.execPath,
      args: behavior
        ? [fakeAgent, path.join(cwd, "agent.log"), behavior]
        : [fakeAgent, path.join(cwd, "agent.log")],
      cwd
    })
  };
}

/** The UI metadata of a discovered tool, as the contract asserts it. */
interface ToolUiMeta {
  visibility?: string[];
  resourceUri?: string;
  entrypoints?: unknown;
}

function uiMetaOf(tool: { _meta?: unknown }): ToolUiMeta {
  return (tool._meta as { ui?: ToolUiMeta } | undefined)?.ui ?? {};
}

/** The text blocks of one prompt the agent was sent, as one string per block. */
function promptBlocksOf(log: string): string[][] {
  return recordsOf(log)
    .filter(record => record.method === "session/prompt")
    .map(record => {
      const prompt = (record.params as { prompt?: { type: string; text?: string }[] } | undefined)?.prompt ?? [];
      return prompt.flatMap(block => (block.type === "text" && block.text !== undefined ? [block.text] : []));
    });
}

/** The ACP session ids the agent was prompted on, oldest first. */
function promptSessionIds(log: string): string[] {
  return recordsOf(log)
    .filter(record => record.method === "session/prompt")
    .map(record => (record.params as { sessionId?: string } | undefined)?.sessionId ?? "");
}

/** How many sessions the agent opened, probes included: one per conversation. */
function sessionsOpened(log: string): number {
  return recordsOf(log).filter(record => record.method === "session/new").length;
}

/** The process ids the fake agent announced, oldest first — one per launch. */
function launches(log: string): number[] {
  return recordsOf(log)
    .filter(record => record.method === "agent-process")
    .map(record => record.pid as number);
}

/** The fragments the fake agent emitted, oldest first. */
function chunksOf(log: string): string[] {
  return recordsOf(log)
    .filter(record => record.method === "agent_message_chunk")
    .map(record => record.content as string);
}

/** Waits until `condition` holds, so a released process never races the assertion. */
async function waitUntil(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!condition() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(condition(), what);
}

/**
 * A Step's code, longer than one Context Window, so a test can tell what the
 * agent was sent from what the workspace holds: the window is 100 lines centred
 * on the anchor, and this file has 140.
 */
const SOURCE = Array.from({ length: 140 }, (_, index) => `const value${index + 1} = ${index + 1};`).join("\n");

const DESCRIPTION = "The pipeline reads one row at a time.";

const ARCHITECTURE = {
  title: "Architecture",
  steps: [
    { title: "Reading", description: DESCRIPTION, file: "src/pipeline.ts", line: 70 },
    { title: "Writing", description: "The other half.", file: "src/pipeline.ts", line: 120 }
  ]
};

/** A workspace holding the given Tours and the file they comment on. */
function fixture(tours: Record<string, unknown> = { "architecture.tour": ARCHITECTURE }, source: string = SOURCE): string {
  const root = workspace(tours);
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "pipeline.ts"), source);
  return root;
}

/** The conversation a tool result carries, as the View reads it. */
interface ConversationShape {
  exchanges?: Array<{
    question?: string;
    answer?: string;
    pending?: boolean;
    interrupted?: boolean;
    failed?: boolean;
    contextDiagnostic?: string;
  }>;
  responding?: boolean;
  capturedProvenance?: string;
}

interface AskShape {
  sessionId?: string;
  revision?: number;
  conversation?: ConversationShape;
}

function askShapeOf(result: { structuredContent?: unknown }): AskShape {
  return (result.structuredContent ?? {}) as AskShape;
}

interface ReadingShape {
  sessionId?: string;
  revision?: number;
  selectedTourId?: string | null;
  selectedIndex?: number;
  conversation?: ConversationShape;
}

function readingShapeOf(result: { structuredContent?: unknown }): ReadingShape {
  return (result.structuredContent ?? {}) as ReadingShape;
}

/** One Agent Profile as the picker's tool result carries it. */
interface AgentProfileShape {
  name?: string;
  state?: string;
  detail?: string;
  selected?: boolean;
  selectable?: boolean;
  signIn?: boolean;
}

/** The catalogue state the agent picker paints. */
interface AgentCatalogueShape {
  agents?: AgentProfileShape[];
  settled?: boolean;
  unavailable?: boolean;
}

/** The agent picker's tool result, as the View reads it. */
interface AgentShape {
  sessionId?: string;
  revision?: number;
  agents?: AgentCatalogueShape;
  requested?: string;
  changed?: boolean;
  conversation?: ConversationShape;
}

function agentShapeOf(result: { structuredContent?: unknown }): AgentShape {
  return (result.structuredContent ?? {}) as AgentShape;
}

/** One reading of a workspace: what a test opens, asks, navigates and closes. */
interface McpReading {
  root: string;
  log: string;
  manager: ReadingSessionManager;
  conversation: McpAppConversation;
  client: Client;
  sessionId: string;
  tourId: string;
  /** Asks one explicit question about the selected Step, as the View's Ask action does. */
  ask(question: string, revision?: number): Promise<{ result: Awaited<ReturnType<Client["callTool"]>>; shape: AskShape }>;
  /** Fetches the current reading, as the View's own data fetch does. */
  reading(): Promise<ReadingShape>;
  /** Navigates to a Step, as the View's selectors do. */
  selectStep(stepIndex: number): Promise<ReadingShape>;
  /** Stops the answer in flight, as the View's Stop action does. */
  stop(revision?: number): Promise<AskShape>;
  /** Opens the agent picker (no name) or chooses the named agent, as the View's selector does. */
  agent(name?: string): Promise<{ result: Awaited<ReturnType<Client["callTool"]>>; shape: AgentShape }>;
  /** Explicitly disposes the reading session and its technical reader. */
  close(): Promise<{ closed?: boolean }>;
  cleanup(): Promise<void>;
}

/**
 * A reading session on `root`, served by the fake ACP agent as this machine's
 * one Agent Profile — the real reading-session manager, the real conversation
 * composition, the real Agent Controller, and a real child process answering.
 */
async function reading(
  options: {
    behavior?: string;
    root?: string;
    manager?: ReadingSessionManager;
    profile?: AgentProfile;
    /** A whole catalogue, when a test needs more than one Agent Profile. */
    profiles?: readonly AgentProfile[];
    /** The extra agent journals a custom catalogue writes, awaited at cleanup. */
    journals?: readonly string[];
    /** A trusted editor declaration for the server under test, when needed. */
    editorAdapter?: unknown;
  } = {}
): Promise<McpReading> {
  const root = options.root ?? fixture();
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-agent-"));
  const log = path.join(agentHome, "agent.log");
  const manager = options.manager ?? new ReadingSessionManager();
  const conversation = createMcpAppConversation({
    profiles: options.profiles ?? [options.profile ?? fakeProfile(log, options.behavior)]
  });
  const previousWorkspace = process.env.CODETOUR_WORKSPACE;
  const previousEditorAdapter = process.env.CODETOUR_EDITOR_ADAPTER;
  process.env.CODETOUR_WORKSPACE = root;
  if (options.editorAdapter === undefined) delete process.env.CODETOUR_EDITOR_ADAPTER;
  else process.env.CODETOUR_EDITOR_ADAPTER = JSON.stringify(options.editorAdapter);
  const server = createCodeTourAppServer({
    loadReaderHtml: async () => "<!doctype html><title>CodeTour MCP App</title>",
    readingSessions: manager,
    conversation
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-app-conversation-test", version: "0.1.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  // The View's opening flow (#461 + #464): a user action opens the reader,
  // whose minimal result carries only the opaque session identity.
  const opened = await client.callTool({ name: "show_codetour", arguments: {} });
  assert.notEqual(opened.isError, true);
  const sessionId = (opened.structuredContent as { sessionId?: string } | undefined)?.sessionId;
  assert.ok(sessionId, "the minimal opening returned a session identity");
  const initial = await client.callTool({ name: "codetour_reading", arguments: { sessionId } });
  assert.notEqual(initial.isError, true);
  const tourId = readingShapeOf(initial).selectedTourId;
  assert.ok(tourId, "the reading named its selected Tour");
  let currentRevision = readingShapeOf(initial).revision ?? 0;

  const callAsk = async (question: string, revision = currentRevision) => {
    const result = await client.callTool({
      name: "codetour_ask",
      arguments: { sessionId, revision, question }
    });
    return { result, shape: askShapeOf(result) };
  };
  return {
    root,
    log,
    manager,
    conversation,
    client,
    sessionId,
    tourId,
    ask: callAsk,
    reading: async () => {
      const result = await client.callTool({ name: "codetour_reading", arguments: { sessionId } });
      assert.notEqual(result.isError, true);
      const reading = readingShapeOf(result);
      currentRevision = reading.revision ?? currentRevision;
      return reading;
    },
    selectStep: async (stepIndex: number) => {
      const result = await client.callTool({
        name: "codetour_step",
        arguments: { sessionId, tourId, stepIndex }
      });
      assert.notEqual(result.isError, true);
      const reading = readingShapeOf(result);
      currentRevision = reading.revision ?? currentRevision;
      return reading;
    },
    stop: async (revision = currentRevision) => {
      const result = await client.callTool({ name: "codetour_stop", arguments: { sessionId, revision } });
      assert.notEqual(result.isError, true);
      return askShapeOf(result);
    },
    agent: async (name?: string) => {
      const result = await client.callTool({
        name: "codetour_agent",
        arguments: { sessionId, ...(name !== undefined ? { name } : {}) }
      });
      return { result, shape: agentShapeOf(result) };
    },
    close: async () => {
      const result = await client.callTool({ name: "codetour_close", arguments: { sessionId } });
      assert.notEqual(result.isError, true);
      return (result.structuredContent ?? {}) as { closed?: boolean };
    },
    cleanup: async () => {
      await client.close().catch(() => {});
      await conversation.dispose();
      if (previousWorkspace === undefined) {
        delete process.env.CODETOUR_WORKSPACE;
      } else {
        process.env.CODETOUR_WORKSPACE = previousWorkspace;
      }
      if (previousEditorAdapter === undefined) delete process.env.CODETOUR_EDITOR_ADAPTER;
      else process.env.CODETOUR_EDITOR_ADAPTER = previousEditorAdapter;
      const journals = [log, ...(options.journals ?? [])];
      await waitUntil(
        () => !journals.some(journal => launches(journal).some(pid => processAlive(pid))),
        "ending the reading left its agent process behind"
      );
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      await rm(agentHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  };
}

test("the question tools are app-only and demand an explicit reading session (ticket #465)", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    const tools = (await session.client.listTools()).tools;
    for (const name of ["codetour_ask", "codetour_stop", "codetour_close", "codetour_release"]) {
      const tool = tools.find(candidate => candidate.name === name);
      assert.ok(tool, name + " is discovered");
      // App-only like every reading tool (#461): the model neither sees nor
      // calls the reader's conversation tools, under the #463 opt-in included.
      const ui = uiMetaOf(tool);
      assert.deepEqual(ui.visibility, ["app"], name + " stays app-only");
      assert.equal(ui.resourceUri, "ui://codetour/reader");
      assert.equal(ui.entrypoints, undefined, name + " declares no Entrypoint");
      if (name === "codetour_ask" || name === "codetour_stop") {
        assert.equal(tool.inputSchema.required?.includes("revision"), true, name + " requires the displayed revision");
      }
    }

    // Association is explicit (#464): no identity is never guessed.
    const noIdentity = await session.client.callTool({
      name: "codetour_ask",
      arguments: { revision: 0, question: "Why?" }
    });
    assert.equal(noIdentity.isError, true, "a question without a session identity is refused");
    assert.match(JSON.stringify(noIdentity), /explicit reading session/i);

    const unknown = await session.client.callTool({
      name: "codetour_ask",
      arguments: { sessionId: "file:///never-opened", revision: 0, question: "Why?" }
    });
    assert.equal(unknown.isError, true, "an identity the server does not hold is refused");

    const noRevision = await session.client.callTool({
      name: "codetour_ask",
      arguments: { sessionId: session.sessionId, question: "Why?" }
    });
    assert.equal(noRevision.isError, true, "a question without its displayed revision is refused");
    assert.match(JSON.stringify(noRevision), /revision/i);
    const stopNoIdentity = await session.client.callTool({ name: "codetour_stop", arguments: { revision: 0 } });
    assert.equal(stopNoIdentity.isError, true);
    const stopNoRevision = await session.client.callTool({
      name: "codetour_stop",
      arguments: { sessionId: session.sessionId }
    });
    assert.equal(stopNoRevision.isError, true, "a stop without its displayed revision is refused");
    const closeNoIdentity = await session.client.callTool({ name: "codetour_close", arguments: {} });
    assert.equal(closeNoIdentity.isError, true);
    const releaseNoIdentity = await session.client.callTool({ name: "codetour_release", arguments: {} });
    assert.equal(releaseNoIdentity.isError, true);
    assert.match(JSON.stringify(releaseNoIdentity), /explicit reading session/i);

    // Nothing was asked: no probe, no agent process started by the refusals.
    assert.deepEqual(recordsOf(session.log), [], "refused questions start no agent process");
  } finally {
    await session.cleanup();
  }
});

test("opening and navigation start no agent; the first question opens one technical session grounded in the Step Context with its Code Provenance", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    // Opening the reader started nothing that could answer.
    assert.deepEqual(recordsOf(session.log), [], "opening the reader starts no probe and no agent process");

    // Walking the Tour starts nothing either: navigation stays model-free.
    await session.selectStep(1);
    await session.selectStep(0);
    assert.deepEqual(recordsOf(session.log), [], "changing the Step starts no probe and no agent process");

    // The first question is what opens the reader's one technical session.
    const { result, shape } = await session.ask("Why does it read line 70?");
    assert.notEqual(result.isError, true);
    assert.equal(shape.sessionId, session.sessionId);
    const exchanges = shape.conversation?.exchanges ?? [];
    assert.equal(exchanges.length, 1, "the question entered the Step's conversation");
    assert.equal(exchanges[0].question, "Why does it read line 70?");
    assert.equal(exchanges[0].answer, "Tour answer, part two.", "the agent's answer reaches the View");
    assert.equal(exchanges[0].pending, false);
    assert.equal(exchanges[0].interrupted, false);
    assert.equal(exchanges[0].failed, false);
    assert.equal(shape.conversation?.responding, false);

    // Grounding: the message that opened the session carried the Step Context
    // — the author's description, the file, the Context Window around the
    // anchor, the Code Provenance — and the question last, as a distinct demand.
    const prompts = promptBlocksOf(session.log);
    assert.equal(prompts.length, 1, "one question, one prompt");
    const first = prompts[0];
    assert.ok(first[0].includes("Description: " + DESCRIPTION), `Expected the Step's description in:\n${first[0]}`);
    assert.ok(first[0].includes("File: src/pipeline.ts"), `Expected the Step's file in:\n${first[0]}`);
    assert.ok(first[0].includes("const value70 = 70;"), "the anchored line travels");
    assert.ok(!first[0].includes("const value1 = 1;"), "a line beyond the Context Window does not travel");
    assert.ok(first[0].includes("Code provenance:"), `Expected the Code Provenance in:\n${first[0]}`);
    assert.equal(first[first.length - 1], "Why does it read line 70?", "the question comes last");
    assert.ok(!first.join("\n").includes(session.root), "no absolute workspace path travels");

    // Exactly one technical session was opened, on demand: the bounded probe's
    // own session, then the Step's conversation session, and no other. The
    // probe process is gone once it has answered; only the Step's one technical
    // session remains active for this reader.
    assert.equal(sessionsOpened(session.log), 2, "the first question opens the Step's one session");
    const [probeAgent, conversationAgent, ...extraLaunches] = launches(session.log);
    assert.ok(probeAgent !== undefined && conversationAgent !== undefined, "probe and conversation launched");
    assert.deepEqual(extraLaunches, [], "no other agent process launched");
    await waitUntil(() => !processAlive(probeAgent), "the bounded Agent Probe kept its process alive");
    assert.ok(processAlive(conversationAgent), "the Step's conversation agent remains active");
    assert.equal(launches(session.log).filter(pid => processAlive(pid)).length, 1, "one active agent process per reader");
  } finally {
    await session.cleanup();
  }
});

test("a question delayed from the displayed revision cannot ask the newly selected Step", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    const before = await session.reading();
    const moved = await session.selectStep(1);
    assert.equal(moved.selectedIndex, 1);
    assert.ok((moved.revision ?? 0) > (before.revision ?? 0), "navigation selected B at a newer revision");

    // This is the delayed call initiated while A was displayed. Its revision
    // travels with the request; B has already been selected when it arrives.
    const delayed = await session.client.callTool({
      name: "codetour_ask",
      arguments: {
        sessionId: session.sessionId,
        revision: before.revision,
        question: "Which Step was I viewing?"
      }
    });
    const prompts = promptBlocksOf(session.log);
    assert.equal(
      delayed.isError,
      true,
      `a stale-revision question must be refused before asking B; result=${JSON.stringify(delayed)}; prompts=${JSON.stringify(prompts)}`
    );
    assert.match(JSON.stringify(delayed), /revision|reading moved/i);
    assert.deepEqual(prompts, [], "no Step Context or question may reach B's agent");
    assert.equal((await session.reading()).selectedIndex, 1, "the refusal leaves B selected");
  } finally {
    await session.cleanup();
  }
});

test("a stale-question refusal still observes the selection boundary and releases the Step left behind", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    const initial = await session.reading();
    const first = await session.client.callTool({
      name: "codetour_ask",
      arguments: { sessionId: session.sessionId, revision: initial.revision, question: "A's active question" }
    });
    assert.notEqual(first.isError, true);
    const leftAgent = launches(session.log)[1];
    assert.ok(leftAgent !== undefined && processAlive(leftAgent), "A holds its agent");
    const before = session.manager.current(session.sessionId)!;

    // Another adapter moves the authoritative selection. The delayed request
    // must observe that boundary even when its revision refusal follows.
    await session.manager.select({
      sessionId: session.sessionId,
      workspace: session.root,
      tourId: session.tourId,
      stepIndex: 1
    });
    const delayed = await session.client.callTool({
      name: "codetour_ask",
      arguments: { sessionId: session.sessionId, revision: before.revision, question: "Delayed A question" }
    });
    assert.equal(
      delayed.isError,
      true,
      `the stale request unexpectedly ran; result=${JSON.stringify(askShapeOf(delayed))}; prompts=${promptBlocksOf(session.log).length}`
    );
    await waitUntil(() => !processAlive(leftAgent), "the stale-refusal path bypassed conversation.select cleanup");
    assert.equal(promptBlocksOf(session.log).length, 1, "only A's original question reached an agent");
  } finally {
    await session.cleanup();
  }
});

test("a stale editor opening still observes the selection boundary and releases the Step left behind", { timeout: 60_000 }, async () => {
  const root = fixture();
  const editorLog = path.join(root, "editor.jsonl");
  const fakeEditor = path.join(root, "fake-editor.cjs");
  writeFileSync(fakeEditor, `require("node:fs").writeFileSync(${JSON.stringify(editorLog)}, "opened");\n`);
  const session = await reading({
    root,
    editorAdapter: {
      type: "vscode-cli",
      command: process.execPath,
      args: [fakeEditor, "--goto"]
    }
  });
  try {
    const initial = await session.reading();
    const first = await session.ask("A's active question");
    assert.notEqual(first.result.isError, true);
    const leftAgent = launches(session.log)[1];
    assert.ok(leftAgent !== undefined && processAlive(leftAgent), "A holds its agent");

    // Move the authoritative selection through another adapter, without
    // telling this server's conversation composition. The delayed editor
    // request must restore and observe that boundary before refusing A's
    // revision, just like Ask/Stop/Review do.
    const moved = await session.manager.select({
      sessionId: session.sessionId,
      workspace: session.root,
      tourId: session.tourId,
      stepIndex: 1
    });
    const observed: Array<{ stepIndex: number | undefined; revision: number }> = [];
    const originalSelect = session.conversation.select;
    session.conversation.select = current => {
      observed.push({ stepIndex: current.selection?.stepIndex, revision: current.revision });
      originalSelect(current);
    };

    const stale = await session.client.callTool({
      name: "codetour_open",
      arguments: {
        sessionId: session.sessionId,
        revision: initial.revision,
        target: "target"
      }
    });
    assert.equal(stale.isError, true, JSON.stringify(stale));
    assert.match(JSON.stringify(stale), /reading moved/i);
    assert.equal(existsSync(editorLog), false, "the stale click launched no editor");
    assert.deepEqual(
      observed,
      [{ stepIndex: 1, revision: moved.revision }],
      `the stale open skipped conversation.select; oldAgentAlive=${processAlive(leftAgent)}; result=${JSON.stringify(stale)}`
    );
    await waitUntil(
      () => !processAlive(leftAgent),
      "the stale editor refusal bypassed conversation.select cleanup and kept A's agent alive"
    );

    // Bind a real follow-up directly through the composition, without another
    // server handler doing the selection for it. B's description and anchored
    // code prove the boundary left the engine on the new Step.
    const current = session.manager.current(session.sessionId)!;
    const binding = await session.conversation.ask(current, "B binding probe");
    assert.equal(binding.exchanges[binding.exchanges.length - 1]?.question, "B binding probe");
    const prompts = promptBlocksOf(session.log);
    assert.equal(prompts.length, 2, "only A's original question and the explicit B probe reached an agent");
    assert.ok(prompts[1][0].includes("Description: The other half."), prompts[1][0]);
    assert.ok(prompts[1][0].includes("const value120 = 120;"), prompts[1][0]);
    assert.equal(existsSync(editorLog), false, "no editor launch occurred on either path");
  } finally {
    await session.cleanup();
  }
});

test("a follow-up question on the same Step sends only the question on the same technical session", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    await session.ask("What opens this Step?");
    const { shape } = await session.ask("And then?");

    // Two questions, two prompts, one conversation: the ACP session opened on
    // the Step's first question serves every later one (ADR 0042).
    const prompts = promptBlocksOf(session.log);
    assert.equal(prompts.length, 2, "two questions reach the agent");
    assert.deepEqual(prompts[1], ["And then?"], "a follow-up sends the question and nothing else");
    const sessionIds = promptSessionIds(session.log);
    assert.equal(sessionIds[0], sessionIds[1], "the same technical session answers both");
    assert.equal(sessionsOpened(session.log), 2, "no new session was opened for the follow-up");
    assert.equal(launches(session.log).length, 2, "no new agent process was launched for the follow-up");

    const exchanges = shape.conversation?.exchanges ?? [];
    assert.equal(exchanges.length, 2, "both exchanges stay with the Step's conversation");
    assert.equal(exchanges[1].answer, "Tour answer, part two.");
  } finally {
    await session.cleanup();
  }
});

test("a change of Step releases the conversation the reader left; returning finds its exchanges and reinjects them once", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    await session.ask("What is on the first Step?");
    const firstStepAgent = launches(session.log)[1];
    assert.ok(firstStepAgent !== undefined, "the Step's question started an agent");
    assert.ok(processAlive(firstStepAgent), "the Step being read holds its agent");

    // The reader moves on. The reading it lands on carries that Step's own
    // conversation — empty, nobody asked there — and nothing of the Step left
    // behind.
    const moved = await session.selectStep(1);
    assert.equal(moved.selectedIndex, 1);
    assert.deepEqual(moved.conversation?.exchanges, [], "the new Step holds no exchanges yet");

    // The Step left behind releases its agent at the change, not at the next
    // question (ADR 0042).
    await waitUntil(() => !processAlive(firstStepAgent), "the Step the reader left kept its agent process");

    // The new Step is grounded in its own passage, with none of the previous
    // Step's exchanges.
    await session.ask("What is on the second Step?");
    const prompts = promptBlocksOf(session.log);
    assert.equal(prompts.length, 2, "one question per Step, no replay of the first");
    assert.ok(prompts[1][0].includes("Description: The other half."), `Expected the new Step's description in:\n${prompts[1][0]}`);
    assert.ok(!prompts[1].join("\n").includes(DESCRIPTION), "the Step left behind never grounds the new question");
    assert.equal(prompts[1].length, 2, "no history belongs to this Step yet");
    assert.equal(prompts[1][1], "What is on the second Step?");
    assert.equal(sessionsOpened(session.log), 3, "the new Step opened a conversation of its own");

    // Returning to the visited Step: the reading carries its conversation, so
    // the reader finds the exchanges after the detour.
    const back = await session.selectStep(0);
    assert.equal(back.selectedIndex, 0);
    const found = back.conversation?.exchanges ?? [];
    assert.equal(found.length, 1, "the return finds the Step's exchange");
    assert.equal(found[0].question, "What is on the first Step?");
    assert.equal(found[0].answer, "Tour answer, part two.");

    // The next question on the return opens a fresh session whose first
    // message carries the Step Context and the Step's completed exchanges,
    // oldest first, exactly once (ADR 0042).
    await session.ask("Back on the first Step?");
    const all = promptBlocksOf(session.log);
    assert.equal(all.length, 3);
    const reopened = all[2];
    assert.ok(reopened[0].includes("Description: " + DESCRIPTION), "the visited Step is grounded again");
    assert.ok(
      reopened.some(block => block.includes("Previous exchanges of this tour step conversation, oldest first:")),
      `Expected the Step's own history in:\n${reopened.join("\n")}`
    );
    assert.ok(reopened.some(block => block.includes("Reader: What is on the first Step?")), "the earlier question travels back");
    assert.ok(reopened.some(block => block.includes("Agent: Tour answer, part two.")), "with the answer it was given");
    assert.ok(!reopened.join("\n").includes("What is on the second Step?"), "the other Step's exchanges never travel");
    assert.equal(reopened[reopened.length - 1], "Back on the first Step?");
    assert.equal(sessionsOpened(session.log), 4, "the return reopened a session for that Step");

    // ...and the follow-up on the reopened session is a bare question again.
    await session.ask("Once more?");
    const final = promptBlocksOf(session.log);
    assert.deepEqual(final[3], ["Once more?"]);
    const sessionIds = promptSessionIds(session.log);
    assert.equal(sessionIds[3], sessionIds[2], "the follow-up continues the reopened session");
  } finally {
    await session.cleanup();
  }
});

test("a stop interrupts the answer in flight, releases its process, and the interrupted exchange never enters the history", { timeout: 60_000 }, async () => {
  // An agent whose first answer streams one fragment and then stays in
  // flight, so the stop is the only thing that can end it.
  const session = await reading({ behavior: "slow-once" });
  try {
    const asking = session.ask("Is anyone there?");
    await waitUntil(() => promptBlocksOf(session.log).length === 1, "the question never reached the agent");
    await waitUntil(() => chunksOf(session.log).includes("Working"), "the fragment never streamed");
    const askingAgent = launches(session.log)[1];
    assert.ok(askingAgent !== undefined, "the question started an agent");

    // The reader stops the answer through the app-only tool.
    const stopped = await session.stop();
    assert.equal(stopped.conversation?.responding, false);
    const stoppedExchanges = stopped.conversation?.exchanges ?? [];
    assert.equal(stoppedExchanges.length, 1);
    assert.equal(stoppedExchanges[0].interrupted, true, "the stopped exchange is marked interrupted");

    // The question in flight settles with the same interrupted state; its
    // late completion is ignored.
    const { shape } = await asking;
    assert.equal(shape.conversation?.exchanges?.[0]?.interrupted, true);
    await waitUntil(() => !processAlive(askingAgent), "the stopped answer kept its agent process");
    assert.equal(promptBlocksOf(session.log).length, 1, "the stopped question was asked once");

    // The next question opens a fresh session whose first message carries the
    // Step Context and no history: the interrupted exchange is left out.
    const { shape: next } = await session.ask("After the stop?");
    const prompts = promptBlocksOf(session.log);
    assert.equal(prompts.length, 2);
    assert.equal(sessionsOpened(session.log), 3, "a fresh session answers after the stop");
    const after = prompts[1];
    assert.ok(after[0].includes("Description: " + DESCRIPTION), "the Step is grounded again");
    assert.equal(after.length, 2, "the interrupted exchange never enters the history");
    assert.equal(after[1], "After the stop?");
    assert.equal(next.conversation?.exchanges?.length, 2);
    assert.equal(next.conversation?.exchanges?.[1]?.answer, "Tour answer, part two.");
  } finally {
    await session.cleanup();
  }
});

test("a stop delayed from the displayed revision cannot stop the newly selected Step's answer", { timeout: 60_000 }, async () => {
  const session = await reading({ behavior: "slow-once" });
  try {
    const before = await session.reading();
    const moved = await session.selectStep(1);
    assert.equal(moved.selectedIndex, 1);

    // B's answer is genuinely in flight when the old A stop arrives.
    const asking = session.client.callTool({
      name: "codetour_ask",
      arguments: { sessionId: session.sessionId, revision: moved.revision, question: "B is answering" }
    });
    // Observe a buggy early settlement without letting it become an unhandled
    // rejection while the assertion is reporting the actual stop side effect.
    void asking.catch(() => undefined);
    await waitUntil(() => chunksOf(session.log).includes("Working"), "B's answer never started");
    const delayed = await session.client.callTool({
      name: "codetour_stop",
      arguments: { sessionId: session.sessionId, revision: before.revision }
    });
    const earlyAsking = delayed.isError === true
      ? undefined
      : await asking.catch(cause => ({ cause: String(cause) }));
    assert.equal(
      delayed.isError,
      true,
      `a stale-revision stop must be refused before stopping B; result=${JSON.stringify(askShapeOf(delayed))}; earlyAsking=${JSON.stringify(earlyAsking)}`
    );
    assert.match(JSON.stringify(delayed), /revision|reading moved/i);

    // A current-revision stop remains effective, so the test does not leave a
    // genuine answer running and proves the guard is not a blanket stop refusal.
    const current = await session.client.callTool({
      name: "codetour_stop",
      arguments: { sessionId: session.sessionId, revision: moved.revision }
    });
    assert.notEqual(current.isError, true);
    const { structuredContent } = await asking;
    assert.equal(askShapeOf({ structuredContent }).conversation?.exchanges?.[0]?.interrupted, true);
  } finally {
    await session.cleanup();
  }
});

test("a Step change during an answer ignores the late response and excludes the interrupted exchange", { timeout: 60_000 }, async () => {
  const session = await reading({ behavior: "slow-once" });
  try {
    const before = await session.reading();
    const asking = session.ask("Why does it read line 70?");
    await waitUntil(() => chunksOf(session.log).includes("Working"), "the fragment never streamed");
    const leftAgent = launches(session.log)[1];

    // The reader moves on before the answer settles.
    const moved = await session.selectStep(1);
    assert.equal(moved.selectedIndex, 1);
    assert.ok((moved.revision ?? 0) > (before.revision ?? 0), "the change bumped the selection revision");

    // The late response carries the revision it was captured at — the View
    // ignores it rather than painting it over the Step the reader moved to —
    // and the exchange it left behind is marked interrupted.
    const { shape } = await asking;
    assert.equal(shape.revision, before.revision, "the late answer carries the revision it was captured at");
    assert.notEqual(shape.revision, moved.revision);
    assert.equal(shape.conversation?.exchanges?.[0]?.interrupted, true);
    await waitUntil(() => !processAlive(leftAgent), "the Step left behind kept its agent process");

    // The Step moved to holds nothing of the Step left behind.
    assert.deepEqual(moved.conversation?.exchanges, []);

    // Returning finds the interrupted exchange, excluded from what the next
    // question replays.
    const back = await session.selectStep(0);
    const found = back.conversation?.exchanges ?? [];
    assert.equal(found.length, 1);
    assert.equal(found[0].interrupted, true);

    const { shape: next } = await session.ask("Second question on the first Step?");
    const prompts = promptBlocksOf(session.log);
    assert.equal(prompts.length, 2, "the interrupted question is never asked again");
    const reopened = prompts[1];
    assert.ok(reopened[0].includes("Description: " + DESCRIPTION), "the Step is grounded again");
    assert.ok(!reopened.join("\n").includes("Previous exchanges"), "the interrupted exchange never enters the history");
    assert.ok(!reopened.join("\n").includes("Why does it read line 70?"), "its question is not re-injected either");
    assert.ok(!reopened.join("\n").includes("Working"), "its fragment is never replayed as an answer");
    assert.equal(reopened[reopened.length - 1], "Second question on the first Step?");
    assert.equal(next.conversation?.exchanges?.[1]?.answer, "Tour answer, part two.");
  } finally {
    await session.cleanup();
  }
});

test("an error releases the session, and the failed exchange never enters the history", { timeout: 60_000 }, async () => {
  // An agent that loses its connection mid-prompt: the exchange lands as a
  // failure and the next question relaunches a fresh agent.
  const session = await reading({ behavior: "exit-mid-prompt-once" });
  try {
    const { shape: failed } = await session.ask("First question?");
    const failedExchanges = failed.conversation?.exchanges ?? [];
    assert.equal(failedExchanges.length, 1);
    assert.equal(failedExchanges[0].failed, true, "the lost connection lands as a failed exchange");
    assert.ok((failedExchanges[0].answer ?? "").length > 0, "the failure is reported, not silent");
    assert.equal(failed.conversation?.responding, false);

    // The error released the session and its process (ADR 0042).
    await waitUntil(
      () => !launches(session.log).some(pid => processAlive(pid)),
      "the failed answer kept its agent process"
    );

    // The next question opens a fresh session; the failed exchange is
    // excluded from the history its first message replays.
    const { shape: next } = await session.ask("After the failure?");
    const prompts = promptBlocksOf(session.log);
    assert.equal(prompts.length, 2);
    const reopened = prompts[1];
    assert.ok(reopened[0].includes("Description: " + DESCRIPTION), "the Step is grounded again");
    assert.ok(!reopened.join("\n").includes("Previous exchanges"), "a failed exchange is never reinjected");
    assert.ok(!reopened.join("\n").includes("First question?"), "the failed question is not re-injected either");
    assert.equal(reopened[reopened.length - 1], "After the failure?");
    assert.equal(next.conversation?.exchanges?.[1]?.failed, false);
    assert.equal(next.conversation?.exchanges?.[1]?.answer, "Tour answer, part two.");
  } finally {
    await session.cleanup();
  }
});

test("closing the reader releases its agent process and its reading session", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    await session.ask("Still there?");
    const agent = launches(session.log)[1];
    assert.ok(agent !== undefined && processAlive(agent), "the agent answered, so its process runs");

    // Explicit close disposes the reading session; View teardown uses the
    // separate release action covered by the compiled View/server test.
    const closed = await session.close();
    assert.equal(closed.closed, true);
    await waitUntil(() => !processAlive(agent), "the reader's close released the agent process");
    assert.equal(session.manager.current(session.sessionId), undefined, "the manager drops the session");

    // The identity is no longer held: further calls are refused, and a second
    // close is not an error (idempotent, like the ACP façade's session/close).
    const refused = await session.client.callTool({
      name: "codetour_reading",
      arguments: { sessionId: session.sessionId }
    });
    assert.equal(refused.isError, true, "a closed identity is refused");
    const again = await session.client.callTool({
      name: "codetour_close",
      arguments: { sessionId: session.sessionId }
    });
    assert.notEqual(again.isError, true);
    assert.equal(((again.structuredContent ?? {}) as { closed?: boolean }).closed, false);
  } finally {
    await session.cleanup();
  }
});

test("losing the selected Tour releases its active conversation session", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    await session.ask("What happens when this Tour disappears?");
    const agent = launches(session.log)[1];
    assert.ok(agent !== undefined && processAlive(agent), "the question started an agent");

    // Discovery no longer lists the selected Tour. Restoring the reading moves
    // the session to no selection; that is a Tour boundary too, not a reason
    // for the old Tour Step's ACP Session and child process to stay alive.
    rmSync(path.join(session.root, ".tours", "architecture.tour"));
    const emptied = await session.reading();
    assert.equal(emptied.selectedTourId, null);
    await waitUntil(
      () => !processAlive(agent),
      "losing the selected Tour kept its conversation agent process alive"
    );
  } finally {
    await session.cleanup();
  }
});

test("a question refused after Tour loss still releases the old conversation session", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    await session.ask("First question");
    const agent = launches(session.log)[1];
    assert.ok(agent !== undefined && processAlive(agent), "the first Step holds its agent");

    rmSync(path.join(session.root, ".tours", "architecture.tour"));
    const refused = await session.ask("There is no selected Step now");
    assert.equal(refused.result.isError, true, "the empty reading refuses the question");
    await waitUntil(
      () => !processAlive(agent),
      "the refused question bypassed the Tour boundary and kept the old agent alive"
    );
  } finally {
    await session.cleanup();
  }
});

test("stop observes a Step changed through the shared reading manager", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    await session.ask("First Step question");
    const leftAgent = launches(session.log)[1];
    assert.ok(leftAgent !== undefined && processAlive(leftAgent), "the first Step holds its agent");

    // Another adapter moves the one authoritative reading selection. The next
    // MCP tool must observe that boundary before acting on the new Step; it
    // must not leave the old Step's technical session running behind it.
    const moved = await session.manager.select({
      sessionId: session.sessionId,
      workspace: session.root,
      tourId: session.tourId,
      stepIndex: 1
    });
    const stopped = await session.stop(moved.revision);
    assert.deepEqual(stopped.conversation?.exchanges, [], "stop targets the newly selected Step");
    await waitUntil(
      () => !processAlive(leftAgent),
      "stop bypassed the shared selection change and kept the old Step's agent alive"
    );
  } finally {
    await session.cleanup();
  }
});

test("two workspaces with identical Tour ids keep their conversations apart", { timeout: 60_000 }, async () => {
  // Two workspaces holding byte-identical Tour files, discovered under one
  // shared Tour identity: the one risk a conversation key built from the Tour
  // id alone would mix. Each workspace's source file differs, so the code a
  // question is grounded in proves which workspace answered.
  const rootA = fixture({ "architecture.tour": ARCHITECTURE }, SOURCE);
  const rootB = fixture({ "architecture.tour": ARCHITECTURE }, SOURCE.replace(/value/g, "other"));
  const previousWorkspace = process.env.CODETOUR_WORKSPACE;
  // One manager whose discovery assigns the same Tour identity in both
  // workspaces, and one composition whose agents journal inside the workspace
  // they answer for.
  const manager = new ReadingSessionManager({
    discover: async workspaceRoot => {
      const tours = await discoverWorkspaceTours(workspaceRoot);
      return tours.map(tour => ({ ...tour, id: "file:///identical.tour" }));
    }
  });
  const conversation = createMcpAppConversation({ profiles: [workspaceJournalProfile()] });
  const server = createCodeTourAppServer({
    loadReaderHtml: async () => "<!doctype html><title>CodeTour MCP App</title>",
    readingSessions: manager,
    conversation
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-app-conversation-test", version: "0.1.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  const logA = path.join(rootA, "agent.log");
  const logB = path.join(rootB, "agent.log");
  try {
    // Two reading sessions, one per workspace, holding the same Tour id.
    process.env.CODETOUR_WORKSPACE = rootA;
    const openedA = await client.callTool({ name: "show_codetour", arguments: {} });
    const sessionA = (openedA.structuredContent as { sessionId?: string }).sessionId!;
    const readingA = await client.callTool({ name: "codetour_reading", arguments: { sessionId: sessionA } });
    process.env.CODETOUR_WORKSPACE = rootB;
    const openedB = await client.callTool({ name: "show_codetour", arguments: {} });
    const sessionB = (openedB.structuredContent as { sessionId?: string }).sessionId!;
    const readingB = await client.callTool({ name: "codetour_reading", arguments: { sessionId: sessionB } });
    assert.notEqual(sessionA, sessionB);
    assert.equal(readingShapeOf(readingA).selectedTourId, "file:///identical.tour");
    assert.equal(readingShapeOf(readingB).selectedTourId, "file:///identical.tour", "both workspaces hold the same Tour identity");

    // A question in each workspace, asked under that workspace's identity.
    process.env.CODETOUR_WORKSPACE = rootA;
    const askedA = await client.callTool({
      name: "codetour_ask",
      arguments: {
        sessionId: sessionA,
        revision: readingShapeOf(readingA).revision,
        question: "Question in workspace A?"
      }
    });
    assert.notEqual(askedA.isError, true);
    process.env.CODETOUR_WORKSPACE = rootB;
    const askedB = await client.callTool({
      name: "codetour_ask",
      arguments: {
        sessionId: sessionB,
        revision: readingShapeOf(readingB).revision,
        question: "Question in workspace B?"
      }
    });
    assert.notEqual(askedB.isError, true);

    // Each agent was grounded in its own workspace's code, and neither
    // journal holds the other workspace's question.
    const promptsA = promptBlocksOf(logA);
    const promptsB = promptBlocksOf(logB);
    assert.equal(promptsA.length, 1, "workspace A's agent was asked once");
    assert.equal(promptsB.length, 1, "workspace B's agent was asked once");
    assert.ok(promptsA[0][0].includes("const value70 = 70;"), "A's question is grounded in A's code");
    assert.ok(promptsB[0][0].includes("const other70 = 70;"), "B's question is grounded in B's code");
    assert.ok(!promptsA.join("\n").includes("workspace B"), "the other workspace's question never travels");
    assert.ok(!promptsB.join("\n").includes("workspace A"), "the other workspace's question never travels");
    assert.ok(!promptsB.join("\n").includes("const value70 = 70;"), "A's code never grounds B's question");
    // One technical session per reader, opened on demand: the probe's session
    // and the Step's own, in each workspace.
    assert.equal(sessionsOpened(logA), 2);
    assert.equal(sessionsOpened(logB), 2);

    // An identity held for one workspace is refused from the other, even with
    // identical Tour files and Tour ids.
    const foreign = await client.callTool({
      name: "codetour_ask",
      arguments: {
        sessionId: sessionA,
        revision: readingShapeOf(readingA).revision,
        question: "Crossing workspaces?"
      }
    });
    assert.equal(foreign.isError, true, "a session identity held for another workspace is refused");
    assert.equal(promptBlocksOf(logA).length, 1, "the refused question reached no agent");
    assert.equal(promptBlocksOf(logB).length, 1);
  } finally {
    await client.close().catch(() => {});
    await conversation.dispose();
    if (previousWorkspace === undefined) {
      delete process.env.CODETOUR_WORKSPACE;
    } else {
      process.env.CODETOUR_WORKSPACE = previousWorkspace;
    }
    await waitUntil(
      () => ![logA, logB].some(log => launches(log).some(pid => processAlive(pid))),
      "ending the readings left an agent process behind"
    );
    await rm(rootA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(rootB, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("the agent picker is app-only, demands an explicit reading session, and opens only on an explicit action", { timeout: 60_000 }, async () => {
  // Two fake ACP profiles and one catalogue entry whose executable is absent
  // here: the picker lists what the catalogue really holds, nothing hardcoded.
  const journals = mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-catalogue-"));
  const logA = path.join(journals, "agent-a.log");
  const logB = path.join(journals, "agent-b.log");
  const session = await reading({
    profiles: [
      namedFakeProfile("FakeA", 0, logA),
      namedFakeProfile("FakeB", 1, logB),
      {
        name: "Ghost",
        rank: 2,
        entry: cwd => ({ command: "codetour-no-such-agent-457", args: [], cwd })
      }
    ],
    journals: [logA, logB]
  });
  try {
    // Discovered, app-only like every reading tool (#461), no Entrypoint.
    const tools = (await session.client.listTools()).tools;
    const picker = tools.find(candidate => candidate.name === "codetour_agent");
    assert.ok(picker, "codetour_agent is discovered");
    const ui = uiMetaOf(picker);
    assert.deepEqual(ui.visibility, ["app"], "the agent picker stays app-only");
    assert.equal(ui.resourceUri, "ui://codetour/reader");
    assert.equal(ui.entrypoints, undefined, "the agent picker declares no Entrypoint");

    // Association is explicit (#464): no identity is never guessed.
    const noIdentity = await session.client.callTool({ name: "codetour_agent", arguments: {} });
    assert.equal(noIdentity.isError, true, "a picker call without a session identity is refused");
    assert.match(JSON.stringify(noIdentity), /explicit reading session/i);
    const unknown = await session.client.callTool({
      name: "codetour_agent",
      arguments: { sessionId: "file:///never-opened" }
    });
    assert.equal(unknown.isError, true, "an identity the server does not hold is refused");

    // The refusals started nothing.
    assert.deepEqual(recordsOf(logA), [], "a refused picker call starts no agent process");
    assert.deepEqual(recordsOf(logB), [], "a refused picker call starts no agent process");

    // Reading and navigation stay model-free: they never open the picker.
    await session.reading();
    await session.selectStep(1);
    await session.selectStep(0);
    assert.deepEqual(recordsOf(logA), [], "reading and navigation start no probe and no agent");
    assert.deepEqual(recordsOf(logB), [], "reading and navigation start no probe and no agent");

    // The explicit picker opening is what settles the catalogue: the profiles
    // still unverified are probed once, as opening any selector asks (ADR 0033).
    const { result, shape } = await session.agent();
    assert.notEqual(result.isError, true);
    assert.equal(shape.sessionId, session.sessionId);
    const agents = shape.agents?.agents ?? [];
    assert.deepEqual(
      agents.map(agent => agent.name),
      ["FakeA", "FakeB", "Ghost"],
      "the picker lists every catalogue profile in rank order"
    );
    const [a, b, ghost] = agents;
    assert.equal(a?.state, "available");
    assert.equal(a?.selected, true, "the automatic selection picked the first available profile");
    assert.equal(b?.state, "available", "opening the selector probed the profiles still unverified");
    assert.equal(b?.selected, false);
    assert.equal(ghost?.state, "not-installed", "an absent executable is reported, not hidden");
    assert.equal(ghost?.selectable, false, "a profile that is not installed cannot be picked");
    assert.equal(shape.agents?.settled, true, "the returned catalogue is settled");
    assert.equal(shape.agents?.unavailable, false);
  } finally {
    await session.cleanup();
    await rm(journals, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

/** The text fallback of a tool result, for clients without MCP Apps. */
function textOf(result: { content?: unknown }): string {
  const blocks = (result.content ?? []) as Array<{ type?: string; text?: string }>;
  return blocks.find(block => block.type === "text")?.text ?? "";
}

test("choosing another agent releases the old process, and the next question opens on the chosen agent with the Step Context and the completed history exactly once", { timeout: 60_000 }, async () => {
  const journals = mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-choice-"));
  const logA = path.join(journals, "agent-a.log");
  const logB = path.join(journals, "agent-b.log");
  const session = await reading({
    profiles: [
      namedFakeProfile("FakeA", 0, logA),
      namedFakeProfile("FakeB", 1, logB),
      {
        name: "Ghost",
        rank: 2,
        entry: cwd => ({ command: "codetour-no-such-agent-457", args: [], cwd })
      }
    ],
    journals: [logA, logB]
  });
  try {
    // The explicit picker opening settles the catalogue; FakeA answers by rank.
    const opened = await session.agent();
    assert.notEqual(opened.result.isError, true);
    assert.equal(opened.shape.agents?.agents?.find(agent => agent.selected)?.name, "FakeA");

    // FakeA answers the first question; its conversation process stays up.
    const first = await session.ask("Why does it read line 70?");
    assert.notEqual(first.result.isError, true);
    assert.equal(first.shape.conversation?.exchanges?.[0]?.answer, "Tour answer, part two.");
    const launchesA = launches(logA);
    assert.equal(launchesA.length, 2, "the probe and the conversation launched on FakeA");
    const conversationA = launchesA[1];
    assert.ok(processAlive(conversationA), "FakeA's conversation agent remains active");

    // A profile that is not installed is refused honestly, and changes nothing.
    const ghost = await session.agent("Ghost");
    assert.notEqual(ghost.result.isError, true);
    assert.equal(ghost.shape.changed, false, "a not-installed profile is not chosen");
    assert.equal(ghost.shape.requested, "Ghost");
    assert.match(textOf(ghost.result), /not installed/i);
    assert.equal(ghost.shape.agents?.agents?.find(agent => agent.selected)?.name, "FakeA", "the selection did not move");
    assert.ok(processAlive(conversationA), "a refused choice releases nothing");

    // An unknown name is refused honestly, and changes nothing either.
    const nobody = await session.agent("Nobody");
    assert.notEqual(nobody.result.isError, true);
    assert.equal(nobody.shape.changed, false, "an unknown profile is not chosen");
    assert.match(textOf(nobody.result), /no agent profile named/i);
    assert.equal(nobody.shape.agents?.agents?.find(agent => agent.selected)?.name, "FakeA");
    assert.ok(processAlive(conversationA), "a refused choice releases nothing");

    // The reader chooses FakeB: the choice takes effect and is reported as such.
    const chosen = await session.agent("FakeB");
    assert.notEqual(chosen.result.isError, true);
    assert.equal(chosen.shape.changed, true, "the choice moved the selection");
    assert.equal(chosen.shape.requested, "FakeB");
    assert.match(textOf(chosen.result), /answers from now on/i);
    const agents = chosen.shape.agents?.agents ?? [];
    assert.equal(agents.find(agent => agent.name === "FakeB")?.selected, true, "FakeB is selected");
    assert.equal(agents.find(agent => agent.name === "FakeA")?.selected, false, "FakeA is no longer selected");
    // The response carries the honest state and the Step's conversation view.
    assert.equal(chosen.shape.conversation?.exchanges?.length, 1, "the history stays with the Step");
    assert.equal(chosen.shape.conversation?.exchanges?.[0]?.question, "Why does it read line 70?");

    // The old agent's process dies with the choice (ADR 0042).
    await waitUntil(() => !processAlive(conversationA), "the old agent's process outlived the choice");

    // The next question opens on FakeB with the Step Context and the completed
    // history — exactly once — and the question last.
    const second = await session.ask("What answers after the change?");
    assert.notEqual(second.result.isError, true);
    assert.equal(second.shape.conversation?.exchanges?.[1]?.answer, "Tour answer, part two.");
    const promptsB = promptBlocksOf(logB);
    assert.equal(promptsB.length, 1, "one question reached FakeB");
    const opening = promptsB[0];
    assert.ok(opening[0].includes("Description: " + DESCRIPTION), `Expected the Step's description in:\n${opening[0]}`);
    assert.ok(opening[0].includes("File: src/pipeline.ts"), `Expected the Step's file in:\n${opening[0]}`);
    assert.ok(opening[0].includes("Code provenance:"), `Expected the Code Provenance in:\n${opening[0]}`);
    const historyBlocks = opening.filter(block => block.includes("Previous exchanges of this tour step conversation, oldest first:"));
    assert.equal(historyBlocks.length, 1, "the completed history travels exactly once");
    assert.ok(opening.some(block => block.includes("Reader: Why does it read line 70?")), "the earlier question travels back");
    assert.ok(opening.some(block => block.includes("Agent: Tour answer, part two.")), "with the answer it was given");
    assert.equal(opening[opening.length - 1], "What answers after the change?", "the question comes last");
    // The question never reached FakeA again.
    assert.equal(promptBlocksOf(logA).length, 1, "the old agent was not asked again");

    // The follow-up on FakeB sends only the question, on the same session:
    // the context and history are not replayed a second time (ADR 0042).
    await session.ask("And after that?");
    const allB = promptBlocksOf(logB);
    assert.equal(allB.length, 2);
    assert.deepEqual(allB[1], ["And after that?"], "a follow-up sends the question and nothing else");
    const sessionIdsB = promptSessionIds(logB);
    assert.equal(sessionIdsB[0], sessionIdsB[1], "the same technical session answers both");
  } finally {
    await session.cleanup();
    await rm(journals, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a choice during an answer is refused honestly, and the interrupted exchange stays out of the history the chosen agent receives", { timeout: 60_000 }, async () => {
  // FakeA's first prompt streams one fragment and then stays in flight, so the
  // choice can be attempted while an answer streams.
  const journals = mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-busy-"));
  const logA = path.join(journals, "agent-a.log");
  const logB = path.join(journals, "agent-b.log");
  const session = await reading({
    profiles: [namedFakeProfile("FakeA", 0, logA, "slow-once"), namedFakeProfile("FakeB", 1, logB)],
    journals: [logA, logB]
  });
  try {
    const opened = await session.agent();
    assert.notEqual(opened.result.isError, true);

    // FakeA's answer is in flight: one fragment streamed, then it waits.
    const asking = session.ask("First question while slow?");
    await waitUntil(() => chunksOf(logA).includes("Working"), "the fragment never streamed");
    const conversationA = launches(logA)[1];
    assert.ok(conversationA !== undefined && processAlive(conversationA), "FakeA's agent is answering");

    // The choice is refused honestly: the engine's one flow guard owns it, and
    // nothing is released underneath the streaming answer.
    const busy = await session.agent("FakeB");
    assert.notEqual(busy.result.isError, true);
    assert.equal(busy.shape.changed, false, "a choice during an answer is not applied");
    assert.match(textOf(busy.result), /answer is in progress/i);
    assert.equal(busy.shape.agents?.agents?.find(agent => agent.selected)?.name, "FakeA", "the selection did not move");
    assert.ok(processAlive(conversationA), "the refused choice released nothing");
    assert.equal(promptBlocksOf(logB).length, 0, "the chosen agent was never asked");

    // The reader stops the answer: the exchange is interrupted and released.
    const stopped = await session.stop();
    assert.equal(stopped.conversation?.exchanges?.[0]?.interrupted, true);
    await waitUntil(() => !processAlive(conversationA), "the stopped answer kept its agent process");
    const settled = await asking;
    assert.equal(settled.shape.conversation?.exchanges?.[0]?.interrupted, true, "the late completion is ignored");

    // FakeA answers the next question at once (its second prompt), completing
    // an exchange that the chosen agent must receive.
    const second = await session.ask("Second question after the stop?");
    assert.notEqual(second.result.isError, true);
    assert.equal(second.shape.conversation?.exchanges?.[1]?.failed, false);
    assert.equal(second.shape.conversation?.exchanges?.[1]?.answer, "Tour answer, part two.");
    const relaunchedA = launches(logA)[2];
    assert.ok(relaunchedA !== undefined && processAlive(relaunchedA), "FakeA relaunched for the second question");

    // Now the choice takes effect and releases FakeA's process.
    const chosen = await session.agent("FakeB");
    assert.notEqual(chosen.result.isError, true);
    assert.equal(chosen.shape.changed, true);
    await waitUntil(() => !processAlive(relaunchedA), "the old agent's process outlived the choice");

    // The chosen agent receives the Step Context and the completed history:
    // the second exchange travels, the interrupted first one never does.
    await session.ask("Question on the chosen agent?");
    const promptsB = promptBlocksOf(logB);
    assert.equal(promptsB.length, 1, "one question reached FakeB");
    const opening = promptsB[0];
    assert.ok(opening[0].includes("Description: " + DESCRIPTION), `Expected the Step's description in:\n${opening[0]}`);
    const historyBlocks = opening.filter(block => block.includes("Previous exchanges of this tour step conversation, oldest first:"));
    assert.equal(historyBlocks.length, 1, "the completed history travels exactly once");
    assert.ok(opening.some(block => block.includes("Reader: Second question after the stop?")), "the completed exchange travels back");
    assert.ok(!opening.join("\n").includes("First question while slow?"), "the interrupted question is never re-injected");
    assert.ok(!opening.join("\n").includes("Working"), "the interrupted fragment is never replayed as an answer");
    assert.equal(opening[opening.length - 1], "Question on the chosen agent?");
  } finally {
    await session.cleanup();
    rmSync(journals, { recursive: true, force: true });
  }
});

test("a failed exchange stays out of the history the chosen agent receives, and the failed profile's error stays visible", { timeout: 60_000 }, async () => {
  // FakeA answers, then dies once its answer is written: the next question on
  // its dead session fails without reaching any agent.
  const journals = mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-failed-"));
  const logA = path.join(journals, "agent-a.log");
  const logB = path.join(journals, "agent-b.log");
  const session = await reading({
    profiles: [namedFakeProfile("FakeA", 0, logA, "exit-after-answer"), namedFakeProfile("FakeB", 1, logB)],
    journals: [logA, logB]
  });
  try {
    const opened = await session.agent();
    assert.notEqual(opened.result.isError, true);

    // FakeA answers the first question, then its process exits.
    const first = await session.ask("First question before the crash?");
    assert.notEqual(first.result.isError, true);
    assert.equal(first.shape.conversation?.exchanges?.[0]?.failed, false);
    const conversationA = launches(logA)[1];
    await waitUntil(() => !processAlive(conversationA), "FakeA's process did not exit after its answer");

    // The next question on the dead session fails, without reaching an agent.
    const crashed = await session.ask("Question on the dead agent?");
    assert.notEqual(crashed.result.isError, true);
    assert.equal(crashed.shape.conversation?.exchanges?.[1]?.failed, true, "the dead session lands as a failed exchange");
    assert.equal(promptBlocksOf(logA).length, 1, "the failed question never reached an agent");

    // The reader chooses FakeB: the choice takes effect, and FakeA's failure
    // stays visible in the catalogue instead of being hidden.
    const chosen = await session.agent("FakeB");
    assert.notEqual(chosen.result.isError, true);
    assert.equal(chosen.shape.changed, true);
    const agents = chosen.shape.agents?.agents ?? [];
    assert.equal(agents.find(agent => agent.name === "FakeB")?.selected, true);
    const degraded = agents.find(agent => agent.name === "FakeA");
    assert.equal(degraded?.state, "connection-error", "the failed profile's state is reported");
    assert.ok((degraded?.detail ?? "").length > 0, "the failure's reason stays visible as the profile's detail");
    assert.equal(degraded?.selected, false);

    // The chosen agent receives the Step Context and the completed history:
    // the first exchange travels, the failed one never does.
    await session.ask("Question after the failure?");
    const promptsB = promptBlocksOf(logB);
    assert.equal(promptsB.length, 1, "one question reached FakeB");
    const opening = promptsB[0];
    assert.ok(opening[0].includes("Description: " + DESCRIPTION), `Expected the Step's description in:\n${opening[0]}`);
    const historyBlocks = opening.filter(block => block.includes("Previous exchanges of this tour step conversation, oldest first:"));
    assert.equal(historyBlocks.length, 1, "the completed history travels exactly once");
    assert.ok(opening.some(block => block.includes("Reader: First question before the crash?")), "the completed exchange travels back");
    assert.ok(!opening.join("\n").includes("Question on the dead agent?"), "the failed question is never re-injected");
    assert.equal(opening[opening.length - 1], "Question after the failure?");
  } finally {
    await session.cleanup();
    rmSync(journals, { recursive: true, force: true });
  }
});

test("an in-band failure (resolved prompt, refusal stop reason) settles as a failed exchange, keeps its diagnostic visible, and releases its process", { timeout: 60_000 }, async () => {
  // The field incident's failure class (spec #457/#465): the provider error
  // travels as streamed text and the session/prompt request RESOLVES with a
  // refusal stop reason. Classification reads the stop reason on the wire,
  // never the text — no Error/quota/provider wording is matched anywhere.
  const session = await reading({ behavior: "in-band-refusal-once" });
  try {
    const { result, shape } = await session.ask("First question?");
    assert.notEqual(result.isError, true);
    const exchanges = shape.conversation?.exchanges ?? [];
    assert.equal(exchanges.length, 1, "the question entered the Step's conversation");
    assert.equal(
      exchanges[0].failed,
      true,
      "the in-band failure settles as a failed exchange, not a clean answer"
    );
    assert.equal(exchanges[0].pending, false);
    assert.equal(exchanges[0].interrupted, false);
    assert.equal(shape.conversation?.responding, false);
    // The diagnostic stays visible: what the agent streamed is carried into
    // the failed exchange, never hidden by the classification.
    assert.match(
      exchanges[0].answer ?? "",
      /monthly quota/,
      "the streamed diagnostic stays visible in the failed exchange"
    );

    // The failure released the session and its child process (ADR 0042,
    // ticket #465 AC3 "à l'erreur").
    await waitUntil(
      () => !launches(session.log).some(pid => processAlive(pid)),
      "the in-band failure kept its agent process"
    );
  } finally {
    await session.cleanup();
  }
});

test("an in-band failed exchange never enters the history the next opening replays", { timeout: 60_000 }, async () => {
  const session = await reading({ behavior: "in-band-refusal-once" });
  try {
    await session.ask("First question?");
    // Any later opening of the Step's session — here after a detour to the
    // other Step and back — replays only completed exchanges (ADR 0042).
    await session.selectStep(1);
    await session.selectStep(0);
    const { shape: next } = await session.ask("After the failure?");

    const prompts = promptBlocksOf(session.log);
    assert.equal(prompts.length, 2, "two questions reach the agent");
    const reopened = prompts[1];
    assert.ok(reopened[0].includes("Description: " + DESCRIPTION), "the Step is grounded again");
    assert.ok(
      !reopened.join("\n").includes("Previous exchanges"),
      `the failed exchange never enters the history:\n${reopened.join("\n")}`
    );
    assert.ok(
      !reopened.join("\n").includes("monthly quota"),
      "the failure's text is never replayed into a later prompt"
    );
    assert.ok(
      !reopened.join("\n").includes("First question?"),
      "the failed question is not re-injected either"
    );
    assert.equal(reopened[reopened.length - 1], "After the failure?");

    // The conversation keeps the failed exchange marked as failed, and the
    // next question answers cleanly on a fresh session.
    const exchanges = next.conversation?.exchanges ?? [];
    assert.equal(exchanges.length, 2);
    assert.equal(exchanges[0].failed, true, "the failed exchange stays marked failed");
    assert.equal(exchanges[1].failed, false);
    assert.equal(exchanges[1].answer, "Tour answer, part two.");
  } finally {
    await session.cleanup();
  }
});
