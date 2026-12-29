import * as assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentProfile } from "codetour-agent-management";
import type { CodeTour } from "../store";
import { loadTour } from "../store/tourSchema";
import { NarrationController } from "./narration/NarrationController";
import type { NarrationEngine } from "./narration/SystemSpeech";
import type { ConversationResponder } from "./reader/collaborators";
import { TourStepConversation } from "./reader/conversation";
import { createReader, type TourReader } from "./reader/reader";
import { composeConversationResponder, composeTerminalReader } from "./terminal";
import { createReaderAgentController } from "./stepChatSupport";

/**
 * The composition root's adaptation of the Agent Controller to the reader's
 * `ConversationResponder` port (spec #93, spec #383): the terminal drives the
 * same controller as the VS Code panel, so the picker, the status line and the
 * model display read the controller's state and its events, and a terminal
 * connection plan is displayed rather than run. Faked at the transport seam:
 * the deterministic fake ACP agent, no PTY.
 */

const tour: CodeTour = loadTour(
  JSON.stringify({
    title: "Composition",
    steps: [{ file: "src/a.ts", line: 1, description: "Only Step" }]
  }),
  "file:///repo/.tours/composition.tour"
);

// The fake ACP agent is the package's test helper: its build compiles it next
// to the package entry point, so the test launches the built script.
const fakeAgent = path.join(
  path.dirname(require.resolve("codetour-agent-management")),
  "fakeAcpAgent.js"
);

/** The engine fake the narration controller composes over, like the reader suite's. */
class MuteSpeechEngine implements NarrationEngine {
  dispose(): void {}
  cancel(): void {}
  async speak(): Promise<void> {}
}

/** The `CODETOUR_ACP_COMMAND` escape hatch pointed at the fake agent, as a reader would set it. */
function fakeAgentEnv(logPath: string, behavior?: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CODETOUR_ACP_COMMAND: process.execPath,
    CODETOUR_ACP_ARGS: [fakeAgent, logPath, ...(behavior ? [behavior] : [])].join(" ")
  };
}

/** One Agent Profile launched as the fake agent in the workspace under test. */
function fakeProfile(
  name: string,
  rank: number,
  root: string,
  logPath: string,
  behavior?: string
): AgentProfile {
  return {
    name,
    rank,
    entry: cwd => ({
      command: process.execPath,
      args: [fakeAgent, logPath, ...(behavior ? [behavior] : [])],
      cwd
    })
  };
}

/** A reader over the port the composition produced, as the entry point builds it. */
function readerOver(responder: ConversationResponder | undefined, root: string): TourReader {
  return createReader({
    tour,
    root,
    speech: new NarrationController({ engine: new MuteSpeechEngine() }),
    descriptionRenderer: async () => "<p>rendered</p>",
    resolveStepContext: () => ({ kind: "none" }),
    responder
  });
}

/** The reader the whole composition root builds for one workspace. */
function composedReader(root: string, env: NodeJS.ProcessEnv): TourReader {
  return composeTerminalReader({ tour, root, columns: 120, rows: 30, env });
}

