import { test } from "node:test";
import * as assert from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import {
  createAgentController,
  type AgentControllerState,
  type AgentTerminalConnection
} from "../src/agentController";
import * as acpAgentProcess from "../src/acpAgentProcess";
import type { AgentProfile } from "../src/agentCatalogue";
import type { StepChatContext } from "../src/stepChatContract";

/**
 * The instantiable Agent Controller is driven through its public API at the
 * real transport boundary: the deterministic fake ACP agent runs as a child
 * process, so every claim about who was probed, who answered and what was
 * launched is read from that agent's own log.
 */

const fakeAgentScript = path.join(__dirname, "..", "src", "fakeAcpAgent.js");

interface FakeAgentLogRecord {
  method: string;
  params?: Record<string, unknown>;
  outcome?: string;
  error?: string;
  pid?: number;
}

interface AgentWorkspace {
  workspace: string;
  logPath: string;
  cleanup: () => Promise<void>;
}

function agentWorkspace(): AgentWorkspace {
  const workspace = mkdtempSync(path.join(tmpdir(), "codetour-controller-"));
  return {
    workspace,
    logPath: path.join(workspace, "agent.log"),
    cleanup: () =>
      rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  };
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

/** The prompt blocks of the agent's last `session/prompt`, when it has one. */
function promptBlocks(records: FakeAgentLogRecord[]): { type: string; text: string }[] {
  const prompts = records.filter(record => record.method === "session/prompt");
  const last = prompts[prompts.length - 1];
  return (last?.params as { prompt: { type: string; text: string }[] } | undefined)?.prompt ?? [];
}

function promptCount(records: FakeAgentLogRecord[]): number {
  return records.filter(record => record.method === "session/prompt").length;
}

async function waitFor<T>(check: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = check();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}`);
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** One Agent Profile launched as the fake agent in its own workspace. */
function fakeProfile(
  name: string,
  rank: number,
  agent: AgentWorkspace,
  behavior?: string
): AgentProfile {
  return {
    name,
    rank,
    entry: cwd => ({
      command: process.execPath,
      args: behavior
        ? [fakeAgentScript, agent.logPath, behavior]
        : [fakeAgentScript, agent.logPath],
      cwd
    })
  };
}

/** A profile whose command does not exist: installed nowhere, never launched. */
function absentProfile(name: string, rank: number, cwd: string): AgentProfile {
  return {
    name,
    rank,
    entry: () => ({ command: path.join(cwd, "codetour-absent-agent.js"), cwd })
  };
}

const stepContext: StepChatContext = {
  available: true,
  path: "src/a.ts",
  code: "const a = 1;",
  description: "A tour step"
};

test("a controller probes its own catalogue with the package's probe", async () => {
  const agent = agentWorkspace();
  const controller = createAgentController({
    workspaceRoot: agent.workspace,
    profiles: [fakeProfile("Copilot", 0, agent)]
  });
  try {
    await controller.open();

    const state = controller.state();
    assert.equal(state.settled, true, "the initial probe settled");
    assert.equal(state.unavailable, false);
    assert.deepEqual(
      state.agents.map(profile => [profile.name, profile.state, profile.selected]),
      [["Copilot", "available", true]]
    );
    // The package's own probe spoke ACP to the profile's real entry: no
    // process is injected here.
    const probed = readLog(agent.logPath).map(record => record.method);
    assert.ok(probed.includes("initialize"), probed.join(","));
    assert.ok(probed.includes("session/new"), probed.join(","));
  } finally {
    await controller.dispose();
    await agent.cleanup();
  }
});

test("a session launches its agent lazily and streams neutral events", async () => {
  const agent = agentWorkspace();
  const controller = createAgentController({
    workspaceRoot: agent.workspace,
    profiles: [fakeProfile("Copilot", 0, agent)]
  });
  try {
    await controller.open();
    // The probe released its own session: the conversation launches nothing.
    assert.deepEqual(
      readLog(agent.logPath).filter(record => record.method === "session/prompt"),
      []
    );

    const session = controller.openSession();
    assert.deepEqual(session.identity(), { agent: "Copilot", effective: false });

    const chunks: string[] = [];
    const thoughts: string[] = [];
    const activity: string[] = [];
    let done: string | undefined;
    const answer = await session.prompt(
      { text: "Qui répond ?", context: stepContext, history: [] },
      {
        onTextChunk: chunk => chunks.push(chunk),
        onThoughtChunk: chunk => thoughts.push(chunk),
        onActivity: line => activity.push(line),
        onDone: settled => (done = settled)
      }
    );

    assert.equal(answer, "Tour answer, part two.");
    assert.equal(done, answer, "the done event carries the settled answer");
    assert.deepEqual(chunks, ["Tour answer, ", "part two."]);
    assert.deepEqual(thoughts, []);
    assert.ok(activity.includes("Connecting to Copilot\u2026"), activity.join(" | "));
    // The handshake confirmed the profile the conversation broke away from.
    assert.deepEqual(session.identity(), { agent: "Copilot", effective: true });
    // The message opens the session with the neutral context, then the
    // question as a distinct demand (ADR 0042).
    assert.deepEqual(
      promptBlocks(readLog(agent.logPath)).map(block => block.text),
      [
        "Tour step context the question is about:\nFile: src/a.ts\nDescription: A tour step\nCode:\n```\nconst a = 1;\n```",
        "Qui répond ?"
      ]
    );
  } finally {
    await controller.dispose();
    await agent.cleanup();
  }
});

test("controller disposal waits for an already-closing session's transport", {
  timeout: 20_000
}, async () => {
  const agent = agentWorkspace();
  const controller = createAgentController({
    workspaceRoot: agent.workspace,
    profiles: [fakeProfile("Copilot", 0, agent)],
    // Keep the probe in process: this test controls the one conversation launch.
    probe: async () => ({ availability: { state: "available", configOptions: [] } })
  });
  const originalSpawn = acpAgentProcess.spawnAcpAgent;
  const processModule = acpAgentProcess as unknown as Record<string, unknown>;
  let releaseDisposal: () => void = () => {};
  const disposalGate = new Promise<void>(resolve => { releaseDisposal = resolve; });
  let markDisposalStarted: () => void = () => {};
  const disposalStarted = new Promise<void>(resolve => { markDisposalStarted = resolve; });
  let closing: Promise<void> | undefined;
  let disposing: Promise<void> | undefined;
  let disposedBeforeRelease: boolean | undefined;
  try {
    await controller.open();
    processModule.spawnAcpAgent = (entry: Parameters<typeof originalSpawn>[0]) => {
      const spawned = originalSpawn(entry);
      const dispose = spawned.dispose;
      spawned.dispose = async () => {
        try {
          await dispose();
        } finally {
          markDisposalStarted();
        }
        // Controlled handle simulation: the real direct transport is gone, but
        // its owner still cannot release the workspace until this gate opens.
        await disposalGate;
      };
      return spawned;
    };
    const session = controller.openSession();
    await session.prompt({ text: "Question", context: stepContext });
    processModule.spawnAcpAgent = originalSpawn;

    // The surface releases its session without awaiting it, then disposes the
    // controller. Both public calls must nevertheless cover the same close.
    closing = session.close();
    void closing.catch(() => undefined);
    let disposed = false;
    disposing = controller.dispose().then(() => { disposed = true; });
    void disposing.catch(() => undefined);
    await disposalStarted;
    for (let turn = 0; turn < 3; turn++) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    disposedBeforeRelease = disposed;
  } finally {
    processModule.spawnAcpAgent = originalSpawn;
    releaseDisposal();
    const pending = [closing, disposing].filter(
      (promise): promise is Promise<void> => promise !== undefined
    );
    const settled = await Promise.allSettled(pending);
    await controller.dispose();
    await agent.cleanup();
    for (const result of settled) {
      if (result.status === "rejected") throw result.reason;
    }
  }
  assert.equal(
    disposedBeforeRelease,
    false,
    "controller disposal resolved while the session's transport disposal was still gated"
  );
});

test("the session's models are the values the answering agent announces", async () => {
  const agent = agentWorkspace();
  const controller = createAgentController({
    workspaceRoot: agent.workspace,
    profiles: [fakeProfile("Copilot", 0, agent, "model-option")]
  });
  try {
    await controller.open();
    const session = controller.openSession();
    // The probe already established the values and the value the agent holds.
    assert.deepEqual(session.models(), {
      options: [
        { value: "fast", name: "Fast" },
        { value: "balanced", name: "Balanced" },
        { value: "smart", name: "Smart" }
      ],
      model: "smart"
    });

    await session.prompt({ text: "Quel modèle ?", context: stepContext });
    assert.equal(session.models()?.model, "smart");
  } finally {
    await controller.dispose();
    await agent.cleanup();
  }
});

test("two controllers share no state", async () => {
  const firstCopilot = agentWorkspace();
  const firstVibe = agentWorkspace();
  const secondCopilot = agentWorkspace();
  const secondVibe = agentWorkspace();
  const first = createAgentController({
    workspaceRoot: firstCopilot.workspace,
    profiles: [
      fakeProfile("Copilot", 0, firstCopilot),
      fakeProfile("Vibe", 1, firstVibe)
    ]
  });
  const second = createAgentController({
    workspaceRoot: secondCopilot.workspace,
    profiles: [
      fakeProfile("Copilot", 0, secondCopilot),
      fakeProfile("Vibe", 1, secondVibe)
    ]
  });
  try {
    await Promise.all([first.open(), second.open()]);

    // Each reader preselected its own highest-ranked profile.
    assert.deepEqual(
      first.state().agents.map(profile => [profile.name, profile.selected]),
      [["Copilot", true], ["Vibe", false]]
    );
    assert.deepEqual(
      second.state().agents.map(profile => [profile.name, profile.selected]),
      [["Copilot", true], ["Vibe", false]]
    );

    // The first reader moves its conversation to Vibe; the second keeps
    // answering with Copilot and never launches Vibe.
    first.chooseAgent("Vibe");
    const firstSession = first.openSession();
    const secondSession = second.openSession();
    const [firstAnswer, secondAnswer] = await Promise.all([
      firstSession.prompt({ text: "Premier lecteur ?", context: stepContext }),
      secondSession.prompt({ text: "Second lecteur ?", context: stepContext })
    ]);
    assert.equal(firstAnswer, "Tour answer, part two.");
    assert.equal(secondAnswer, "Tour answer, part two.");
    assert.deepEqual(firstSession.identity(), { agent: "Vibe", effective: true });
    assert.deepEqual(secondSession.identity(), { agent: "Copilot", effective: true });

    // Each controller drove its own agent processes: no log of one reader
    // carries a prompt of the other.
    assert.equal(promptCount(readLog(firstCopilot.logPath)), 0);
    assert.equal(promptCount(readLog(firstVibe.logPath)), 1);
    assert.equal(promptCount(readLog(secondCopilot.logPath)), 1);
    assert.deepEqual(readLog(secondVibe.logPath), []);
    assert.deepEqual(
      first.state().agents.map(profile => [profile.name, profile.selected]),
      [["Copilot", false], ["Vibe", true]]
    );
    assert.deepEqual(
      second.state().agents.map(profile => [profile.name, profile.selected]),
      [["Copilot", true], ["Vibe", false]]
    );
  } finally {
    await Promise.all([first.dispose(), second.dispose()]);
    await Promise.all([
      firstCopilot.cleanup(),
      firstVibe.cleanup(),
      secondCopilot.cleanup(),
      secondVibe.cleanup()
    ]);
  }
});

test("only the initial automatic selection may fall through, never after an explicit choice", async () => {
  const broken = agentWorkspace();
  const working = agentWorkspace();
  const controller = createAgentController({
    workspaceRoot: working.workspace,
    profiles: [
      // Copilot answers the probe but cannot select its Ask mode: it fails a
      // conversation before producing any text.
      fakeProfile("Copilot", 0, broken, "no-ask-mode"),
      fakeProfile("Vibe", 1, working)
    ]
  });
  try {
    await controller.open();
    // The probe stopped at Copilot: opening the agent selector verifies Vibe,
    // which makes it the only candidate of the initial fall-through.
    await controller.probeUnverified();

    const session = controller.openSession();
    await session.prompt({ text: "Qui répond ?", context: stepContext });

    // The initial selection completed its slide to the profile that answered,
    // and the failed profile is shown in the state that explains it.
    assert.deepEqual(session.identity(), { agent: "Vibe", effective: true });
    assert.deepEqual(
      controller.state().agents.map(profile => [profile.name, profile.state, profile.selected]),
      [["Copilot", "connection-error", false], ["Vibe", "available", true]]
    );
    assert.ok(controller.state().agents[0].detail, "the failure's reason is displayed");

    // The following message stays with the agent that answered.
    await session.prompt({ text: "Et maintenant ?", context: stepContext });
    assert.equal(promptCount(readLog(working.logPath)), 2);

    // The reader picks the failed profile by hand: from now on the question
    // is asked to it alone, and the agent that answered is never asked again.
    controller.chooseAgent("Copilot");
    assert.deepEqual(session.identity(), { agent: "Copilot", effective: false });
    const answeredBefore = promptCount(readLog(working.logPath));
    await assert.rejects(
      session.prompt({ text: "Encore ?", context: stepContext }),
      /No ACP agent available/
    );
    assert.equal(
      promptCount(readLog(working.logPath)),
      answeredBefore,
      "an explicit choice never falls back to the agent that answered"
    );
  } finally {
    await controller.dispose();
    await broken.cleanup();
    await working.cleanup();
  }
});

test("the reader's model is remembered per profile, replayed on its next session and only confirmed values are displayed", async () => {
  const agent = agentWorkspace();
  const controller = createAgentController({
    workspaceRoot: agent.workspace,
    profiles: [fakeProfile("Copilot", 0, agent, "model-option")]
  });
  try {
    await controller.open();
    const session = controller.openSession();
    await session.prompt({ text: "Quel modèle ?", context: stepContext });
    assert.equal(session.models()?.model, "smart");

    // The choice is applied live and counts only once the agent confirms it.
    await controller.chooseModel("fast");
    assert.equal(session.models()?.model, "fast");

    // The choice belongs to the profile: its next session replays it.
    await session.close();
    const next = controller.openSession();
    await next.prompt({ text: "Encore ?", context: stepContext });
    assert.equal(next.models()?.model, "fast");
    assert.deepEqual(
      readLog(agent.logPath)
        .filter(record => record.method === "session/set_config_option")
        .map(record => (record.params as { value: string }).value),
      ["fast", "fast"]
    );
  } finally {
    await controller.dispose();
    await agent.cleanup();
  }
});

test("a model the agent refuses is never displayed as effective", async () => {
  const agent = agentWorkspace();
  const controller = createAgentController({
    workspaceRoot: agent.workspace,
    profiles: [fakeProfile("Copilot", 0, agent, "model-refused")]
  });
  try {
    await controller.open();
    const session = controller.openSession();
    await session.prompt({ text: "Quel modèle ?", context: stepContext });
    assert.equal(session.models()?.model, "smart");

    await controller.chooseModel("fast");

    // The agent kept its own value: the reader is shown the agent's, never
    // the value it refused.
    assert.equal(session.models()?.model, "smart");
    assert.deepEqual(
      readLog(agent.logPath)
        .filter(record => record.method === "session/set_config_option")
        .map(record => record.outcome),
      ["refused"]
    );
  } finally {
    await controller.dispose();
    await agent.cleanup();
  }
});

test("a terminal connection plan is reported to the host and never executed", async () => {
  const agent = agentWorkspace();
  // The command the agent declares would leave this marker if anything ran it.
  const commandDir = path.join(agent.workspace, "bin");
  mkdirSync(commandDir, { recursive: true });
  const marker = path.join(agent.workspace, "terminal-command-ran");
  writeFileSync(path.join(commandDir, "codetour-fake-login"), `#!/bin/sh\ntouch "${marker}"\n`, {
    mode: 0o755
  });
  writeFileSync(path.join(commandDir, "codetour-fake-login.cmd"), `echo ran > "${marker}"\r\n`);
  const previousPath = process.env.PATH;
  process.env.PATH = `${commandDir}${path.delimiter}${previousPath ?? ""}`;

  const controller = createAgentController({
    workspaceRoot: agent.workspace,
    profiles: [fakeProfile("Copilot", 0, agent, "auth-terminal")]
  });
  try {
    await controller.open();
    assert.equal(controller.state().agents[0].state, "auth-required");
    assert.equal(controller.state().agents[0].signIn, true, "a connection plan exists");

    const presented: AgentTerminalConnection[] = [];
    const result = await controller.connect("Copilot", plan => presented.push(plan));

    // The plan the agent declared reaches the host as declared.
    assert.deepEqual(
      presented.map(plan => [plan.command, plan.args, plan.env, plan.label, plan.methodId]),
      [["codetour-fake-login", ["--connect"], { CODETOUR_FAKE_AUTH: "1" }, "Fake agent sign in", "terminal-login"]]
    );
    assert.equal(result.kind, "terminal");
    // The package presents the plan and stops there: the command never runs.
    assert.equal(existsSync(marker), false, "the package must never run a connection command");
    // Only the profile the reader connected was probed again, and a terminal
    // connection only counts once the reader actually connects.
    assert.equal(
      readLog(agent.logPath).filter(record => record.method === "session/new").length,
      2
    );
    assert.equal(controller.state().agents[0].state, "auth-required");
  } finally {
    process.env.PATH = previousPath;
    await controller.dispose();
    await agent.cleanup();
  }
});

