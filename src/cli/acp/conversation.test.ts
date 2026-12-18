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
  optionsOf,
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
  /** Chooses the Agent Profile that answers, the way a Host does in the panel. */
  chooseAgent(name: string): Promise<acp.SetSessionConfigOptionResponse>;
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
    chooseAgent: name =>
      host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "agent",
        value: name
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

/**
 * Ticket #444 (spec #439), applied to the POC's recorded result (ADR 0052):
 * Focus is not validated, so no View option is announced and History — the
 * append-only transcript of ADR 0047 — remains the only view. What the ticket
 * still requires is demonstrated here through the Host ACP seam, inside one
 * Host Session: a round-trip between two Steps restores only the selected
 * Step's exchanges (AC 2), and the reading keeps its chronological History,
 * its Agent Profile and its selection, with no model call for the moves
 * (AC 3).
 */
test(
  "a round-trip between two Steps restores only that Step's exchanges and changes nothing else",
  { timeout: 60_000 },
  async () => {
    const session = await reading();
    try {
      // The session opens with the Tour, the Step and the Agent Profile that
      // answers — and no View option: omitted entirely when only History works
      // (ADR 0052, ticket #444 AC 1 and 3).
      assert.deepEqual(
        session.options.map(option => option.id),
        [ "tour", "step", "agent" ],
        "a served session announces no View option"
      );
      assert.equal(currentValueOf(session.options[2]), "Fake", "the Agent Profile that answers is named");

      // The round-trip, in one Host Session: a question on each Step, then
      // back to the first and a question there again.
      await session.ask("What is on the first Step?");
      await session.host.waitForBlocks(2);
      const toSecond = await session.select("1");
      await session.host.waitForBlocks(3);
      await session.ask("What is on the second Step?");
      await session.host.waitForBlocks(4);
      const backToFirst = await session.select("0");
      await session.host.waitForBlocks(5);
      await session.ask("Back on the first Step?");
      await session.host.waitForBlocks(6);
      await session.host.settle();

      // AC 3 — no move changes the Agent Profile, and no reply grows a View
      // option: the option set stays exactly the three selectors the session
      // opened with, and the Step confirms only the moves the reader made.
      for (const reply of [ toSecond, backToFirst ]) {
        assert.deepEqual(
          reply.configOptions.map(option => option.id),
          [ "tour", "step", "agent" ],
          "no reply announces a View option"
        );
        assert.equal(currentValueOf(reply.configOptions[2]), "Fake", "no move changes the Agent Profile");
      }
      assert.equal(currentValueOf(toSecond.configOptions[1]), "1");
      assert.equal(currentValueOf(backToFirst.configOptions[1]), "0");

      // AC 3 — History keeps the whole walk, chronologically and append-only:
      // the opening block, each answer where it was asked, and one new block
      // per actual move — returning to the first Step writes its block again
      // rather than replacing anything (ADR 0047).
      assert.deepEqual(session.host.blocks, [
        OPENING,
        "Tour answer, part two.",
        "## 2 / 2 — Writing\n\nThe other half.\n\n---",
        "Tour answer, part two.",
        OPENING,
        "Tour answer, part two."
      ]);

      // AC 2 — the return restores only the first Step's exchanges: the
      // reopened conversation is grounded in that Step again and carries its
      // own completed exchanges, oldest first, and none of the second Step's
      // (ADR 0049). Three questions reached the agent and no move did:
      // navigation calls no model (AC 3).
      const prompts = promptsOf(session.log);
      assert.equal(prompts.length, 3, "the two moves called no model");
      assert.ok(prompts[1].includes("Description: The other half."), "the second Step grounds its own question");
      assert.ok(
        !prompts[1].includes("What is on the first Step?"),
        "the first Step's exchanges never ground the second"
      );
      const reopened = prompts[2];
      assert.ok(reopened.includes("Description: " + DESCRIPTION), "the visited Step is grounded again");
      assert.ok(
        reopened.includes("Previous exchanges of this tour step conversation, oldest first:"),
        `Expected the Step's own history in:\n${reopened}`
      );
      assert.ok(reopened.includes("Reader: What is on the first Step?"), "the earlier question travels back");
      assert.ok(reopened.includes("Agent: Tour answer, part two."), "with the answer it was given");
      assert.ok(!reopened.includes("What is on the second Step?"), "the other Step's exchanges never travel");
      assert.equal(
        sessionsOpened(session.log),
        4,
        "one Host Session holding one conversation per Step visit (ADR 0049)"
      );

      // AC 3 — a Host that asks for a view anyway is refused, and the refusal
      // changes nothing: re-choosing the Step being read still writes no
      // block, which is only true if the selection never moved.
      await assert.rejects(
        session.host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: session.sessionId,
          configId: "view",
          value: "history"
        }),
        (error: acp.RequestError) => error.code === -32602,
        "View is omitted, so selecting one is an invalid parameter"
      );
      const reselected = await session.select("0");
      assert.equal(currentValueOf(reselected.configOptions[1]), "0", "the refusal moved nothing");
      assert.equal(currentValueOf(reselected.configOptions[2]), "Fake", "and changed no Agent Profile");
      await session.host.settle();
      assert.equal(session.host.blocks.length, 6, "the refusal wrote nothing");
      assert.equal(promptsOf(session.log).length, 3, "and called no model");

      // AC 3 on the command path (#442): a /next move pushes the same three
      // selectors with the same Agent Profile, appends the Step's block to
      // History, and calls no model.
      const commanded = await session.host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/next" }]
      });
      assert.equal(commanded.stopReason, "end_turn");
      await session.host.waitForConfigUpdates(1);
      assert.deepEqual(
        session.host.configUpdates[0].map(option => option.id),
        [ "tour", "step", "agent" ],
        "a command's push announces no View option either"
      );
      assert.equal(currentValueOf(session.host.configUpdates[0][1]), "1", "the push confirms the Step moved to");
      assert.equal(currentValueOf(session.host.configUpdates[0][2]), "Fake", "the push keeps the Agent Profile");
      await session.host.waitForBlocks(7);
      assert.equal(
        session.host.blocks[6],
        "## 2 / 2 — Writing\n\nThe other half.\n\n---",
        "History continues, append-only"
      );
      assert.equal(promptsOf(session.log).length, 3, "the command called no model");
      assert.deepEqual(session.host.asked, [], "none of this asked the Host for anything");
    } finally {
      await session.close();
    }
  }
);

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
    assert.equal(moved.configOptions.length, 3, "the session still offers its selectors");
    assert.ok(
      currentValueOf(moved.configOptions[0]).includes("architecture.tour"),
      "the Tour is still the one the reader selected"
    );
    assert.equal(currentValueOf(moved.configOptions[1]), "1", "the Step is still the one the reader selected");
    assert.equal(currentValueOf(moved.configOptions[2]), "Fake", "and the agent that answers is still named");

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

