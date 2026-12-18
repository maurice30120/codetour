import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentProfile } from "codetour-agent-management";
import { createAcpStepConversation, type AcpStepConversation } from "./conversation";
import {
  connect,
  currentValueOf,
  openSession,
  workspace,
  type Host
} from "../../test/acpHost";
import { processAlive, recordsOf } from "../../test/fakeAgentJournal";

/**
 * The conversation a Host Session serves, asserted on the wire a Host sees.
 *
 * The client is the repository's own ACP client, connected in memory to the
 * façade; the agent that answers is the repository's fake ACP agent, running as
 * a real child process and keeping the journal every assertion below reads. So
 * nothing here is a Host double or a stubbed protocol: the questions travel the
 * shipped path — catalogue, Agent Controller, ACP Session, prompt — and what is
 * asserted is what a reader and a Host observe, plus what the agent was really
 * sent and when its process was released (spec #428, ADR 0042).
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
      args: behavior ? [ fakeAgent, log, behavior ] : [ fakeAgent, log ],
      cwd
    })
  };
}

/** The text blocks of a prompt the agent was sent, as one string per question. */
function promptsOf(log: string): string[] {
  return recordsOf(log)
    .filter(record => record.method === "session/prompt")
    .map(record => {
      const prompt = (record.params as { prompt?: acp.ContentBlock[] } | undefined)?.prompt ?? [];
      return prompt
        .flatMap(block => (block.type === "text" ? [ block.text ] : []))
        .join("\n");
    });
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

/** Waits until `condition` holds, so a released process never races the assertion. */
async function waitUntil(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(condition(), what);
}

/** Asks one question through the Host's prompt turn. */
function ask(host: ReturnType<typeof connect>, sessionId: string, text: string): Promise<acp.PromptResponse> {
  return host.connection.agent.request(acp.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: "text", text }]
  });
}

/**
 * A Step's code, longer than one Context Window, so the test can tell what the
 * agent was sent from what the workspace holds: the window is 100 lines centred
 * on the anchor, and this file has 140.
 */
const SOURCE = Array.from({ length: 140 }, (_, index) => `const value${index + 1} = ${index + 1};`).join("\n");

const DESCRIPTION = "The pipeline reads one row at a time.";

/**
 * The block the panel opens on: the first Step of the Tour the fixture holds,
 * written by `session/new` without a prompt (spec #428, user story 3).
 */
const OPENING = "## 1 / 2 — Reading\n\n" + DESCRIPTION + "\n\n---";

const ARCHITECTURE = {
  title: "Architecture",
  steps: [
    { title: "Reading", description: DESCRIPTION, file: "src/pipeline.ts", line: 70 },
    { title: "Writing", description: "The other half.", file: "src/pipeline.ts", line: 120 }
  ]
};

/** A workspace holding one Tour and the file it comments on. */
function fixture(): string {
  const root = workspace({ "architecture.tour": ARCHITECTURE });
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "pipeline.ts"), SOURCE);
  return root;
}

/** One reading of a workspace: what a test opens, asks and closes. */
interface Reading {
  root: string;
  log: string;
  conversation: AcpStepConversation;
  host: Host;
  sessionId: string;
  /** The options the session announced when it opened. */
  options: acp.SessionConfigOption[];
  /** Selects a Step the way a Host does in the panel. */
  select(step: string): Promise<acp.SetSessionConfigOptionResponse>;
  /** Asks one question, as the panel's input field does. */
  ask(text: string): Promise<acp.PromptResponse>;
  close(): Promise<void>;
}

/**
 * A Host Session on `root`, served by the fake ACP agent as this machine's
 * one Agent Profile — the real catalogue, the real Agent Controller, the real
 * ACP Session, and a real child process answering.
 */
