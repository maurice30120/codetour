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
  stepLabelsOf,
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

/** The three-Step Tour the View-omission test walks, as agent.test.ts defines it. */
const ARCHITECTURE = {
  title: "Architecture",
  description: "How the reader is built",
  steps: [
    { title: "Introduction", description: "Welcome." },
    { title: "The reader", description: "The reader loop." },
    { description: "A Step with no title." }
  ]
};

function optionIds(options: acp.SessionConfigOption[]): string[] {
  return options.map(option => option.id);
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
      assert.deepEqual(stepLabelsOf(toTwo.configOptions), [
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
      assert.deepEqual(stepLabelsOf(toSeven.configOptions), [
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
      assert.deepEqual(stepLabelsOf(backToTwo.configOptions), [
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

/**
 * Spec #439 makes the View selector conditional on the POC of ticket #440, and
 * the POC recorded its result in ADR 0052: Focus and Compact are unmet needs —
 * no mechanism for replacing or folding panel content was validated on Zed
 * 1.33.0 — and History, the append-only transcript of ADR 0047, is the only
 * validated view. Ticket #444's fallback therefore omits the View option
 * entirely (« Omettre View si seule History fonctionne »), and this test locks
 * that omission on every path an option set travels: the answer that opens the
 * session, the reply that confirms a selection, and the push a local command
 * makes (#442).
 */
test(
  "a session announces no View option: History is the only view the POC validated",
  { timeout: 30_000 },
  async () => {
    const root = workspace({ "architecture.tour": ARCHITECTURE });
    const host = connect();
    try {
      const session = await openSession(host, root);

      // The answer that opens the session: the Tour and the Step, and nothing
      // else — no view, and no mode list a view could hide in (ADR 0046,
      // ADR 0052).
      assert.deepEqual(
        session.configOptions!.map(option => option.id),
        [ "tour", "step" ],
        "the session announces the Tour and the Step, and no View option"
      );
      assert.equal(session.modes, undefined, "the session announces no mode list");

      // The reply that confirms a selection carries the same set: a view
      // cannot appear later, in a reply either.
      const stepped = await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      assert.deepEqual(
        stepped.configOptions.map(option => option.id),
        [ "tour", "step" ],
        "a selection reply announces no View option either"
      );
      await host.waitForBlocks(2);

      // The push a local command makes (#442) carries the same set: the
      // façade-driven refresh is not a back door for a view either.
      const commanded = await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/next" }]
      });
      assert.equal(commanded.stopReason, "end_turn");
      await host.waitForConfigUpdates(1);
      assert.deepEqual(
        host.configUpdates[0].map(option => option.id),
        [ "tour", "step" ],
        "a command's option push announces no View option either"
      );
      await host.waitForBlocks(3);

      // A Host that asks for a view anyway is told no such option exists — an
      // invalid parameter, not a silent fallback — and the refusal moves
      // nothing: re-choosing the Step being read still writes no block, which
      // is only true if the selection never moved (ADR 0047, ticket #444 AC 3).
      await assert.rejects(
        host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: session.sessionId,
          configId: "view",
          value: "focus"
        }),
        (error: acp.RequestError) => error.code === -32602,
        "an unannounced View option is an invalid parameter"
      );
      const reselected = await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "2"
      });
      assert.equal(currentValueOf(reselected.configOptions[1]), "2", "the reading still answers selections");
      await host.settle();
      assert.equal(host.blocks.length, 3, "the refused view change moved and wrote nothing");
      assert.deepEqual(host.asked, [], "none of this asked the Host for anything");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);