test("an agent-handled connection is run by the package, never in a terminal", async () => {
  const agent = agentWorkspace();
  const other = agentWorkspace();
  const controller = createAgentController({
    workspaceRoot: agent.workspace,
    profiles: [
      fakeProfile("Copilot", 0, agent, "auth-once"),
      fakeProfile("Vibe", 1, other)
    ]
  });
  try {
    await controller.open();
    assert.equal(controller.state().agents[0].state, "auth-required");
    assert.equal(controller.state().agents[0].signIn, true);
    assert.equal(controller.state().agents[1].selected, true, "Vibe answers meanwhile");

    const presented: AgentTerminalConnection[] = [];
    const result = await controller.connect("Copilot", plan => presented.push(plan));

    assert.deepEqual(result, { kind: "authenticated" });
    assert.deepEqual(presented, [], "an agent-handled method never becomes a terminal command");
    // The method ran through ACP, and the profile the reader connected is the
    // only one probed again.
    assert.deepEqual(
      readLog(agent.logPath)
        .filter(record => record.method === "authenticate")
        .map(record => (record.params as { methodId: string }).methodId),
      ["copilot-login"]
    );
    assert.equal(readLog(other.logPath).filter(record => record.method === "session/new").length, 1);
    const connected = controller.state().agents[0];
    assert.equal(connected.state, "available");
    assert.equal(connected.signIn, false);
    assert.equal(connected.selected, false, "a connection never replaces who answers");
  } finally {
    await controller.dispose();
    await agent.cleanup();
    await other.cleanup();
  }
});