test("the catalogue's rules pick which agent answers until the Host chooses one", { timeout: 60_000 }, async () => {
  // Two Agent Profiles in rank order: the first one's executable is not on this
  // machine, the second one is the fake agent. Nothing on the wire asked for an
  // agent, so the profile that answers is the catalogue's own decision — and it
  // is the one the session names, because a profile this machine lacks is not a
  // value a Host may pick (ADR 0033, ADR 0051).
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-agent-"));
  const log = path.join(agentHome, "agent.log");
  const session = await reading({
    profiles: [
      { name: "Copilot", rank: 0, entry: cwd => ({ command: path.join(os.tmpdir(), "codetour-absent-copilot"), cwd }) },
      fakeProfile(log)
    ]
  });
  try {
    // The session names the profile that answers, and offers only the profiles
    // this machine really holds: the absent one is not a value a Host may pick.
    const agentOption = session.options[2];
    assert.equal(currentValueOf(agentOption), "Fake", "the profile the catalogue reached is the one named");
    assert.deepEqual(
      optionsOf(agentOption).map(option => option.value),
      [ "Fake" ],
      "a profile that is not on this machine is not offered"
    );

    await session.ask("Who answers this?");
    await session.host.waitForBlocks(2);
    assert.equal(session.host.blocks[1], "Tour answer, part two.", "the profile the catalogue could reach answered");
    assert.equal(promptsOf(log).length, 1, "the absent profile was never prompted");
  } finally {
    await session.close();
  }
});

