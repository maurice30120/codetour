import * as acp from "@agentclientprotocol/sdk";
import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createCodeTourAcpAgent,
  type CodeTourAcpAgentOptions
} from "../cli/acp/agent";

/**
 * The Host a test drives the ACP façade with: the repository's own ACP client,
 * connected in memory to the agent, standing in for an editor's agent panel.
 *
 * No fake Host and no stubbed SDK: every fact a test asserts through this
 * helper is something a Host observes on the wire — the options a session
 * announces, the content pushed into the panel, the client-side methods it is
 * or is not asked to serve. Two test files share it, so the shape of "the Host
 * saw a block" is written once (spec #428).
 */

/**
 * A real Git workspace holding the given Tour files, named by its physical
 * path.
 *
 * The façade resolves the workspace the Host names through `git rev-parse
 * --show-toplevel`, which reports the physical path: on macOS the temporary
 * directory is `/var/...` and Git answers `/private/var/...`. A test that
 * asserts an absolute location the Host was given therefore has to start from
 * the same spelling, so the root is resolved here once, as the other suites
 * that compare absolute paths already do.
 */
export function workspace(tours: Record<string, unknown>): string {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "codetour-acp-")));
  childProcess.spawnSync("git", [ "init", "-q" ], { cwd: root, encoding: "utf8" });
  mkdirSync(path.join(root, ".tours"));
  for (const [ file, tour ] of Object.entries(tours)) {
    writeFileSync(path.join(root, ".tours", file), JSON.stringify(tour));
  }
  return root;
}

export interface Host {
  connection: acp.ClientConnection;
  /** Every block the façade wrote, in arrival order. */
  blocks: string[];
  /**
   * Every follow location the façade wrote, in arrival order, as the tool call
   * that carried it.
   *
   * Collected on its own, never counted as a block: a follow location is the
   * one thing a Step change may add to the transcript besides its block, and a
   * test that wants to say "one block per Step" must still be able to.
   */
  follows: acp.ToolCall[];
  /**
   * Every command list the façade pushed, in arrival order, as the
   * `available_commands_update` that carried it.
   *
   * Collected on its own, never counted as a block: a command list is what the
   * Host offers the reader to type, not something the reader reads.
   */
  commandUpdates: acp.AvailableCommand[][];
  /**
   * Every option set the façade pushed, in arrival order, as the
   * `config_option_update` that carried it.
   *
   * Collected on its own: a selector refresh is what the Host's controls show,
   * not something the reader reads, but it is recorded in `order` so a test can
   * assert where a refresh landed among the blocks and locations.
   */
  configUpdates: acp.SessionConfigOption[][];
  /** What reached the panel, block or follow, in the order a reader scrolls it. */
  order: Array<"block" | "follow" | "config">;
  /**
   * Every thread name the façade stated, in arrival order.
   *
   * Collected on its own: a name is thread metadata, not transcript content, so
   * it never counts as a block and never enters `order`.
   */
  titles: string[];
  /** Every client-side method the façade asked this Host to serve. */
  asked: string[];
  /** Waits until at least `count` blocks have arrived, or the test times out. */
  waitForBlocks(count: number): Promise<void>;
  /** Waits until at least `count` follow locations have arrived. */
  waitForFollows(count: number): Promise<void>;
  /** Waits until at least `count` thread names have arrived. */
  waitForTitles(count: number): Promise<void>;
  /** Waits until at least `count` command lists have arrived. */
  waitForCommandUpdates(count: number): Promise<void>;
  /** Waits until at least `count` option sets have arrived. */
  waitForConfigUpdates(count: number): Promise<void>;
  /**
   * Waits until the façade has had its turn. A block is written after the
   * reply that confirmed the change, so "nothing more arrived" is only true
   * once the queue that would carry one has drained.
   */
  settle(): Promise<void>;
}