async function reading(options: {
  behavior?: string;
  profiles?: AgentProfile[];
  root?: string;
} = {}): Promise<Reading> {
  const root = options.root ?? fixture();
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-agent-"));
  const log = path.join(agentHome, "agent.log");
  const conversation = createAcpStepConversation({
    profiles: options.profiles ?? [ fakeProfile(log, options.behavior) ]
  });
  const host = connect({ conversation });
  const session = await openSession(host, root);
  return {
    root,
    log,
    conversation,
    host,
    sessionId: session.sessionId,
    options: session.configOptions ?? [],
    select: step =>
      host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: step
      }),
    ask: text => ask(host, session.sessionId, text),
    close: async () => {
      host.connection.close();
      await conversation.dispose();
      await waitUntil(
        () => !launches(log).some(pid => processAlive(pid)),
        "ending the reading left its agent process behind"
      );
      rmSync(root, { recursive: true, force: true });
      rmSync(agentHome, { recursive: true, force: true });
    }
  };
}

test("a question is grounded in the Step the reader is on, and its answer reaches the panel", { timeout: 60_000 }, async () => {
  const root = fixture();
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-agent-"));
  const log = path.join(agentHome, "agent.log");
  const conversation = createAcpStepConversation({ profiles: [ fakeProfile(log) ] });
  const host = connect({ conversation });
  try {
    const session = await openSession(host, root);
    // The panel opens on the Step the session selected, before any question.
    await host.waitForBlocks(1);
    assert.equal(host.blocks[0], OPENING, "the panel opens on the Step the session selected");

    const answered = await ask(host, session.sessionId, "Why does it read line 70?");
    assert.equal(answered.stopReason, "end_turn", "a question the agent answered ends its turn");

    // The answer the agent gave is what the panel shows, through the one route
    // every block takes.
    await host.waitForBlocks(2);
    assert.equal(host.blocks[1], "Tour answer, part two.", "the agent's answer reaches the panel");

    // Grounding: the agent was given the Step the reader is on — the author's
    // description, the file, and the Context Window around the anchor — with
    // the question last, and nothing of the reader's own machine.
    const prompts = promptsOf(log);
    assert.equal(prompts.length, 1, "one question, one prompt");
    assert.ok(prompts[0].includes("Description: " + DESCRIPTION), `Expected the Step's description in:\n${prompts[0]}`);
    assert.ok(prompts[0].includes("File: src/pipeline.ts"), `Expected the Step's file in:\n${prompts[0]}`);
    assert.ok(prompts[0].includes("const value70 = 70;"), "the anchored line travels");
    assert.ok(!prompts[0].includes("const value1 = 1;"), "a line beyond the Context Window does not travel");
    assert.ok(prompts[0].endsWith("Why does it read line 70?"), "the question comes last, after the context");
    assert.ok(!prompts[0].includes(root), "no absolute workspace path travels with the question");
    assert.ok(!prompts[0].includes("The other half."), "the other Step's description never grounds this question");

    // The Step's conversation opened at its first question: the probe's own
    // session, then this one, and nothing else.
    assert.equal(sessionsOpened(log), 2, "the first question opens the Step's one session");

    assert.deepEqual(host.asked, [], "grounding a question asks the Host for nothing");
  } finally {
    host.connection.close();
    await conversation.dispose();
    await waitUntil(() => !launches(log).some(pid => processAlive(pid)), "ending the reading left its agent process behind");
    rmSync(root, { recursive: true, force: true });
    rmSync(agentHome, { recursive: true, force: true });
  }
});

test(
  "opening a session and walking the Tour start no probe and no agent process; the first question starts them",
  { timeout: 60_000 },
  async () => {
    const session = await reading();
    try {
      // The panel opened on the first Step with exactly two selectors: the
      // Tour and the Step, and no agent, no model, no effort (ADR 0046).
      assert.deepEqual(
        session.options.map(option => option.id),
        [ "tour", "step" ],
        "the session announces exactly its two selectors"
      );

      // Opening the session started nothing that could answer: no Agent Probe,
      // no agent process, no model call. The fake agent's journal is the seam:
      // any process the reading started would have written its first record.
      assert.deepEqual(
        recordsOf(session.log),
        [],
        "opening a session starts no probe and no agent process"
      );

      // Walking the Tour — a Step change, then back — starts nothing either:
      // only the Git reads a Step Block needs may touch the repository.
      await session.select("1");
      await session.select("0");
      await session.host.waitForBlocks(3);
      assert.deepEqual(
        recordsOf(session.log),
        [],
        "changing the Tour or the Step starts no probe and no agent process"
      );

      // The first question is what starts the reading: the Agent Controller and
      // the Agent Probe initialise behind it, and the answer follows the
      // catalogue's rules (ADR 0033, ADR 0049).
      const answered = await session.ask("What starts this reading?");
      assert.equal(answered.stopReason, "end_turn", "the first question is answered");
      await session.host.waitForBlocks(4);
      assert.equal(session.host.blocks[3], "Tour answer, part two.", "the answer reaches the panel");
      assert.equal(
        sessionsOpened(session.log),
        2,
        "the first question starts the probe's session, then the Step's own"
      );
      assert.equal(
        launches(session.log).length,
        2,
        "one process for the probe, one for the Step's conversation, and none before"
      );
    } finally {
      await session.close();
    }
  }
);