test("the Host chooses the agent behind the bridge, and the next question opens on it", { timeout: 60_000 }, async () => {
  // Two profiles this machine really holds — two fake ACP agents, each with its
  // own journal — so the choice is proven by which process answered, not by a
  // label the panel painted (ADR 0051).
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-agent-"));
  const first = path.join(agentHome, "first.log");
  const second = path.join(agentHome, "second.log");
  const root = fixture();
  const conversation = createAcpStepConversation({
    profiles: [ fakeProfile(first), { ...fakeProfile(second), name: "Other", rank: 1 } ]
  });
  const host = connect({ conversation });
  const choose = (configId: string, value: string, sessionId: string) =>
    host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId,
      configId,
      value
    });
  try {
    const session = await openSession(host, root);
    await host.waitForBlocks(1);

    // Three selectors: the Tour, the Step, and the agent that answers — named by
    // the profile the catalogue reached, offered in rank order, with the state
    // the Agent Probe established for each.
    const agentOption = session.configOptions?.[2];
    assert.ok(agentOption, "the session announces an agent option");
    assert.equal(agentOption.id, "agent");
    assert.equal(agentOption.name, "Agent");
    assert.equal(currentValueOf(agentOption), "Fake", "the profile that answers is the one named");
    const offered = optionsOf(agentOption) as { value: string; description?: string }[];
    assert.deepEqual(offered.map(option => option.value), [ "Fake", "Other" ], "in rank order");
    assert.equal(
      offered[1].description,
      "installed but unverified",
      "the profile the initial probe classified without starting it says so"
    );

    // Choosing the other agent writes no block and asks nobody anything: it is a
    // choice, not a reading.
    const confirmed = await choose("agent", "Other", session.sessionId);
    assert.equal(
      currentValueOf(confirmed.configOptions[2]),
      "Other",
      "the reply carries the profile the controller holds"
    );
    await host.settle();
    assert.deepEqual(host.blocks, [ OPENING ], "choosing an agent writes no block");
    assert.equal(promptsOf(first).length, 0, "and asks the profile it left nothing");

    // The Step's next question opens on the agent just chosen, and the profile
    // the reader left is never prompted.
    await ask(host, session.sessionId, "Who answers now?");
    await host.waitForBlocks(2);
    assert.equal(host.blocks[1], "Tour answer, part two.", "the chosen profile answered");
    assert.ok(promptsOf(second)[0].endsWith("Who answers now?"), "the question reached the agent the reader chose");
    assert.equal(promptsOf(first).length, 0, "the profile the reader left was not asked");
    assert.equal(sessionsOpened(second), 1, "the chosen profile opened the Step's one conversation");

    // The choice belongs to the reading, not to the Step: the next Step is
    // answered by the same agent, without choosing again.
    await choose("step", "1", session.sessionId);
    await ask(host, session.sessionId, "And on this Step?");
    await host.waitForBlocks(4);
    assert.equal(promptsOf(second).length, 2, "the chosen agent answers every Step of the reading");
    assert.equal(promptsOf(first).length, 0, "the profile the reader left stayed silent");

    // Changing agent on a Step the reading already answered releases the session
    // that agent held and opens the next question on the profile just chosen: it
    // is a change of agent, not a change of conversation (ADR 0033, ADR 0051).
    const answeredBy = launches(second)[0];
    assert.ok(answeredBy !== undefined, "the chosen profile answered");
    await choose("agent", "Fake", session.sessionId);
    await waitUntil(
      () => !processAlive(answeredBy),
      "the profile the reader left kept the session it answered with"
    );
    await ask(host, session.sessionId, "And now?");
    await host.waitForBlocks(5);
    assert.ok(promptsOf(first)[0].endsWith("And now?"), "the next question reaches the profile just chosen");
    assert.equal(promptsOf(second).length, 2, "the profile the reader left is not asked again");
  } finally {
    host.connection.close();
    await conversation.dispose();
    await waitUntil(
      () => !launches(first).concat(launches(second)).some(pid => processAlive(pid)),
      "ending the reading left an agent process behind"
    );
    rmSync(root, { recursive: true, force: true });
    rmSync(agentHome, { recursive: true, force: true });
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
    // Nothing can answer, so there is no `currentValue` to announce: the session
    // offers the Tour and the Step, and no agent at all (ADR 0046, ADR 0051).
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