test("a profile the reader cannot connect is ignored", async () => {
  const agent = agentWorkspace();
  const controller = createAgentController({
    workspaceRoot: agent.workspace,
    profiles: [fakeProfile("Copilot", 0, agent, "auth-required")]
  });
  try {
    await controller.open();
    const presented: AgentTerminalConnection[] = [];
    // "auth-required" announces a method the agent handles itself.
    const result = await controller.connect("Unknown", plan => presented.push(plan));
    assert.deepEqual(result, { kind: "ignored" });
    assert.deepEqual(presented, []);
    assert.deepEqual(await controller.connect("Copilot", () => undefined), { kind: "authenticated" });
  } finally {
    await controller.dispose();
    await agent.cleanup();
  }
});

test("a request that arrives while an answer streams is ignored", async () => {
  const agent = agentWorkspace();
  const other = agentWorkspace();
  const controller = createAgentController({
    workspaceRoot: agent.workspace,
    profiles: [
      // Copilot asks to be connected from a terminal; Vibe answers meanwhile
      // and keeps its first answer open until the reader stops it.
      fakeProfile("Copilot", 0, agent, "auth-terminal"),
      fakeProfile("Vibe", 1, other, "slow")
    ]
  });
  try {
    await controller.open();
    assert.equal(controller.state().agents[1].selected, true, "Vibe answers");

    const session = controller.openSession();
    const chunks: string[] = [];
    const pending = session.prompt(
      { text: "Longue réponse ?", context: stepContext },
      { onTextChunk: chunk => chunks.push(chunk) }
    );
    await waitFor(() => (chunks.length > 0 ? true : undefined), "the first streamed chunk");

    // Neither a sign in nor a change of agent is applied mid-answer: the one
    // answer in flight is never spliced with another profile.
    const presented: AgentTerminalConnection[] = [];
    assert.deepEqual(
      await controller.connect("Copilot", plan => presented.push(plan)),
      { kind: "ignored" }
    );
    controller.chooseAgent("Copilot");
    assert.deepEqual(presented, [], "a refused sign in opens no terminal plan");
    assert.equal(session.identity()?.agent, "Vibe");
    assert.deepEqual(
      controller.state().agents.map(profile => [profile.name, profile.selected]),
      [["Copilot", false], ["Vibe", true]]
    );

    session.cancel();
    await assert.rejects(pending, /interrupted/);

    // Once the answer is over, the very same request is applied: the plan
    // reaches the host and the profile alone is probed again.
    assert.equal((await controller.connect("Copilot", plan => presented.push(plan))).kind, "terminal");
    assert.equal(presented.length, 1);
  } finally {
    await controller.dispose();
    await agent.cleanup();
    await other.cleanup();
  }
});

