import * as acp from "@agentclientprotocol/sdk";
import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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

/** A real Git workspace holding the given Tour files. */
export function workspace(tours: Record<string, unknown>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-"));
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
export function connect(options: CodeTourAcpAgentOptions = {}): Host {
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
