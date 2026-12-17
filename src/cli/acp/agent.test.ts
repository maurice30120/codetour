import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import * as childProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createCodeTourAcpAgent,
  type CodeTourAcpAgentOptions,
  type StepQuestion
} from "./agent";
import { emptyWorkspaceBlock } from "./block";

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

/** A real Git workspace holding the given Tour files. */
function workspace(tours: Record<string, unknown>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-"));
  childProcess.spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" });
  mkdirSync(path.join(root, ".tours"));
  for (const [file, tour] of Object.entries(tours)) {
    writeFileSync(path.join(root, ".tours", file), JSON.stringify(tour));
  }
  return root;
}

interface Host {
  connection: acp.ClientConnection;
  /** Every block the façade wrote, in arrival order. */
  blocks: string[];
  /** Every client-side method the façade asked this Host to serve. */
  asked: string[];
  /** Waits until at least `count` blocks have arrived, or the test times out. */
  waitForBlocks(count: number): Promise<void>;
  /**
   * Waits until the façade has had its turn. A block is written after the
   * reply that confirmed the change, so "nothing more arrived" is only true
   * once the queue that would carry one has drained.
   */
  settle(): Promise<void>;
}

/** The real ACP client, connected in memory to the façade. */
function connect(options: CodeTourAcpAgentOptions = {}): Host {
  const blocks: string[] = [];
  const asked: string[] = [];
  const waiters: Array<() => void> = [];
  const record = (method: string) => () => {
    asked.push(method);
    throw new acp.RequestError(-32601, "Choosing a Tour or a Step asks the Host for nothing.");
  };
  const connection = acp
    .client({ name: "host-in-memory" })
    .onRequest(acp.methods.client.fs.readTextFile, record("fs/read_text_file"))
    .onRequest(acp.methods.client.session.requestPermission, record("session/request_permission"))
    .onRequest(acp.methods.client.terminal.create, record("terminal/create"))
    .onNotification(acp.methods.client.session.update, context => {
      const update = context.params.update;
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
        blocks.push(update.content.text);
        for (const waiter of waiters.splice(0)) waiter();
      }
    })
    .connect(createCodeTourAcpAgent(options));
  const waitForBlocks = async (count: number): Promise<void> => {
    while (blocks.length < count) {
      await new Promise<void>(resolve => waiters.push(resolve));
    }
  };
  const settle = async (): Promise<void> => {
    for (let turn = 0; turn < 3; turn++) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    await new Promise<void>(resolve => setTimeout(resolve, 20));
  };
  return { connection, blocks, asked, waitForBlocks, settle };
}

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

/** The handshake a Host performs before it can open a session. */
async function openSession(host: Host, cwd: string): Promise<acp.NewSessionResponse> {
  const initialized = await host.connection.agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: true }, session: { configOptions: {} } }
  });
  assert.equal(initialized.protocolVersion, acp.PROTOCOL_VERSION);
  return host.connection.agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
}

/** The values a plain select announces, in the order it announces them. */
function optionsOf(option: acp.SessionConfigOption): { value: string; name: string }[] {
  assert.equal(option.type, "select", `the ${option.name} option is a select`);
  const options = (option as acp.SessionConfigSelect).options;
  assert.ok(Array.isArray(options), `the ${option.name} option lists plain options`);
  return options as { value: string; name: string }[];
}

/** The value a select announces as chosen. */
function currentValueOf(option: acp.SessionConfigOption): string {
  assert.equal(option.type, "select", `the ${option.name} option is a select`);
  return (option as acp.SessionConfigSelect).currentValue;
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

    // The two Steps this test moved to have a block each, written after the
    // reply that confirmed them: let both land before the panel closes, so the
    // test ends with nothing of the façade's still in flight.
    await host.waitForBlocks(2);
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
    } finally {
      process.chdir(agentDirectory);
      host.connection.close();
      rmSync(hostWorkspace, { recursive: true, force: true });
      rmSync(agentWorkspace, { recursive: true, force: true });
    }
  }
);

