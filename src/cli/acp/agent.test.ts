import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { AgentProfileState } from "codetour-agent-management";
import type { StepQuestion } from "./agent";
import { emptyWorkspaceBlock } from "./block";
import { connect, currentValueOf, openSession, optionsOf, stepLabelsOf, workspace } from "../../test/acpHost";
import { childProcessesStartedBy, startedOtherThanGit } from "../../test/startedProcesses";

/**
 * The ACP façade's session and selection contract, asserted on the wire a Host
 * sees: the options a session announces, the marks a Step label carries, the
 * blocks and follow locations a change writes, and the conversation port a
 * question reaches.
 *
 * The client below is the repository's own ACP client — the same one the
 * reading panel uses — connected in memory to the agent. It stands in for Zed:
 * no fake Host, no stubbed SDK. Everything asserted here is something a Host
 * observes. The local commands are asserted in commands.test.ts and
 * diffCommand.test.ts, the History-only fallback in historyFallback.test.ts.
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

const CHANGES = {
  title: "Changes",
  description: "What the branch changes",
  steps: [{ title: "The diff", description: "The change." }]
};

test("a session announces the workspace's Tours and one Step select", { timeout: 30_000 }, async () => {
  // Two Tour files, named so that discovery has to sort them: the façade
  // offers the workspace's Tours, in the order every other reader lists them.
  const root = workspace({ "zebra.tour": ARCHITECTURE, "alpha.tour": CHANGES });
  const host = connect();
  try {
    const session = await openSession(host, root);

    // Exactly two selectors: the Tour and the Step. No agent, because no
    // conversation is plugged in to answer with one; no model, no effort, and no
    // modes list — a mode list would be a third selector (ADR 0046, ADR 0051).
    assert.equal(session.configOptions?.length, 2, "the session announces two options");
    assert.equal(session.modes, undefined, "the session announces no mode list");

    const [tourOption, stepOption] = session.configOptions!;
    assert.equal(tourOption.id, "tour");
    assert.equal(tourOption.name, "Tour");
    assert.equal(stepOption.id, "step");
    assert.equal(stepOption.name, "Step");

    // The Tours are the discovered ones: both files, sorted by title, and
    // nothing invented.
    assert.deepEqual(optionsOf(tourOption).map(option => option.name), ["Architecture", "Changes"]);
    assert.equal(optionsOf(tourOption).length, 2, "no Tour beyond the two discovered");
    assert.ok(
      optionsOf(tourOption).some(option => option.value === currentValueOf(tourOption)),
      "the announced Tour is one of the offered Tours"
    );

    // The Steps are the chosen Tour's, labelled by position and title and
    // marked with the reading's progress — ▶ the selection, ○ the Steps not
    // yet read — with the reader's own fallback for a Step that has no title.
    assert.deepEqual(
      optionsOf(stepOption).map(option => option.name),
      ["▶ 1/3 — Introduction", "○ 2/3 — The reader", "○ 3/3 — Step 3"]
    );
    assert.deepEqual(optionsOf(stepOption).map(option => option.value), ["0", "1", "2"]);
    assert.equal(currentValueOf(stepOption), "0", "the session opens on the first Step");

    // Choosing a Tour or a Step is the façade's own work: the Host is asked for
    // nothing — no file read, no permission, no terminal.
    assert.deepEqual(host.asked, []);

    // The Step the session opened on is written before the panel closes.
    await host.waitForBlocks(1);
  } finally {
    host.connection.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("changing the Tour refreshes the Step list a Host offers", { timeout: 30_000 }, async () => {
  const root = workspace({ "architecture.tour": ARCHITECTURE, "changes.tour": CHANGES });
  const host = connect();
  try {
    const session = await openSession(host, root);
    const [tourOption, stepOption] = session.configOptions!;
    const tourOf = (name: string) => {
      const offered = optionsOf(tourOption).find(option => option.name === name);
      assert.ok(offered, `the Tour selector offers ${name}`);
      return offered.value;
    };
    assert.equal(currentValueOf(tourOption), tourOf("Architecture"));
    assert.deepEqual(
      optionsOf(stepOption).map(option => option.name),
      ["▶ 1/3 — Introduction", "○ 2/3 — The reader", "○ 3/3 — Step 3"]
    );

    // A Step change is confirmed in the same reply, in the same Tour.
    const stepped = await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: session.sessionId,
      configId: "step",
      value: "1"
    });
    assert.equal(stepped.configOptions.length, 2, "a Step change offers the same two selectors");
    assert.equal(currentValueOf(stepped.configOptions[0]), tourOf("Architecture"));
    assert.equal(currentValueOf(stepped.configOptions[1]), "1", "the chosen Step is the confirmed one");

    // The refresh: one reply carries the Tour's new value and the new Tour's
    // Steps, so a Host never shows a Step list belonging to another Tour.
    const changed = await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: session.sessionId,
      configId: "tour",
      value: tourOf("Changes")
    });
    assert.equal(changed.configOptions.length, 2, "still exactly two selectors");
    assert.equal(currentValueOf(changed.configOptions[0]), tourOf("Changes"), "the chosen Tour is confirmed");
    assert.deepEqual(
      optionsOf(changed.configOptions[1]).map(option => option.name),
      ["▶ 1/1 — The diff"],
      "the Step list is the new Tour's, not the previous one's"
    );
    assert.equal(currentValueOf(changed.configOptions[1]), "0", "another Tour opens on its first Step");

    // A Tour this workspace does not hold is refused, and the session keeps
    // reading the one it had.
    await assert.rejects(
      host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "tour",
        value: "file:///elsewhere.tour"
      }),
      (error: acp.RequestError) => error.code === -32602,
      "an unknown Tour is an invalid parameter, not a silent fallback"
    );
    const unchanged = await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: session.sessionId,
      configId: "step",
      value: "0"
    });
    assert.equal(currentValueOf(unchanged.configOptions[0]), tourOf("Changes"));

    // Choosing is the façade's own work: the Host serves no request for it.
    assert.deepEqual(host.asked, []);

    // The Step the session opened on, and the two it moved to, have a block
    // each, written after the reply that confirmed them: let them all land
    // before the panel closes, so the test ends with nothing in flight.
    await host.waitForBlocks(3);
  } finally {
    host.connection.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  "a workspace with no Tour announces no option and says where Tours come from",
  { timeout: 30_000 },
  async () => {
    // A Git workspace with no Tour anywhere: the state a Host meets on a
    // project nobody has toured yet.
    const root = workspace({});
    const host = connect();
    try {
      const session = await openSession(host, root);

      // A select cannot be announced without a value to announce, so the
      // session announces no option at all rather than two a Host cannot
      // honour. This is the one place acceptance criterion 2 contracts: there
      // is nothing to select.
      assert.equal(session.configOptions, undefined, "the session announces no option");

      // What the Host gets instead: one block, without a prompt or a command,
      // saying where Tours live and how to generate one.
      await host.waitForBlocks(1);
      assert.equal(host.blocks.length, 1, "one explanation, not a stream of them");
      assert.equal(host.blocks[0], emptyWorkspaceBlock());

      // Nothing was asked of the Host to decide it.
      assert.deepEqual(host.asked, []);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a session reads the workspace its Host named, not the agent's own directory",
  { timeout: 30_000 },
  async () => {
    // Two workspaces: the one the Host opened, and the one this agent process
    // happens to run in. Only the first one's Tour may be announced.
    const hostWorkspace = workspace({ "architecture.tour": ARCHITECTURE });
    const agentWorkspace = workspace({
      "elsewhere.tour": { title: "Elsewhere", steps: [{ title: "Not this one" }] }
    });
    // A Host may open a directory inside its project rather than the root.
    mkdirSync(path.join(hostWorkspace, "src"));
    const agentDirectory = process.cwd();
    process.chdir(agentWorkspace);
    const host = connect();
    try {
      const session = await openSession(host, path.join(hostWorkspace, "src"));
      const [tourOption, stepOption] = session.configOptions!;
      assert.deepEqual(
        optionsOf(tourOption).map(option => option.name),
        ["Architecture"],
        "the Tours are the Host's workspace's, never the agent process's"
      );
      assert.deepEqual(
        optionsOf(stepOption).map(option => option.name),
        ["▶ 1/3 — Introduction", "○ 2/3 — The reader", "○ 3/3 — Step 3"],
        "a directory inside the project still reads the project's Tour"
      );
      // The Step the session opened on is written before the panel closes.
      await host.waitForBlocks(1);
    } finally {
      process.chdir(agentDirectory);
      host.connection.close();
      rmSync(hostWorkspace, { recursive: true, force: true });
      rmSync(agentWorkspace, { recursive: true, force: true });
    }
  }
);

test(
  "the panel opens on the Step the session selected, and each later change writes its block",
  { timeout: 30_000 },
  async () => {
    const root = workspace({ "architecture.tour": ARCHITECTURE, "changes.tour": CHANGES });
    const host = connect();
    try {
      const session = await openSession(host, root);
      const [tourOption] = session.configOptions!;
      const select = (configId: string, value: string) =>
        host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: session.sessionId,
          configId,
          value
        });

      // Opening a session selects the first Step and shows it: the reader sees
      // where the session opened without moving anywhere or asking anything
      // (spec #428, user story 3).
      await host.waitForBlocks(1);
      assert.equal(
        host.blocks[0],
        "## 1 / 3 — Introduction\n\nWelcome.\n\n---",
        "the panel opens on the Step the session selected"
      );

      // The first change: one heading carrying the position and the title,
      // the description, then the rule that ends the block — with no prompt
      // and no slash command in sight.
      await select("step", "1");
      await host.waitForBlocks(2);
      assert.equal(host.blocks[1], "## 2 / 3 — The reader\n\nThe reader loop.\n\n---");

      // Choosing the Step already being read changes nothing, so it writes
      // nothing: the next block is the next Step's, never a repeat.
      await select("step", "1");
      await select("step", "2");
      await host.waitForBlocks(3);
      assert.equal(host.blocks[2], "## 3 / 3 — Step 3\n\nA Step with no title.\n\n---");

      // Another Tour opens on its first Step, which is a change of Step: the
      // transcript continues with the new Tour's block, in order.
      const changes = optionsOf(tourOption).find(option => option.name === "Changes");
      assert.ok(changes, "the Tour selector offers Changes");
      await select("tour", changes.value);
      await host.waitForBlocks(4);
      assert.equal(host.blocks[3], "## 1 / 1 — The diff\n\nThe change.\n\n---");

      // One block for the Step the session opened on, one per change, and
      // nothing else: the open and three changes, four blocks.
      await host.settle();
      assert.equal(host.blocks.length, 4, "one block per Step shown, and none for an unchanged selection");
      assert.deepEqual(host.asked, [], "writing a block asks the Host for nothing");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

/**
 * The Step selector carries the reading's progress (spec #439, ticket #441):
 * every label keeps its position, total and title, and gains a mark — ▶ for
 * the selection, ✓ for a Step whose Block was emitted, ○ for one not yet
 * read. The selection primes visually over a visit, and a Step jumped over is
 * never marked: only an emitted Step Block counts as read.
 */