test("a message can be stopped, and a closed session prompts and launches nothing", async () => {
  const agent = agentWorkspace();
  const controller = createAgentController({
    workspaceRoot: agent.workspace,
    profiles: [fakeProfile("Copilot", 0, agent, "slow")]
  });
  try {
    await controller.open();
    const session = controller.openSession();
    const chunks: string[] = [];
    const failures: string[] = [];
    const pending = session.prompt(
      { text: "Longue réponse ?", context: stepContext },
      { onTextChunk: chunk => chunks.push(chunk), onError: reason => failures.push(reason) }
    );
    await waitFor(() => (chunks.length > 0 ? true : undefined), "the first streamed chunk");

    session.cancel();
    await assert.rejects(pending, /The message was interrupted/);
    assert.deepEqual(failures, ["The message was interrupted."]);

    // The stopped turn released its agent: the next message launches a new one.
    const launches = () =>
      readLog(agent.logPath).filter(record => record.method === "agent-process").length;
    const launchesBefore = launches();
    const restarted = session.prompt(
      { text: "Et maintenant ?", context: stepContext },
      { onTextChunk: chunk => chunks.push(chunk) }
    );
    await waitFor(() => (chunks.length > 1 ? true : undefined), "the relaunched agent's chunk");
    assert.ok(launches() > launchesBefore, "the stopped agent was released and relaunched");
    session.cancel();
    await assert.rejects(restarted, /The message was interrupted/);

    await session.close();
    const launchesAfterClose = launches();
    await assert.rejects(
      session.prompt({ text: "Après fermeture ?", context: stepContext }),
      /closed/
    );
    assert.equal(launches(), launchesAfterClose, "a closed session launches nothing");
  } finally {
    await controller.dispose();
    await agent.cleanup();
  }
});

