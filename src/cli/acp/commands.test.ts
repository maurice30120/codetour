import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import { rmSync } from "node:fs";
import * as path from "node:path";
import type { AgentProfileState } from "codetour-agent-management";
import type { StepQuestion } from "./agent";
import { emptyWorkspaceBlock } from "./block";
import { connect, currentValueOf, openSession, optionsOf, workspace } from "../../test/acpHost";
import { modifiedChangesWorkspace } from "../../test/changesWorkspace";
import { childProcessesStartedBy, startedOtherThanGit } from "../../test/startedProcesses";

/**
 * The façade's local navigation commands — /next and /prev (spec #439, ticket
 * #442) — asserted on the wire a Host sees through the same in-memory ACP
 * client as agent.test.ts: the one command list a session announces, the moves
 * the commands make exactly like the Step selector, and the English
 * explanations a boundary or a workspace with no Tour writes instead of an
 * error. /diff is asserted in diffCommand.test.ts.
 */

const ARCHITECTURE = {
  title: "Architecture",
  description: "How the reader is built",
  steps: [
    { title: "Introduction", description: "Welcome." },
    { title: "The reader", description: "The reader loop." },
    { description: "A Step with no title." }
  ]
};

/**
 * The façade's own local commands (spec #439, tickets #442 and #443): /next,
 * /prev and /diff are announced to the Host in one list and answered locally,
 * so a walk or a diff driven by them costs no model call, exactly like a walk
 * driven by the Step selector.
 *
 * The SDK this repository pins has no command field on the session/new reply,
 * so the announcement is the `available_commands_update` push — one list the
 * Host holds and replaces, named without the slash the reader types, because
 * the Host renders the slash itself.
 */
