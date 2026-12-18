import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import { readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import type { AgentProfileState } from "codetour-agent-management";
import type { StepQuestion } from "./agent";
import {
  connect,
  currentValueOf,
  openSession,
  optionsOf,
  workspace
} from "../../test/acpHost";

/**
 * Ticket #445's conditional fallback, observed at the Host ACP seam.
 *
 * POC #440 validated History and left Compact unvalidated, so this test pins
 * the absence of a View option while the existing reading continues to work.
 * It deliberately asserts wire behavior only: native Zed folding and reopening
 * remain a manual criterion, not something an ACP emission can prove.
 */

const LONG_TOUR = {
  title: "Long Tour",
  steps: [
    { title: "One", description: "First." },
    { title: "Two", description: "Second." },
    { title: "Three", description: "Third." },
    { title: "Four", description: "Fourth." },
    { title: "Five", description: "Fifth." },
    { title: "Six", description: "Sixth." },
    { title: "Seven", description: "Seventh." }
  ]
};

function optionIds(options: acp.SessionConfigOption[]): string[] {
  return options.map(option => option.id);
}

function stepLabels(options: acp.SessionConfigOption[]): string[] {
  const step = options.find(option => option.id === "step");
  assert.ok(step, "the option set announces the Step selector");
  return optionsOf(step).map(option => option.name);
}

function currentStep(options: acp.SessionConfigOption[]): string {
  const step = options.find(option => option.id === "step");
  assert.ok(step, "the option set announces the Step selector");
  return currentValueOf(step);
}

function currentAgent(options: acp.SessionConfigOption[]): string {
  const agent = options.find(option => option.id === "agent");
  assert.ok(agent, "the option set announces the Agent Profile selector");
  return currentValueOf(agent);
}

test(
  "the History-only fallback preserves the reading through jumps and returns",
  { timeout: 30_000 },
  async () => {
    const root = workspace({ "long.tour": LONG_TOUR });
    const questions: StepQuestion[] = [];
    const selections: number[] = [];
    const profiles: AgentProfileState[] = [
      { name: "Copilot", state: "available", selected: true, selectable: true, signIn: false },
      { name: "Vibe", state: "unverified", selected: false, selectable: true, signIn: true }
    ];
    const host = connect({
      conversation: {
        ask: async question => {
          questions.push(question);
          return "An answer no navigation asked for.";
        },
        select: selection => {
          selections.push(selection.stepIndex);
        },
        agents: async () => profiles,
        chooseAgent: ({ name }) =>
          profiles.map(profile => ({ ...profile, selected: profile.name === name }))
      }
    });
    try {
      const session = await openSession(host, root);
      assert.deepEqual(
        optionIds(session.configOptions!),
        [ "tour", "step", "agent" ],
        "History only: no View, Compact, or Focus option is announced"
      );
      assert.equal(session.modes, undefined, "no mode list smuggles in a view");
      await host.waitForBlocks(1);
      await host.settle();

      const chosen = await host.connection.agent.request(
        acp.methods.agent.session.setConfigOption,
        { sessionId: session.sessionId, configId: "agent", value: "Vibe" }
      );
      assert.deepEqual(optionIds(chosen.configOptions), [ "tour", "step", "agent" ]);
      assert.equal(currentAgent(chosen.configOptions), "Vibe");

      const select = (value: string) =>
        host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: session.sessionId,
          configId: "step",
          value
        });

      // 1 → 2 → 7 → 2: the jump leaves Steps 3–6 unread, and coming back
      // keeps both the selection and the Agent Profile. Every reply is the
      // same History-only option set; no view change is invented to make the
      // walk look like Compact.
      const toTwo = await select("1");
      assert.deepEqual(optionIds(toTwo.configOptions), [ "tour", "step", "agent" ]);
      assert.equal(currentStep(toTwo.configOptions), "1");
      assert.equal(currentAgent(toTwo.configOptions), "Vibe");
      assert.deepEqual(stepLabels(toTwo.configOptions), [
        "✓ 1/7 — One",
        "▶ 2/7 — Two",
        "○ 3/7 — Three",
        "○ 4/7 — Four",
        "○ 5/7 — Five",
        "○ 6/7 — Six",
        "○ 7/7 — Seven"
      ]);
      await host.waitForBlocks(2);
      await host.settle();

      const toSeven = await select("6");
      assert.deepEqual(optionIds(toSeven.configOptions), [ "tour", "step", "agent" ]);
      assert.equal(currentStep(toSeven.configOptions), "6");
      assert.equal(currentAgent(toSeven.configOptions), "Vibe");
      assert.deepEqual(stepLabels(toSeven.configOptions), [
        "✓ 1/7 — One",
        "✓ 2/7 — Two",
        "○ 3/7 — Three",
        "○ 4/7 — Four",
        "○ 5/7 — Five",
        "○ 6/7 — Six",
        "▶ 7/7 — Seven"
      ]);
      await host.waitForBlocks(3);
      await host.settle();

      const backToTwo = await select("1");
      assert.deepEqual(optionIds(backToTwo.configOptions), [ "tour", "step", "agent" ]);
      assert.equal(currentStep(backToTwo.configOptions), "1");
      assert.equal(currentAgent(backToTwo.configOptions), "Vibe");
      assert.deepEqual(stepLabels(backToTwo.configOptions), [
        "✓ 1/7 — One",
        "▶ 2/7 — Two",
        "○ 3/7 — Three",
        "○ 4/7 — Four",
        "○ 5/7 — Five",
        "○ 6/7 — Six",
        "✓ 7/7 — Seven"
      ]);
      await host.waitForBlocks(4);
      await host.settle();

      // The Host saw one append-only History Block per actual move, including
      // the return, and no Block or mark for a skipped Step.
      assert.deepEqual(
        host.blocks.map(block => block.split("\n")[0]),
        [
          "## 1 / 7 — One",
          "## 2 / 7 — Two",
          "## 7 / 7 — Seven",
          "## 2 / 7 — Two"
        ]
      );
      assert.deepEqual(selections, [ 1, 6, 1 ], "the conversation followed the same reading");
      assert.deepEqual(questions, [], "navigation and the Agent Profile choice call no model");
      assert.deepEqual(host.asked, [], "the Host was asked for nothing");
      assert.deepEqual(
        JSON.parse(readFileSync(path.join(root, ".tours", "long.tour"), "utf8")),
        LONG_TOUR,
        "the reading persists nothing to the Tour"
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);
