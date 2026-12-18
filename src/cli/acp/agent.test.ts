import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import * as childProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentProfileState } from "codetour-agent-management";
import { ZED_UNAVAILABLE_MESSAGE } from "../openStepDiff";
import { stepDiffSnapshotDirectory } from "../stepDiffSnapshots";
import type { StepQuestion } from "./agent";
import { emptyWorkspaceBlock } from "./block";
import {
  connect,
  currentValueOf,
  openSession,
  optionsOf,
  workspace
} from "../../test/acpHost";

/**
 * The ACP façade, asserted on the wire a Host sees.
 *
 * The client below is the repository's own ACP client — the same one the
 * reading panel uses — connected in memory to the agent this ticket adds. It
 * stands in for Zed: no fake Host, no stubbed SDK. Everything asserted here is
 * something a Host observes: the options a session announces, the notifications
 * it receives without having asked, and the client-side methods it is never
 * asked to serve.
 */

/**
 * The child processes started while `body` runs.
 *
 * Nothing above the façade can watch a process that starts and finishes inside
 * one request, so every way of starting one is wrapped for the duration of the
 * traversal and handed straight through: what is counted is what would really
 * have run, and the run itself is unchanged.
 */
async function childProcessesStartedBy(body: () => Promise<void>): Promise<string[]> {
  const started: string[] = [];
  const module = childProcess as unknown as Record<string, (...args: unknown[]) => unknown>;
  const names = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"];
  const originals = new Map(names.map(name => [name, module[name]]));
  for (const name of names) {
    module[name] = (...args: unknown[]) => {
      started.push(name + " " + String(args[0]));
      const original = originals.get(name);
      if (!original) throw new Error("child_process." + name + " was not there to wrap");
      return original(...args);
    };
  }
  try {
    await body();
  } finally {
    for (const [name, original] of originals) {
      if (original) module[name] = original;
    }
  }
  return started;
}

/**
 * The starts that are not Git.
 *
 * Git is the one child process a block may reach: a Step that compares a change
 * reads its two commits to materialise the sides its Step Diff Link opens
 * (ticket #433). What a traversal must never reach is a conversation — an ACP
 * session, an agent process, a model — so the assertion names the process it
 * guards instead of trusting the count. Each start is recorded as the method
 * and its command, so the command is what this looks at.
 */
function startedOtherThanGit(started: string[]): string[] {
  return started.filter(entry => !entry.endsWith(" git"));
}

/**
 * The labels of the Step selector in one announced option set, in the order
 * the Host shows them. The marks a label carries — ▶ the selection, ✓ a Step
 * whose Block was emitted, ○ a Step not yet read — are what ticket #441 adds.
 */
function stepLabelsOf(configOptions: acp.SessionConfigOption[]): string[] {
  const step = configOptions.find(option => option.id === "step");
  assert.ok(step, "the option set announces the Step selector");
  return optionsOf(step).map(option => option.name);
}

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

/**
 * A Step that comments a change reaches the Host with its Step Diff Link first,
 * and the Tour's materialised comparison goes when the Tour closes (ticket #433
 * of spec #428).
 *
 * The fixture is a real repository with two commits, because the whole point of
 * the link is that its sides are those commits and not the worktree.
 */
function changesWorkspaceWithCommits() {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-changes-"));
  const git = (...args: string[]) =>
    childProcess.execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\nconst beta = 2;\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const baseRef = git("rev-parse", "HEAD");
  writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\nconst beta = 22;\n");
  git("add", "-A");
  git("commit", "-qm", "arrival");
  const ref = git("rev-parse", "HEAD");
  mkdirSync(path.join(root, ".tours"));
  writeFileSync(
    path.join(root, ".tours", "changes.tour"),
    JSON.stringify({
      title: "Changes",
      baseRef,
      ref,
      steps: [
        { title: "Introduction", description: "What this Tour covers." },
        { title: "The rule", description: "The rule changed.", file: "src/example.ts", display: "diff", line: 2 }
      ]
    })
  );
  return { root, baseRef, ref };
}