test("a session announces /next, /prev and /diff as its available commands", { timeout: 30_000 }, async () => {
  const root = workspace({ "architecture.tour": ARCHITECTURE });
  const host = connect();
  try {
    await openSession(host, root);

    await host.waitForCommandUpdates(1);
    assert.deepEqual(
      host.commandUpdates[0].map(command => command.name),
      [ "next", "prev", "diff" ],
      "the session announces its three local commands in one list"
    );
    for (const command of host.commandUpdates[0]) {
      assert.ok(command.description.length > 0, `the ${command.name} command says what it does`);
    }

    // Announcing asks the Host for nothing: no permission, no terminal, no file.
    assert.deepEqual(host.asked, []);
  } finally {
    host.connection.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  "a /next command moves the reading to the next Step exactly like the selector does",
  { timeout: 30_000 },
  async () => {
    // Steps that name files, so Follow Agent has somewhere to walk to.
    const root = workspace({
      "architecture.tour": {
        title: "Architecture",
        steps: [
          { title: "Introduction", description: "Welcome.", file: "src/gateway.ts", line: 12 },
          { title: "The reader", description: "The reader loop.", file: "src/reader.ts", line: 3 },
          { description: "A Step with no title." }
        ]
      }
    });
    // The conversation seam, held as a counter: a command that reached it
    // would be a command paying a model to move.
    const questions: StepQuestion[] = [];
    const host = connect({
      conversation: {
        ask: async question => {
          questions.push(question);
          return "An answer no command asked for.";
        }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.waitForBlocks(1);

      const answered = await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/next" }]
      });
      assert.equal(answered.stopReason, "end_turn", "a command ends its turn like an answer");

      // The Step Block of the Step moved to, through the one route a block takes.
      await host.waitForBlocks(2);
      assert.equal(host.blocks[1], "## 2 / 3 — The reader\n\nThe reader loop.\n\n---");

      // The Step selector is synchronized by a config_option_update push: the
      // full option set, confirming the Step the command moved to.
      await host.waitForConfigUpdates(1);
      const [tourOption, stepOption] = host.configUpdates[0];
      assert.equal(
        currentValueOf(tourOption),
        currentValueOf(session.configOptions![0]),
        "the Tour the reader was on is unchanged"
      );
      assert.equal(
        currentValueOf(stepOption),
        "1",
        "the selector confirms the Step the command moved to"
      );
      assert.deepEqual(
        optionsOf(stepOption).map(option => option.name),
        [ "✓ 1/3 — Introduction", "▶ 2/3 — The reader", "○ 3/3 — Step 3" ],
        "the Step list is intact, and the move marked the Step it left as read (#441)"
      );

      // Follow Agent gets its one location, after the block (ADR 0050): the
      // refresh, the block, then the row — one queued write, in that order.
      await host.waitForFollows(1);
      assert.deepEqual(host.follows[0].locations, [
        { path: path.join(root, "src", "reader.ts"), line: 3 }
      ]);
      assert.equal(host.follows[0].title, "Open src/reader.ts:3 — The reader");
      assert.deepEqual(host.order, ["block", "config", "block", "follow"]);

      // No model call: the command never reached the conversation, and the
      // Host was asked for nothing.
      assert.deepEqual(questions, [], "a command asks no agent anything");
      assert.deepEqual(host.asked, []);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "rapid /next and /prev commands walk the Tour in order, each move synchronized",
  { timeout: 30_000 },
  async () => {
    const root = workspace({
      "architecture.tour": {
        title: "Architecture",
        steps: [
          { title: "Introduction", description: "Welcome.", file: "src/gateway.ts", line: 12 },
          { title: "The reader", description: "The reader loop.", file: "src/reader.ts", line: 3 },
          { description: "A Step with no title." }
        ]
      }
    });
    // Both sides of the conversation port held as recorders: a command must
    // never ask a question, and must tell the conversation where the reading
    // moved, exactly as a selector change does (ADR 0049).
    const questions: StepQuestion[] = [];
    const selects: number[] = [];
    const host = connect({
      conversation: {
        ask: async question => {
          questions.push(question);
          return "An answer no command asked for.";
        },
        select: selection => {
          selects.push(selection.stepIndex);
        }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.waitForBlocks(1);
      const command = (text: string) =>
        host.connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text }]
        });

      // Four commands back to back, with no pause between them: forward twice,
      // then all the way back. Each turn ends like an answer's turn.
      for (const text of [ "/next", "/next", "/prev", "/prev" ]) {
        const answered = await command(text);
        assert.equal(answered.stopReason, "end_turn");
      }
      await host.waitForBlocks(5);
      await host.waitForConfigUpdates(4);
      await host.waitForFollows(3);

      // The transcript reads as the Tour the reader walked, one block per move
      // and none duplicated: 1, 2, 3, then back through 2 to 1.
      assert.deepEqual(
        host.blocks.map(block => block.split("\n")[0]),
        [
          "## 1 / 3 — Introduction",
          "## 2 / 3 — The reader",
          "## 3 / 3 — Step 3",
          "## 2 / 3 — The reader",
          "## 1 / 3 — Introduction"
        ]
      );

      // Every move refreshed the selectors to the Step it confirmed, in order.
      assert.deepEqual(
        host.configUpdates.map(options => currentValueOf(options[1])),
        [ "1", "2", "1", "0" ],
        "each command's push confirms the Step it moved to"
      );

      // Follow Agent walked too: a fresh row per move to a Step with a file,
      // none for the Step that names none, each after its block.
      assert.deepEqual(
        host.follows.map(row => row.locations![0]),
        [
          { path: path.join(root, "src", "reader.ts"), line: 3 },
          { path: path.join(root, "src", "reader.ts"), line: 3 },
          { path: path.join(root, "src", "gateway.ts"), line: 12 }
        ]
      );
      assert.deepEqual(host.order, [
        "block",
        "config", "block", "follow",
        "config", "block",
        "config", "block", "follow",
        "config", "block", "follow"
      ]);

      // The conversation was told where the reading moved, and never asked.
      assert.deepEqual(selects, [ 1, 2, 1, 0 ]);
      assert.deepEqual(questions, [], "rapid commands ask no agent anything");
      assert.deepEqual(host.asked, []);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a command at a Tour's boundary explains the situation in English and moves nothing",
  { timeout: 30_000 },
  async () => {
    const root = workspace({ "architecture.tour": ARCHITECTURE });
    const questions: StepQuestion[] = [];
    const selects: number[] = [];
    const host = connect({
      conversation: {
        ask: async question => {
          questions.push(question);
          return "An answer no command asked for.";
        },
        select: selection => {
          selects.push(selection.stepIndex);
        }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.waitForBlocks(1);
      const command = (text: string) =>
        host.connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text }]
        });

      // /prev on the first Step: an explanation in the panel, not an error and
      // not a move — no selector refresh, no follow, no conversation notice.
      const atFirst = await command("/prev");
      assert.equal(atFirst.stopReason, "end_turn", "a boundary answers its turn, not an error");
      await host.waitForBlocks(2);
      assert.equal(
        host.blocks[1],
        "## First Step of the Tour\n\n" +
          "Already at the first Step (▶ 1/3 — Introduction): there is no previous Step, " +
          "and the selection has not moved. /next moves forward; the Step selector jumps to any Step."
      );
      await host.settle();
      assert.equal(host.blocks.length, 2, "one explanation, and no duplicate of the Step's block");
      assert.equal(host.configUpdates.length, 0, "nothing moved, so no selector refresh");
      assert.equal(host.follows.length, 0, "nothing moved, so no follow location");

      // The selection really stayed on the first Step: /next moves to the second.
      await command("/next");
      await command("/next");
      await host.waitForBlocks(4);
      assert.equal(host.blocks[2], "## 2 / 3 — The reader\n\nThe reader loop.\n\n---");
      assert.equal(host.blocks[3], "## 3 / 3 — Step 3\n\nA Step with no title.\n\n---");

      // /next on the last Step explains, and a second /next explains again —
      // the command never loops back to the first Step.
      await command("/next");
      await command("/next");
      await host.waitForBlocks(6);
      assert.equal(
        host.blocks[4],
        "## Last Step of the Tour\n\n" +
          "Already at the last Step (▶ 3/3 — Step 3): there is no next Step, " +
          "and the selection has not moved. /prev moves back; the Step selector jumps to any Step."
      );
      assert.equal(host.blocks[5], host.blocks[4], "the same boundary reads the same explanation");
      await host.settle();
      assert.equal(host.blocks.length, 6, "one explanation per command, nothing duplicated");
      assert.equal(host.configUpdates.length, 2, "only the two real moves refreshed the selectors");

      // Still on the last Step: /prev moves back to the second, not to a wrap.
      await command("/prev");
      await host.waitForBlocks(7);
      assert.equal(host.blocks[6], "## 2 / 3 — The reader\n\nThe reader loop.\n\n---");
      assert.deepEqual(
        host.configUpdates.map(options => currentValueOf(options[1])),
        [ "1", "2", "1" ],
        "only real moves refreshed the selectors, in order"
      );

      // The conversation saw only the real moves, and was never asked.
      assert.deepEqual(selects, [ 1, 2, 1 ]);
      assert.deepEqual(questions, [], "a boundary asks no agent anything");
      assert.deepEqual(host.asked, []);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a command in a workspace with no Tour explains the situation and preserves the session",
  { timeout: 30_000 },
  async () => {
    const root = workspace({});
    const host = connect();
    try {
      const session = await openSession(host, root);
      assert.equal(session.configOptions, undefined, "no Tour, no selector");
      await host.waitForBlocks(1);
      assert.equal(host.blocks[0], emptyWorkspaceBlock());
      // The commands are announced all the same: a workspace with no Tour still
      // answers them, with an explanation rather than silence.
      await host.waitForCommandUpdates(1);
      assert.deepEqual(
        host.commandUpdates[0].map(command => command.name),
        [ "next", "prev", "diff" ]
      );

      const command = (text: string) =>
        host.connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text }]
        });
      const explanation =
        "## No Tour to navigate\n\n" +
        "This workspace holds no Tour, so /next and /prev have no Step to move to. " +
        "Nothing has moved: generate a Tour first — the note this session opened with " +
        "says where Tours are discovered and how to create one.";

      // Both commands explain in the panel, in English, instead of failing the
      // turn — and nothing moves, because there is nothing to move.
      const next = await command("/next");
      assert.equal(next.stopReason, "end_turn", "a command with no Tour answers its turn");
      await host.waitForBlocks(2);
      assert.equal(host.blocks[1], explanation);
      const prev = await command("/prev");
      assert.equal(prev.stopReason, "end_turn");
      await host.waitForBlocks(3);
      assert.equal(host.blocks[2], explanation);
      await host.settle();
      assert.equal(host.configUpdates.length, 0, "no selection exists to refresh");
      assert.equal(host.follows.length, 0, "nothing moved, so no follow location");

      // An ordinary question still gets the honest refusal: there is no agent
      // to answer with, and the façade does not invent an answer.
      await assert.rejects(
        command("What is this project?"),
        (error: acp.RequestError) => error.code === -32602,
        "a question with no Tour and no conversation is still refused"
      );

      // The session is preserved: the next command still answers.
      const again = await command("/next");
      assert.equal(again.stopReason, "end_turn");
      await host.waitForBlocks(4);
      assert.equal(host.blocks[3], explanation);
      assert.deepEqual(host.asked, []);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "only the exact command text is answered locally; ordinary questions reach the chosen agent",
  { timeout: 30_000 },
  async () => {
    const root = workspace({ "architecture.tour": ARCHITECTURE });
    const questions: StepQuestion[] = [];
    const host = connect({
      conversation: {
        ask: async question => {
          questions.push(question);
          return "Answer: " + question.text;
        }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.waitForBlocks(1);
      const prompt = (text: string) =>
        host.connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text }]
        });

      // Near-misses are questions, not commands: a text that merely mentions
      // or misspells the command still reaches the responder, in the reader's
      // own words, and its answer reaches the panel through the one route.
      for (const text of [ "/next please", "next", "/NEXT", "What is the gateway?" ]) {
        const answered = await prompt(text);
        assert.equal(answered.stopReason, "end_turn");
      }
      await host.waitForBlocks(5);
      assert.deepEqual(
        questions.map(question => question.text),
        [ "/next please", "next", "/NEXT", "What is the gateway?" ],
        "every near-miss reached the chosen agent unchanged"
      );
      assert.deepEqual(host.blocks.slice(1), [
        "Answer: /next please",
        "Answer: next",
        "Answer: /NEXT",
        "Answer: What is the gateway?"
      ]);

      // None of them moved the reading: no selector refresh, no follow location.
      await host.settle();
      assert.equal(host.configUpdates.length, 0, "a question moves no selector");
      assert.equal(host.follows.length, 0, "a question moves no editor");
      assert.deepEqual(host.asked, []);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a command move keeps the Agent Profile the reader chose",
  { timeout: 30_000 },
  async () => {
    // The port the real controller implements, as the agent-option test holds
    // it: the profiles that can answer, and the choice handed over.
    const chosen: string[] = [];
    const profiles: AgentProfileState[] = [
      { name: "Copilot", state: "available", selected: true, selectable: true, signIn: false },
      { name: "Vibe", state: "unverified", selected: false, selectable: true, signIn: true }
    ];
    const host = connect({
      conversation: {
        ask: async () => "",
        agents: async () => profiles,
        chooseAgent: ({ name }) => {
          chosen.push(name);
          return profiles.map(profile => ({ ...profile, selected: profile.name === name }));
        }
      }
    });
    const root = workspace({ "architecture.tour": ARCHITECTURE });
    try {
      const session = await openSession(host, root);
      await host.waitForBlocks(1);
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "agent",
        value: "Vibe"
      });
      assert.deepEqual(chosen, [ "Vibe" ]);

      // /next moves the Step; the refresh it pushes carries the whole option
      // set, and the Agent Profile the reader chose travels with it unchanged.
      const answered = await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/next" }]
      });
      assert.equal(answered.stopReason, "end_turn");
      await host.waitForBlocks(2);
      await host.waitForConfigUpdates(1);
      const options = host.configUpdates[0];
      assert.equal(options.length, 3, "the agent selector travels with the refresh");
      assert.equal(currentValueOf(options[1]), "1", "the Step moved");
      assert.equal(
        currentValueOf(options[2]),
        "Vibe",
        "the chosen Agent Profile is maintained across a command move"
      );
      assert.deepEqual(chosen, [ "Vibe" ], "the move did not re-choose the agent");
      assert.deepEqual(host.asked, []);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a command walk over a Changes Tour opens no diff and starts no process but git",
  { timeout: 30_000 },
  async () => {
    // A real repository whose second Step compares a change: walking onto it
    // by command materialises the Step Diff Link's two sides through git, and
    // must open nothing — the native diff is /diff's work, not a command move's
    // (spec #439, user story 19; ticket #442).
    const { root } = modifiedChangesWorkspace();
    const questions: StepQuestion[] = [];
    const host = connect({
      conversation: {
        ask: async question => {
          questions.push(question);
          return "An answer no command asked for.";
        }
      }
    });
    try {
      const started = await childProcessesStartedBy(async () => {
        const session = await openSession(host, root);
        const command = (text: string) =>
          host.connection.agent.request(acp.methods.agent.session.prompt, {
            sessionId: session.sessionId,
            prompt: [{ type: "text", text }]
          });
        // Onto the Step that compares the change, and back, by command.
        await command("/next");
        await command("/prev");
        await host.waitForBlocks(3);
      });

      // The comparing Step's block carried its Step Diff Link, and the walk
      // opened no diff: no launcher and no editor process was started, git
      // aside — the one process materialising the link's sides may reach.
      assert.ok(
        host.blocks[1].includes("Step Diff Link"),
        `Expected the comparing Step's link in:\n${host.blocks[1]}`
      );
      assert.deepEqual(
        startedOtherThanGit(started),
        [],
        "a command move starts no process but git"
      );
      assert.deepEqual(questions, [], "a command walk asks no agent anything");
      assert.deepEqual(host.asked, []);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);
