import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import * as childProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { StepConversation, StepQuestion, StepSelection } from "./agent";
import { emptyWorkspaceBlock } from "./block";
import {
  connect,
  currentValueOf,
  openSession,
  optionsOf,
  workspace,
  type Host
} from "../../test/acpHost";
import {
  GATEWAY,
  hostFileTargetPath,
  hostFileTargets,
  linkTarget,
  readHostFileTarget
} from "../../test/codeLinkTargets";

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

    // Exactly two selectors: the Tour and the Step. No agent, no model, no
    // effort, and no modes list — a mode list would be a third selector.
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

    // The Steps are the chosen Tour's, labelled by position and title, with the
    // reader's own fallback for a Step that has no title.
    assert.deepEqual(
      optionsOf(stepOption).map(option => option.name),
      ["1/3 — Introduction", "2/3 — The reader", "3/3 — Step 3"]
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
      ["1/3 — Introduction", "2/3 — The reader", "3/3 — Step 3"]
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
      ["1/1 — The diff"],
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
        ["1/3 — Introduction", "2/3 — The reader", "3/3 — Step 3"],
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
        "## 1 / 3 — Introduction\n\nFirst visit.\n\nWelcome.\n\n---",
        "the panel opens on the Step the session selected"
      );

      // The first change: one heading carrying the position and the title,
      // the description, then the rule that ends the block — with no prompt
      // and no slash command in sight.
      await select("step", "1");
      await host.waitForBlocks(2);
      assert.equal(host.blocks[1], "## 2 / 3 — The reader\n\nFirst visit.\n\nThe reader loop.\n\n---");

      // Choosing the Step already being read changes nothing, so it writes
      // nothing: the next block is the next Step's, never a repeat.
      await select("step", "1");
      await select("step", "2");
      await host.waitForBlocks(3);
      assert.equal(host.blocks[2], "## 3 / 3 — Step 3\n\nFirst visit.\n\nA Step with no title.\n\n---");

      // Another Tour opens on its first Step, which is a change of Step: the
      // transcript continues with the new Tour's block, in order.
      const changes = optionsOf(tourOption).find(option => option.name === "Changes");
      assert.ok(changes, "the Tour selector offers Changes");
      await select("tour", changes.value);
      await host.waitForBlocks(4);
      assert.equal(host.blocks[3], "## 1 / 1 — The diff\n\nFirst visit.\n\nThe change.\n\n---");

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

