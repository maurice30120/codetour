import { test } from "node:test";
import * as assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  createAgentController,
  type AgentController,
  type AgentProfile,
  type StepChatContext
} from "codetour-agent-management";
import { StepConversations, type StepConversationAgents } from "./stepConversations";

/**
 * The Tour Step Conversation engine at its own seam (spec #383, ADR 0042): the
 * real Agent Controller of `codetour-agent-management` and the deterministic
 * fake ACP agent behind it, driven by the engine's public API — activate, ask,
 * stop, selectModel, agentChanged, clear, dispose. The assertions read the
 * wire (the fake agent's log) and the reader's conversation, never an internal
 * structure: which session answered, what each message carried, and whether a
 * child process outlived the reader.
 */

// The fake ACP agent is the package's test helper: its build compiles it next
// to the package entry point, so the test launches the built script.
const fakeAgent = path.join(
  path.dirname(require.resolve("codetour-agent-management")),
  "fakeAcpAgent.js"
);

const stepContext: StepChatContext = {
  available: true,
  path: "src/a.ts",
  code: "  1  const alpha = 1;",
  description: "The step description."
};

function grounding(root: string) {
  return { context: () => stepContext, workspaceRoot: root };
}

interface FakeAgentRecord {
  method: string;
  params?: Record<string, unknown>;
  pid?: number;
}

interface EngineHarness {
  root: string;
  logPath: string;
  controller: AgentController;
  conversations: StepConversations;
  agents: StepConversationAgents;
  cleanup: () => Promise<void>;
}

/** One fake ACP agent profile behind the real Agent Controller. */
function harness(behavior?: string): EngineHarness {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-engine-acp-"));
  const logPath = path.join(root, "agent.log");
  const fake: AgentProfile = {
    name: "Fake",
    rank: 0,
    entry: cwd => ({
      command: process.execPath,
      args: [fakeAgent, logPath, ...(behavior ? [behavior] : [])],
      cwd
    })
  };
  const controller = createAgentController({
    workspaceRoot: root,
    profiles: [fake],
    // The catalogue's availability is established in process: this test is
    // about the conversation lifecycle, not about the Agent Probe.
    probe: async () => ({ availability: { state: "available", configOptions: [] } })
  });
  const agents: StepConversationAgents = {
    openSession: () => controller.openSession(),
    selectModel: value => controller.chooseModel(value)
  };
  return {
    root,
    logPath,
    controller,
    agents,
    conversations: new StepConversations(agents),
    cleanup: async () => {
      await controller.dispose();
      // Node 24.18's synchronous rmSync does not retry Windows EPERM. The
      // asynchronous rimraf does, with a bound; persistent failures still throw.
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  };
}

function records(logPath: string): FakeAgentRecord[] {
  try {
    return readFileSync(logPath, "utf8")
      .split("\n")
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line) as FakeAgentRecord);
  } catch {
    return [];
  }
}

function methods(logPath: string, method: string): FakeAgentRecord[] {
  return records(logPath).filter(record => record.method === method);
}