test("the controller reports every state change to its listeners", async () => {
  const agent = agentWorkspace();
  const other = agentWorkspace();
  const controller = createAgentController({
    workspaceRoot: agent.workspace,
    profiles: [
      fakeProfile("Copilot", 0, agent, "no-ask-mode"),
      fakeProfile("Vibe", 1, other)
    ]
  });
  const states: AgentControllerState[] = [];
  const unsubscribe = controller.onStateChanged(state => states.push(state));
  try {
    await controller.open();
    assert.equal(states.at(-1)?.settled, true, "the settled probe is reported");

    await controller.probeUnverified();
    assert.equal(states.at(-1)?.agents[1].state, "available");

    // A conversation failure degrades the profile that failed and repaints.
    const session = controller.openSession();
    await session.prompt({ text: "Qui répond ?", context: stepContext });
    assert.equal(states.at(-1)?.agents[0].state, "connection-error");

    // A confirmed model repaints too.
    await controller.chooseModel("fast");
    assert.equal(states.at(-1)?.agents[1].selected, true);

    // The reader's choice repaints, and an unsubscribe stops the reports.
    controller.chooseAgent("Copilot");
    assert.equal(states.at(-1)?.agents[0].selected, true);
    unsubscribe();
    const reported = states.length;
    controller.chooseAgent("Vibe");
    assert.equal(states.length, reported);
  } finally {
    unsubscribe();
    await controller.dispose();
    await agent.cleanup();
    await other.cleanup();
  }
});

test("a catalogue with nothing installed settles as unavailable and answers no message", async () => {
  const workspace = agentWorkspace();
  const controller = createAgentController({
    workspaceRoot: workspace.workspace,
    profiles: [absentProfile("Copilot", 0, workspace.workspace)]
  });
  try {
    await controller.open();

    const state = controller.state();
    assert.equal(state.settled, true);
    assert.equal(state.unavailable, true);
    assert.deepEqual(
      state.agents.map(profile => [profile.name, profile.state, profile.selectable, profile.signIn]),
      [["Copilot", "not-installed", false, false]]
    );

    const session = controller.openSession();
    assert.equal(session.identity(), undefined);
    assert.equal(session.models(), undefined);
    await assert.rejects(
      session.prompt({ text: "Qui répond ?", context: stepContext }),
      /No ACP agent available/
    );
  } finally {
    await controller.dispose();
    await workspace.cleanup();
  }
});
