import { test } from "node:test";
import * as assert from "node:assert";
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as nodeModule from "module";
import * as path from "node:path";
import { createVscodeHost } from "../test/vscodeHost";

// The Tour Step Conversation talks to a real ACP agent process at the
// transport boundary: these tests register the production responder over a
// fake ACP agent entry, exactly like the installed Vibe entry, and observe
// the wire (Ask selection, step context, history) alongside the chat.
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

const { registerPlayerModule } = require("../player");
const {
  setStepChatAgentController,
  setStepChatResponder
} = require("./stepChat");
const { createAgentController } = require("codetour-agent-management");
const { createAcpStepChatResponder } = require("codetour-agent-management");

// The fake ACP agent is the package's test helper: its build compiles it next
// to the package entry point, so the test launches the built script.
const fakeAgentScript = path.join(
  path.dirname(require.resolve("codetour-agent-management")),
  "fakeAcpAgent.js"
);

const tour = {
  id: "file:///workspace/.tours/chat.tour",
  title: "1 - Chat Tour",
  description: "A tour with a chat",
  steps: [
    {
      title: "Player entry",
      description: "Le lecteur démarre ici.\n\nBienvenue dans le lecteur.",
      file: "src/player.ts",
      line: 3
    },
    {
      title: "Other file",
      description: "Une autre étape du tour.",
      file: "src/other.ts",
      line: 2
    },
    {
      title: "Presentation",
      description: "Étape sans cible de code."
    }
  ]
};

function seedWorkspace() {
  host.setFileContent(
    "src/player.ts",
    ['import { store } from "./store";', "", "startPlayer();"].join("\n")
  );
  host.setFileContent("src/other.ts", ["const other = true;", "run();"].join("\n"));
}

async function startTour() {
  seedWorkspace();
  await host.vscode.commands.executeCommand("codetourIA.startTour", tour);
  await host.vscode.commands.executeCommand("codetourIA.showStepDescription");
  await host.waitFor(() =>
    host.panelHtml().includes("Ask a question about this step")
  );
}

function chatPanel() {
  return host.livePanels("codetour.tour")[0]!;
}

// Closing any live panel also clears the in-memory conversations and
// releases the registered agent, so every test starts clean.
function resetChatState() {
  host.livePanels("codetour.tour").forEach(panel => panel.dispose());
}

interface StepChatUpdate {
  exchanges: {
    question: string;
    answerHtml: string;
    activityHtml?: string;
    forbiddenTools?: {
      toolCallId: string;
      kind?: string;
      status?: string;
      title?: string;
      forbidden: boolean;
    }[];
    failed?: boolean;
    pending?: boolean;
    interrupted?: boolean;
    agent?: { agent: string; model?: string; effective: boolean };
  }[];
  responding?: boolean;
  agent?: { agent: string; model?: string; effective: boolean };
  agents?: {
    name: string;
    state: string;
    detail?: string;
    selected?: boolean;
    selectable?: boolean;
    signIn?: boolean;
  }[];
  modelOptions?: { value: string; name: string }[];
  model?: string;
}

function stepChatUpdates(): StepChatUpdate[] {
  return chatPanel().postedMessages.filter(
    message => (message as { type?: string }).type === "stepChat"
  ) as StepChatUpdate[];
}

function lastChatUpdate(): StepChatUpdate {
  const updates = stepChatUpdates();
  return updates[updates.length - 1];
}

/** Waits until the step's answer is complete, not merely streaming. */
async function waitForCompletedAnswer(
  predicate: (update: StepChatUpdate) => boolean
) {
  await host.waitFor(() => {
    const update = lastChatUpdate();
    return update?.responding === false && predicate(update);
  });
}

interface FakeAgentLogRecord {
  method: string;
  params?: Record<string, unknown>;
  outcome?: string;
}

function readLog(logPath: string): FakeAgentLogRecord[] {
  try {
    return readFileSync(logPath, "utf8")
      .split("\n")
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line) as FakeAgentLogRecord);
  } catch {
    return [];
  }
}

/** True while the process a fake agent launch recorded is still running. */
function agentAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The process of the last agent launch the fake agent logged. */
function launchedPid(logPath: string): number | undefined {
  const launches = readLog(logPath).filter(record => record.method === "agent-process");
  return launches.length ? (launches[launches.length - 1] as { pid?: number }).pid : undefined;
}

async function waitForLog(
  logPath: string,
  predicate: (records: FakeAgentLogRecord[]) => boolean
): Promise<FakeAgentLogRecord[]> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const records = readLog(logPath);
    if (predicate(records)) {
      return records;
    }
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for the fake agent log");
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

interface AgentWorkspace {
  workspace: string;
  logPath: string;
  cleanup: () => Promise<void>;
}

function createAgentWorkspace(): AgentWorkspace {
  const workspace = mkdtempSync(path.join(tmpdir(), "codetour-chat-"));
  return {
    workspace,
    logPath: path.join(workspace, "agent.log"),
    // Panel disposal releases the agent asynchronously. Windows may keep its
    // working directory locked briefly while the process exits.
    cleanup: () => rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  };
}

function fakeAgentEntry(agent: AgentWorkspace, behavior?: string) {
  return {
    command: process.execPath,
    args: behavior
      ? [fakeAgentScript, agent.logPath, behavior]
      : [fakeAgentScript, agent.logPath],
    cwd: agent.workspace
  };
}

function registerAcpResponder(
  agent: AgentWorkspace,
  behavior?: string
) {
  setStepChatResponder(
    createAcpStepChatResponder({ name: "Fake agent", entry: fakeAgentEntry(agent, behavior) })
  );
}

function promptBlocks(records: FakeAgentLogRecord[]): { type: string; text: string }[] {
  const prompts = records.filter(record => record.method === "session/prompt");
  const last = prompts[prompts.length - 1];
  return (last!.params as { prompt: { type: string; text: string }[] }).prompt;
}

/** The prompt blocks of the agent's n-th question, oldest first. */
function promptBlocksAt(
  records: FakeAgentLogRecord[],
  index: number
): { type: string; text: string }[] {
  const prompts = records.filter(record => record.method === "session/prompt");
  const prompt = prompts[index]!;
  return (prompt.params as { prompt: { type: string; text: string }[] }).prompt;
}

function promptCount(records: FakeAgentLogRecord[]): number {
  return records.filter(record => record.method === "session/prompt").length;
}

test("a follow-up question sends only its text over the one session of the step", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  registerAcpResponder(agent);

  registerPlayerModule(host.extensionContext);
  await startTour();

  chatPanel().receive({ type: "askQuestion", question: "Première question ?" });
  // The answer must complete before the follow-up can be sent: a question
  // is blocked while the previous answer is still streaming.
  await waitForCompletedAnswer(update => update.exchanges.length === 1);

  chatPanel().receive({ type: "askQuestion", question: "Et ensuite ?" });
  await waitForCompletedAnswer(update => update.exchanges.length === 2);

  const records = await waitForLog(agent.logPath, found =>
    found.filter(record => record.method === "session/prompt").length === 2
  );
  // The message that opened the session carried the Step Context and then
  // the question; the follow-up carries the question alone, because the ACP
  // session is the conversation (ADR 0042).
  const opening = promptBlocksAt(records, 0);
  assert.match(opening[0].text, /src\/player\.ts/);
  assert.equal(opening[opening.length - 1].text, "Première question ?");
  assert.deepEqual(
    promptBlocks(records).map(block => block.text),
    ["Et ensuite ?"],
    "the follow-up reinjects neither the context nor the previous exchange"
  );

  // A single agent session answers the whole reading session: no
  // per-question ephemeral relaunch.
  assert.equal(
    records.filter(record => record.method === "initialize").length,
    1
  );

  chatPanel().dispose();
  await agent.cleanup();
});

test("a step without displayed code is reported as unavailable to the agent, never substituted", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  registerAcpResponder(agent);

  registerPlayerModule(host.extensionContext);
  await startTour();

  await host.vscode.commands.executeCommand("codetourIA.navigateToStep", 3);
  await host.waitFor(() => host.panelHtml().includes("3 / 3"));
  chatPanel().receive({ type: "askQuestion", question: "Que dire sans code ?" });
  await waitForCompletedAnswer(update =>
    update.exchanges.some(
      exchange => exchange.question === "Que dire sans code ?"
    )
  );

  const records = await waitForLog(agent.logPath, found =>
    found.some(record => record.method === "session/prompt")
  );
  const blocks = promptBlocks(records);
  // The prompt's context says the step's code target is not displayed instead
  // of silently substituting another file's code; the question comes last.
  assert.match(blocks[0].text, /No code is currently displayed/);
  assert.ok(!/File:/.test(blocks[0].text), "no file path stands in for the missing target");
  assert.ok(
    !/const other = true/.test(blocks[0].text),
    "no other file's code is substituted"
  );
  assert.match(blocks[0].text, /Étape sans cible de code\./);
  assert.equal(blocks[blocks.length - 1].text, "Que dire sans code ?");

  // The reader still gets the agent's answer for the described step.
  assert.notEqual(lastChatUpdate().exchanges[0].failed, true);
  assert.match(lastChatUpdate().exchanges[0].answerHtml, /Tour answer, part two\./);

  chatPanel().dispose();
  await agent.cleanup();
});