/** Every message the agent received, oldest first, with its session. */
function prompts(logPath: string): { sessionId: string; blocks: string[] }[] {
  return methods(logPath, "session/prompt").map(record => {
    const params = record.params as { sessionId: string; prompt: { text: string }[] };
    return { sessionId: params.sessionId, blocks: params.prompt.map(block => block.text) };
  });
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

/** True while the process the fake agent launched is still running. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The process of the agent launch that answered the given prompt, if any. */
function agentPid(logPath: string): number | undefined {
  const launched = methods(logPath, "agent-process");
  return launched.length ? launched[launched.length - 1].pid : undefined;
}

test("one session answers every question of a step, and no history is reinjected", {
  timeout: 60_000
}, async () => {
  const engine = harness();
  try {
    await engine.controller.open();
    const first = await engine.conversations.ask("tour::0", "Why alpha?", grounding(engine.root));
    assert.match(first.exchanges[0].answer, /Tour answer/);
    await engine.conversations.ask("tour::0", "And beta?", grounding(engine.root));

    // One process, one ACP session, two messages: the conversation is the
    // session (ADR 0042), so the follow-up is a bare question.
    assert.equal(methods(engine.logPath, "initialize").length, 1);
    assert.equal(methods(engine.logPath, "session/new").length, 1);
    const asked = prompts(engine.logPath);
    assert.equal(asked.length, 2);
    assert.equal(asked[0].sessionId, asked[1].sessionId, "the sessionId is stable across questions");

    // The first message carries the Step Context — description and displayed
    // code — then the question as a distinct demand.
    assert.match(asked[0].blocks[0], /Description: The step description\./);
    assert.match(asked[0].blocks[0], /const alpha = 1;/);
    assert.equal(asked[0].blocks[asked[0].blocks.length - 1], "Why alpha?");
    assert.deepEqual(asked[1].blocks, ["And beta?"], "a follow-up sends only its question");
  } finally {
    await engine.conversations.dispose();
    await engine.cleanup();
  }
});

test("a step change releases the session and its process; returning reinjects the whole history once", {
  timeout: 60_000
}, async () => {
  const engine = harness();
  try {
    await engine.controller.open();
    await engine.conversations.ask("tour::0", "First?", grounding(engine.root));
    await engine.conversations.ask("tour::0", "Second?", grounding(engine.root));
    const firstPid = agentPid(engine.logPath);
    assert.ok(firstPid !== undefined, "the step's agent process was launched");

    engine.conversations.activate("tour::1");
    await waitUntil(() => (alive(firstPid!) ? undefined : true), "the released agent process to exit");

    // Another step opens its own session, grounded in its own Step Context and
    // with none of the previous step's exchanges.
    await engine.conversations.ask("tour::1", "Elsewhere?", grounding(engine.root));
    assert.equal(methods(engine.logPath, "session/new").length, 2);
    const elsewhere = prompts(engine.logPath)[2];
    assert.match(elsewhere.blocks[0], /Description: The step description\./);
    assert.equal(elsewhere.blocks.length, 2, "no history belongs to this step yet");

    // Returning opens a fresh session: the Step Context and every completed
    // exchange, oldest first, exactly once.
    engine.conversations.activate("tour::0");
    await engine.conversations.ask("tour::0", "Back again?", grounding(engine.root));
    assert.equal(methods(engine.logPath, "session/new").length, 3);
    const back = prompts(engine.logPath)[3];
    assert.match(back.blocks[0], /Description: The step description\./);
    assert.match(back.blocks[1], /Reader: First\?/);
    assert.match(back.blocks[1], /Agent: Tour answer, part two\./);
    assert.match(back.blocks[1], /Reader: Second\?/);
    assert.equal(back.blocks[back.blocks.length - 1], "Back again?");

    // ...and the following question is a bare one again.
    await engine.conversations.ask("tour::0", "Once more?", grounding(engine.root));
    assert.deepEqual(prompts(engine.logPath)[4].blocks, ["Once more?"]);

    // The conversation is rebuilt from CodeTour's own history, never loaded or
    // resumed from the agent (ADR 0042).
    assert.deepEqual(methods(engine.logPath, "session/load"), []);
    assert.deepEqual(methods(engine.logPath, "session/resume"), []);
  } finally {
    await engine.conversations.dispose();
    await engine.cleanup();
  }
});

test("after a stop the next question opens a fresh session without the interrupted exchange", {
  timeout: 60_000
}, async () => {
  const engine = harness("slow");
  try {
    await engine.controller.open();
    // The question the agent never answers: the stop releases the session, so
    // this promise is over as far as the reader is concerned.
    const streaming = engine.conversations.ask("tour::0", "Hang on?", grounding(engine.root));
    streaming.catch(() => undefined);
    await waitUntil(
      () => (methods(engine.logPath, "session/prompt").length ? true : undefined),
      "the question to reach the agent"
    );
    const sid = agentPid(engine.logPath);

    const stopped = engine.conversations.stop("tour::0");
    assert.equal(stopped.exchanges[0].interrupted, true);
    assert.equal(stopped.responding, false);
    assert.ok(sid !== undefined);
    await waitUntil(() => (alive(sid!) ? undefined : true), "the stopped session's process to exit");

    // A fresh session carries the Step Context and the history of completed
    // exchanges only: the interrupted one is left out. The agent holds this
    // one open too, so the assertions read the message it received.
    const next = engine.conversations.ask("tour::0", "After the stop?", grounding(engine.root));
    next.catch(() => undefined);
    await waitUntil(
      () => (prompts(engine.logPath).length === 2 ? true : undefined),
      "the new session's question to reach the agent"
    );
    assert.equal(methods(engine.logPath, "session/new").length, 2);
    const after = prompts(engine.logPath)[1];
    assert.match(after.blocks[0], /Description: The step description\./);
    assert.equal(after.blocks.length, 2, "the interrupted exchange never enters the history");
    assert.equal(after.blocks[1], "After the stop?");
    const finalPid = agentPid(engine.logPath);
    assert.ok(finalPid !== undefined, "the second agent process was launched");
    engine.conversations.stop("tour::0");
    await waitUntil(
      () => (alive(finalPid) ? undefined : true),
      "the final stopped session's process to exit"
    );
  } finally {
    await engine.conversations.dispose();
    await engine.cleanup();
  }
});

test("a crash releases the session, and the question after it restores Step Context and the whole history", {
  timeout: 60_000
}, async () => {
  const engine = harness("exit-after-answer");
  try {
    await engine.controller.open();
    await engine.conversations.ask("tour::0", "First?", grounding(engine.root));
    // The fake agent dies once its answer is written: the question asked on
    // the dead session fails, instead of leaving the reader waiting.
    await waitUntil(
      () => (methods(engine.logPath, "agent-exit").length ? true : undefined),
      "the agent to crash"
    );
    const crashed = await engine.conversations.ask("tour::0", "On a dead agent?", grounding(engine.root));
    assert.equal(crashed.exchanges[1].failed, true);
    // The reader keeps control: a failed question is never asked again by
    // itself, only the next one opens a session.
    assert.equal(prompts(engine.logPath).length, 1, "the failed question is never replayed");

    await engine.conversations.ask("tour::0", "After the crash?", grounding(engine.root));
    assert.equal(methods(engine.logPath, "session/new").length, 2, "a fresh session answers");
    // The question asked on the dead transport never reached an agent; the
    // fresh session's message is the last one the agent logged.
    const after = prompts(engine.logPath)[prompts(engine.logPath).length - 1];
    assert.match(after.blocks[0], /Description: The step description\./);
    assert.match(after.blocks[1], /Reader: First\?/);
    assert.doesNotMatch(after.blocks[1], /On a dead agent/, "a failed exchange is never reinjected");
    assert.equal(after.blocks[after.blocks.length - 1], "After the crash?");
  } finally {
    await engine.conversations.dispose();
    await engine.cleanup();
  }
});

test("a change of agent keeps the history and the next question restores the Step Context", {
  timeout: 60_000
}, async () => {
  const engine = harness();
  try {
    await engine.controller.open();
    await engine.conversations.ask("tour::0", "First?", grounding(engine.root));
    const firstPid = agentPid(engine.logPath);

    engine.conversations.agentChanged();
    await waitUntil(() => (alive(firstPid!) ? undefined : true), "the released agent process to exit");

    await engine.conversations.ask("tour::0", "Another agent?", grounding(engine.root));
    assert.equal(methods(engine.logPath, "session/new").length, 2);
    const after = prompts(engine.logPath)[1];
    assert.match(after.blocks[0], /Description: The step description\./);
    assert.match(after.blocks[1], /Reader: First\?/);
    assert.equal(engine.conversations.view("tour::0").exchanges.length, 2, "the history stays");
  } finally {
    await engine.conversations.dispose();
    await engine.cleanup();
  }
});

test("a model change keeps the session, and no session is opened without a question", {
  timeout: 60_000
}, async () => {
  const engine = harness("model-option");
  try {
    await engine.controller.open();
    // Nothing has been asked: no session exists, whatever the reader selects.
    assert.equal(methods(engine.logPath, "session/new").length, 0);
    assert.equal(engine.conversations.models(), undefined);

    await engine.conversations.ask("tour::0", "Which model?", grounding(engine.root));
    const asked = prompts(engine.logPath)[0].sessionId;
    assert.equal(engine.conversations.models()?.model, "smart");

    // The agent adopts the value live: the same session answers the follow-up.
    await engine.conversations.selectModel("fast");
    assert.equal(engine.conversations.models()?.model, "fast");
    await engine.conversations.ask("tour::0", "And now?", grounding(engine.root));
    assert.equal(prompts(engine.logPath)[1].sessionId, asked, "the model change keeps the session");
    assert.equal(methods(engine.logPath, "session/new").length, 1);
  } finally {
    await engine.conversations.dispose();
    await engine.cleanup();
  }
});

test("clearing empties the conversations and releases the session before the next question", {
  timeout: 60_000
}, async () => {
  const engine = harness();
  try {
    await engine.controller.open();
    await engine.conversations.ask("tour::0", "First?", grounding(engine.root));
    engine.conversations.activate("tour::1");
    await engine.conversations.ask("tour::1", "Second?", grounding(engine.root));
    const before = agentPid(engine.logPath);

    engine.conversations.clear();
    await waitUntil(() => (alive(before!) ? undefined : true), "the cleared session's process to exit");
    assert.equal(engine.conversations.view("tour::0").exchanges.length, 0);
    assert.equal(engine.conversations.view("tour::1").exchanges.length, 0);

    // The next question opens a new session with the whole Step Context and
    // no history at all.
    await engine.conversations.ask("tour::1", "Fresh start?", grounding(engine.root));
    assert.equal(methods(engine.logPath, "session/new").length, 3);
    const after = prompts(engine.logPath)[2];
    assert.match(after.blocks[0], /Description: The step description\./);
    assert.equal(after.blocks.length, 2);
    assert.equal(after.blocks[1], "Fresh start?");
    assert.equal(engine.conversations.view("tour::1").exchanges.length, 1);
  } finally {
    await engine.conversations.dispose();
    await engine.cleanup();
  }
});

test("no agent process outlives the reader", { timeout: 60_000 }, async () => {
  const engine = harness();
  try {
    await engine.controller.open();
    await engine.conversations.ask("tour::0", "Still there?", grounding(engine.root));
    const pid = agentPid(engine.logPath);
    assert.ok(pid !== undefined && alive(pid), "the agent answered, so its process runs");

    // Closing the reader waits for the child: nothing is left behind.
    await engine.conversations.dispose();
    await engine.controller.dispose();
    assert.equal(alive(pid), false, "the reader's close released the agent process");
  } finally {
    await engine.cleanup();
  }
});

test("an answer names the agent and the model that produced it", { timeout: 60_000 }, async () => {
  const engine = harness("model-option");
  try {
    await engine.controller.open();
    const answered = await engine.conversations.ask("tour::0", "Who answers?", grounding(engine.root));

    // The exchange carries what the page and the terminal paint under an
    // answer: the Agent Profile the handshake confirmed, effective, and the
    // model it announced.
    assert.deepEqual(answered.exchanges[0].agent, {
      agent: "Fake",
      model: "smart",
      effective: true
    });
  } finally {
    await engine.conversations.dispose();
    await engine.cleanup();
  }
});