async function waitUntil<T>(check: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = check();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for " + what);
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

interface FakeAgentLogRecord {
  method: string;
  params?: Record<string, unknown>;
  outcome?: string;
}

function logRecords(logPath: string): FakeAgentLogRecord[] {
  try {
    return readFileSync(logPath, "utf8")
      .split("\n")
      .filter(line => line.trim().length > 0)
      .map(line => (JSON.parse(line) as FakeAgentLogRecord));
  } catch {
    return [];
  }
}

/** True while the process of the last agent launch the log recorded runs. */
function agentAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The message blocks the agent received, oldest first. */
function promptBlocks(logPath: string): string[][] {
  return logRecords(logPath)
    .filter(record => record.method === "session/prompt")
    .map(record => {
      const params = record.params as { prompt: { text: string }[] };
      return params.prompt.map(block => block.text);
    });
}

function logMethods(logPath: string): string[] {
  try {
    return readFileSync(logPath, "utf8")
      .split("\n")
      .filter(line => line.trim().length > 0)
      .map(line => (JSON.parse(line) as FakeAgentLogRecord).method);
  } catch {
    return [];
  }
}

test("the composed reader probes the CODETOUR_ACP_COMMAND agent and lists the models it announces", {
  timeout: 60_000
}, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-terminal-composition-"));
  const logPath = path.join(root, "agent.log");
  const reader = composedReader(root, fakeAgentEnv(logPath, "model-option"));
  try {
    await reader.open();
    // The probe runs behind the first paint: once it settles the reader names
    // the profile the catalogue selected, not the first command on PATH.
    const identity = await waitUntil(
      () => reader.getState().conversation.agent,
      "the probed agent to be named"
    );
    assert.deepEqual(identity, { agent: "custom", effective: false });

    // The picker lists exactly the values the agent announced, groups
    // flattened, with the model the agent confirms highlighted (ADR 0036).
    reader.pressKey({ key: "m" });
    const picker = reader.getState().picker;
    assert.ok(picker, "the model picker is open");
    assert.deepEqual(picker.items, [
      { label: "Fast", effective: false },
      { label: "Balanced", effective: false },
      { label: "Smart", effective: true }
    ]);

    // The choice is a request: it reaches the agent's next session, which
    // opens on the remembered value (ADR 0033).
    reader.pressKey({ key: "ArrowUp" });
    reader.pressKey({ key: "Enter" });
    await reader.ask("Why?");
    const methods = logMethods(logPath);
    assert.ok(methods.includes("session/set_config_option"), methods.join(","));
    assert.ok(
      methods.indexOf("session/set_config_option") < methods.indexOf("session/prompt"),
      "the remembered model is applied before the question: " + methods.join(",")
    );
    assert.equal(reader.getState().conversation.agent?.model, "balanced");
    assert.equal(reader.getState().conversation.agent?.effective, true);
  } finally {
    await reader.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a refused model keeps the agent's own value and says so on the status line", {
  timeout: 60_000
}, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-terminal-refused-"));
  const logPath = path.join(root, "agent.log");
  const reader = composedReader(root, fakeAgentEnv(logPath, "model-refused"));
  try {
    await reader.open();
    await waitUntil(() => reader.getState().conversation.agent, "the probed agent");
    await reader.ask("Why?");

    reader.pressKey({ key: "m" });
    // The picker opens on the model the agent confirms (Smart), one row up is
    // the value the agent will refuse.
    reader.pressKey({ key: "ArrowUp" });
    reader.pressKey({ key: "Enter" });
    // The agent kept its own model; the reader is told, next to the profile.
    const refused = await waitUntil(
      () => reader.getState().status.rightSegments.find(segment => segment.includes("refused")),
      "the refused model"
    );
    assert.equal(refused, "model: Balanced refused");
    assert.ok(
      reader.getState().status.rightSegments.includes("custom · smart (effective)"),
      reader.getState().status.rightSegments.join(" · ")
    );
  } finally {
    await reader.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("an agent that announces no model says so instead of inventing values", {
  timeout: 60_000
}, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-terminal-agent-managed-"));
  const logPath = path.join(root, "agent.log");
  const reader = composedReader(root, fakeAgentEnv(logPath));
  try {
    await reader.open();
    await waitUntil(() => reader.getState().conversation.agent, "the probed agent");
    reader.pressKey({ key: "m" });
    // Before a session handshake the reader says the agent has not announced
    // its models yet; after one, that the agent manages them itself.
    const before = await waitUntil(
      () => {
        const notice = reader.getState().picker?.notice;
        return notice && notice !== "connecting to the agent…" ? notice : undefined;
      },
      "the picker to report the agent's model state"
    );
    assert.deepEqual(reader.getState().picker?.items, []);
    assert.equal(before, "the agent has not announced its models yet");
    reader.pressKey({ key: "Escape" });
    await reader.ask("Why?");
    reader.pressKey({ key: "m" });
    assert.equal(reader.getState().picker?.notice, "agent-managed model");
  } finally {
    await reader.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("the reader picks an installed agent and its model before sending a question", {
  timeout: 60_000
}, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-reader-agents-"));
  const copilotLog = path.join(root, "copilot.log");
  const piLog = path.join(root, "pi.log");
  const controller = createReaderAgentController(root, {
    profiles: [
      fakeProfile("Copilot", 0, root, copilotLog, "model-option"),
      fakeProfile("Pi", 1, root, piLog, "model-option")
    ]
  });
  const responder = composeConversationResponder(controller, controller.openSession());
  const reader = readerOver(responder, root);
  try {
    await controller.open();
    await reader.open();
    assert.match(reader.getState().status.hints, /h agent · m model/);
    reader.pressKey({ key: "h" });
    // Only the profiles installed here are listed, in rank order: the probe
    // classified both, so the not-installed ones never appear.
    assert.deepEqual(reader.getState().picker?.items.map(item => item.label), ["Copilot", "Pi"]);
    reader.pressKey({ key: "ArrowDown" });
    reader.pressKey({ key: "Enter" });
    assert.equal(reader.getState().conversation.agent?.agent, "Pi");

    reader.pressKey({ key: "m" });
    // Opening the selector probed Pi, which is where its models come from.
    const models = await waitUntil(
      () => {
        const items = reader.getState().picker?.items;
        return items?.length ? items : undefined;
      },
      "the models Pi announces"
    );
    assert.deepEqual(models.map(item => item.label), ["Fast", "Balanced", "Smart"]);
    assert.doesNotMatch(readFileSync(piLog, "utf8"), /session\/prompt/);
    reader.pressKey({ key: "ArrowUp" });
    reader.pressKey({ key: "Enter" });
    await reader.ask("Why?");
    const log = readFileSync(piLog, "utf8");
    assert.ok(log.includes("session/set_config_option"));
    assert.ok(log.indexOf("session/set_config_option") < log.indexOf("session/prompt"));
    assert.equal(reader.getState().conversation.agent?.model, "balanced");
    // The profile the reader left never answered.
    assert.doesNotMatch(readFileSync(copilotLog, "utf8"), /session\/prompt/);
  } finally {
    await reader.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("no installed Agent Profile leaves the composed reader without an agent", {
  timeout: 60_000
}, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-terminal-no-agent-"));
  const reader = composedReader(root, {
    ...process.env,
    CODETOUR_ACP_COMMAND: path.join(root, "codetour-absent-agent.js")
  });
  try {
    await reader.open();
    // Nothing was found by the probe: the reader paints its no-agent
    // guidance instead of an idle conversation nobody serves (spec #93).
    const state = await waitUntil(
      () => (reader.getState().conversation.hasResponder ? undefined : reader.getState()),
      "the settled probe to report no agent"
    );
    assert.equal(state.conversation.meta, "no agent");
    assert.equal(state.composer.mode, "unavailable");
    assert.equal(state.composer.hint, "no agent on PATH");
    reader.pressKey({ key: "h" });
    assert.deepEqual(reader.getState().picker?.items, []);
    assert.match(reader.getState().picker?.hint ?? "", /r refresh/);
  } finally {
    await reader.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a terminal connection plan is displayed with its exact command and never run", {
  timeout: 60_000
}, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-terminal-connect-"));
  const logPath = path.join(root, "agent.log");
  // The command the agent declares would leave this marker if anything ran it.
  const commandDir = path.join(root, "bin");
  mkdirSync(commandDir, { recursive: true });
  const marker = path.join(root, "terminal-command-ran");
  writeFileSync(path.join(commandDir, "codetour-fake-login"), `#!/bin/sh\ntouch "${marker}"\n`, {
    mode: 0o755
  });
  writeFileSync(path.join(commandDir, "codetour-fake-login.cmd"), `echo ran > "${marker}"\r\n`);
  const previousPath = process.env.PATH;
  process.env.PATH = `${commandDir}${path.delimiter}${previousPath ?? ""}`;
  const reader = composedReader(root, fakeAgentEnv(logPath, "auth-terminal"));
  try {
    await reader.open();
    // The profile is installed but needs a connection: the reader may pick it.
    await waitUntil(
      () => (reader.wouldConsume({ key: "h" }) ? true : undefined),
      "the probed catalogue to list its profile"
    );
    reader.pressKey({ key: "h" });
    reader.pressKey({ key: "Enter" });

    const notice = await waitUntil(
      () => reader.getState().conversation.connectionNotice,
      "the connection plan"
    );
    // The exact command, ready to copy, and nothing else: the terminal never
    // runs a plan (ADR 0033, decision of spec #383).
    assert.equal(notice, process.platform === "win32"
      ? "To connect Fake agent sign in, run in PowerShell: [Environment]::SetEnvironmentVariable('CODETOUR_FAKE_AUTH', '1'); & 'codetour-fake-login' '--connect'"
      : "To connect Fake agent sign in, run: env CODETOUR_FAKE_AUTH=1 codetour-fake-login --connect");
    assert.equal(reader.getState().conversation.hasInstalledAgent, true);
    assert.equal(existsSync(marker), false, "the terminal must never run a connection command");
    // The connection re-probes the profile alone, and only that profile.
    await waitUntil(
      () => (logMethods(logPath).filter(method => method === "session/new").length >= 2 ? true : undefined),
      "the profile to be probed again"
    );
    const probes = logMethods(logPath).filter(method => method === "session/new").length;
    reader.pressKey({ key: "h" });
    reader.pressKey({ key: "r" });
    await waitUntil(
      () => (logMethods(logPath).filter(method => method === "session/new").length > probes ? true : undefined),
      "the reader to refresh an already verified profile"
    );
  } finally {
    process.env.PATH = previousPath;
    await reader.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("the terminal reader clears every conversation and releases its ACP session", {
  timeout: 60_000
}, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-terminal-clear-"));
  const logPath = path.join(root, "agent.log");
  const reader = composedReader(root, fakeAgentEnv(logPath));
  try {
    await reader.open();
    await waitUntil(() => reader.getState().conversation.agent, "the probed agent");
    await reader.ask("Why?");
    assert.equal(reader.getState().conversation.exchanges.length, 1);
    const launches = logMethods(logPath).filter(method => method === "initialize").length;
    assert.equal(promptBlocks(logPath).length, 1);

    // The command the web reader offers as a button: `c clear`.
    assert.match(reader.getState().status.hints, /c clear/);
    reader.pressKey({ key: "c" });

    const cleared = reader.getState();
    assert.deepEqual(cleared.conversation.exchanges, []);
    assert.equal(cleared.conversation.responding, false);
    assert.equal(cleared.conversation.capturedProvenance, undefined);
    assert.doesNotMatch(cleared.status.hints, /c clear/);

    // The active session and its child process are released: the next question
    // starts a new one with the whole Step Context and no history.
    await reader.ask("Fresh start?");
    assert.ok(
      logMethods(logPath).filter(method => method === "initialize").length > launches,
      "a new ACP session answers the question after the clear"
    );
    const prompts = promptBlocks(logPath);
    assert.equal(prompts.length, 2);
    assert.ok(prompts[1].length >= 2, "the new session is grounded in its Step Context");
    assert.equal(prompts[1][prompts[1].length - 1], "Fresh start?");
  } finally {
    await reader.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a change of agent or model asked while an answer streams is ignored", {
  timeout: 60_000
}, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-terminal-guard-"));
  const copilotLog = path.join(root, "copilot.log");
  const vibeLog = path.join(root, "vibe.log");
  const controller = createReaderAgentController(root, {
    profiles: [
      // Copilot streams one chunk and keeps its turn open: the answer is
      // visibly in progress when the reader asks for another agent or model.
      fakeProfile("Copilot", 0, root, copilotLog, "slow"),
      fakeProfile("Vibe", 1, root, vibeLog)
    ]
  });
  const responder = composeConversationResponder(controller, controller.openSession());
  // The conversation the composition root wires into the reader.
  const conversation = new TourStepConversation({
    tour,
    root,
    responder,
    resolveStepContext: () => ({ kind: "none" })
  });
  try {
    await controller.open();
    conversation.activate(0);
    const asking = conversation.ask(0, "Why?");
    asking.catch(() => undefined);
    await waitUntil(
      () => (logMethods(copilotLog).includes("session/prompt") ? true : undefined),
      "the question to reach the agent"
    );
    const pid = logRecords(copilotLog)
      .filter(record => record.method === "agent-process")
      .map(record => (record as { pid?: number }).pid)
      .pop();
    assert.ok(pid !== undefined, "the answering agent process was launched");

    // The engine owns the flow guard: the reader's two requests change nothing.
    await conversation.selectAgent("Vibe");
    await conversation.selectModel("fast");

    assert.equal(conversation.isResponding(0), true, "the answer still streams");
    assert.equal(
      controller.state().agents.find(agent => agent.selected)?.name,
      "Copilot",
      "the answering Agent Profile is unchanged"
    );
    assert.ok(
      !logMethods(vibeLog).includes("session/prompt"),
      "the other Agent Profile never answered"
    );
    assert.deepEqual(logMethods(copilotLog).filter(method => method === "session/prompt").length, 1);
    assert.equal(agentAlive(pid!), true, "the streaming session and its child process are untouched");

    // The stop releases the session, so the composition leaves nothing behind.
    conversation.stop(0);
    assert.deepEqual(conversation.exchangesFor(0).map(exchange => exchange.interrupted), [true]);
    await waitUntil(
      () => (agentAlive(pid) ? undefined : true),
      "the stopped agent process to exit"
    );
  } finally {
    await conversation.dispose();
    await controller.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