test("an agent launch failure lands in the chat and the next question retries", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  registerAcpResponder(agent, "launch-fail-once");

  registerPlayerModule(host.extensionContext);
  await startTour();

  chatPanel().receive({ type: "askQuestion", question: "Es-tu là ?" });
  await waitForCompletedAnswer(update => update.exchanges.length === 1);

  const failure = lastChatUpdate();
  assert.equal(failure.exchanges[0].failed, true);
  assert.match(failure.exchanges[0].answerHtml, /Impossible de lancer l'agent/);
  assert.match(failure.exchanges[0].answerHtml, /restart the agent/);

  // The reader keeps reading and navigating without any agent.
  await host.vscode.commands.executeCommand("codetourIA.nextTourStep");
  await host.waitFor(() => host.panelHtml().includes("2 / 3"));
  assert.match(host.panelHtml(), /class="step-chat"/);
  await host.vscode.commands.executeCommand("codetourIA.previousTourStep");
  await host.waitFor(() => host.panelHtml().includes("1 / 3"));

  // The next question relaunches the agent and gets its answer.
  chatPanel().receive({ type: "askQuestion", question: "Et maintenant ?" });
  await waitForCompletedAnswer(update => update.exchanges.length === 2);
  assert.notEqual(lastChatUpdate().exchanges[1].failed, true);
  assert.match(lastChatUpdate().exchanges[1].answerHtml, /Tour answer, part two\./);

  chatPanel().dispose();
  await agent.cleanup();
});

test("an agent authentication failure lands in the chat and the next question retries", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  registerAcpResponder(agent, "auth-fail-once");

  registerPlayerModule(host.extensionContext);
  await startTour();

  chatPanel().receive({ type: "askQuestion", question: "Es-tu connecté ?" });
  await waitForCompletedAnswer(update => update.exchanges.length === 1);

  // The failed exchange is visible in the chat with a comprehensible
  // message: the agent's own authentication cause, wrapped in the launch
  // error and the retry hint.
  const failure = lastChatUpdate();
  assert.equal(failure.exchanges[0].failed, true);
  assert.match(failure.exchanges[0].answerHtml, /Impossible de lancer l'agent/);
  assert.match(failure.exchanges[0].answerHtml, /Authentication required/);
  assert.match(failure.exchanges[0].answerHtml, /restart the agent/);

  // Reading and navigation remain fully usable with no authenticated agent.
  await host.vscode.commands.executeCommand("codetourIA.nextTourStep");
  await host.waitFor(() => host.panelHtml().includes("2 / 3"));
  assert.match(host.panelHtml(), /class="step-chat"/);
  await host.vscode.commands.executeCommand("codetourIA.previousTourStep");
  await host.waitFor(() => host.panelHtml().includes("1 / 3"));

  // The retry relaunches the agent without reloading the webview; the
  // now-authenticated process answers the question.
  chatPanel().receive({ type: "askQuestion", question: "Et maintenant ?" });
  await waitForCompletedAnswer(update => update.exchanges.length === 2);
  assert.notEqual(lastChatUpdate().exchanges[1].failed, true);
  assert.match(lastChatUpdate().exchanges[1].answerHtml, /Tour answer, part two\./);

  chatPanel().dispose();
  await agent.cleanup();
});

test("a missing agent entry reports the launch failure in the chat and the reader keeps reading", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  setStepChatResponder(
    createAcpStepChatResponder({
      name: "Fake agent",
      entry: {
        command: "codetour-no-such-acp-agent",
        args: [],
        cwd: agent.workspace
      }
    })
  );

  registerPlayerModule(host.extensionContext);
  await startTour();

  chatPanel().receive({ type: "askQuestion", question: "Personne ?" });
  await waitForCompletedAnswer(update => update.exchanges.length === 1);

  // An entry that cannot even be spawned is reported in the chat with the
  // retry hint, never as a crash of the reading webview.
  const failure = lastChatUpdate();
  assert.equal(failure.exchanges[0].failed, true);
  assert.match(failure.exchanges[0].answerHtml, /Impossible de lancer l'agent/);
  assert.match(failure.exchanges[0].answerHtml, /restart the agent/);

  // Reading and navigation remain fully usable without any agent process.
  await host.vscode.commands.executeCommand("codetourIA.nextTourStep");
  await host.waitFor(() => host.panelHtml().includes("2 / 3"));
  assert.match(host.panelHtml(), /class="step-chat"/);
  await host.vscode.commands.executeCommand("codetourIA.previousTourStep");
  await host.waitFor(() => host.panelHtml().includes("1 / 3"));

  // Retrying attempts a fresh launch of the missing entry and reports the
  // failure again, without blocking the chat or crashing the reader.
  chatPanel().receive({ type: "askQuestion", question: "Toujours personne ?" });
  await waitForCompletedAnswer(update => update.exchanges.length === 2);
  assert.equal(lastChatUpdate().exchanges[1].failed, true);
  assert.match(lastChatUpdate().exchanges[1].answerHtml, /Impossible de lancer l'agent/);

  chatPanel().dispose();
  await agent.cleanup();
});

test("an answer whose turn ran forbidden tools is flagged in the chat", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  registerAcpResponder(agent, "rogue");

  registerPlayerModule(host.extensionContext);
  await startTour();

  chatPanel().receive({ type: "askQuestion", question: "Tente l'interdit ?" });
  await waitForCompletedAnswer(update => update.exchanges.length === 1);

  // The agent's answer is shown, and the forbidden tool call it ran
  // despite the Ask mode policy is reported to the reader as structured
  // data instead of being reduced to a warning sentence.
  const exchange = lastChatUpdate().exchanges[0];
  assert.match(exchange.answerHtml, /I did it anyway\./);
  assert.doesNotMatch(exchange.answerHtml, /forbidden tool/);
  assert.deepEqual(exchange.forbiddenTools, [
    {
      toolCallId: "rogue-edit",
      kind: "edit",
      status: "completed",
      title: "Editing the workspace anyway",
      forbidden: true
    }
  ]);

  chatPanel().dispose();
  await agent.cleanup();
});

for (const behavior of ["exit-mid-prompt-once", "close-stream-mid-prompt-once"]) {
test(`a lost agent connection lands in the chat and the next question relaunches the agent (${behavior})`, async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  registerAcpResponder(agent, behavior);

  registerPlayerModule(host.extensionContext);
  await startTour();

  chatPanel().receive({ type: "askQuestion", question: "Tu vas disparaître ?" });
  await waitForCompletedAnswer(update => update.exchanges.length === 1);

  const failure = lastChatUpdate();
  assert.equal(failure.exchanges[0].failed, true);
  assert.match(
    failure.exchanges[0].answerHtml,
    /The conversation agent connection was lost/
  );
  assert.match(failure.exchanges[0].answerHtml, /restart the agent/);

  // The next question relaunches a fresh agent process and gets its answer.
  chatPanel().receive({ type: "askQuestion", question: "Et maintenant ?" });
  await waitForCompletedAnswer(update => update.exchanges.length === 2);
  assert.notEqual(lastChatUpdate().exchanges[1].failed, true);
  assert.match(lastChatUpdate().exchanges[1].answerHtml, /Tour answer, part two\./);

  chatPanel().dispose();
  await agent.cleanup();
});
}

test("the responder names its Agent Profile as effective only once the handshake confirms it", { timeout: 60_000 }, async () => {
  const agent = createAgentWorkspace();
  const announced: { agent: string; model?: string; effective: boolean }[] = [];
  const responder = createAcpStepChatResponder({
    name: "Copilot",
    entry: fakeAgentEntry(agent)
  });
  const request = {
    question: "Qui répond ?",
    context: { available: true, path: "a.ts", code: "const a = 1;", description: "Step" },
    history: [],
    workspaceRoot: agent.workspace
  };
  try {
    // Nothing has been launched yet: the profile is only preselected.
    assert.equal(responder.identity().agent, "Copilot");
    assert.equal(responder.identity().effective, false);

    await responder.answer(request, {
      onAgentIdentity: (identity: { agent: string; model?: string; effective: boolean }) =>
        announced.push(identity)
    });

    // The handshake confirmed the profile once, and it stays effective for
    // the session it opened.
    assert.deepEqual(announced.map(identity => [identity.agent, identity.effective]), [
      ["Copilot", true]
    ]);
    assert.equal(responder.identity().agent, "Copilot");
    assert.equal(responder.identity().effective, true);
    assert.equal(responder.identity().model, undefined);
  } finally {
    await responder.dispose();
    await agent.cleanup();
  }
  // The released responder no longer answers as an effective agent.
  assert.equal(responder.identity().effective, false);
});