test(
  "the Step selector marks the selection, the Steps read, and the Steps skipped",
  { timeout: 30_000 },
  async () => {
    // Seven Steps, so the walk can jump from 2 to 7 and leave 3 to 6 unread.
    const tour = {
      title: "Walk",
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
    const root = workspace({ "walk.tour": tour });
    const host = connect();
    try {
      const session = await openSession(host, root);
      const select = (value: string) =>
        host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: session.sessionId,
          configId: "step",
          value
        });

      // The open: the selection is marked ▶, and nothing has been read yet.
      assert.deepEqual(stepLabelsOf(session.configOptions!), [
        "▶ 1/7 — One",
        "○ 2/7 — Two",
        "○ 3/7 — Three",
        "○ 4/7 — Four",
        "○ 5/7 — Five",
        "○ 6/7 — Six",
        "○ 7/7 — Seven"
      ]);

      // 1 → 2: the Block of the Step the session opened on was emitted, so
      // that Step reads ✓ once the reader moves on.
      await host.waitForBlocks(1);
      await host.settle();
      const toTwo = await select("1");
      assert.deepEqual(stepLabelsOf(toTwo.configOptions), [
        "✓ 1/7 — One",
        "▶ 2/7 — Two",
        "○ 3/7 — Three",
        "○ 4/7 — Four",
        "○ 5/7 — Five",
        "○ 6/7 — Six",
        "○ 7/7 — Seven"
      ]);

      // 2 → 7: the jump leaves 3 to 6 at ○ — a skipped Step is not a read one.
      await host.waitForBlocks(2);
      await host.settle();
      const toSeven = await select("6");
      assert.deepEqual(stepLabelsOf(toSeven.configOptions), [
        "✓ 1/7 — One",
        "✓ 2/7 — Two",
        "○ 3/7 — Three",
        "○ 4/7 — Four",
        "○ 5/7 — Five",
        "○ 6/7 — Six",
        "▶ 7/7 — Seven"
      ]);

      // 7 → 2: coming back to a Step already read, the selection primes over
      // the visit — ▶, not ✓ — and 7 keeps the mark its Block earned.
      await host.waitForBlocks(3);
      await host.settle();
      const backToTwo = await select("1");
      assert.deepEqual(stepLabelsOf(backToTwo.configOptions), [
        "✓ 1/7 — One",
        "▶ 2/7 — Two",
        "○ 3/7 — Three",
        "○ 4/7 — Four",
        "○ 5/7 — Five",
        "○ 6/7 — Six",
        "✓ 7/7 — Seven"
      ]);

      // The walk wrote one Block per move — the open, 2, 7, and 2 again — and
      // nothing for the Steps jumped over. The Tour on disk is untouched: the
      // marks live in the Host Session and nowhere else.
      await host.waitForBlocks(4);
      await host.settle();
      assert.equal(host.blocks.length, 4, "one Block per move, and none for a Step jumped over");
      assert.deepEqual(
        JSON.parse(readFileSync(path.join(root, ".tours", "walk.tour"), "utf8")),
        tour,
        "walking a Tour modifies nothing on disk"
      );
      assert.deepEqual(host.asked, [], "marking a Step asks the Host for nothing");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "re-selecting the Step being read writes no second Block and changes no mark",
  { timeout: 30_000 },
  async () => {
    const root = workspace({ "architecture.tour": ARCHITECTURE });
    const host = connect();
    try {
      const session = await openSession(host, root);
      const select = (value: string) =>
        host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: session.sessionId,
          configId: "step",
          value
        });

      // 1 → 2, and the marks the two emitted Blocks earned.
      await host.waitForBlocks(1);
      await host.settle();
      await select("1");
      await host.waitForBlocks(2);
      await host.settle();
      const expected = ["✓ 1/3 — Introduction", "▶ 2/3 — The reader", "○ 3/3 — Step 3"];

      // The same Step chosen again: the selection never moved, so no Block is
      // written and no mark changes — the reply carries the same labels.
      const repeated = await select("1");
      assert.deepEqual(stepLabelsOf(repeated.configOptions), expected);
      await host.settle();
      assert.equal(host.blocks.length, 2, "an identical selection duplicates no Block");

      // And again, because a reader double-clicking a Step must see nothing
      // move: still two Blocks, still the same marks.
      const repeatedAgain = await select("1");
      assert.deepEqual(stepLabelsOf(repeatedAgain.configOptions), expected);
      await host.settle();
      assert.equal(host.blocks.length, 2, "a repeated selection never adds up");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

/**
 * Two Tours may share a title (spec #439, user story 12), so the marks cannot
 * be keyed by title or by position alone: they belong to the Tour's identity
 * and the Step's position. Switching Tours selects the first Step of the one
 * chosen, and coming back keeps the marks the reading earned there.
 */
test(
  "two Tours sharing a title keep their marks apart, and returning keeps them",
  { timeout: 30_000 },
  async () => {
    // Same title, different Step counts, so a label says which Tour's list the
    // Host is showing; the Tour selector tells the two apart by their files.
    const root = workspace({
      "alpha.tour": {
        title: "Shared",
        steps: [
          { title: "Alpha one", description: "First of alpha." },
          { title: "Alpha two", description: "Second of alpha." }
        ]
      },
      "beta.tour": {
        title: "Shared",
        steps: [
          { title: "Beta one", description: "First of beta." },
          { title: "Beta two", description: "Second of beta." },
          { title: "Beta three", description: "Third of beta." }
        ]
      }
    });
    const host = connect();
    try {
      const session = await openSession(host, root);
      const tourOption = session.configOptions![0];
      // The Tours are told apart by their identity — the file URL — never by
      // their title: the selector labels the shared title with the file each
      // identity names (spec #439, user story 12). Discovery sorts by title,
      // so which of the two opens first is read from the wire rather than
      // assumed.
      const offered = (file: string) => {
        const option = optionsOf(tourOption).find(candidate => candidate.value.endsWith(file));
        assert.ok(option, `the Tour selector offers ${file}`);
        return option;
      };
      assert.equal(offered("alpha.tour").name, "Shared — alpha.tour");
      assert.equal(offered("beta.tour").name, "Shared — beta.tour");
      const alpha = offered("alpha.tour").value;
      const beta = offered("beta.tour").value;
      const openedOnAlpha = currentValueOf(tourOption) === alpha;
      const select = (configId: string, value: string) =>
        host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: session.sessionId,
          configId,
          value
        });
      await host.waitForBlocks(1);
      await host.settle();

      // Name beta first, so that naming alpha below is always a change of Tour
      // whatever the session opened on: every later Block count is exact.
      await select("tour", beta);
      await host.settle();

      // Alpha, then its second Step: two Blocks emitted, two marks earned.
      const toAlpha = await select("tour", alpha);
      assert.deepEqual(stepLabelsOf(toAlpha.configOptions), [
        "▶ 1/2 — Alpha one",
        "○ 2/2 — Alpha two"
      ]);
      assert.equal(currentValueOf(toAlpha.configOptions[1]), "0", "a Tour opens on its first Step");
      await host.waitForBlocks(openedOnAlpha ? 3 : 2);
      await host.settle();
      await select("step", "1");
      await host.waitForBlocks(openedOnAlpha ? 4 : 3);
      await host.settle();

      // Beta: its own marks only. Alpha's second Step earned a ✓, and beta's
      // second Step must not inherit it — the marks are per Tour identity.
      const toBeta = await select("tour", beta);
      assert.deepEqual(stepLabelsOf(toBeta.configOptions), [
        "▶ 1/3 — Beta one",
        "○ 2/3 — Beta two",
        "○ 3/3 — Beta three"
      ]);
      assert.equal(currentValueOf(toBeta.configOptions[1]), "0", "beta opens on its first Step");
      await host.settle();

      // Back to alpha: the reading's marks are still there, and the selection
      // is back on the first Step — ▶ primes over the ✓ that Step earned.
      const backToAlpha = await select("tour", alpha);
      assert.deepEqual(stepLabelsOf(backToAlpha.configOptions), [
        "▶ 1/2 — Alpha one",
        "✓ 2/2 — Alpha two"
      ]);
      assert.equal(
        currentValueOf(backToAlpha.configOptions[1]),
        "0",
        "returning to a Tour selects its first Step"
      );

      // One Block per actual move, and none for naming the Tour already read:
      // the open, beta then alpha then alpha's second Step then beta then
      // alpha — five moves when the session opened on beta, six when it opened
      // on alpha and naming beta first was itself a move.
      await host.settle();
      assert.equal(
        host.blocks.length,
        openedOnAlpha ? 6 : 5,
        "one Block per move between the two Tours, and no duplicate"
      );
      assert.deepEqual(host.asked, [], "marking a Step asks the Host for nothing");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

/**
 * Spec #439, user story 12: two Tours may carry the same title, and the Tour
 * selector must still tell them apart — a selector that offered both as the
 * same word would give the reader no way to choose between them. A title only
 * one Tour carries stays the label alone; a colliding title carries the
 * shortest trailing part of the Tour's identity — its file URL — that no other
 * Tour sharing the title has.
 */
test(
  "two Tours sharing a title are distinguishable in the Tour selector, and a unique title keeps its label",
  { timeout: 30_000 },
  async () => {
    const root = workspace({
      "alpha.tour": {
        title: "Shared",
        steps: [{ title: "Alpha one", description: "First of alpha." }]
      },
      "beta.tour": {
        title: "Shared",
        steps: [{ title: "Beta one", description: "First of beta." }]
      },
      "unique.tour": {
        title: "Unique",
        steps: [{ title: "Only one", description: "The only Unique." }]
      }
    });
    const host = connect();
    try {
      const session = await openSession(host, root);
      const offered = optionsOf(session.configOptions![0]);

      // A title only one Tour carries is the label alone, as ADR 0046 recorded.
      const unique = offered.find(option => option.value.endsWith("unique.tour"));
      assert.ok(unique, "the Tour selector offers unique.tour");
      assert.equal(unique.name, "Unique", "a unique title keeps its label alone");

      // The colliding title carries the file name that tells the two apart,
      // read from the wire because discovery's order between equal titles is
      // not assumed.
      const labelOf = (file: string) => {
        const option = offered.find(candidate => candidate.value.endsWith(file));
        assert.ok(option, `the Tour selector offers ${file}`);
        return option.name;
      };
      assert.equal(labelOf("alpha.tour"), "Shared — alpha.tour");
      assert.equal(labelOf("beta.tour"), "Shared — beta.tour");
      assert.notEqual(
        labelOf("alpha.tour"),
        labelOf("beta.tour"),
        "the two Shared Tours read as two different choices"
      );

      // The values are still the Tours' identities, so choosing either one
      // still selects exactly that Tour and its own Steps.
      const alpha = offered.find(option => option.value.endsWith("alpha.tour"))!;
      const chosen = await host.connection.agent.request(
        acp.methods.agent.session.setConfigOption,
        { sessionId: session.sessionId, configId: "tour", value: alpha.value }
      );
      assert.equal(currentValueOf(chosen.configOptions[0]), alpha.value);
      assert.deepEqual(
        optionsOf(chosen.configOptions[1]).map(option => option.name),
        ["▶ 1/1 — Alpha one"],
        "the chosen Tour's own Steps follow its identity, not its title"
      );
      assert.deepEqual(host.asked, []);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

/**
 * The disambiguator escalates only as far as the collision reaches: two Tours
 * that share a title and a file name, discovered in different directories,
 * are told apart by more of their identity's path.
 */
test(
  "two Tours sharing a title and a file name are told apart by more of their path",
  { timeout: 30_000 },
  async () => {
    const root = workspace({});
    // The same file name in two discovered directories, both titled Shared.
    mkdirSync(path.join(root, ".github", "tours"), { recursive: true });
    const tour = (step: string) =>
      JSON.stringify({ title: "Shared", steps: [{ title: step, description: step + "." }] });
    writeFileSync(path.join(root, ".tours", "shared.tour"), tour("In tours"));
    writeFileSync(path.join(root, ".github", "tours", "shared.tour"), tour("In github"));
    const host = connect();
    try {
      const session = await openSession(host, root);
      const offered = optionsOf(session.configOptions![0]);
      const labelOf = (suffix: string) => {
        const option = offered.find(candidate => candidate.value.endsWith(suffix));
        assert.ok(option, `the Tour selector offers a Tour ending in ${suffix}`);
        return option.name;
      };
      // The file name alone collides, so one more segment of the identity
      // tells the two apart.
      assert.equal(labelOf(".tours/shared.tour"), "Shared — .tours/shared.tour");
      assert.equal(labelOf(".github/tours/shared.tour"), "Shared — tours/shared.tour");
      assert.deepEqual(host.asked, []);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "the marks die with the Host Session: a new session on the same workspace starts unread",
  { timeout: 30_000 },
  async () => {
    const root = workspace({ "architecture.tour": ARCHITECTURE });
    const host = connect();
    try {
      // A first Host Session reads two Steps, earning two marks.
      const first = await openSession(host, root);
      await host.waitForBlocks(1);
      await host.settle();
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: first.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(2);
      await host.settle();
      await host.connection.agent.request(acp.methods.agent.session.close, {
        sessionId: first.sessionId
      });

      // A second Host Session on the same workspace, served by the same agent:
      // nothing of the first reading carries over — the marks were never
      // written anywhere but the closed session.
      const second = await host.connection.agent.request(acp.methods.agent.session.new, {
        cwd: root,
        mcpServers: []
      });
      assert.deepEqual(stepLabelsOf(second.configOptions!), [
        "▶ 1/3 — Introduction",
        "○ 2/3 — The reader",
        "○ 3/3 — Step 3"
      ]);
      assert.deepEqual(
        readdirSync(path.join(root, ".tours")),
        ["architecture.tour"],
        "no mark is persisted next to the Tour"
      );
      await host.waitForBlocks(3);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a Step Block reaches the panel as the author's Markdown, Mermaid fence and all",
  { timeout: 30_000 },
  async () => {
    // A Step that describes itself the way a real Tour does: a diagram the
    // Host draws rather than CodeTour, and a code link the reader can follow.
    const DIAGRAM = ["flowchart TD", "    Client --> Gateway"].join("\n");
    const root = workspace({
      "architecture.tour": {
        title: "Architecture",
        steps: [
          { title: "Start", description: "Before the diagram." },
          {
            title: "Request lifecycle",
            description: [
              "The request flows through three layers.",
              "",
              "```mermaid",
              DIAGRAM,
              "```",
              "",
              "See [the gateway](src/gateway.ts#L12)."
            ].join("\n")
          }
        ]
      }
    });
    const host = connect();
    try {
      const session = await openSession(host, root);
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(2);

      // The Step the session opened on came first; this is the change.
      const block = host.blocks[1];
      assert.ok(block.startsWith("## 2 / 2 — Request lifecycle\n\n"), `Expected the heading in:\n${block}`);
      assert.ok(
        block.includes("```mermaid\n" + DIAGRAM + "\n```"),
        `Expected the author's fenced source, for the Host to draw, in:\n${block}`
      );
      assert.ok(!block.includes("data:image/svg+xml"), "CodeTour draws nothing on this surface");
      assert.ok(
        block.includes("[the gateway](src/gateway.ts#L12)"),
        `Expected the author's code link as written, in:\n${block}`
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a full traversal of a Tour asks neither the Host nor a conversation for anything",
  { timeout: 30_000 },
  async () => {
    const root = workspace({ "architecture.tour": ARCHITECTURE, "changes.tour": CHANGES });
    // Where #434 plugs the responder that answers a question about a Step. For
    // this ticket it is only a counter: a traversal that reached it would be a
    // traversal paying a model to read a Tour.
    const questions: StepQuestion[] = [];
    const host = connect({
      conversation: {
        ask: async question => {
          questions.push(question);
          return "An answer no Step change asked for.";
        }
      }
    });
    try {
      // The whole reading, the open included: a traversal that reached the
      // conversation responder would be a traversal paying a model to read a
      // Tour, and one that started a process other than Git would be reading
      // the Tour with something this façade does not owe it.
      const started = await childProcessesStartedBy(async () => {
        const session = await openSession(host, root);
        const [tourOption] = session.configOptions!;
        const select = (configId: string, value: string) =>
          host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId: session.sessionId,
            configId,
            value
          });
        const changes = optionsOf(tourOption).find(option => option.name === "Changes");
        assert.ok(changes, "the Tour selector offers Changes");

        // The whole Tour, step by step, then another Tour: the reading spec
        // #428 asks for, driven the way a reader drives it — a selection at a
        // time, with no prompt, no slash command and no typing anywhere.
        for (const value of [ "1", "2", "0" ]) await select("step", value);
        await select("tour", changes.value);
        await host.waitForBlocks(5);
      });

      // The Step the session opened on, then one block per change, in the order
      // they were read: the transcript a reader scrolls is the Tour they walked.
      assert.deepEqual(host.blocks, [
        "## 1 / 3 — Introduction\n\nWelcome.\n\n---",
        "## 2 / 3 — The reader\n\nThe reader loop.\n\n---",
        "## 3 / 3 — Step 3\n\nA Step with no title.\n\n---",
        "## 1 / 3 — Introduction\n\nWelcome.\n\n---",
        "## 1 / 1 — The diff\n\nThe change.\n\n---"
      ]);

      // No model was called: the seam #434 plugs the conversation responder
      // into was never reached, so no ACP Session was opened either.
      assert.deepEqual(questions, [], "reading a Tour asks no agent anything");

      // No permission was requested, no terminal was created and no file was
      // read on the Host's behalf, and nothing but Git was started — the open
      // included.
      assert.deepEqual(
        startedOtherThanGit(started),
        [],
        "writing a block starts no process but git"
      );
      assert.deepEqual(host.asked, [], "reading a Tour asks the Host for nothing");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

/**
 * A Step change also moves the Host's editor, if the person asked it to follow
 * the agent (spec #428, ticket #437).
 *
 * ACP has no "reveal this file" call: the only location a Host can act on rides
 * on a tool call, and a `tool_call_update` for an id the Host never saw is
 * dropped — so every change writes one new row of its own. It is written after
 * the block and only after it, so the transcript still reads as the Tour the
 * person walked.
 */
test(
  "a Step change writes one follow location on the Step's file, after its block",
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
      },
      "changes.tour": {
        title: "Changes",
        steps: [{ title: "The diff", description: "The change.", file: "src/example.ts", line: 1 }]
      }
    });
    const host = connect();
    try {
      const session = await openSession(host, root);
      const [tourOption] = session.configOptions!;
      const select = (configId: string, value: string) =>
        host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: session.sessionId,
          configId,
          value
        });

      // Opening a session shows the Step it opened on, and moves no editor:
      // the reader has not walked anywhere yet.
      await host.waitForBlocks(1);
      assert.equal(host.blocks.length, 1, "the Step the session opened on is written");
      await host.settle();
      assert.equal(host.follows.length, 0, "opening a session moves nothing");

      // The change: one row, on the file and the 1-based line the Step names,
      // titled with the Step so the reader knows which Step it belongs to.
      await select("step", "1");
      await host.waitForFollows(1);
      assert.equal(host.follows[0].status, "completed", "a move that already happened is not pending");
      assert.deepEqual(host.follows[0].locations, [
        { path: path.join(root, "src", "reader.ts"), line: 3 }
      ]);
      assert.equal(host.follows[0].title, "Open src/reader.ts:3 — The reader");

      // The transcript keeps its order: the block of the Step being read first,
      // then its location, the location never overtaking the block it explains.
      await host.waitForBlocks(2);
      assert.deepEqual(host.order, ["block", "block", "follow"]);

      // Re-choosing the Step already being read moves nobody: no row.
      await select("step", "1");
      await host.settle();
      assert.equal(host.follows.length, 1, "an unchanged selection follows nowhere");

      // A Step that names no file has nowhere to go: its block is written and
      // no row is invented for it.
      await select("step", "2");
      await host.waitForBlocks(3);
      await host.settle();
      assert.equal(host.follows.length, 1, "a Step with no file writes no row");
      assert.deepEqual(host.order, ["block", "block", "follow", "block"]);

      // Another Tour opens on its first Step, which moves the editor there too.
      const changes = optionsOf(tourOption).find(option => option.name === "Changes");
      assert.ok(changes, "the Tour selector offers Changes");
      await select("tour", changes.value);
      await host.waitForFollows(2);
      assert.deepEqual(host.follows[1].locations, [
        { path: path.join(root, "src", "example.ts"), line: 1 }
      ]);
      assert.equal(host.follows[1].title, "Open src/example.ts:1 — The diff");
      assert.deepEqual(
        host.order,
        ["block", "block", "follow", "block", "block", "follow"]
      );

      // Following asks the Host for nothing: no permission prompt, no terminal,
      // no file read on the reader's behalf.
      assert.deepEqual(host.asked, []);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a full traversal follows every Step it moves to, and still starts no process",
  { timeout: 30_000 },
  async () => {
    const root = workspace({
      "architecture.tour": {
        title: "Architecture",
        steps: [
          { title: "Introduction", description: "Welcome.", file: "src/gateway.ts", line: 1 },
          { title: "The reader", description: "The reader loop.", file: "src/reader.ts", line: 8 },
          { title: "The panel", description: "The panel.", file: "src/panel.ts" }
        ]
      }
    });
    // The conversation seam, still only a counter: following a Step is the
    // façade's own work and reaches no agent.
    const questions: StepQuestion[] = [];
    const host = connect({
      conversation: {
        ask: async question => {
          questions.push(question);
          return "An answer no Step change asked for.";
        }
      }
    });
    try {
      const started = await childProcessesStartedBy(async () => {
        const session = await openSession(host, root);
        const select = (value: string) =>
          host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId: session.sessionId,
            configId: "step",
            value
          });

        for (const value of [ "1", "2", "0" ]) await select(value);
        await host.waitForFollows(3);
      });

      // One row per change, in the order they were walked. A Step that declares
      // no line still opens its file, at the top.
      assert.deepEqual(
        host.follows.map(row => row.locations![0].path),
        [
          path.join(root, "src", "reader.ts"),
          path.join(root, "src", "panel.ts"),
          path.join(root, "src", "gateway.ts")
        ]
      );
      assert.deepEqual(host.follows.map(row => row.locations![0].line), [8, undefined, 1]);

      // The Step the session opened on writes its block and moves nobody, then
      // block and location, change after change: three changes, seven arrivals,
      // in that order and no other.
      assert.deepEqual(host.order, [
        "block", "block", "follow", "block", "follow", "block", "follow"
      ]);

      // Following costs nothing: no model, no ACP Session, no process — the
      // open included. Git is the one process a block may start, and it is
      // guarded by name here (ticket #433).
      assert.deepEqual(questions, [], "following a Step asks no agent anything");
      assert.deepEqual(
        startedOtherThanGit(started),
        [],
        "following a Step starts no process but git"
      );
      assert.deepEqual(host.asked, [], "following a Step asks the Host for nothing");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a question about a Step reaches the conversation, and its answer reaches the panel",
  { timeout: 30_000 },
  async () => {
    // The seam #434 plugs the real engine into, held to the two things the
    // façade owes it: the Step the reader is on, and the words they typed.
    const questions: StepQuestion[] = [];
    const host = connect({
      conversation: {
        ask: async question => {
          questions.push(question);
          return "The gateway is the first hop of the request.";
        }
      }
    });
    const root = workspace({ "architecture.tour": ARCHITECTURE });
    try {
      const session = await openSession(host, root);
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      const answered = await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "What is the gateway?" }]
      });
      assert.equal(answered.stopReason, "end_turn");
      // The Step the session opened on, the Step the reader moved to, the answer.
      await host.waitForBlocks(3);

      assert.equal(questions.length, 1, "one question, one answer");
      assert.equal(questions[0].tour.title, "Architecture", "the question is asked inside the chosen Tour");
      assert.equal(questions[0].stepIndex, 1, "and about the Step the session is reading");
      assert.equal(questions[0].text, "What is the gateway?", "in the reader's own words");
      assert.ok(path.isAbsolute(questions[0].workspace), "the workspace the Host opened");

      assert.equal(
        host.blocks[2],
        "The gateway is the first hop of the request.",
        "the answer is shown in the panel, through the route a block takes"
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "the agent option is the conversation's, and the Host's choice is what it confirms",
  { timeout: 30_000 },
  async () => {
    // The port the real controller implements, held to what the façade owes a
    // Host: the profiles that can answer, named with the state the Agent Probe
    // established, and the choice handed over rather than decided here.
    const chosen: string[] = [];
    const profiles: AgentProfileState[] = [
      { name: "Copilot", state: "available", selected: true, selectable: true, signIn: false },
      {
        name: "Vibe",
        state: "unverified",
        selected: false,
        selectable: true,
        signIn: true
      }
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

      // Three selectors: the Tour, the Step, and the profile that answers.
      assert.equal(session.configOptions?.length, 3, "the session announces its agent");
      const agentOption = session.configOptions![2];
      assert.equal(agentOption.id, "agent");
      assert.equal(agentOption.name, "Agent");
      assert.equal(agentOption.category, undefined, "an Agent Profile is not a model to a Host");
      assert.equal(currentValueOf(agentOption), "Copilot", "the profile that answers is the one named");
      const offered = optionsOf(agentOption) as { value: string; description?: string }[];
      assert.deepEqual(offered.map(option => option.value), [ "Copilot", "Vibe" ], "in rank order");
      assert.equal(
        offered[1].description,
        "installed but unverified",
        "each value carries the availability the probe established"
      );

      // The choice is the port's: the façade hands the name over and answers
      // with what the port confirmed.
      const confirmed = await host.connection.agent.request(
        acp.methods.agent.session.setConfigOption,
        { sessionId: session.sessionId, configId: "agent", value: "Vibe" }
      );
      assert.deepEqual(chosen, [ "Vibe" ], "the name reaches the conversation");
      assert.equal(currentValueOf(confirmed.configOptions[2]), "Vibe", "the reply carries the confirmed profile");

      // Choosing an agent reads no Step: no block is written, no question is
      // asked, and the Tour and the Step the reader was on stay selected.
      await host.settle();
      assert.deepEqual(
        host.blocks,
        [ "## 1 / 3 — Introduction\n\nWelcome.\n\n---" ],
        "choosing an agent writes no block"
      );
      assert.equal(
        currentValueOf(confirmed.configOptions[0]),
        currentValueOf(session.configOptions![0]),
        "the Tour the reader was on is unchanged"
      );
      assert.equal(currentValueOf(confirmed.configOptions[1]), "0", "the Step has not moved");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a conversation that can offer no agent leaves the session with its two selectors",
  { timeout: 30_000 },
  async () => {
    // A reading nothing can answer — every profile absent from this machine.
    const host = connect({
      conversation: { ask: async () => "", agents: async () => [] }
    });
    const root = workspace({ "architecture.tour": ARCHITECTURE });
    try {
      const session = await openSession(host, root);
      assert.deepEqual(
        session.configOptions?.map(option => option.id),
        [ "tour", "step" ],
        "no agent is announced when none can answer"
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);