/** The real ACP client, connected in memory to the façade. */
export function connect(options: CodeTourAcpAgentOptions = {}): Host {
  const blocks: string[] = [];
  const follows: acp.ToolCall[] = [];
  const titles: string[] = [];
  const commandUpdates: acp.AvailableCommand[][] = [];
  const configUpdates: acp.SessionConfigOption[][] = [];
  const order: Array<"block" | "follow" | "config"> = [];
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
        order.push("block");
        for (const waiter of waiters.splice(0)) waiter();
      }
      // A follow location can only travel on a new tool call: an update for an
      // id this Host never saw is dropped, here and by Zed. So a row is
      // collected as the tool call it is, and the panel's order is recorded
      // across both kinds.
      if (update.sessionUpdate === "tool_call") {
        follows.push(update);
        order.push("follow");
        for (const waiter of waiters.splice(0)) waiter();
      }
      // The name of the thread a reader is looking at: the one update that
      // changes nothing in the transcript, collected apart from both.
      if (update.sessionUpdate === "session_info_update" && update.title) {
        titles.push(update.title);
        for (const waiter of waiters.splice(0)) waiter();
      }
      // A pushed command list replaces the one the Host holds: it is collected
      // as the notification it is, never read as panel content.
      if (update.sessionUpdate === "available_commands_update") {
        commandUpdates.push(update.availableCommands);
        for (const waiter of waiters.splice(0)) waiter();
      }
      // A pushed option set refreshes the Host's selectors: collected as the
      // notification it is, and placed in the panel's order so a test can see
      // where the refresh landed among blocks and locations.
      if (update.sessionUpdate === "config_option_update") {
        configUpdates.push(update.configOptions);
        order.push("config");
        for (const waiter of waiters.splice(0)) waiter();
      }
    })
    .connect(createCodeTourAcpAgent(options));
  const waitForBlocks = async (count: number): Promise<void> => {
    while (blocks.length < count) {
      await new Promise<void>(resolve => waiters.push(resolve));
    }
  };
  const waitForFollows = async (count: number): Promise<void> => {
    while (follows.length < count) {
      await new Promise<void>(resolve => waiters.push(resolve));
    }
  };
  const waitForTitles = async (count: number): Promise<void> => {
    while (titles.length < count) {
      await new Promise<void>(resolve => waiters.push(resolve));
    }
  };
  const waitForCommandUpdates = async (count: number): Promise<void> => {
    while (commandUpdates.length < count) {
      await new Promise<void>(resolve => waiters.push(resolve));
    }
  };
  const waitForConfigUpdates = async (count: number): Promise<void> => {
    while (configUpdates.length < count) {
      await new Promise<void>(resolve => waiters.push(resolve));
    }
  };
  const settle = async (): Promise<void> => {
    for (let turn = 0; turn < 3; turn++) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    await new Promise<void>(resolve => setTimeout(resolve, 20));
  };
  return {
    connection,
    blocks,
    follows,
    titles,
    waitForTitles,
    commandUpdates,
    configUpdates,
    order,
    asked,
    waitForBlocks,
    waitForFollows,
    waitForCommandUpdates,
    waitForConfigUpdates,
    settle
  };
}

/** The handshake a Host performs before it can open a session. */
export async function openSession(host: Host, cwd: string): Promise<acp.NewSessionResponse> {
  const initialized = await host.connection.agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: true }, session: { configOptions: {} } }
  });
  assert.equal(initialized.protocolVersion, acp.PROTOCOL_VERSION);
  return host.connection.agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
}

/** The values a plain select announces, in the order it announces them. */
export function optionsOf(option: acp.SessionConfigOption): { value: string; name: string }[] {
  assert.equal(option.type, "select", `the ${option.name} option is a select`);
  const options = (option as acp.SessionConfigSelect).options;
  assert.ok(Array.isArray(options), `the ${option.name} option lists plain options`);
  return options as { value: string; name: string }[];
}

/** The value a select announces as chosen. */
export function currentValueOf(option: acp.SessionConfigOption): string {
  assert.equal(option.type, "select", `the ${option.name} option is a select`);
  return (option as acp.SessionConfigSelect).currentValue;
}

/**
 * The labels of the Step selector in one announced option set, in the order
 * the Host shows them. The marks a label carries — ▶ the selection, ✓ a Step
 * whose Block was emitted, ○ a Step not yet read — are what ticket #441 adds.
 * Shared by the Host ACP test files, so the reading of an announced option
 * set is written once.
 */
export function stepLabelsOf(configOptions: acp.SessionConfigOption[]): string[] {
  const step = configOptions.find(option => option.id === "step");
  assert.ok(step, "the option set announces the Step selector");
  return optionsOf(step).map(option => option.name);
}