test("closing the reading webview releases the ACP agent process", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  const processes: { exited: Promise<unknown> }[] = [];
  setStepChatResponder(
    createAcpStepChatResponder({ name: "Fake agent", entry: fakeAgentEntry(agent) }, {
      onProcess: (spawned: { exited: Promise<unknown> }) =>
        processes.push(spawned)
    })
  );

  registerPlayerModule(host.extensionContext);
  await startTour();

  chatPanel().receive({ type: "askQuestion", question: "Avant de partir ?" });
  await waitForCompletedAnswer(update => update.exchanges.length === 1);
  assert.equal(processes.length, 1);

  chatPanel().dispose();
  await Promise.race([
    processes[0].exited,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error("the agent process did not exit")),
        5000
      )
    )
  ]);

  await agent.cleanup();
});

test("a step question reaches the ACP agent in Ask mode with the displayed context and its answer lands in the chat", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  registerAcpResponder(agent);

  registerPlayerModule(host.extensionContext);
  await startTour();

  // The displayed buffer diverges from the saved file: the prompt must
  // carry the code the reader actually sees, not the file on disk.
  const editor = host.editorFor("src/player.ts")!;
  (editor.document as unknown as { replace: (text: string) => void }).replace(
    'import { store } from "./store";\n\n// lecture modifiée\nstartPlayer();'
  );

  chatPanel().receive({
    type: "askQuestion",
    question: "Pourquoi appeler startPlayer ici ?"
  });
  await waitForCompletedAnswer(update =>
    update.exchanges.some(exchange =>
      /Tour answer, part two\./.test(exchange.answerHtml)
    )
  );

  // Ask is selected and verified before the first prompt.
  const records = await waitForLog(agent.logPath, found =>
    found.some(record => record.method === "session/prompt")
  );
  assert.ok(
    records.findIndex(record => record.method === "session/set_mode") <
      records.findIndex(record => record.method === "session/prompt"),
    "Ask was selected before the prompt was sent"
  );
  const setMode = records.find(record => record.method === "session/set_mode");
  assert.equal((setMode!.params as { modeId: string }).modeId, "ask");

  // The prompt carries the resolver-captured step context first, then the
  // question as a distinct demand after it.
  const blocks = promptBlocks(records);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, "text");
  assert.match(blocks[0].text, /Tour step context the question is about:/);
  assert.match(blocks[0].text, /File: src\/player\.ts/);
  assert.match(blocks[0].text, /Description: Le lecteur démarre ici\./);
  // The code is the displayed buffer's Context Window, numbered under its
  // header, description before code (ADR 0043).
  assert.match(blocks[0].text, /src\/player\.ts:1-4 \(total 4 lines\)/);
  assert.match(blocks[0].text, /\/\/ lecture modifiée/);
  assert.equal(blocks[1].type, "text");
  assert.equal(blocks[1].text, "Pourquoi appeler startPlayer ici ?");

  // The real agent answer is displayed in the step's chat, not an error.
  const update = lastChatUpdate();
  assert.equal(update.exchanges[0].question, "Pourquoi appeler startPlayer ici ?");
  assert.notEqual(update.exchanges[0].failed, true);
  assert.match(update.exchanges[0].answerHtml, /Tour answer, part two\./);

  chatPanel().dispose();
  await agent.cleanup();
});

test("the fake agent's streamed chunks appear progressively in the chat with the in-progress state", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  registerAcpResponder(agent);

  registerPlayerModule(host.extensionContext);
  await startTour();

  chatPanel().receive({ type: "askQuestion", question: "Réponse en flux ?" });

  // The answer completes: the chat is ready for a new question again.
  await waitForCompletedAnswer(update =>
    update.exchanges[0]?.answerHtml?.includes("part two.")
  );

  // The first chunk was already readable on its own, with the
  // response-in-progress state, before the turn completed: the chunk
  // messages arrive over the transport in a fixed order, so the partial
  // update is always posted before the complete one.
  const updates = stepChatUpdates();
  const partial = updates.find(
    update =>
      update.responding === true &&
      update.exchanges[0]?.answerHtml?.includes("Tour answer,") &&
      !update.exchanges[0].answerHtml.includes("part two.")
  );
  assert.ok(
    partial,
    "the first chunk was displayed while the answer was still in progress"
  );
  assert.equal(partial.exchanges[0].pending, true);
  assert.equal(
    updates.findIndex(update => update === partial) <
      updates.findIndex(
        update =>
          update.responding === false &&
          update.exchanges[0]?.answerHtml?.includes("part two.")
      ),
    true
  );

  // Exactly one question was asked and the complete answer is whole.
  const complete = lastChatUpdate();
  assert.equal(complete.exchanges.length, 1);
  assert.equal(complete.exchanges[0].pending, undefined);
  assert.notEqual(complete.exchanges[0].failed, true);
  assert.match(complete.exchanges[0].answerHtml, /Tour answer, part two\./);

  chatPanel().dispose();
  await agent.cleanup();
});

test("the Stop button interrupts the streaming answer and releases its session", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  const processes: { exited: Promise<unknown> }[] = [];
  // The slow agent streams one chunk, then keeps the turn open: the answer is
  // visibly in progress when the reader stops it.
  setStepChatResponder(
    createAcpStepChatResponder({ name: "Fake agent", entry: fakeAgentEntry(agent, "slow") }, {
      onProcess: (spawned: { exited: Promise<unknown> }) => processes.push(spawned)
    })
  );

  registerPlayerModule(host.extensionContext);
  await startTour();

  chatPanel().receive({ type: "askQuestion", question: "Réponse longue ?" });
  await host.waitFor(() =>
    stepChatUpdates().some(
      update =>
        update.responding === true &&
        update.exchanges[0]?.answerHtml?.includes("Working")
    )
  );

  // The reader stops the request that has become useless.
  chatPanel().receive({ type: "stopQuestion" });
  await host.waitFor(() => lastChatUpdate().responding === false);

  // The interrupted state is visible in the chat with the part that streamed,
  // and the stop released the session and its child (ADR 0042).
  const stopped = lastChatUpdate();
  assert.equal(stopped.exchanges[0].interrupted, true);
  assert.match(stopped.exchanges[0].answerHtml, /Working/);
  assert.match(stopped.exchanges[0].answerHtml, /Answer interrupted/);
  await Promise.race([
    processes[0].exited,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error("the stopped session's agent did not exit")),
        5000
      )
    )
  ]);

  // A new question is accepted immediately, without reloading the webview: it
  // opens a fresh session, whose first message carries the Step Context and
  // the question. The stopped exchange never completed, so it is not history.
  chatPanel().receive({ type: "askQuestion", question: "Et maintenant ?" });
  await host.waitFor(() => lastChatUpdate().responding === true);
  const records = await waitForLog(agent.logPath, found => promptCount(found) === 2);
  assert.equal(
    records.filter(record => record.method === "initialize").length,
    2,
    "the stopped session is replaced, never reused"
  );
  const blocks = promptBlocksAt(records, 1);
  assert.equal(blocks.length, 2, "the interrupted exchange feeds no history");
  assert.match(blocks[0].text, /src\/player\.ts/);
  assert.equal(blocks[1].text, "Et maintenant ?");
  // The stopped answer stays interrupted while the new one streams.
  const answering = lastChatUpdate();
  assert.equal(answering.exchanges[0].interrupted, true);
  assert.equal(answering.exchanges[1].pending, true);

  chatPanel().dispose();
  await agent.cleanup();
});