test(
  "a Step Block resolves its code links on the wire and preserves what is not a workspace file",
  { timeout: 30_000 },
  async () => {
    // A Step that describes itself the way a real Tour does: a diagram the
    // Host draws rather than CodeTour, a local image no Host could read for
    // itself, and code links — one naming a file of the workspace with a
    // declared position, one external, one anchor, one whose target is missing.
    const DIAGRAM = ["flowchart TD", "    Client --> Gateway"].join("\n");
    const TINY_PNG = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lO0AAAAASUVORK5CYII=",
      "base64"
    );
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
              "![Architecture](images/tiny.png)",
              "",
              "See [the gateway](src/gateway.ts#L12), [the docs](https://example.com/docs),",
              "[the top](#top) and [the ghost](src/ghost.ts)."
            ].join("\n")
          }
        ]
      }
    });
    // The file the code link names, and the image the description references.
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src", "gateway.ts"), GATEWAY);
    mkdirSync(path.join(root, "images"));
    writeFileSync(path.join(root, "images", "tiny.png"), TINY_PNG);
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
      assert.ok(block.startsWith("## 2 / 2 — Request lifecycle\n\nFirst visit.\n\n"), `Expected the heading in:\n${block}`);

      // The Mermaid fence reaches the Host as the author wrote it, and the
      // local image is still resolved against the workspace.
      assert.ok(
        block.includes("```mermaid\n" + DIAGRAM + "\n```"),
        `Expected the author's fenced source, for the Host to draw, in:\n${block}`
      );
      assert.ok(!block.includes("data:image/svg+xml"), "CodeTour draws nothing on this surface");
      assert.ok(
        block.includes("![Architecture](data:image/png;base64," + TINY_PNG.toString("base64") + ")"),
        `Expected the local image resolved against the workspace in:\n${block}`
      );

      // The code link is resolved to the Host file URL of the file it names,
      // with its declared position in the agent panel's `#L…` form, read back
      // the way the panel's file handler decodes it (ticket #448).
      const target = linkTarget(block, "the gateway");
      assert.ok(target.startsWith("file://"), `Expected a Host file URL in:\n${block}`);
      assert.ok(target.endsWith("#L12"), `Expected the declared position in: ${target}`);
      assert.equal(readHostFileTarget(target), GATEWAY, "the click opens the file the author named");
      assert.equal(
        readHostFileTarget(target).split("\n")[11],
        "export const gateway = \"hop\";",
        "the click opens it at the declared line"
      );

      // External links, anchors and a missing target reach the Host exactly as
      // the author wrote them, and no target claims the missing file: the one
      // Host file URL in the block is the gateway's.
      assert.ok(
        block.includes("[the docs](https://example.com/docs)"),
        `Expected the external link as written in:\n${block}`
      );
      assert.ok(block.includes("[the top](#top)"), `Expected the anchor as written in:\n${block}`);
      assert.ok(
        block.includes("[the ghost](src/ghost.ts)"),
        `Expected the missing target as written in:\n${block}`
      );
      const targets = hostFileTargets(block);
      assert.equal(targets.length, 1, `Expected exactly one resolved code link in:\n${block}`);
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
        "## 1 / 3 — Introduction\n\nFirst visit.\n\nWelcome.\n\n---",
        "## 2 / 3 — The reader\n\nFirst visit.\n\nThe reader loop.\n\n---",
        "## 3 / 3 — Step 3\n\nFirst visit.\n\nA Step with no title.\n\n---",
        "## 1 / 3 — Introduction\n\nFirst visit.\n\nWelcome.\n\n---",
        "## 1 / 1 — The diff\n\nFirst visit.\n\nThe change.\n\n---"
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
  "a conversation plugged in adds no selector: the session still announces exactly the Tour and the Step",
  { timeout: 30_000 },
  async () => {
    // The seam #434 plugs the responder into, held to one thing: a conversation
    // that answers questions changes nothing a Host may choose. The Tour and
    // the Step are the two selectors ADR 0046 defines, and no agent, no model
    // and no effort is announced beside them.
    const host = connect({
      conversation: { ask: async () => "An answer." }
    });
    const root = workspace({ "architecture.tour": ARCHITECTURE });
    try {
      const session = await openSession(host, root);
      assert.deepEqual(
        session.configOptions?.map(option => option.id),
        [ "tour", "step" ],
        "a conversation adds no selector to the two a session announces"
      );
      assert.equal(session.modes, undefined, "no mode list is announced either");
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
  "a Step that compares a change reaches the Host with its Step Diff Link first, and closing the Tour purges the mirror",
  { timeout: 30_000 },
  async () => {
    const { root, baseRef, ref } = changesWorkspaceWithCommits();
    const host = connect();
    try {
      const session = await openSession(host, root);
      // The Tour opens on its first Step, which compares nothing: the block the
      // session writes on opening carries no link. Moving to the Step that
      // comments the change is what writes one.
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

      const block = host.blocks[1];
      const first = block.split("\n")[0];
      // The link names the file and the two commits it compares, at the head.
      assert.match(first, /^\[Step Diff Link — src\/example\.ts: base `/);
      assert.ok(first.includes(baseRef.slice(0, 7)), `the base commit is named in: ${first}`);
      assert.ok(first.includes(ref.slice(0, 7)), `the arrival commit is named in: ${first}`);
      assert.equal(block.split("\n")[1], "Native diff: `codetour --internal-open-step-diff .tours/changes.tour 2`");
      // Its sides are the commits' snapshots, read back from the mirror
      // through the target the agent panel's file handler would decode (ticket #448).
      const target = first.slice(first.indexOf("](") + 2, -1);
      const arrivalPath = hostFileTargetPath(target);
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
  "a session that opens on a Step comparing a change writes its link, and moves nothing",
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
      assert.match(
        lines[0],
        new RegExp(
          "^\\[Step Diff Link — src/example\\.ts: base `" + baseRef.slice(0, 7) +
            "` → arrival `" + ref.slice(0, 7) + "`\\]\\("
        ),
        `Expected the Step Diff Link at the head of the opening block in:\n${host.blocks[0]}`
      );
      assert.equal(
        lines[1],
        "Native diff: `codetour --internal-open-step-diff .tours/changes.tour 1`",
        "the command names the Step the session opened on"
      );
      // The link heads the block and nothing behind it moves: the heading that
      // carries the position and the title, the description, then the rule,
      // exactly as a change writes them.
      assert.ok(
        host.blocks[0].includes("\n\n## 1 / 1 — The rule\n\nFirst visit.\n\nThe rule changed.\n\n---"),
        `Expected the Step's heading, description and rule after the link in:\n${host.blocks[0]}`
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
 * What a panel holds of a reading, as the one seam the CLI plugs in — and
 * nothing more.
 *
 * The tests below are about what the façade does *around* a conversation: it
 * names the thread the reading lives in, states whether a Step is a first visit
 * or a return, and leaves every exchange to the conversation engine. So the port
 * is a double of that seam alone: it answers from memory, keeps one store per
 * Host Session, per Tour and per Step, and reports each exchange's completed
 * state. `interruptLast` records the state after an interruption so the
 * façade's no-completed-exchange line is tested here too; actual mid-prompt
 * timing and failed exchanges are covered against the shipped
 * `StepConversations` engine in `conversation.test.ts` (ADR 0049, ADR 0053).
 * No agent, no process and no session is anywhere in it — which is what makes
 * "a change of Step asks no model" observable from here.
 */
function readingDouble(): {
  port: StepConversation;
  asked: string[];
  interruptLast(hostSession: string, tourId: string, stepIndex: number): void;
} {
  const asked: string[] = [];
  /** The exchanges of one conversation, counted per Host Session, Tour and Step. */
  const conversations = new Map<string, { completed: boolean }[]>();
  const keyOfIds = (hostSession: string, tourId: string, stepIndex: number): string =>
    JSON.stringify([ hostSession, tourId, stepIndex ]);
  const keyOf = (selection: StepSelection): string =>
    keyOfIds(selection.hostSession, selection.tour.id, selection.stepIndex);
  return {
    asked,
    interruptLast(hostSession, tourId, stepIndex) {
      const exchanges = conversations.get(keyOfIds(hostSession, tourId, stepIndex));
      if (!exchanges || exchanges.length === 0) {
        throw new Error("No exchange to interrupt");
      }
      exchanges[exchanges.length - 1].completed = false;
    },
    port: {
      async ask(question) {
        asked.push(question.text);
        const key = keyOf(question);
        const exchanges = conversations.get(key) ?? [];
        exchanges.push({ completed: true });
        conversations.set(key, exchanges);
        return "PAPILLON";
      },
      status(selection) {
        const exchanges = conversations.get(keyOf(selection)) ?? [];
        return {
          visited: exchanges.length > 0,
          completed: exchanges.filter(exchange => exchange.completed).length
        };
      }
    }
  };
}

/** One selection of the Tour the reader is walking. */
function chooseTour(
  host: Host,
  sessionId: string,
  value: string
): Promise<acp.SetSessionConfigOptionResponse> {
  return host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
    sessionId,
    configId: "tour",
    value
  });
}

/** One selection of the Step the reader is walking. */
function chooseStep(
  host: Host,
  sessionId: string,
  value: string
): Promise<acp.SetSessionConfigOptionResponse> {
  return host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
    sessionId,
    configId: "step",
    value
  });
}

/** One question, asked the only way a reader asks one: a prompt turn. */
function askStep(host: Host, sessionId: string, text: string): Promise<acp.PromptResponse> {
  return host.connection.agent.request(acp.methods.agent.session.prompt, {
    sessionId,
    prompt: [ { type: "text", text } ]
  });
}

/** The heading of every block the panel received, in arrival order. */
function headings(host: Host): string[] {
  return host.blocks.map(block => block.split("\n")[0]);
}

/**
 * The panel cannot hold a thread per Step, so it names the one it holds.
 *
 * ACP lets an agent write into a session and never open one: `session/new`,
 * `session/load` and `session/fork` are the client's requests, and a Host drops
 * an update naming a session it did not open. Zed 1.33.0 is no exception, so a
 * change of Step sends a new thread name instead (ADR 0053) — whether Zed draws
 * it remains a rendering check — and opening a session sends the first name
 * before the reader could have scrolled anywhere.
 */
test("a session names its thread after the Step it opens on", { timeout: 30_000 }, async () => {
  const root = workspace({ "architecture.tour": ARCHITECTURE });
  const reading = readingDouble();
  const host = connect({ conversation: reading.port });
  try {
    const session = await openSession(host, root);
    await host.waitForTitles(1);

    // Position first, then the title through the selector's own `stepLabel`,
    // then the Tour: a narrow tab truncates the tail and keeps the position.
    assert.deepEqual(
      host.titles,
      ["1/3 — Introduction · Architecture"],
      "the thread is named after the Step the session opened on"
    );

    await host.waitForBlocks(1);
    assert.equal(host.blocks[0], "## 1 / 3 — Introduction\n\nFirst visit.\n\nWelcome.\n\n---");

    // A name is thread metadata, not transcript content: it adds no block, and
    // it asks the Host for nothing it would have to serve.
    assert.deepEqual(host.order, ["block"], "naming the thread writes no entry");
    assert.deepEqual(host.asked, []);
    assert.equal(reading.asked.length, 0, "opening a session asks no agent anything");
    assert.equal(session.configOptions?.length, 2, "both selectors survive the naming");
  } finally {
    host.connection.close();
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A selection that keeps the reader where they were writes nothing at all.
 *
 * The panel holds one thread, so a repeated click could pile a second name and a
 * second block onto the same Step and read as if the reading had moved. It has
 * not: the selection answered is the one already displayed (ADR 0047), and the
 * thread's name is part of what a change writes, not of what a reply refreshes.
 */
test(
  "a selection that keeps the reader where they are names nothing and writes nothing",
  { timeout: 30_000 },
  async () => {
    const root = workspace({ "architecture.tour": ARCHITECTURE, "changes.tour": CHANGES });
    const host = connect({ conversation: readingDouble().port });
    try {
      const session = await openSession(host, root);
      await host.waitForTitles(1);
      await host.waitForBlocks(1);
      const [ tourOption ] = session.configOptions!;

      // The Step already being read, then the Tour already being walked: two
      // selections, no movement.
      await chooseStep(host, session.sessionId, currentValueOf(session.configOptions![1]));
      await chooseTour(host, session.sessionId, currentValueOf(tourOption) as string);
      await host.settle();

      assert.equal(host.titles.length, 1, "the thread keeps the name of the Step it opened on");
      assert.equal(host.blocks.length, 1, "a repeated click adds no block");
      assert.deepEqual(host.asked, []);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

/**
 * Coming back to a Step is the case the one-thread panel had to make legible: a
 * reader who asked something on the first Step, walked to the second and came
 * back must see that they are back, and that what they asked is still there.
 *
 * The block of the return says both, the thread is renamed after the Step it is
 * on, and neither the exchanges nor the Step Context are reprinted: the thread
 * already holds the discussion, and the conversation engine already holds the
 * history it will replay (ADR 0042, ADR 0053).
 */
test(
  "coming back to a Step names it again and says what the reader will find",
  { timeout: 30_000 },
  async () => {
    const root = workspace({ "architecture.tour": ARCHITECTURE });
    const reading = readingDouble();
    const host = connect({ conversation: reading.port });
    try {
      const session = await openSession(host, root);
      await host.waitForBlocks(1);

      // The question of the test the reader ran by hand: the memory it proves
      // is the memory a return must not reprint to keep.
      const QUESTION = "Mémorise le mot PAPILLON et réponds juste OK";
      await askStep(host, session.sessionId, QUESTION);
      await host.waitForBlocks(2);
      assert.equal(host.blocks[1], "PAPILLON", "one answer, written as one block");

      // Step 1 → Step 2 → back to Step 1.
      await chooseStep(host, session.sessionId, "1");
      await host.waitForBlocks(3);
      await host.waitForTitles(2);
      await chooseStep(host, session.sessionId, "0");
      await host.waitForBlocks(4);
      await host.waitForTitles(3);

      assert.deepEqual(
        host.titles,
        [
          "1/3 — Introduction · Architecture",
          "2/3 — The reader · Architecture",
          "1/3 — Introduction · Architecture"
        ],
        "the thread says where the reading is, the way back included"
      );
      assert.ok(
        host.blocks[3].includes(
          "## 1 / 3 — Introduction\n\nBack on this Step — 1 completed exchange.\n\n"
        ),
        `Expected the return and its exchange under the heading in:\n${host.blocks[3]}`
      );

      // The discussion is neither copied into the block nor reopened: the
      // thread keeps what it showed, and the engine keeps what it replays.
      assert.equal(
        host.blocks.filter(block => block === "PAPILLON").length,
        1,
        "the answer is never written a second time"
      );
      assert.deepEqual(reading.asked, [QUESTION], "a return asks no agent anything");
      assert.deepEqual(host.asked, [], "and asks the Host for nothing either");
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

test("a return after an interrupted exchange states no completed exchange", { timeout: 30_000 }, async () => {
  const root = workspace({ "architecture.tour": ARCHITECTURE });
  const reading = readingDouble();
  const host = connect({ conversation: reading.port });
  try {
    const session = await openSession(host, root);
    await host.waitForBlocks(1);
    await askStep(host, session.sessionId, "Question interrupted before completion");
    await host.waitForBlocks(2);

    // The double records the engine state after interruption; the real
    // mid-prompt timing is covered in conversation.test.ts.
    const tourId = String(session.configOptions![0].currentValue);
    reading.interruptLast(session.sessionId, tourId, 0);
    await chooseStep(host, session.sessionId, "1");
    await host.waitForBlocks(3);
    await chooseStep(host, session.sessionId, "0");
    await host.waitForBlocks(4);

    assert.ok(
      host.blocks[3].includes("Back on this Step — no completed exchange."),
      `Expected the interrupted exchange to be excluded in:\n${host.blocks[3]}`
    );
    assert.deepEqual(reading.asked, ["Question interrupted before completion"]);
  } finally {
    host.connection.close();
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A reader who flicks through the Step selector faster than the panel can paint
 * still reads the Tour in the order they walked it.
 *
 * Every change is answered before the next one is read, so each write belongs to
 * one selection, and the queue that writes them is per session: the names and
 * the blocks arrive in the order the clicks were made, and every name belongs to
 * the block that follows it (ADR 0047).
 */
test(
  "rapid changes name the thread and write a block each, in the order they were made",
  { timeout: 30_000 },
  async () => {
    const root = workspace({ "architecture.tour": ARCHITECTURE });
    const host = connect({ conversation: readingDouble().port });
    try {
      const session = await openSession(host, root);
      await host.waitForTitles(1);
      await host.waitForBlocks(1);

      // Three selections without waiting for any of them to be painted.
      await Promise.all([
        chooseStep(host, session.sessionId, "1"),
        chooseStep(host, session.sessionId, "2"),
        chooseStep(host, session.sessionId, "0")
      ]);
      await host.waitForTitles(4);
      await host.waitForBlocks(4);

      assert.deepEqual(host.titles, [
        "1/3 — Introduction · Architecture",
        "2/3 — The reader · Architecture",
        "3/3 — Step 3 · Architecture",
        "1/3 — Introduction · Architecture"
      ]);
      assert.deepEqual(headings(host), [
        "## 1 / 3 — Introduction",
        "## 2 / 3 — The reader",
        "## 3 / 3 — Step 3",
        "## 1 / 3 — Introduction"
      ]);

      // Nothing was written behind the last click: one name and one block per
      // change, and no more.
      await host.settle();
      assert.equal(host.titles.length, 4, "one name per change");
      assert.equal(host.blocks.length, 4, "one block per change");
      assert.deepEqual(host.asked, []);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

/**
 * Two Tours are two readings, and the thread says which one it is reading.
 *
 * A conversation's key is the Tour's identity and the Step's position, never the
 * title (ADR 0049): so a Step of another Tour is a first visit even when the
 * same position was answered in the Tour before it, and coming back to the first
 * Tour finds the exchanges that Tour kept.
 */
test(
  "two Tours read as two readings, and the thread names the one it is on",
  { timeout: 30_000 },
  async () => {
    const root = workspace({ "architecture.tour": ARCHITECTURE, "changes.tour": CHANGES });
    const host = connect({ conversation: readingDouble().port });
    try {
      const session = await openSession(host, root);
      await host.waitForBlocks(1);
      const [ tourOption ] = session.configOptions!;
      const changes = optionsOf(tourOption).find(option => option.name === "Changes");
      const architecture = optionsOf(tourOption).find(option => option.name === "Architecture");
      assert.ok(changes && architecture, "the Tour selector offers both Tours");

      await askStep(host, session.sessionId, "Mémorise le mot PAPILLON et réponds juste OK");
      await host.waitForBlocks(2);

      // Another Tour opens on its own first Step, and states a first visit: the
      // position answered in the Tour before it is not this Tour's exchange.
      await chooseTour(host, session.sessionId, changes.value);
      await host.waitForBlocks(3);
      await host.waitForTitles(2);
      assert.equal(host.titles[1], "1/1 — The diff · Changes");
      assert.ok(
        host.blocks[2].includes("## 1 / 1 — The diff\n\nFirst visit.\n\n"),
        `Expected another Tour's first Step to open as a first visit in:\n${host.blocks[2]}`
      );

      // Back to the first Tour, which opens on its first Step: that Step was
      // answered, and the return says so.
      await chooseTour(host, session.sessionId, architecture.value);
      await host.waitForBlocks(4);
      await host.waitForTitles(3);
      assert.equal(host.titles[2], "1/3 — Introduction · Architecture");
      assert.ok(
        host.blocks[3].includes("Back on this Step — 1 completed exchange."),
        `Expected the first Tour's exchanges to survive the other Tour in:\n${host.blocks[3]}`
      );
      assert.deepEqual(host.asked, []);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);

/**
 * Two panels on one project are two readings of it.
 *
 * A conversation belongs to a Host Session, not to a workspace (ADR 0049): the
 * same Step, in the same file, answered in one panel, is a first visit in the
 * other — and the thread each panel holds is named after that Step either way,
 * because the name is the panel's and not the workspace's.
 */
test(
  "two Host Sessions on one project read the same Step with their own exchanges",
  { timeout: 30_000 },
  async () => {
    const root = workspace({ "architecture.tour": ARCHITECTURE });
    const host = connect({ conversation: readingDouble().port });
    try {
      const first = await openSession(host, root);
      const second = await openSession(host, root);
      await host.waitForBlocks(2);
      await host.waitForTitles(2);
      assert.deepEqual(
        host.titles,
        ["1/3 — Introduction · Architecture", "1/3 — Introduction · Architecture"],
        "each panel names its own thread"
      );

      await askStep(host, first.sessionId, "Mémorise le mot PAPILLON et réponds juste OK");
      await host.waitForBlocks(3);

      // The second panel walks the same Step and finds nothing of the first's.
      await chooseStep(host, second.sessionId, "1");
      await host.waitForBlocks(4);
      await chooseStep(host, second.sessionId, "0");
      await host.waitForBlocks(5);
      assert.ok(
        host.blocks[3].includes("First visit."),
        `Expected the second panel's Step to be a first visit in:\n${host.blocks[3]}`
      );
      assert.ok(
        host.blocks[4].includes("## 1 / 3 — Introduction\n\nFirst visit.\n\n"),
        `Expected the second panel's return to promise no exchange in:\n${host.blocks[4]}`
      );

      // The first panel walks the same two selections and finds its own.
      await chooseStep(host, first.sessionId, "1");
      await host.waitForBlocks(6);
      await chooseStep(host, first.sessionId, "0");
      await host.waitForBlocks(7);
      assert.ok(
        host.blocks[6].includes("Back on this Step — 1 completed exchange."),
        `Expected the first panel's return to state its exchange in:\n${host.blocks[6]}`
      );
      assert.deepEqual(host.asked, []);
    } finally {
      host.connection.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
);
