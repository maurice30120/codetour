import * as assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import * as nodeModule from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentProfile } from "codetour-agent-management";
import { createVscodeHost } from "../test/vscodeHost";
import { NarrationController } from "./narration/NarrationController";
import type { NarrationEngine } from "./narration/SystemSpeech";
import { createReader } from "./reader/reader";
import { createReaderAgentController } from "./stepChatSupport";
import { composeConversationResponder } from "./terminal";

/**
 * The terminal reader and the VS Code panel drive the same Agent Controller
 * (spec #383): given one catalogue, one probe and one fallback policy, both
 * surfaces must pick the same Agent Profile and name the same agent that
 * answered. The VS Code host is the in-memory stub the player suite uses, so
 * both halves run in process against the deterministic fake ACP agent.
 */

const host = createVscodeHost();
const originalLoad = (nodeModule as unknown as { _load: unknown })._load as (
  request: string,
  ...args: unknown[]
) => unknown;
(nodeModule as unknown as { _load: unknown })._load = function (
  request: string,
  ...args: unknown[]
) {
  if (request === "vscode") {
    return host.vscode;
  }
  return originalLoad.apply(this, [request, ...args]);
};

const { setStepChatAgentController, setStepChatResponder, openStepChatAgents,
  probeStepChatUnverifiedAgents, askTourStepQuestion, closeStepChatAgents } =
  require("../player/stepChat");
const { createAgentController } = require("codetour-agent-management");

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

function promptCount(logPath: string): number {
  try {
    return readFileSync(logPath, "utf8")
      .split("\n")
      .filter(line => line.includes('"session/prompt"')).length;
  } catch {
    return 0;
  }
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

test("the terminal and VS Code pick the same Agent Profile from one catalogue", {
  timeout: 120_000
}, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-agent-parity-"));
  const copilotLog = path.join(root, "copilot.log");
  const vibeLog = path.join(root, "vibe.log");
  const entry = (logPath: string, behavior?: string) => (cwd: string) => ({
    command: process.execPath,
    args: [fakeAgent, logPath, ...(behavior ? [behavior] : [])],
    cwd
  });
  // One catalogue, shared by both surfaces: Copilot is the higher-ranked
  // profile and its probe answers, but it cannot hold a conversation (it has
  // no Ask mode), so only the initial automatic selection may slide to Vibe.
  const profiles: readonly AgentProfile[] = [
    { name: "Copilot", rank: 0, entry: entry(copilotLog, "no-ask-mode") },
    { name: "Vibe", rank: 1, entry: entry(vibeLog) }
  ];

  const terminalController = createReaderAgentController(root, { profiles });
  const reader = createReader({
    tour: { id: "parity", title: "Parity", steps: [{ title: "Only", description: "Step" }] },
    root,
    speech: new NarrationController({ engine: new MuteSpeechEngine() }),
    descriptionRenderer: async () => "<p>rendered</p>",
    resolveStepContext: () => ({ kind: "none" }),
    responder: composeConversationResponder(
      terminalController,
      terminalController.openSession()
    )
  });
  try {
    await terminalController.open();
    await reader.open();
    // Opening the terminal's agent selector verifies the profiles the initial
    // probe left unverified: the same step opening the VS Code selector asks.
    reader.pressKey({ key: "h" });
    await waitUntil(
      () => (terminalController.state().agents[1].state === "available" ? true : undefined),
      "Vibe to be verified by the selector"
    );
    reader.pressKey({ key: "Escape" });
    await reader.ask("Qui répond ?");
    const terminalAgent = reader.getState().conversation.agent;
    assert.deepEqual(terminalAgent, { agent: "Vibe", effective: true });

    // The VS Code panel composes the same catalogue and asks the same question.
    setStepChatResponder(undefined);
    setStepChatAgentController(() => createAgentController({
      workspaceRoot: root,
      profiles
    }));
    openStepChatAgents(root);
    await probeStepChatUnverifiedAgents();
    const view = await askTourStepQuestion({
      tour: { id: "parity", title: "Parity", steps: [{ title: "Only", description: "Step" }] },
      step: 0,
      thread: undefined,
      workspaceRoot: host.vscode.Uri.file(root)
    }, "Qui répond ?");

    // Both surfaces named the profile that really answered, and neither asked
    // the profile the probe preselected.
    assert.deepEqual(view.agent, terminalAgent);
    assert.equal(promptCount(copilotLog), 0, "the broken profile answered nothing");
    assert.equal(promptCount(vibeLog), 2, "one question per reading surface");
  } finally {
    await reader.close();
    await closeStepChatAgents();
    setStepChatAgentController(undefined);
    // Dispose first, then use the asynchronous rimraf whose Windows EPERM
    // retries work on the pinned Node 24.18; the bound never hides failure.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("closing the panel returns the disposal a caller must await", async () => {
  let finishDispose: () => void = () => {};
  const disposal = new Promise<void>(resolve => { finishDispose = resolve; });
  let disposeCalls = 0;
  const fake = {
    openSession: () => ({}),
    onStateChanged: () => () => {},
    open: async () => {},
    dispose: () => {
      disposeCalls++;
      return disposal;
    }
  };
  setStepChatResponder(undefined);
  setStepChatAgentController(() => fake);
  openStepChatAgents("/fixture");
  try {
    const closing = closeStepChatAgents();
    assert.ok(closing instanceof Promise, "the caller receives the controller's disposal promise");
    assert.equal(disposeCalls, 1);
    let resumed = false;
    const observed = closing.then(() => { resumed = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(resumed, false, "the caller cannot resume while disposal is pending");
    finishDispose();
    await observed;
    assert.equal(resumed, true);
  } finally {
    finishDispose();
    await closeStepChatAgents();
    setStepChatAgentController(undefined);
  }
});