test("several questions in one Step continue the one conversation it opened", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    await session.ask("What opens this Step?");
    await session.ask("And then?");
    await session.host.waitForBlocks(3);

    // Two questions, two prompts, and one conversation: the ACP Session opened
    // on the Step's first question serves every later one (ADR 0042).
    const prompts = promptsOf(session.log);
    assert.equal(prompts.length, 2, "two questions reach the agent");
    assert.equal(sessionsOpened(session.log), 2, "the probe's session, then this one, and no other");

    // Only the message that opens the conversation carries the Step Context;
    // a follow-up is the reader's words alone, because the session already
    // holds the passage.
    assert.ok(prompts[0].includes("Description: " + DESCRIPTION), "the first question opens with the Step Context");
    assert.equal(prompts[1], "And then?", "a follow-up sends the question and nothing else");

    // Both answers reach the panel, in the order they were asked, after the
    // Step the session opened on.
    assert.deepEqual(session.host.blocks, [
      OPENING, "Tour answer, part two.", "Tour answer, part two."
    ]);
  } finally {
    await session.close();
  }
});

test("a change of Step releases the conversation the reader left", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    await session.ask("What is on the first Step?");
    await session.host.waitForBlocks(2);
    const firstStepAgent = launches(session.log)[1];
    assert.ok(firstStepAgent !== undefined, "the Step's question started an agent");
    assert.ok(processAlive(firstStepAgent), "the Step being read holds its agent");

    // The reader moves on. Nothing is asked on the new Step yet, and the agent
    // of the Step they left is already gone: a Step's conversation is released
    // on the change, not on the next question (ADR 0042).
    await session.select("1");
    await waitUntil(
      () => !processAlive(firstStepAgent),
      "the Step the reader left kept its agent process"
    );

    await session.ask("What is on the second Step?");
    await session.host.waitForBlocks(4);

    // The new Step is grounded in its own passage, and never in the one the
    // reader left: two Steps' exchanges never mix.
    const prompts = promptsOf(session.log);
    assert.equal(prompts.length, 2, "one question per Step, no replay of the first");
    assert.ok(prompts[1].includes("Description: The other half."), `Expected the new Step's description in:\n${prompts[1]}`);
    assert.ok(!prompts[1].includes(DESCRIPTION), "the Step left behind never grounds the new question");
    assert.ok(prompts[1].endsWith("What is on the second Step?"), "the question comes last");
    assert.equal(sessionsOpened(session.log), 3, "the new Step opened a conversation of its own");

    // The transcript reads as the Tour the reader walked: the first answer,
    // then the new Step's block, then its answer.
    assert.equal(session.host.blocks[0], OPENING);
    assert.equal(session.host.blocks[1], "Tour answer, part two.");
    assert.ok(session.host.blocks[2].startsWith("## 2 / 2 — Writing\n\n"), `Expected the Step block in:\n${session.host.blocks[2]}`);
    assert.equal(session.host.blocks[3], "Tour answer, part two.");
  } finally {
    await session.close();
  }
});