test("each step keeps its own conversation and its own session, unmixed across renders", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  registerAcpResponder(agent);

  registerPlayerModule(host.extensionContext);
  await startTour();

  chatPanel().receive({ type: "askQuestion", question: "Première étape ?" });
  await waitForCompletedAnswer(update => update.exchanges.length === 1);

  // The reader moves to another step: the session bound to the first step is
  // released, and the other step starts from an empty conversation whose
  // first message carries its own Step Context alone.
  await host.vscode.commands.executeCommand("codetourIA.nextTourStep");
  await host.waitFor(() => host.panelHtml().includes("2 / 3"));
  chatPanel().receive({ type: "askQuestion", question: "Autre fichier ?" });
  await waitForCompletedAnswer(update =>
    update.exchanges.some(exchange => exchange.question === "Autre fichier ?")
  );

  let records = await waitForLog(agent.logPath, found =>
    promptCount(found) === 2
  );
  const stepTwoBlocks = promptBlocksAt(records, 1);
  assert.equal(stepTwoBlocks.length, 2, "the second step starts with no history");
  assert.match(stepTwoBlocks[0].text, /src\/other\.ts/);
  assert.equal(stepTwoBlocks[1].text, "Autre fichier ?");
  assert.ok(
    !stepTwoBlocks.some(block => block.text.includes("Première étape ?")),
    "the first step's exchange never leaks into the second step's question"
  );

  // Coming back to the first step restores its whole conversation, without
  // any trace of the step visited in between.
  await host.vscode.commands.executeCommand("codetourIA.previousTourStep");
  await host.waitFor(() =>
    host.panelHtml().includes("Première étape ?") &&
    !host.panelHtml().includes("Autre fichier ?")
  );

  // Its session was released by the step change: the next question opens a
  // new one, grounded in that step's Step Context and completed exchanges
  // only — the other step's exchange is never part of them (ADR 0042).
  chatPanel().receive({ type: "askQuestion", question: "On revient comment ?" });
  await waitForCompletedAnswer(update =>
    update.exchanges.some(exchange => exchange.question === "On revient comment ?")
  );

  records = await waitForLog(agent.logPath, found => promptCount(found) === 3);
  const followUpBlocks = promptBlocksAt(records, 2);
  assert.equal(followUpBlocks.length, 3, "the reopened session carries the step's history");
  assert.match(followUpBlocks[0].text, /src\/player\.ts/);
  assert.match(followUpBlocks[1].text, /Première étape \?/);
  assert.match(followUpBlocks[1].text, /Tour answer, part two\./);
  assert.equal(followUpBlocks[2].text, "On revient comment ?");
  assert.ok(
    !followUpBlocks.some(block => block.text.includes("Autre fichier ?")),
    "the other step's exchange never leaks into the follow-up"
  );

  // One agent session served each step visit: three steps displayed, three
  // sessions, never one shared by the whole reading.
  assert.equal(
    records.filter(record => record.method === "initialize").length,
    3
  );

  chatPanel().dispose();
  await agent.cleanup();
});

test("conversations are isolated by tour identity while the reading webview stays open", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  registerAcpResponder(agent);

  registerPlayerModule(host.extensionContext);
  await startTour();

  chatPanel().receive({ type: "askQuestion", question: "Question du premier tour ?" });
  await waitForCompletedAnswer(update => update.exchanges.length === 1);

  // The reader starts another tour without closing the reading webview: the
  // session of the first tour is released, and a step with the same number
  // starts from an empty conversation.
  const secondTour = {
    id: "file:///workspace/.tours/second.tour",
    title: "2 - Second Tour",
    description: "Un autre tour dans la même lecture.",
    steps: [
      {
        title: "Same file, other tour",
        description: "La même étape d'un autre tour.",
        file: "src/player.ts",
        line: 3
      }
    ]
  };
  await host.vscode.commands.executeCommand("codetourIA.startTour", secondTour);
  await host.waitFor(() =>
    host.panelHtml().includes("La même étape d'un autre tour.")
  );
  chatPanel().receive({ type: "askQuestion", question: "Question de l'autre tour ?" });
  await waitForCompletedAnswer(update =>
    update.exchanges.some(exchange => exchange.question === "Question de l'autre tour ?")
  );

  let records = await waitForLog(agent.logPath, found => promptCount(found) === 2);
  const otherTourBlocks = promptBlocksAt(records, 1);
  assert.equal(otherTourBlocks.length, 2, "the other tour's step starts with no history");
  assert.match(otherTourBlocks[0].text, /La même étape d'un autre tour\./);
  assert.equal(otherTourBlocks[1].text, "Question de l'autre tour ?");
  assert.ok(
    !otherTourBlocks.some(block => block.text.includes("Question du premier tour ?")),
    "the first tour's exchange never leaks into the other tour's question"
  );

  // Reopening the first tour recovers its conversation, still unmixed: its
  // next question opens a session grounded in that conversation alone.
  await host.vscode.commands.executeCommand("codetourIA.startTour", tour);
  await host.waitFor(() =>
    host.panelHtml().includes("Question du premier tour ?") &&
    !host.panelHtml().includes("Question de l'autre tour ?")
  );

  chatPanel().receive({ type: "askQuestion", question: "Et le premier, alors ?" });
  await waitForCompletedAnswer(update =>
    update.exchanges.some(exchange => exchange.question === "Et le premier, alors ?")
  );

  records = await waitForLog(agent.logPath, found => promptCount(found) === 3);
  const backBlocks = promptBlocksAt(records, 2);
  assert.equal(backBlocks.length, 3, "the first tour's conversation survived the detour");
  assert.match(backBlocks[1].text, /Question du premier tour \?/);
  assert.equal(backBlocks[2].text, "Et le premier, alors ?");
  assert.ok(
    !backBlocks.some(block => block.text.includes("Question de l'autre tour ?")),
    "the other tour's exchange never leaks into the first tour's follow-up"
  );

  // Each Tour's step was served by its own session: a change of Tour
  // releases the session and its child, the next question opens a new one.
  assert.equal(
    records.filter(record => record.method === "initialize").length,
    3
  );

  chatPanel().dispose();
  await agent.cleanup();
});

test("closing the reading webview forgets every conversation and nothing is ever written to disk", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  registerAcpResponder(agent);

  registerPlayerModule(host.extensionContext);
  await startTour();

  chatPanel().receive({ type: "askQuestion", question: "Avant de fermer ?" });
  await waitForCompletedAnswer(update => update.exchanges.length === 1);
  chatPanel().receive({ type: "askQuestion", question: "Deuxième avant ?" });
  await waitForCompletedAnswer(update => update.exchanges.length === 2);

  // The whole conversation lived in memory: no file was written at any
  // point of the chat, its answers or the render refreshes.
  assert.equal(host.fileWrites.length, 0);

  // Closing the reading webview ends every conversation.
  chatPanel().dispose();
  await startTour();
  const reopenedHtml = host.panelHtml();
  assert.ok(!reopenedHtml.includes("Avant de fermer ?"));
  assert.ok(!reopenedHtml.includes("Deuxième avant ?"));

  chatPanel().receive({ type: "askQuestion", question: "Nouvelle lecture ?" });
  await waitForCompletedAnswer(update =>
    update.exchanges.some(exchange => exchange.question === "Nouvelle lecture ?")
  );

  // The reopened reading session starts from an empty conversation: the
  // question is the agent's first, with no remembered exchange.
  const records = await waitForLog(agent.logPath, found => promptCount(found) === 3);
  const blocks = promptBlocks(records);
  assert.equal(blocks.length, 2, "the reopened session remembers no exchange");
  assert.ok(
    !blocks.some(block => block.text.includes("Avant de fermer ?")),
    "the closed session's exchanges never reach the reopened session"
  );

  // A fresh agent process serves the reopened reading session.
  assert.equal(
    records.filter(record => record.method === "initialize").length,
    2
  );

  // Closing did not persist anything either.
  assert.equal(host.fileWrites.length, 0);

  chatPanel().dispose();
  await agent.cleanup();
});


test("thinking activity reaches the chat before the answer", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  registerAcpResponder(agent, "thinking");
  try {
    registerPlayerModule(host.extensionContext);
    await startTour();
    chatPanel().receive({ type: "askQuestion", question: "Explique la constante" });
    await waitForCompletedAnswer(update => update.exchanges.length === 1);
    const progress = stepChatUpdates().find(update => update.responding &&
      update.exchanges[0]?.activityHtml?.includes("Analyse de la constante"));
    assert.ok(progress, "thinking must be visible before any answer text");
    assert.equal(progress.exchanges[0].answerHtml, "");
    assert.ok(!progress.exchanges[0].activityHtml!.includes("<script>"));
    assert.match(lastChatUpdate().exchanges[0].answerHtml, /Réponse finale/);
  } finally {
    chatPanel().dispose();
    await agent.cleanup();
  }
});


const { createFallbackStepChatResponder } = require("codetour-agent-management");

