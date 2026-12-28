import { test } from "node:test";
import * as assert from "node:assert";
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { AcpAgentEntry } from "../src/acpAgentProcess";
import { createAcpStepChatResponder } from "../src/stepChatAgent";
import {
  StepChatAnswerIncompleteError,
  type StepChatRequest
} from "../src/stepChatContract";

/**
 * The ACP step-chat responder is the narrowest seam that still sees the ACP
 * stop reason of a prompt turn (spec #457/#465): the session layer resolves
 * the turn with its `PromptOutcome`, and this responder flattens it to the
 * answer string the conversation engine settles. These tests drive the real
 * responder against the deterministic fake ACP agent at the transport
 * boundary and assert how each stop reason classifies the turn.
 */

const fakeAgentScript = path.join(__dirname, "..", "src", "fakeAcpAgent.js");

interface AgentWorkspace {
  workspace: string;
  logPath: string;
  cleanup(): Promise<void>;
}

function createWorkspace(): AgentWorkspace {
  const workspace = mkdtempSync(path.join(tmpdir(), "codetour-step-chat-agent-"));
  return {
    workspace,
    logPath: path.join(workspace, "agent.log"),
    cleanup: () =>
      rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  };
}

function fakeAgentEntry(agent: AgentWorkspace, behavior?: string): AcpAgentEntry {
  return {
    command: process.execPath,
    args: behavior
      ? [fakeAgentScript, agent.logPath, behavior]
      : [fakeAgentScript, agent.logPath],
    cwd: agent.workspace
  };
}

interface FakeAgentLogRecord {
  method: string;
  content?: string;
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

function question(workspaceRoot: string, text: string): StepChatRequest {
  return {
    question: text,
    context: { available: false, description: "A tour step" },
    history: [],
    workspaceRoot
  };
}

test("a turn that ends with end_turn settles as the complete answer", async () => {
  const agent = createWorkspace();
  const responder = createAcpStepChatResponder({
    name: "Fake",
    entry: fakeAgentEntry(agent)
  });
  try {
    assert.equal(
      await responder.answer(question(agent.workspace, "Une question")),
      "Tour answer, part two."
    );
  } finally {
    await responder.dispose();
    await agent.cleanup();
  }
});

test("an in-band refusal (resolved prompt, streamed error text) rejects as an incomplete answer, diagnostic kept", async () => {
  // The field incident's shape (spec #457/#465): the provider failure travels
  // as streamed text and the prompt resolves with stopReason "refusal".
  const agent = createWorkspace();
  const responder = createAcpStepChatResponder({
    name: "Fake",
    entry: fakeAgentEntry(agent, "in-band-refusal")
  });
  try {
    await assert.rejects(
      Promise.resolve(responder.answer(question(agent.workspace, "Salut"))),
      (error: unknown) => {
        assert.ok(
          error instanceof StepChatAnswerIncompleteError,
          `expected StepChatAnswerIncompleteError, got ${String(error)}`
        );
        assert.equal(error.stopReason, "refusal");
        // The diagnostic is carried, never hidden and never text-matched for
        // classification.
        assert.match(error.message, /monthly quota/);
        assert.match(error.message, /refusal/);
        return true;
      }
    );
  } finally {
    await responder.dispose();
    await agent.cleanup();
  }
});

test("a max_tokens turn is incomplete — a truncated answer never settles as clean (spec #465 AC3)", async () => {
  const agent = createWorkspace();
  const responder = createAcpStepChatResponder({
    name: "Fake",
    entry: fakeAgentEntry(agent, "in-band-max-tokens")
  });
  try {
    await assert.rejects(
      Promise.resolve(responder.answer(question(agent.workspace, "Une question"))),
      (error: unknown) => {
        assert.ok(error instanceof StepChatAnswerIncompleteError);
        assert.equal(error.stopReason, "max_tokens");
        // The partial output stays visible inside the failure.
        assert.match(error.message, /Tour answer/);
        return true;
      }
    );
  } finally {
    await responder.dispose();
    await agent.cleanup();
  }
});

test("a max_turn_requests turn is incomplete and never settles as clean", async () => {
  const agent = createWorkspace();
  const responder = createAcpStepChatResponder({
    name: "Fake",
    entry: fakeAgentEntry(agent, "in-band-max-turn-requests")
  });
  try {
    await assert.rejects(
      Promise.resolve(responder.answer(question(agent.workspace, "Une question"))),
      (error: unknown) => {
        assert.ok(error instanceof StepChatAnswerIncompleteError);
        assert.equal(error.stopReason, "max_turn_requests");
        return true;
      }
    );
  } finally {
    await responder.dispose();
    await agent.cleanup();
  }
});

test("a cancelled turn never settles as a complete answer, and the session stays usable", async () => {
  const agent = createWorkspace();
  const responder = createAcpStepChatResponder({
    name: "Fake",
    entry: fakeAgentEntry(agent, "slow")
  });
  try {
    const pending = Promise.resolve(responder.answer(question(agent.workspace, "Une question lente")));
    await waitForLog(
      agent.logPath,
      records =>
        records.some(
          record => record.method === "agent_message_chunk" && record.content === "Working"
        )
    );
    responder.cancel?.();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(
        error instanceof StepChatAnswerIncompleteError,
        `expected StepChatAnswerIncompleteError, got ${String(error)}`
      );
      assert.equal(error.stopReason, "cancelled");
      return true;
    });

    // The cancellation ended the turn, not the session: the next question on
    // the same session answers normally.
    assert.equal(
      await responder.answer(question(agent.workspace, "Une question suivante")),
      "Tour answer, part two."
    );
  } finally {
    await responder.dispose();
    await agent.cleanup();
  }
});