test(
  "a Step change writes its block into the panel, one per change and in reading order",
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

      // Opening a session selects the first Step, it does not change it: the
      // panel stays as empty as the reader left it.
      await host.settle();
      assert.deepEqual(host.blocks, [], "a session writes no block before the reader moves");

      // The first change: the Step's title, its position and its description,
      // with no prompt and no slash command in sight.
      await select("step", "1");
      await host.waitForBlocks(1);
      assert.equal(host.blocks[0], "## The reader\n\n2 / 3\n\nThe reader loop.");

      // Choosing the Step already being read changes nothing, so it writes
      // nothing: the next block is the next Step's, never a repeat.
      await select("step", "1");
      await select("step", "2");
      await host.waitForBlocks(2);
      assert.equal(host.blocks[1], "## Step 3\n\n3 / 3\n\nA Step with no title.");

      // Another Tour opens on its first Step, which is a change of Step: the
      // transcript continues with the new Tour's block, in order.
      const changes = optionsOf(tourOption).find(option => option.name === "Changes");
      assert.ok(changes, "the Tour selector offers Changes");
      await select("tour", changes.value);
      await host.waitForBlocks(3);
      assert.equal(host.blocks[2], "## The diff\n\n1 / 1\n\nThe change.");

      // One block per change, and nothing else: three changes, three blocks.
      await host.settle();
      assert.equal(host.blocks.length, 3, "one block per step change, and none for an unchanged selection");
      assert.deepEqual(host.asked, [], "writing a block asks the Host for nothing");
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
      await host.waitForBlocks(1);

      const block = host.blocks[0];
      assert.ok(block.startsWith("## Request lifecycle\n\n2 / 2\n\n"), `Expected the heading in:\n${block}`);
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

      // The whole Tour, step by step, then another Tour: the reading spec #428
      // asks for, driven the way a reader drives it — a selection at a time,
      // with no prompt, no slash command and no typing anywhere.
      const started = await childProcessesStartedBy(async () => {
        for (const value of ["1", "2", "0"]) await select("step", value);
        await select("tour", changes.value);
        await host.waitForBlocks(4);
      });

      // One block per change, in the order they were read: the transcript a
      // reader scrolls is the Tour they walked.
      assert.deepEqual(host.blocks, [
        "## The reader\n\n2 / 3\n\nThe reader loop.",
        "## Step 3\n\n3 / 3\n\nA Step with no title.",
        "## Introduction\n\n1 / 3\n\nWelcome.",
        "## The diff\n\n1 / 1\n\nThe change."
      ]);

      // No model was called: the seam #434 plugs the conversation responder
      // into was never reached, so no ACP Session was opened either.
      assert.deepEqual(questions, [], "reading a Tour asks no agent anything");

      // No permission was requested, no terminal was created and no file was
      // read on the Host's behalf.
      //
      // Git is the one child process a block may start: a Step that compares a
      // change reads its two commits to materialise the sides its Step Diff
      // Link opens (ticket #433). What the traversal must never reach is a
      // conversation — an ACP session, an agent process, a model — so the
      // assertion names the process it guards instead of all of them.
      assert.deepEqual(
        started.filter(process => !process.startsWith("git ")),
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
      await host.waitForBlocks(2);

      assert.equal(questions.length, 1, "one question, one answer");
      assert.equal(questions[0].tour.title, "Architecture", "the question is asked inside the chosen Tour");
      assert.equal(questions[0].stepIndex, 1, "and about the Step the session is reading");
      assert.equal(questions[0].text, "What is the gateway?", "in the reader's own words");
      assert.ok(path.isAbsolute(questions[0].workspace), "the workspace the Host opened");

      assert.equal(
        host.blocks[1],
        "The gateway is the first hop of the request.",
        "the answer is shown in the panel, through the route a block takes"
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
  "a Step that compares a change reaches the Host with its Step Diff Link first, and closing the Tour purges the mirror",
  { timeout: 30_000 },
  async () => {
    const { root, baseRef, ref } = changesWorkspaceWithCommits();
    const host = connect();
    try {
      const session = await openSession(host, root);
      // The Tour opens on its first Step, which compares nothing: a block with
      // no link. Moving to the Step that comments the change is what writes it.
      await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: session.sessionId,
        configId: "step",
        value: "1"
      });
      await host.waitForBlocks(1);

      const block = host.blocks[0];
      const first = block.split("\n")[0];
      // The link names the file and the two commits it compares, at the head.
      assert.match(first, /^\[Step Diff Link — src\/example\.ts: base `/);
      assert.ok(first.includes(baseRef.slice(0, 7)), `the base commit is named in: ${first}`);
      assert.ok(first.includes(ref.slice(0, 7)), `the arrival commit is named in: ${first}`);
      assert.equal(block.split("\n")[1], "Native diff: `codetour --internal-open-step-diff .tours/changes.tour 2`");
      // Its sides are the commits' snapshots, read back from the mirror.
      const target = first.slice(first.indexOf("](") + 2, -1);
      assert.ok(target.startsWith("zed://file/"), `Expected a Zed file URL in: ${target}`);
      const arrivalPath = target.slice("zed://file".length);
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
