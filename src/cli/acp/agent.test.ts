import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCodeTourAcpAgent } from "./agent";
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
  spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" });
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
}

/** The real ACP client, connected in memory to the façade. */
function connect(): Host {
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
    .connect(createCodeTourAcpAgent());
  const waitForBlocks = async (count: number): Promise<void> => {
    while (blocks.length < count) {
      await new Promise<void>(resolve => waiters.push(resolve));
    }
  };
  return { connection, blocks, asked, waitForBlocks };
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