test(
  "a Step that compares a change carries its comparison under the numbered title, and closing the Tour purges the mirror",
  { timeout: 30_000 },
  async () => {
    const { root, baseRef, ref } = changesWorkspaceWithCommits();
    const host = connect();
    try {
      const session = await openSession(host, root);
      // The Tour opens on its first Step, which compares nothing: the block the
      // session writes on opening carries no comparison section. Moving to the
      // Step that comments the change is what writes one.
      await host.waitForBlocks(1);
      assert.ok(
        !host.blocks[0].includes("Step Diff Link"),
        `Expected the Step the session opened on to compare nothing in:\n${host.blocks[0]}`
      );
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(2);

      const lines = host.blocks[1].split("\n");
      // The numbered title heads the block (spec #439), and the comparison
      // follows it: the file with its known line, then both commits.
      assert.equal(
        lines[0],
        "## 2 / 2 — The rule",
        `Expected the numbered title to head the block in:\n${host.blocks[1]}`
      );
      assert.equal(
        lines[2],
        "src/example.ts:2 — base `" + baseRef.slice(0, 7) + "` → arrival `" + ref.slice(0, 7) + "`",
        `Expected the file, the line and both commits under the heading in:\n${host.blocks[1]}`
      );
      // The available-version link and the /diff action are lines of their own,
      // and the internal command no longer appears in the visible text.
      const link = lines[3];
      assert.ok(
        link.startsWith("[Step Diff Link — available version](file://"),
        `Expected the available-version link in:\n${host.blocks[1]}`
      );
      assert.equal(
        lines[4],
        "Native diff — /diff",
        `Expected the /diff action beside the link in:\n${host.blocks[1]}`
      );
      assert.ok(
        !host.blocks[1].includes("--internal-open-step-diff"),
        `Expected no internal command in:\n${host.blocks[1]}`
      );
      // Its sides are the commits' snapshots, read back from the mirror.
      const target = link.slice(link.indexOf("](") + 2, -1);
      assert.ok(target.startsWith("file://"), `Expected a file URL in: ${target}`);
      const arrivalPath = fileURLToPath(target);
      assert.equal(readFileSync(arrivalPath, "utf8"), "const alpha = 1;\nconst beta = 22;\n");

      // Closing the Tour deletes the two sides it materialised.
      await host.connection.agent.request(acp.methods.agent.session.close, {
        sessionId: session.sessionId
      });
      assert.equal(existsSync(arrivalPath), false, "the Tour's snapshots go when it closes");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

/**
 * A session can open on the Step that comments the change, and then its very
 * first block is the one that carries the Step Diff Link: the reader sees the
 * comparison the Tour declares before moving anywhere, and still no editor
 * moves (spec #428, ticket #433, ticket #437).
 */
test(
  "a session that opens on a Step comparing a change writes its comparison under the title, and moves nothing",
  { timeout: 30_000 },
  async () => {
    const { root, baseRef, ref } = changesWorkspaceWithCommits();
    // The same repository, with the comparison first: the Step the session
    // opens on is the one that comments the change.
    writeFileSync(
      path.join(root, ".tours", "changes.tour"),
      JSON.stringify({
        title: "Changes",
        baseRef,
        ref,
        steps: [
          {
            title: "The rule",
            description: "The rule changed.",
            file: "src/example.ts",
            display: "diff",
            line: 2
          }
        ]
      })
    );
    const host = connect();
    try {
      const session = await openSession(host, root);
      assert.deepEqual(
        session.configOptions?.map(option => option.id),
        ["tour", "step"],
        "the session announces its two selectors"
      );
      await host.waitForBlocks(1);

      const lines = host.blocks[0].split("\n");
      assert.equal(
        lines[0],
        "## 1 / 1 — The rule",
        `Expected the numbered title to head the opening block in:\n${host.blocks[0]}`
      );
      assert.equal(
        lines[2],
        "src/example.ts:2 — base `" + baseRef.slice(0, 7) + "` → arrival `" + ref.slice(0, 7) + "`",
        `Expected the comparison under the heading in:\n${host.blocks[0]}`
      );
      assert.ok(
        lines[3].startsWith("[Step Diff Link — available version](file://"),
        `Expected the available-version link in:\n${host.blocks[0]}`
      );
      assert.equal(
        lines[4],
        "Native diff — /diff",
        `Expected the /diff action in:\n${host.blocks[0]}`
      );
      // Nothing behind the comparison section moves: the description, then the
      // rule, exactly as a change writes them.
      assert.ok(
        host.blocks[0].endsWith("The rule changed.\n\n---"),
        `Expected the description and the rule at the tail in:\n${host.blocks[0]}`
      );

      // A link is not a move: opening the session walks no editor anywhere.
      await host.settle();
      assert.equal(host.follows.length, 0, "opening a session moves nothing, link or not");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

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
    const { root } = changesWorkspaceWithCommits();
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

/**
 * The `/diff` command (spec #439, ticket #443): announced in the one local
 * command list with /next and /prev (asserted in the announcement tests
 * above), then handled locally against the selection confirmed when it was
 * typed.
 */

test(
  "typing /diff opens the native diff of the Step the session is reading, on the Tour's two commits",
  { timeout: 30_000 },
  async () => {
    const { root, baseRef, ref } = changesWorkspaceWithCommits();
    // The launcher is injected: the test reads the argv a real launch would run
    // and touches no process (ADR 0048's pure plan, executed through a fake).
    const launched: string[][] = [];
    const questions: StepQuestion[] = [];
    const host = connect({
      conversation: {
        ask: async question => {
          questions.push(question);
          return "An answer no command asked for.";
        }
      },
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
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

        // Selecting a Step opens no diff and launches no process (spec #439,
        // US 19): the walk alone never reaches the launcher.
        await select("1");
        await host.waitForBlocks(2);
        await host.settle();
        assert.deepEqual(launched, [], "a selection alone launches nothing");

        // The exact command, typed in the panel.
        const answered = await host.connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "/diff" }]
        });
        assert.equal(answered.stopReason, "end_turn");
        await host.waitForBlocks(3);
      });

      // One launch, on the editor's own CLI: the existing window, the base side
      // on the left and the arrival side on the right at the Step's line.
      assert.equal(launched.length, 1, "one command, one launch");
      const [ command, ...args ] = launched[0];
      assert.equal(command, "zed");
      assert.deepEqual(args.slice(0, 2), [ "-e", "--diff" ]);
      const basePath = args[2];
      const arrival = args[3];
      assert.ok(
        arrival.endsWith(":2"),
        `Expected the Step's line on the arrival side in: ${arrival}`
      );
      const arrivalPath = arrival.slice(0, -2);
      assert.ok(
        basePath.includes(path.sep + "base" + path.sep),
        `Expected the base side on the left in: ${basePath}`
      );
      assert.ok(
        arrivalPath.includes(path.sep + "arrival" + path.sep),
        `Expected the arrival side on the right in: ${arrivalPath}`
      );

      // Both sides are the Tour's commits, read back from the mirror — never
      // the worktree (ADR 0018, ADR 0043) — written read-only under the
      // workspace's own Git directory.
      assert.equal(readFileSync(basePath, "utf8"), "const alpha = 1;\nconst beta = 2;\n");
      assert.equal(readFileSync(arrivalPath, "utf8"), "const alpha = 1;\nconst beta = 22;\n");
      assert.ok(
        basePath.startsWith(realpathSync(stepDiffSnapshotDirectory(root)) + path.sep),
        `Expected the mirror under the workspace's Git directory in: ${basePath}`
      );
      assert.equal(statSync(arrivalPath).mode & 0o777, 0o444, "the reader cannot save over a capture");

      // The panel confirms what opened, naming the Step and the pair compared.
      const confirmation = host.blocks[2];
      assert.ok(
        confirmation.startsWith("Native diff opened"),
        `Expected a confirmation in: ${confirmation}`
      );
      assert.ok(
        confirmation.includes("2 / 2 — The rule"),
        `Expected the Step named in: ${confirmation}`
      );
      assert.ok(
        confirmation.includes("src/example.ts:2"),
        `Expected the file and its line named in: ${confirmation}`
      );
      assert.ok(
        confirmation.includes(baseRef.slice(0, 7)) && confirmation.includes(ref.slice(0, 7)),
        `Expected both commits named in: ${confirmation}`
      );

      // No model was called and no process but Git was started: the command is
      // the façade's own work, and the launch went through the injected seam.
      assert.deepEqual(questions, [], "/diff asks no agent anything");
      assert.deepEqual(
        startedOtherThanGit(started),
        [],
        "/diff starts no process but git"
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a /diff keeps the Step confirmed when it was typed, even if the selection moves before the launch",
  { timeout: 30_000 },
  async () => {
    const { root } = changesWorkspaceWithCommits();
    const launched: string[][] = [];
    // A launcher that holds the launch until the test lets it go, so the
    // selection can move while the command is in flight.
    let releaseLaunch!: () => void;
    let markLaunched!: () => void;
    const launchStarted = new Promise<void>(resolve => {
      markLaunched = resolve;
    });
    const gate = new Promise<void>(resolve => {
      releaseLaunch = resolve;
    });
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: {
          spawn: async (command, args) => {
            launched.push([ command, ...args ]);
            markLaunched();
            await gate;
          }
        }
      }
    });
    try {
      const session = await openSession(host, root);
      const select = (value: string) =>
        host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: session.sessionId,
          configId: "step",
          value
        });
      await select("1");
      await host.waitForBlocks(2);

      // Type /diff on Step 2, then move the selection before the launch lands.
      const answered = await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/diff" }]
      });
      assert.equal(answered.stopReason, "end_turn");
      await launchStarted;
      await select("0");
      releaseLaunch();
      // The open, the Step 2 block, the confirmation, and the Step 1 block the
      // move wrote behind the in-flight command.
      await host.waitForBlocks(4);

      // The diff that opened is Step 2's, not the Step the session moved to:
      // the selection confirmed at request time is the one the command used.
      assert.equal(launched.length, 1, "one command, one launch");
      const arrival = launched[0][4];
      assert.ok(
        arrival.endsWith(":2"),
        `Expected the line of the Step the command was typed on in: ${arrival}`
      );
      const confirmation = host.blocks[2];
      assert.ok(
        confirmation.includes("2 / 2 — The rule"),
        `Expected the confirmation to name the Step confirmed at request time in: ${confirmation}`
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a /diff with no Tour explains in English and preserves the session",
  { timeout: 30_000 },
  async () => {
    const root = workspace({});
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.waitForBlocks(1);
      // The one command list is announced on every session, a workspace with
      // no Tour included: /diff is announced beside /next and /prev, and the
      // command still answers with its explanation below.
      await host.waitForCommandUpdates(1);
      assert.deepEqual(
        host.commandUpdates[0].map(command => command.name),
        [ "next", "prev", "diff" ],
        "the no-Tour session announces the same one list"
      );
      const type = (text: string) =>
        host.connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text }]
        });

      const answered = await type("/diff");
      assert.equal(answered.stopReason, "end_turn");
      await host.waitForBlocks(2);
      assert.equal(
        host.blocks[1],
        "No Tour is selected in this workspace, so there is no diff to open.",
        "the explanation is English and names the cause"
      );
      assert.deepEqual(launched, [], "nothing was launched");

      // The session is preserved: the same command answers again, and the
      // session was never closed or answered with a request error.
      await type("/diff");
      await host.waitForBlocks(3);
      assert.equal(host.blocks[2], host.blocks[1], "the session still answers, the same way");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a /diff on a Step that compares nothing explains in English and preserves the session",
  { timeout: 30_000 },
  async () => {
    const { root } = changesWorkspaceWithCommits();
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const session = await openSession(host, root);
      // The session opens on Step 1, which compares nothing.
      await host.waitForBlocks(1);
      const answered = await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/diff" }]
      });
      assert.equal(answered.stopReason, "end_turn");
      await host.waitForBlocks(2);
      assert.equal(
        host.blocks[1],
        "Step 1 of this Tour compares nothing: there is no diff to open.",
        "the explanation names the Step and the cause"
      );
      assert.deepEqual(launched, [], "nothing was launched");

      // The session is preserved: the reader can still move to the diff Step.
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(3);
      assert.ok(
        host.blocks[2].startsWith("## 2 / 2 — The rule"),
        `Expected the session to keep reading after the explanation in:\n${host.blocks[2]}`
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a /diff on an unreadable commit explains in English and launches nothing",
  { timeout: 30_000 },
  async () => {
    const { root, ref } = changesWorkspaceWithCommits();
    // The Tour declares a base commit this repository does not hold.
    writeFileSync(
      path.join(root, ".tours", "changes.tour"),
      JSON.stringify({
        title: "Changes",
        baseRef: "0123456789012345678901234567890123456789",
        ref,
        steps: [
          {
            title: "The rule",
            description: "The rule changed.",
            file: "src/example.ts",
            display: "diff",
            line: 2
          }
        ]
      })
    );
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.waitForBlocks(1);
      await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/diff" }]
      });
      await host.waitForBlocks(2);
      const explanation = host.blocks[1];
      assert.ok(
        explanation.includes("is unavailable"),
        `Expected the cause named in: ${explanation}`
      );
      assert.ok(
        explanation.includes("0123456789012345678901234567890123456789"),
        `Expected the unreadable commit named in: ${explanation}`
      );
      assert.deepEqual(launched, [], "an unreadable commit launches nothing");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a /diff on a machine without the editor explains in English and launches nothing",
  { timeout: 30_000 },
  async () => {
    const { root } = changesWorkspaceWithCommits();
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => false,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(2);
      await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/diff" }]
      });
      await host.waitForBlocks(3);
      assert.equal(
        host.blocks[2],
        ZED_UNAVAILABLE_MESSAGE,
        "the explanation is the one a machine without the editor reads"
      );
      assert.deepEqual(launched, [], "an editor that is not there opens nothing");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a /diff whose launch fails explains in English and preserves the session",
  { timeout: 30_000 },
  async () => {
    const { root } = changesWorkspaceWithCommits();
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: {
          spawn: async () => {
            throw new Error("boom");
          }
        }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(2);
      const answered = await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/diff" }]
      });
      assert.equal(answered.stopReason, "end_turn", "a failed launch is not a request error");
      await host.waitForBlocks(3);
      assert.ok(
        host.blocks[2].includes("The diff opening failed: boom"),
        `Expected the failure explained in: ${host.blocks[2]}`
      );

      // The session is preserved: the reader can still move afterwards.
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "0"
      });
      await host.waitForBlocks(4);
      assert.ok(
        host.blocks[3].startsWith("## 1 / 2 — Introduction"),
        `Expected the session to keep reading after the failure in:\n${host.blocks[3]}`
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "only the exact /diff command is handled locally; ordinary questions still reach the agent",
  { timeout: 30_000 },
  async () => {
    const { root } = changesWorkspaceWithCommits();
    const launched: string[][] = [];
    const questions: StepQuestion[] = [];
    const host = connect({
      conversation: {
        ask: async question => {
          questions.push(question);
          return "An answer to an ordinary question.";
        }
      },
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(2);
      const type = (text: string) =>
        host.connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text }]
        });

      // Not the exact command: an ordinary question, answered by the agent.
      await type("/diff please");
      await host.waitForBlocks(3);
      assert.equal(questions.length, 1, "the words reach the conversation");
      assert.equal(questions[0].text, "/diff please", "in the reader's own words");
      assert.deepEqual(launched, [], "a question launches nothing");
      assert.equal(host.blocks[2], "An answer to an ordinary question.");

      // The exact command: handled locally, no model call.
      await type("/diff");
      await host.waitForBlocks(4);
      assert.equal(questions.length, 1, "the exact command never reaches the conversation");
      assert.equal(launched.length, 1, "the exact command launches the diff");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