for (const failingBehavior of ["no-ask-mode", "prompt-fails", "silent-start"]) {
  test(`ACP fallback skips ${failingBehavior} and keeps the working session`, async () => {
    resetChatState();
    const first = createAgentWorkspace();
    const second = createAgentWorkspace();
    setStepChatResponder(createFallbackStepChatResponder(() => [
      { name: "Vibe", entry: fakeAgentEntry(first, failingBehavior) },
      { name: "Copilot", entry: fakeAgentEntry(second) }
    ], { startupTimeoutMs: failingBehavior === "silent-start" ? 1000 : 5000 }));
    try {
      registerPlayerModule(host.extensionContext);
      await startTour();
      chatPanel().receive({ type: "askQuestion", question: "Fallback ?" });
      await waitForCompletedAnswer(update => update.exchanges.length === 1);
      assert.match(lastChatUpdate().exchanges[0].answerHtml, /Tour answer/);
      assert.ok(stepChatUpdates().some(update => update.exchanges[0]?.activityHtml?.includes("Copilot")));
      chatPanel().receive({ type: "askQuestion", question: "Encore ?" });
      await waitForCompletedAnswer(update => update.exchanges.length === 2);
      assert.equal(readLog(first.logPath).filter(row => row.method === "initialize").length, 1);
      assert.equal(promptCount(readLog(second.logPath)), 2);
      // The follow-up continued the working Agent Profile's session: it carries
      // its own text alone, and no fallen-through profile is retried (ADR 0042).
      assert.deepEqual(
        promptBlocks(readLog(second.logPath)).map(block => block.text),
        ["Encore ?"]
      );
    } finally {
      chatPanel().dispose();
      first.cleanup(); second.cleanup();
    }
  });
}

test("the failover responder preselects its first candidate and names the agent that really answers", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  const responder = createFallbackStepChatResponder(() => [
    { name: "Vibe", entry: { command: "/missing/codetour-agent", cwd: agent.workspace } },
    { name: "Copilot", entry: fakeAgentEntry(agent) }
  ]);
  try {
    // Before any question the first candidate is only the preselection.
    assert.equal(responder.identity()?.agent, "Vibe");
    assert.equal(responder.identity()?.effective, false);

    const announced: string[] = [];
    const answer = await responder.answer({
      question: "Qui répond ?", workspaceRoot: agent.workspace, history: [],
      context: { available: false, description: "A tour step" }
    }, { onAgentIdentity: (identity: { agent: string }) => announced.push(identity.agent) });
    assert.match(answer, /Tour answer/);

    // The failing candidate never answers: the handshake that confirmed the
    // agent is the one of the profile that actually produced the answer.
    assert.deepEqual(announced, ["Copilot"]);
    assert.equal(responder.identity()?.agent, "Copilot");
    assert.equal(responder.identity()?.effective, true);
  } finally {
    await responder.dispose();
    await agent.cleanup();
  }
});

test("the failover chrome announces the next agent in English", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  const responder = createFallbackStepChatResponder(() => [
    { name: "Vibe", entry: { command: "/missing/codetour-agent", cwd: agent.workspace } },
    { name: "Copilot", entry: fakeAgentEntry(agent) }
  ]);
  const activities: string[] = [];
  try {
    const answer = await responder.answer({
      question: "Chrome ?", workspaceRoot: agent.workspace, history: [],
      context: { available: false, description: "A tour step" }
    }, { onActivity: (message: string) => activities.push(message) });
    assert.match(answer, /Tour answer/);
    assert.ok(activities.includes("Vibe unavailable, trying the next agent…"),
      "the failover activity names the Agent Profile in English: " + activities.join(" | "));
  } finally {
    await responder.dispose();
    await agent.cleanup();
  }
});

test("ACP fallback reports all failures and can retry after installing an agent", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  let installed = false;
  setStepChatResponder(createFallbackStepChatResponder(() => installed
    ? [{ name: "Vibe", entry: fakeAgentEntry(agent) }]
    : ["Vibe", "Copilot", "Codex", "Claude Code"].map(name => ({ name,
        entry: { command: "/missing/codetour-agent", cwd: agent.workspace } }))));
  try {
    registerPlayerModule(host.extensionContext); await startTour();
    chatPanel().receive({ type: "askQuestion", question: "Sans agent ?" });
    await waitForCompletedAnswer(update => update.exchanges.length === 1);
    assert.equal(lastChatUpdate().exchanges[0].failed, true);
    for (const name of ["Vibe", "Copilot", "Codex", "Claude Code"]) {
      assert.ok(lastChatUpdate().exchanges[0].answerHtml.includes(name));
    }
    assert.ok(lastChatUpdate().exchanges[0].answerHtml.includes("No ACP agent available"),
      "the unavailable error is in English");
    installed = true;
    chatPanel().receive({ type: "askQuestion", question: "Après installation ?" });
    await waitForCompletedAnswer(update => update.exchanges.length === 2);
    assert.match(lastChatUpdate().exchanges[1].answerHtml, /Tour answer/);
  } finally { chatPanel().dispose(); await agent.cleanup(); }
});

test("ACP fallback never replaces an agent after answer text has streamed", async () => {
  resetChatState();
  const first = createAgentWorkspace(); const second = createAgentWorkspace();
  setStepChatResponder(createFallbackStepChatResponder(() => [
    { name: "Vibe", entry: fakeAgentEntry(first, "partial-fails") },
    { name: "Copilot", entry: fakeAgentEntry(second) }
  ]));
  try {
    registerPlayerModule(host.extensionContext); await startTour();
    chatPanel().receive({ type: "askQuestion", question: "Partielle ?" });
    await waitForCompletedAnswer(update => update.exchanges.length === 1);
    assert.ok(stepChatUpdates().some(update => update.exchanges[0]?.answerHtml.includes("Partial answer")));
    assert.equal(lastChatUpdate().exchanges[0].failed, true);
    assert.equal(readLog(second.logPath).length, 0);
  } finally { chatPanel().dispose(); first.cleanup(); second.cleanup(); }
});

test("stopping during ACP startup never starts a fallback Agent Profile", async () => {
  resetChatState();
  const first = createAgentWorkspace(); const second = createAgentWorkspace();
  setStepChatResponder(createFallbackStepChatResponder(() => [
    { name: "Vibe", entry: fakeAgentEntry(first, "silent-start") },
    { name: "Copilot", entry: fakeAgentEntry(second) }
  ], { startupTimeoutMs: 200 }));
  try {
    registerPlayerModule(host.extensionContext); await startTour();
    chatPanel().receive({ type: "askQuestion", question: "Arrêter ?" });
    await host.waitFor(() => lastChatUpdate()?.responding === true);
    chatPanel().receive({ type: "stopQuestion" });
    await host.waitFor(() => lastChatUpdate()?.responding === false);
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(lastChatUpdate().exchanges[0].interrupted, true);
    assert.equal(readLog(second.logPath).length, 0);
  } finally { chatPanel().dispose(); first.cleanup(); second.cleanup(); }
});


for (const workingIndex of [0, 2, 3]) {
  test(`ACP fallback reaches Agent Profile ${workingIndex + 1} in priority order`, async () => {
    resetChatState();
    const agent = createAgentWorkspace();
    const attempted: string[] = [];
    setStepChatResponder(createFallbackStepChatResponder(() =>
      ["Vibe", "Copilot", "Codex", "Claude Code"].map((name, index) => ({ name,
        entry: index === workingIndex ? fakeAgentEntry(agent)
          : { command: "/missing/codetour-agent", cwd: agent.workspace }
      }))));
    try {
      registerPlayerModule(host.extensionContext); await startTour();
      chatPanel().receive({ type: "askQuestion", question: "Priorité ?" });
      await waitForCompletedAnswer(update => update.exchanges.length === 1);
      for (const update of stepChatUpdates()) {
        const html = update.exchanges[0]?.activityHtml ?? "";
        const match = html.match(/Connecting to (Vibe|Copilot|Codex|Claude Code)\u2026/);
        if (match && !attempted.includes(match[1])) attempted.push(match[1]);
      }
      assert.deepEqual(attempted, ["Vibe", "Copilot", "Codex", "Claude Code"].slice(0, workingIndex + 1));
      assert.match(lastChatUpdate().exchanges[0].answerHtml, /Tour answer/);
    } finally { chatPanel().dispose(); await agent.cleanup(); }
  });
}

test("stopping after the handshake begins prevents timed-out startup from falling back", async () => {
  resetChatState();
  const first = createAgentWorkspace(); const second = createAgentWorkspace();
  setStepChatResponder(createFallbackStepChatResponder(() => [
    { name: "Vibe", entry: fakeAgentEntry(first, "silent-start") },
    { name: "Copilot", entry: fakeAgentEntry(second) }
  ], { startupTimeoutMs: 500 }));
  try {
    registerPlayerModule(host.extensionContext); await startTour();
    chatPanel().receive({ type: "askQuestion", question: "Annuler le démarrage" });
    await waitForLog(first.logPath, found => found.some(row => row.method === "initialize"));
    chatPanel().receive({ type: "stopQuestion" });
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.equal(lastChatUpdate().exchanges[0].interrupted, true);
    assert.equal(readLog(second.logPath).length, 0);
  } finally { chatPanel().dispose(); first.cleanup(); second.cleanup(); }
});