test("returning to a visited Step finds its exchanges and continues them", { timeout: 60_000 }, async () => {
  const session = await reading();
  try {
    await session.ask("What is on the first Step?");
    await session.select("1");
    await session.ask("What is on the second Step?");
    await session.select("0");
    await session.ask("Back on the first Step?");
    await session.host.waitForBlocks(6);

    // The third conversation is the first Step's, reopened: it is grounded
    // again, and it carries the exchanges that Step already completed — oldest
    // first — and none of the other Step's (ADR 0027, ADR 0042).
    const prompts = promptsOf(session.log);
    assert.equal(prompts.length, 3, "three questions reach the agent");
    const reopened = prompts[2];
    assert.ok(reopened.includes("Description: " + DESCRIPTION), "the visited Step is grounded again");
    assert.ok(
      reopened.includes("Previous exchanges of this tour step conversation, oldest first:"),
      `Expected the Step's own history in:\n${reopened}`
    );
    assert.ok(reopened.includes("Reader: What is on the first Step?"), "the earlier question travels back");
    assert.ok(reopened.includes("Agent: Tour answer, part two."), "with the answer it was given");
    assert.ok(!reopened.includes("What is on the second Step?"), "the other Step's exchanges never travel");
    assert.equal(sessionsOpened(session.log), 4, "the return reopened a session for that Step");

    assert.equal(session.host.blocks[3], "Tour answer, part two.", "the revisited Step's answer continues the transcript");
    assert.equal(session.host.blocks[5], "Tour answer, part two.", "and so does the answer after returning");
  } finally {
    await session.close();
  }
});

test("a stop reaches only the Step's conversation, and the Tour and the Step stay selected", { timeout: 60_000 }, async () => {
  // An agent that never finishes its first answer on its own, so the stop is
  // the only thing that can end it.
  const session = await reading({ behavior: "ignore-cancel-once" });
  try {
    const asking = session.ask("Is anyone there?");
    await waitUntil(() => promptsOf(session.log).length === 1, "the agent never received the question");
    const askingAgent = launches(session.log)[1];
    assert.ok(askingAgent !== undefined, "the question started an agent");

    // The Host stops the answer: `session/cancel` is a notification, and it is
    // the only thing this reaches.
    await session.host.connection.agent.notify(acp.methods.agent.session.cancel, {
      sessionId: session.sessionId
    });
    const stopped = await asking;
    assert.equal(stopped.stopReason, "cancelled", "the turn reports the stop it served");

    // The stop reached the ACP Session of that Step: its agent is released,
    // and the question is never re-sent — a stopped answer is not resumed as if
    // it had been answered.
    await waitUntil(() => !processAlive(askingAgent), "the stopped answer kept its agent process");
    assert.equal(promptsOf(session.log).length, 1, "the stopped question was asked once");

    // It is not shown as an answer either: the reader cancelled before one came,
    // so the panel still holds the Step the session opened on and nothing more.
    await session.host.settle();
    assert.deepEqual(
      session.host.blocks,
      [ OPENING ],
      "a stopped answer is not displayed as an answer"
    );

    // The Tour and the Step are still selected: the very same Host Session
    // still announces them, and a later question on another Step is answered.
    const moved = await session.select("1");
    assert.equal(moved.configOptions.length, 2, "the session still offers its two selectors");
    assert.ok(
      currentValueOf(moved.configOptions[0]).includes("architecture.tour"),
      "the Tour is still the one the reader selected"
    );
    assert.equal(currentValueOf(moved.configOptions[1]), "1", "the Step is still the one the reader selected");

    await session.ask("Does the next Step still answer?");
    await session.host.waitForBlocks(3);
    assert.equal(session.host.blocks[2], "Tour answer after restart.", "the reading continues after a stop");
    // Two prompts, two Steps: the stopped question never reached the Step the
    // reader moved to, and its answer never stands in for that Step's.
    const prompts = promptsOf(session.log);
    assert.equal(prompts.length, 2, "the stop ended one conversation and started no other");
    assert.ok(prompts[1].includes("Description: The other half."), "the next Step is grounded in its own passage");
  } finally {
    await session.close();
  }
});

