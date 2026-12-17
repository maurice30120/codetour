import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentProfile } from "codetour-agent-management";
import { createAcpStepConversation } from "./conversation";
import { connect, openSession, workspace } from "../../test/acpHost";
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

test("a question is grounded in the Step the reader is on, and its answer reaches the panel", { timeout: 60_000 }, async () => {
  const root = fixture();
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-agent-"));
  const log = path.join(agentHome, "agent.log");
  const conversation = createAcpStepConversation({ profiles: [ fakeProfile(log) ] });
  const host = connect({ conversation });
  try {
    const session = await openSession(host, root);
    const answered = await ask(host, session.sessionId, "Why does it read line 70?");
    assert.equal(answered.stopReason, "end_turn", "a question the agent answered ends its turn");

    // The answer the agent gave is what the panel shows, through the one route
    // every block takes.
    await host.waitForBlocks(1);
    assert.equal(host.blocks[0], "Tour answer, part two.", "the agent's answer reaches the panel");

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