test("concurrent step questions share ordered fallback without skipping the working Agent Profile", async () => {
  resetChatState();
  const first = createAgentWorkspace();
  const second = createAgentWorkspace();
  const processes: { dispose(): Promise<void> }[] = [];
  const responder = createFallbackStepChatResponder(() => [
    { name: "Vibe", entry: fakeAgentEntry(first, "no-ask-mode") },
    { name: "Copilot", entry: fakeAgentEntry(second) }
  ], { onProcess: (agent: { dispose(): Promise<void> }) => processes.push(agent) });
  const request = (question: string) => ({
    question, workspaceRoot: first.workspace, history: [],
    context: { available: false as const, description: "A tour step" }
  });
  try {
    const results = await Promise.allSettled([
      responder.answer(request("First step question")),
      responder.answer(request("Second step question"))
    ]);
    assert.deepEqual(results.map(result => result.status), ["fulfilled", "fulfilled"]);
    for (const result of results) {
      if (result.status === "fulfilled") assert.match(result.value, /Tour answer/);
    }
    assert.equal(promptCount(readLog(second.logPath)), 2);
    assert.equal(readLog(second.logPath).filter(row => row.method === "initialize").length, 1);
  } finally {
    await responder.dispose();
    await Promise.all(processes.map(agent => agent.dispose()));
    first.cleanup();
    second.cleanup();
  }
});


test("cancelling the ACP queue rejects waiting questions and accepts a fresh question", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  let restarted = false;
  const responder = createFallbackStepChatResponder(() => [
    { name: "Vibe", entry: fakeAgentEntry(agent, restarted ? "default" : "slow") }
  ]);
  const request = (question: string) => ({
    question, workspaceRoot: agent.workspace, history: [],
    context: { available: false as const, description: "A tour step" }
  });
  try {
    const first = responder.answer(request("In flight"));
    await waitForLog(agent.logPath, found => promptCount(found) === 1);
    const waiting = responder.answer(request("Waiting"));
    const stopped = Promise.allSettled([first, waiting]);
    responder.cancel();
    restarted = true;
    const fresh = responder.answer(request("Fresh"));
    const results = await stopped;
    assert.equal(results[1].status, "rejected");
    assert.match(await fresh, /Tour answer/);
    const records = readLog(agent.logPath);
    assert.equal(promptCount(records), 2, "the cancelled queued question never reaches the agent");
    // The cancelled queued question never reached the agent; the fresh one is
    // the last block of the second prompt, after the Step Context it carries.
    assert.equal(promptBlocksAt(records, 1).at(-1)!.text, "Fresh");
  } finally {
    await responder.dispose();
    await agent.cleanup();
  }
});


test("a fresh question starts after cancelling an ACP agent that never acknowledges cancel", async () => {
  resetChatState();
  const agent = createAgentWorkspace();
  const responder = createFallbackStepChatResponder(() => [
    { name: "Vibe", entry: fakeAgentEntry(agent, "ignore-cancel-once") }
  ]);
  const request = (question: string) => ({
    question, workspaceRoot: agent.workspace, history: [],
    context: { available: false as const, description: "A tour step" }
  });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const first = responder.answer(request("Unresponsive"));
    const finished = Promise.allSettled([first]);
    await waitForLog(agent.logPath, found => promptCount(found) === 1);
    responder.cancel();
    const fresh = responder.answer(request("After stop"));
    const answer = await Promise.race([
      fresh,
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("fresh question stayed blocked after cancel")), 2000);
      })
    ]);
    assert.match(answer, /Tour answer after restart/);
    await finished;
    const records = readLog(agent.logPath);
    assert.equal(records.filter(row => row.method === "initialize").length, 2);
    assert.equal(promptBlocksAt(records, 1).at(-1)!.text, "After stop");
  } finally {
    clearTimeout(deadline);
    await responder.dispose();
    await agent.cleanup();
  }
});

const { AgentSelection } = require("codetour-agent-management");

/**
 * Registers the panel's Agent Selection over two catalogue profiles, each
 * launching its own fake ACP agent: the probe is in process, so no agent is
 * started before a question, and each agent's log proves who answered.
 */
function registerAgentChoice(
  first: AgentWorkspace,
  second: AgentWorkspace,
  firstBehavior?: string
) {
  const probed: string[] = [];
  const selection = new AgentSelection({
    profiles: [
      { name: "Copilot", rank: 0, entry: () => fakeAgentEntry(first, firstBehavior) },
      { name: "Vibe", rank: 1, entry: () => fakeAgentEntry(second) }
    ],
    probe: async (profile: { name: string }) => {
      probed.push(profile.name);
      return { availability: { state: "available", configOptions: [] } };
    }
  });
  // The panel owns its agents only when no responder is injected: the tests
  // above inject their own responders and leave them registered.
  setStepChatResponder(undefined);
  setStepChatAgentController(() => createAgentController({ selection }));
  return { selection, probed };
}