test("the catalogue's rules pick which agent answers, not the Host", { timeout: 60_000 }, async () => {
  // Two Agent Profiles in rank order: the first one's executable is not on this
  // machine, the second one is the fake agent. Nothing on the ACP wire names an
  // agent, so this is exactly the catalogue deciding.
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-agent-"));
  const log = path.join(agentHome, "agent.log");
  const session = await reading({
    profiles: [
      { name: "Copilot", rank: 0, entry: cwd => ({ command: path.join(os.tmpdir(), "codetour-absent-copilot"), cwd }) },
      fakeProfile(log)
    ]
  });
  try {
    await session.ask("Who answers this?");
    await session.host.waitForBlocks(2);
    assert.equal(session.host.blocks[1], "Tour answer, part two.", "the profile the catalogue could reach answered");
    assert.equal(promptsOf(log).length, 1, "the absent profile was never prompted");
  } finally {
    await session.close();
  }
});

test("with no agent installed, the panel is told so and the Tour stays readable", { timeout: 60_000 }, async () => {
  // A machine whose profile names an executable that is not there: the
  // catalogue's rules find nothing that can answer.
  const absent: AgentProfile = {
    name: "Copilot",
    rank: 0,
    entry: cwd => ({ command: path.join(os.tmpdir(), "codetour-absent-agent"), cwd })
  };
  const session = await reading({ profiles: [ absent ] });
  try {
    // Nothing can answer, so no agent is announced: the session offers the
    // Tour and the Step, exactly the two selectors ADR 0046 defines.
    assert.deepEqual(
      session.options.map(option => option.id),
      [ "tour", "step" ],
      "a session with no agent to answer with announces no agent option"
    );

    const answered = await session.ask("Who can answer this?");
    assert.equal(answered.stopReason, "end_turn", "the turn ends instead of hanging on a missing agent");

    // The refusal is honest and reaches the panel where the answer would have
    // been: no fabricated answer, no silence.
    await session.host.waitForBlocks(2);
    assert.match(session.host.blocks[1], /No ACP agent available/, `Expected the refusal in:\n${session.host.blocks[1]}`);
    assert.match(session.host.blocks[1], /tour reading stays usable/, "the reader is told reading still works");

    // Reading never depended on an agent: selecting a Step still writes its
    // block and still announces the selection.
    const moved = await session.select("1");
    assert.equal(currentValueOf(moved.configOptions[1]), "1");
    await session.host.waitForBlocks(3);
    assert.ok(
      session.host.blocks[2].startsWith("## 2 / 2 — Writing\n\n"),
      `Expected the Step block in:\n${session.host.blocks[2]}`
    );
  } finally {
    await session.close();
  }
});

test("two Host Sessions on one workspace keep their exchanges to themselves", { timeout: 60_000 }, async () => {
  // One project open in two panels: the same Tour, the same Step, and two
  // readings that must not become one conversation.
  const root = fixture();
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-agent-"));
  const log = path.join(agentHome, "agent.log");
  const conversation = createAcpStepConversation({ profiles: [ fakeProfile(log) ] });
  const first = connect({ conversation });
  const second = connect({ conversation });
  try {
    const left = await openSession(first, root);
    const right = await openSession(second, root);

    await ask(first, left.sessionId, "Asked in the left panel?");
    await first.waitForBlocks(2);
    await ask(second, right.sessionId, "Asked in the right panel?");
    await second.waitForBlocks(2);

    // Two conversations, not one continued: each panel's Step opened its own
    // session, so neither agent ever held the other panel's question.
    const prompts = promptsOf(log);
    assert.equal(prompts.length, 2, "each panel asked its own question");
    assert.equal(sessionsOpened(log), 4, "two probes and one conversation per panel");
    assert.ok(prompts[1].endsWith("Asked in the right panel?"), "the second panel's question opens its own session");
    assert.ok(!prompts[1].includes("Previous exchanges"), "and carries no history of the other panel");
    assert.ok(!prompts[1].includes("left panel"), "the other panel's exchange never grounds this question");
    assert.ok(prompts[1].includes("Description: " + DESCRIPTION), "and the Step still grounds it");
  } finally {
    first.connection.close();
    second.connection.close();
    await conversation.dispose();
    await waitUntil(
      () => !launches(log).some(pid => processAlive(pid)),
      "ending the reading left an agent process behind"
    );
    rmSync(root, { recursive: true, force: true });
    rmSync(agentHome, { recursive: true, force: true });
  }
});