/**
 * The Git cases of `/diff` (spec #439, ticket #443), driven through the Host
 * ACP seam against real repositories: a rename, a creation, a deletion, a
 * divergent local file, and a side neither commit holds. Every case reads the
 * launched argv back and reads the two sides back from the mirror.
 */

/** A real repository whose arrival commit `arrive` makes, with a Changes Tour over the pair. */
function changesWorkspaceArrivingAt(
  arrive: (root: string, git: (...args: string[]) => string) => void,
  steps: unknown[]
) {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-changes-"));
  const git = (...args: string[]) =>
    childProcess.execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\nconst beta = 2;\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const baseRef = git("rev-parse", "HEAD");
  arrive(root, git);
  git("add", "-A");
  git("commit", "-qm", "arrival");
  const ref = git("rev-parse", "HEAD");
  mkdirSync(path.join(root, ".tours"));
  writeFileSync(
    path.join(root, ".tours", "changes.tour"),
    JSON.stringify({ title: "Changes", baseRef, ref, steps })
  );
  return { root, baseRef, ref };
}

/** Types /diff on the Step the session opened on and reads what came back. */
async function typeDiffOnOpeningStep(host: ReturnType<typeof connect>, root: string) {
  const session = await openSession(host, root);
  await host.waitForBlocks(1);
  const answered = await host.connection.agent.request(acp.methods.agent.session.prompt, {
    sessionId: session.sessionId,
    prompt: [{ type: "text", text: "/diff" }]
  });
  assert.equal(answered.stopReason, "end_turn");
  await host.waitForBlocks(2);
  return host.blocks[1];
}