test("choosing another agent keeps the step history and opens a new session for the next question", async () => {
  resetChatState();
  const copilot = createAgentWorkspace();
  const vibe = createAgentWorkspace();
  const agents = registerAgentChoice(copilot, vibe);
  try {
    registerPlayerModule(host.extensionContext);
    await startTour();

    chatPanel().receive({ type: "askQuestion", question: "Qui répond d'abord ?" });
    await waitForCompletedAnswer(update => update.exchanges.length === 1);
    assert.equal(lastChatUpdate().agent?.agent, "Copilot");
    assert.equal(lastChatUpdate().agent?.effective, true);
    await waitForLog(copilot.logPath, found => promptCount(found) === 1);

    // The reader moves the conversation to another agent: the panel keeps the
    // step's exchange and names the choice as the agent that answers next.
    chatPanel().receive({ type: "chooseAgent", agent: "Vibe" });
    await host.waitFor(() => lastChatUpdate().agent?.agent === "Vibe");
    const chosen = lastChatUpdate();
    assert.equal(chosen.agent?.effective, false, "no session of the new agent exists yet");
    assert.equal(chosen.exchanges.length, 1, "the step history stays");
    assert.equal(chosen.exchanges[0].question, "Qui répond d'abord ?");
    // Nothing of the previous agent's session reaches the new one: it was
    // released, and no prompt was sent to it again.
    assert.equal(promptCount(readLog(copilot.logPath)), 1);
    assert.deepEqual(readLog(vibe.logPath).filter(row => row.method === "session/prompt"), []);

    // The next question opens a new session on the chosen agent, carrying the
    // step history of the conversation the reader kept.
    chatPanel().receive({ type: "askQuestion", question: "Et maintenant ?" });
    await waitForCompletedAnswer(update => update.exchanges.length === 2);
    assert.equal(lastChatUpdate().agent?.agent, "Vibe");
    const answers = await waitForLog(vibe.logPath, found => promptCount(found) === 1);
    assert.equal(answers.filter(row => row.method === "initialize").length, 1);
    // The new session opens with the Step Context, then the exchange the
    // reader kept, then the question (ADR 0042).
    const blocks = promptBlocks(answers);
    assert.equal(blocks.length, 3);
    assert.match(blocks[0].text, /File: src\/player\.ts/);
    assert.match(blocks[1].text, /Qui répond d'abord \?/);
    assert.match(blocks[1].text, /Tour answer, part two\./);
    assert.equal(blocks[2].text, "Et maintenant ?");
    // The previous agent answered once and was never asked again.
    assert.equal(promptCount(readLog(copilot.logPath)), 1);
    // Each exchange keeps the agent that produced it.
    const exchanges = lastChatUpdate().exchanges;
    assert.equal(exchanges[0].agent?.agent, "Copilot");
    assert.equal(exchanges[1].agent?.agent, "Vibe");
  } finally {
    setStepChatAgentController(undefined);
    chatPanel().dispose();
    await copilot.cleanup();
    await vibe.cleanup();
    agents.selection.dispose();
  }
});

test("a choice made while an answer streams is ignored, never interrupting the answer", async () => {
  resetChatState();
  const copilot = createAgentWorkspace();
  const vibe = createAgentWorkspace();
  // The first agent streams one chunk, then keeps the answer in progress
  // until the reader stops it: no timing of a real model is involved.
  const agents = registerAgentChoice(copilot, vibe, "slow");
  try {
    registerPlayerModule(host.extensionContext);
    await startTour();

    chatPanel().receive({ type: "askQuestion", question: "Question longue ?" });
    await host.waitFor(() =>
      stepChatUpdates().some(
        update =>
          update.responding === true &&
          update.exchanges[0]?.answerHtml?.includes("Working")
      )
    );

    // The reader's choice arrives mid-answer: it is refused, so the answer is
    // never spliced with another agent's session.
    chatPanel().receive({ type: "chooseAgent", agent: "Vibe" });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(lastChatUpdate().agent?.agent, "Copilot");
    assert.equal(agents.selection.selectedProfile()?.profile.name, "Copilot");
    assert.deepEqual(
      readLog(vibe.logPath).filter(row => row.method === "session/prompt"),
      [],
      "no session of the chosen agent was started by a refused choice"
    );
  } finally {
    setStepChatAgentController(undefined);
    chatPanel().dispose();
    await copilot.cleanup();
    await vibe.cleanup();
    agents.selection.dispose();
  }
});

/** A model memory the test scripts, as the panel's Agent Selection provides it. */
function scriptedModelMemory(initial?: string) {
  const state = {
    requested: initial,
    remembered: [] as (string | undefined)[],
    confirmed: [] as (string | undefined)[],
    offered: [] as string[]
  };
  return {
    state,
    memory: {
      modelFor: () => state.requested,
      remember: (value: string | undefined) => {
        state.remembered.push(value);
        state.requested = value;
      },
      recordEffective: (value: string | undefined, offered: readonly { value: string }[]) => {
        state.confirmed.push(value);
        state.offered.push(offered.map(option => option.value).join(","));
      }
    }
  };
}

test("the responder replays the reader's remembered model on the session it opens", { timeout: 60_000 }, async () => {
  const agent = createAgentWorkspace();
  const memory = scriptedModelMemory("balanced");
  const responder = createAcpStepChatResponder(
    { name: "Copilot", entry: fakeAgentEntry(agent, "model-option") },
    { model: memory.memory }
  );
  const announced: { agent: string; model?: string; effective: boolean }[] = [];
  try {
    await responder.answer(
      {
        question: "Quel modèle ?",
        context: { available: true, path: "a.ts", code: "const a = 1;", description: "Step" },
        history: [],
        workspaceRoot: agent.workspace
      },
      {
        onAgentIdentity: (identity: { agent: string; model?: string; effective: boolean }) =>
          announced.push(identity)
      }
    );

    // The requested value reached the agent and its response is what the
    // reader is told: the effective model, not the request.
    const requests = await waitForLog(agent.logPath, records =>
      records.some(record => record.method === "session/set_config_option")
    );
    const setConfig = requests.find(
      record => record.method === "session/set_config_option"
    );
    assert.equal((setConfig!.params as { value: string }).value, "balanced");
    assert.equal(responder.identity().model, "balanced");
    assert.deepEqual(announced, [{ agent: "Copilot", model: "balanced", effective: true }]);
    assert.deepEqual(memory.state.confirmed, ["balanced"]);
    assert.deepEqual(memory.state.offered, ["fast,balanced,smart"]);
  } finally {
    await responder.dispose();
    await agent.cleanup();
  }
});

test("a model the reader chooses before any session is remembered, and changed live once one is open", { timeout: 60_000 }, async () => {
  const agent = createAgentWorkspace();
  const memory = scriptedModelMemory();
  const responder = createAcpStepChatResponder(
    { name: "Copilot", entry: fakeAgentEntry(agent, "model-option") },
    { model: memory.memory }
  );
  try {
    // No session exists yet: the choice is only remembered for the session
    // that will open, and no process is started.
    await responder.selectModel("fast");
    assert.deepEqual(memory.state.remembered, ["fast"]);
    assert.deepEqual(readLog(agent.logPath), []);

    await responder.answer({
      question: "Quel modèle ?",
      context: { available: true, path: "a.ts", code: "const a = 1;", description: "Step" },
      history: [],
      workspaceRoot: agent.workspace
    });
    // The remembered choice was replayed on the new session.
    assert.equal(responder.identity().model, "fast");

    // On an open session the change is requested live and confirmed by the
    // agent; the next session of the profile replays it too.
    await responder.selectModel("smart");
    assert.equal(responder.identity().model, "smart");
    assert.deepEqual(memory.state.remembered, ["fast", "smart"]);
    assert.deepEqual(memory.state.confirmed, ["fast", "smart"]);
    const requests = readLog(agent.logPath).filter(
      record => record.method === "session/set_config_option"
    );
    assert.deepEqual(
      requests.map(record => (record.params as { value: string }).value),
      ["fast", "smart"]
    );
  } finally {
    await responder.dispose();
    await agent.cleanup();
  }
});

test("a model the agent refuses is never displayed: the agent's own value stays", { timeout: 60_000 }, async () => {
  const agent = createAgentWorkspace();
  const memory = scriptedModelMemory("fast");
  const responder = createAcpStepChatResponder(
    { name: "Copilot", entry: fakeAgentEntry(agent, "model-refused") },
    { model: memory.memory }
  );
  try {
    await responder.answer({
      question: "Quel modèle ?",
      context: { available: true, path: "a.ts", code: "const a = 1;", description: "Step" },
      history: [],
      workspaceRoot: agent.workspace
    });
    // The agent kept its own model: the reader sees that one, and the panel
    // records what the session really confirms.
    assert.equal(responder.identity().model, "smart");
    assert.deepEqual(memory.state.confirmed, ["smart"]);

    // A live refusal leaves the displayed value untouched too.
    await responder.selectModel("fast");
    assert.equal(responder.identity().model, "smart");
    const requests = readLog(agent.logPath).filter(
      record => record.method === "session/set_config_option"
    );
    assert.equal(requests.length, 2, "both requests reached the agent");
    assert.ok(requests.every(record => record.outcome === "refused"));
  } finally {
    await responder.dispose();
    await agent.cleanup();
  }
});

/** A model selector as a probed agent announces it (ADR 0033). */
function announcedModels(currentValue: string, values: string[]) {
  return [{
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue,
    options: values.map(value => ({ value, name: value.toUpperCase() }))
  }];
}

test("the Model control follows the agent that answered after an initial fall-through", async () => {
  resetChatState();
  const { AgentSelection } = require("codetour-agent-management");
  const vibe = createAgentWorkspace();
  // Copilot is preselected — it is available, rank 0 — but its launch fails,
  // so Vibe answers the first question. The Model control must list Vibe's
  // values: Copilot's would be a silent no-op.
  const probed: string[] = [];
  const selection = new AgentSelection({
    profiles: [
      {
        name: "Copilot",
        rank: 0,
        entry: (cwd: string) => ({
          command: process.execPath,
          args: [path.join(vibe.workspace, "codetour-absent-agent.js")],
          cwd
        })
      },
      { name: "Vibe", rank: 1, entry: () => fakeAgentEntry(vibe, "model-option") }
    ],
    probe: async (profile: { name: string }) => {
      probed.push(profile.name);
      return {
        availability: {
          state: "available" as const,
          configOptions:
            profile.name === "Copilot"
              ? announcedModels("gpt-5", ["gpt-5", "gpt-6"])
              : announcedModels("balanced", ["fast", "balanced", "smart"])
        }
      };
    }
  });
  setStepChatResponder(undefined);
  setStepChatAgentController(() => createAgentController({ selection }));
  try {
    registerPlayerModule(host.extensionContext);
    await startTour();
    // Opening the selector verifies the profiles the initial probe left
    // unverified, so Vibe is a candidate of the initial fall-through.
    chatPanel().receive({ type: "probeUnverified" });
    await host.waitFor(() => probed.length === 2);
    chatPanel().receive({ type: "askQuestion", question: "Quel modèle ?" });
    await waitForCompletedAnswer(update => update.exchanges.length === 1);

    const update = lastChatUpdate();
    assert.equal(update.agent?.agent, "Vibe");
    assert.equal(update.agent?.effective, true);
    assert.deepEqual(
      update.modelOptions?.map(option => option.value),
      ["fast", "balanced", "smart"],
      "the Model control lists the values of the agent that answered"
    );
    assert.equal(update.model, "smart", "the effective model is the one displayed");
    // The initial selection completed its slide: the panel names the profile
    // that answered, without the reader having chosen anything.
    assert.equal(selection.selectedProfile()?.profile.name, "Vibe");
    assert.equal(selection.hasExplicitSelection(), false);
    assert.equal(
      update.agents?.find(agent => agent.name === "Vibe")?.selected,
      true
    );
  } finally {
    setStepChatAgentController(undefined);
    chatPanel().dispose();
    selection.dispose();
    await vibe.cleanup();
  }
});

test("a conversation failure degrades only the faulty profile in the selector", async () => {
  resetChatState();
  const copilot = createAgentWorkspace();
  const vibe = createAgentWorkspace();
  // Copilot cannot select its Ask mode: it fails before any answer text, and
  // the initial selection falls through to Vibe.
  const agents = registerAgentChoice(copilot, vibe, "no-ask-mode");
  try {
    registerPlayerModule(host.extensionContext);
    await startTour();
    // Opening the selector verifies Vibe, the profile the initial probe left
    // unverified: it is the only candidate the initial selection may fall
    // through to.
    chatPanel().receive({ type: "probeUnverified" });
    await host.waitFor(() => agents.probed.length === 2);
    chatPanel().receive({ type: "askQuestion", question: "Qui répond ?" });
    await waitForCompletedAnswer(update => update.exchanges.length === 1);
    assert.equal(lastChatUpdate().agent?.agent, "Vibe");
    const copilotLaunches = readLog(copilot.logPath).filter(
      row => row.method === "initialize"
    ).length;

    // The failed profile is shown in the state that explains it, with its
    // reason, without a probe; its neighbour keeps the probed state.
    const listed = lastChatUpdate().agents ?? [];
    const failed = listed.find(agent => agent.name === "Copilot");
    assert.equal(failed?.state, "connection-error");
    assert.ok(failed?.detail, "the failure's reason is displayed");
    assert.equal(listed.find(agent => agent.name === "Vibe")?.state, "available");
    assert.deepEqual(agents.probed, ["Copilot", "Vibe"], "a conversation failure probes nothing");
    // The failed profile is degraded, but the selection follows the profile
    // whose session answered: the initial selection's slide, not a choice.
    assert.equal(agents.selection.selectedProfile()?.profile.name, "Vibe");
    assert.equal(agents.selection.hasExplicitSelection(), false);

    // The following question stays with the agent that answered: the failed
    // profile is never launched again.
    chatPanel().receive({ type: "askQuestion", question: "Et maintenant ?" });
    await waitForCompletedAnswer(update => update.exchanges.length === 2);
    assert.equal(lastChatUpdate().agent?.agent, "Vibe");
    assert.equal(promptCount(readLog(vibe.logPath)), 2);
    assert.equal(
      readLog(copilot.logPath).filter(row => row.method === "initialize").length,
      copilotLaunches
    );
  } finally {
    setStepChatAgentController(undefined);
    chatPanel().dispose();
    await copilot.cleanup();
    await vibe.cleanup();
    agents.selection.dispose();
  }
});

test("the selector follows the agent that answered, and choosing the failed one is a real change", async () => {
  resetChatState();
  const copilot = createAgentWorkspace();
  const vibe = createAgentWorkspace();
  // Copilot is preselected (rank 0 and available) but cannot select its Ask
  // mode: it fails before any answer text.
  const agents = registerAgentChoice(copilot, vibe, "no-ask-mode");
  try {
    registerPlayerModule(host.extensionContext);
    await startTour();
    chatPanel().receive({ type: "probeUnverified" });
    await host.waitFor(() => agents.probed.length === 2);

    chatPanel().receive({ type: "askQuestion", question: "Qui répond ?" });
    await waitForCompletedAnswer(update => update.exchanges.length === 1);
    const answered = lastChatUpdate();
    assert.equal(answered.agent?.agent, "Vibe");
    assert.equal(answered.agent?.effective, true);

    // The selector names the profile whose session answered — the initial
    // selection completing its slide — and lists the failed preselection with
    // the state that explains it.
    assert.equal(answered.agents?.find(agent => agent.name === "Vibe")?.selected, true);
    assert.equal(answered.agents?.find(agent => agent.name === "Copilot")?.selected, false);
    assert.equal(
      answered.agents?.find(agent => agent.name === "Copilot")?.state,
      "connection-error"
    );
    assert.equal(agents.selection.selectedProfile()?.profile.name, "Vibe");
    assert.equal(agents.selection.hasExplicitSelection(), false);

    // Choosing the failed profile is a real change, not a no-op: the next
    // question is asked to it, fails attached to that exchange, and is never
    // handed to the agent that had answered.
    chatPanel().receive({ type: "chooseAgent", agent: "Copilot" });
    await host.waitFor(() => lastChatUpdate().agent?.agent === "Copilot");
    assert.equal(lastChatUpdate().agent?.effective, false, "no session was opened yet");
    assert.equal(agents.selection.selectedProfile()?.profile.name, "Copilot");
    assert.equal(agents.selection.hasExplicitSelection(), true);

    chatPanel().receive({ type: "askQuestion", question: "Et maintenant ?" });
    await waitForCompletedAnswer(update => update.exchanges.length === 2);
    assert.equal(lastChatUpdate().exchanges[1].failed, true);
    assert.equal(
      promptCount(readLog(vibe.logPath)),
      1,
      "the agent that answered is never asked again after the reader changed agent"
    );
  } finally {
    setStepChatAgentController(undefined);
    chatPanel().dispose();
    await copilot.cleanup();
    await vibe.cleanup();
    agents.selection.dispose();
  }
});

test("a change of agent asked while an answer streams is ignored", async () => {
  resetChatState();
  const copilot = createAgentWorkspace();
  const vibe = createAgentWorkspace();
  // Copilot streams one chunk and keeps its turn open: the answer is visibly
  // in progress while the reader asks for another agent.
  const agents = registerAgentChoice(copilot, vibe, "slow");
  try {
    registerPlayerModule(host.extensionContext);
    await startTour();

    chatPanel().receive({ type: "askQuestion", question: "Qui répond ?" });
    await host.waitFor(() =>
      stepChatUpdates().some(
        update => update.responding === true && update.exchanges[0]?.answerHtml?.includes("Working")
      )
    );
    const pid = launchedPid(copilot.logPath);
    assert.ok(pid !== undefined && agentAlive(pid), "the answering agent process runs");

    const before = stepChatUpdates().length;
    chatPanel().receive({ type: "chooseAgent", agent: "Vibe" });
    // The reader's choice is a request to the engine, which owns the guard: it
    // is ignored while an answer streams, so nothing is interrupted and no
    // session is released (spec #383, #409). A catalogue refresh repaints the
    // conversation without the reader having asked for anything else.
    chatPanel().receive({ type: "refreshAgents" });
    await host.waitFor(() => stepChatUpdates().length > before);
    // A request the engine refused releases nothing: give the release a chance
    // to happen before asserting it never did.
    await new Promise(resolve => setTimeout(resolve, 100));

    const streaming = lastChatUpdate();
    assert.equal(streaming.agent?.agent, "Copilot", "the answering agent is unchanged");
    assert.equal(streaming.agent?.effective, true, "its session still answers");
    assert.equal(streaming.exchanges[0].pending, true, "the answer still streams");
    assert.equal(streaming.exchanges[0].interrupted, undefined, "the answer was not interrupted");
    assert.equal(agentAlive(pid), true, "the session and its child process are untouched");
    assert.deepEqual(
      readLog(vibe.logPath).filter(record => record.method === "initialize"),
      [],
      "nothing of the other Agent Profile was started"
    );
  } finally {
    setStepChatAgentController(undefined);
    chatPanel().dispose();
    await copilot.cleanup();
    await vibe.cleanup();
    agents.selection.dispose();
  }
});

test("a change of model asked while an answer streams is ignored", async () => {
  resetChatState();
  const copilot = createAgentWorkspace();
  const vibe = createAgentWorkspace();
  const agents = registerAgentChoice(copilot, vibe, "slow");
  try {
    registerPlayerModule(host.extensionContext);
    await startTour();

    chatPanel().receive({ type: "askQuestion", question: "Quel modèle ?" });
    await host.waitFor(() =>
      stepChatUpdates().some(
        update => update.responding === true && update.exchanges[0]?.answerHtml?.includes("Working")
      )
    );
    const pid = launchedPid(copilot.logPath);
    assert.ok(pid !== undefined && agentAlive(pid), "the answering agent process runs");

    // The reader asks for another model mid-answer. The engine owns the guard,
    // so the request never reaches the agent and never releases the session it
    // is answering on (spec #383, #409).
    const before = stepChatUpdates().length;
    chatPanel().receive({ type: "chooseModel", model: "fast" });
    chatPanel().receive({ type: "refreshAgents" });
    await host.waitFor(() => stepChatUpdates().length > before);
    // A request the engine refused starts nothing and closes nothing: give the
    // release a chance to happen before asserting it never did.
    await new Promise(resolve => setTimeout(resolve, 100));

    const streaming = lastChatUpdate();
    assert.equal(streaming.responding, true, "the answer still streams");
    assert.equal(streaming.exchanges[0].pending, true);
    assert.equal(streaming.exchanges[0].interrupted, undefined, "the answer was not interrupted");
    assert.equal(agentAlive(pid), true, "the streaming session and its child process are untouched");
    assert.equal(
      readLog(copilot.logPath).filter(record => record.method === "initialize").length,
      1,
      "no replacement session answers"
    );
  } finally {
    setStepChatAgentController(undefined);
    chatPanel().dispose();
    await copilot.cleanup();
    await vibe.cleanup();
    agents.selection.dispose();
  }
});