test(
  "/diff opens a rename with the base side under its old name and the arrival side under its new one",
  { timeout: 30_000 },
  async () => {
    const { root, baseRef, ref } = changesWorkspaceArrivingAt(
      (root, git) => {
        git("mv", "src/example.ts", "src/renamed.ts");
        writeFileSync(path.join(root, "src", "renamed.ts"), "const alpha = 1;\nconst beta = 22;\n");
      },
      [
        {
          title: "The rename",
          description: "The file moved.",
          file: "src/renamed.ts",
          baseFile: "src/example.ts",
          display: "diff",
          line: 2
        }
      ]
    );
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const confirmation = await typeDiffOnOpeningStep(host, root);
      assert.equal(launched.length, 1, "one command, one launch");
      const pair = baseRef.slice(0, 7) + ".." + ref.slice(0, 7);
      const basePath = launched[0][3];
      const arrival = launched[0][4];
      assert.ok(
        basePath.endsWith(path.join(pair, "base", "src", "example.ts")),
        `Expected the base side under its old name in: ${basePath}`
      );
      assert.ok(
        arrival.endsWith(path.join(pair, "arrival", "src", "renamed.ts") + ":2"),
        `Expected the arrival side under its new name, at the Step's line, in: ${arrival}`
      );
      assert.equal(readFileSync(basePath, "utf8"), "const alpha = 1;\nconst beta = 2;\n");
      assert.equal(
        readFileSync(arrival.slice(0, -2), "utf8"),
        "const alpha = 1;\nconst beta = 22;\n"
      );
      assert.ok(
        confirmation.includes("src/renamed.ts:2"),
        `Expected the arrival file named in: ${confirmation}`
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "/diff opens a creation with an empty base side and the arrival commit's bytes",
  { timeout: 30_000 },
  async () => {
    const { root } = changesWorkspaceArrivingAt(
      root => {
        writeFileSync(path.join(root, "src", "created.ts"), "export const created = true;\n");
      },
      [
        {
          title: "The new module",
          description: "A module was added.",
          file: "src/created.ts",
          display: "diff",
          line: 1
        }
      ]
    );
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const confirmation = await typeDiffOnOpeningStep(host, root);
      assert.equal(launched.length, 1, "one command, one launch");
      const basePath = launched[0][3];
      const arrival = launched[0][4];
      // The base commit confirmed the file absent: the left side is the empty
      // document ADR 0018 gives a creation, not a fabricated one.
      assert.equal(readFileSync(basePath, "utf8"), "", "the base side is the empty document");
      assert.equal(
        readFileSync(arrival.slice(0, -2), "utf8"),
        "export const created = true;\n",
        "the arrival side is the arrival commit's bytes"
      );
      assert.ok(
        confirmation.includes("created in the arrival commit"),
        `Expected the creation named in: ${confirmation}`
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "/diff opens a deletion with the base commit's bytes and an empty arrival side",
  { timeout: 30_000 },
  async () => {
    const { root } = changesWorkspaceArrivingAt(
      (root, git) => {
        git("rm", "-q", "src/example.ts");
      },
      [
        {
          title: "The rule",
          description: "The rule is gone.",
          file: "src/example.ts",
          display: "diff",
          line: 2
        }
      ]
    );
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const confirmation = await typeDiffOnOpeningStep(host, root);
      assert.equal(launched.length, 1, "one command, one launch");
      const basePath = launched[0][3];
      const arrival = launched[0][4];
      assert.equal(
        readFileSync(basePath, "utf8"),
        "const alpha = 1;\nconst beta = 2;\n",
        "the base side is the base commit's bytes"
      );
      assert.equal(
        readFileSync(arrival.slice(0, arrival.lastIndexOf(":")), "utf8"),
        "",
        "the arrival side is the empty document ADR 0018 gives a deletion"
      );
      assert.ok(
        confirmation.includes("absent from the arrival commit"),
        `Expected the deletion named in: ${confirmation}`
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "/diff compares the Tour's commits even when the local file has diverged",
  { timeout: 30_000 },
  async () => {
    const { root } = changesWorkspaceWithCommits();
    // The worktree moves on after the arrival commit: the comparison must still
    // read the commits, never the worktree (ADR 0018, ADR 0043).
    writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 999;\n");
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(2);
      await host.connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "/diff" }]
      });
      await host.waitForBlocks(3);

      assert.equal(launched.length, 1, "one command, one launch");
      const basePath = launched[0][3];
      const arrival = launched[0][4];
      assert.equal(
        readFileSync(basePath, "utf8"),
        "const alpha = 1;\nconst beta = 2;\n",
        "the base side is the base commit, not the diverged worktree"
      );
      assert.equal(
        readFileSync(arrival.slice(0, -2), "utf8"),
        "const alpha = 1;\nconst beta = 22;\n",
        "the arrival side is the arrival commit, not the diverged worktree"
      );
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "/diff on a file neither commit holds explains in English and launches nothing",
  { timeout: 30_000 },
  async () => {
    const { root } = changesWorkspaceArrivingAt(
      root => {
        writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\nconst beta = 22;\n");
      },
      [
        {
          title: "The ghost",
          description: "A file that is nowhere.",
          file: "src/none.ts",
          display: "diff",
          line: 1
        }
      ]
    );
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const explanation = await typeDiffOnOpeningStep(host, root);
      assert.ok(
        explanation.includes("is unavailable"),
        `Expected the cause named in: ${explanation}`
      );
      assert.ok(explanation.includes("src/none.ts"), `Expected the file named in: ${explanation}`);
      assert.deepEqual(launched, [], "a comparison with no side launches nothing");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test(
  "a launched diff keeps its mirror until the Tour closes, and a later /diff purges nothing an editor may be reading",
  { timeout: 30_000 },
  async () => {
    // A real repository with two diff Steps over two files, so each /diff
    // materialises a mirror of its own.
    const root = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-changes-"));
    const git = (...args: string[]) =>
      childProcess.execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\n");
    writeFileSync(path.join(root, "src", "other.ts"), "const other = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const baseRef = git("rev-parse", "HEAD");
    writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 2;\n");
    writeFileSync(path.join(root, "src", "other.ts"), "const other = 2;\n");
    git("add", "-A");
    git("commit", "-qm", "arrival");
    const ref = git("rev-parse", "HEAD");
    mkdirSync(path.join(root, ".tours"));
    writeFileSync(
      path.join(root, ".tours", "changes.tour"),
      JSON.stringify({
        title: "Changes",
        baseRef,
        ref,
        steps: [
          { title: "The first", description: "One.", file: "src/example.ts", display: "diff", line: 1 },
          { title: "The second", description: "Two.", file: "src/other.ts", display: "diff", line: 1 }
        ]
      })
    );
    const launched: string[][] = [];
    const host = connect({
      stepDiffLauncher: {
        zedAvailable: async () => true,
        execution: { spawn: async (command, args) => void launched.push([ command, ...args ]) }
      }
    });
    try {
      const session = await openSession(host, root);
      await host.waitForBlocks(1);
      const type = () =>
        host.connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "/diff" }]
        });

      await type();
      await host.waitForBlocks(2);
      const firstArrival = launched[0][4].slice(0, -2);
      assert.ok(
        existsSync(firstArrival),
        "a launched mirror stays on disk for the editor to read after the launch"
      );

      // A later /diff on another Step materialises its own mirror and purges
      // nothing: the façade purges at session/new and session/close, never
      // under a mirror an editor may still be reading (ADR 0048).
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(3);
      await type();
      await host.waitForBlocks(4);
      assert.equal(launched.length, 2, "two commands, two launches");
      assert.ok(
        existsSync(firstArrival),
        "a later /diff does not delete a mirror an editor may still be reading"
      );
      const secondArrival = launched[1][4].slice(0, -2);
      assert.ok(existsSync(secondArrival), "the second mirror is there too");

      // The close purges both, as ADR 0048 decides.
      await host.connection.agent.request(acp.methods.agent.session.close, {
        sessionId: session.sessionId
      });
      assert.equal(existsSync(firstArrival), false, "the close purges the first mirror");
      assert.equal(existsSync(secondArrival), false, "and the second");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);
