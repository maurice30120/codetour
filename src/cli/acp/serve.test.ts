import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";

/**
 * `codetour acp serve`, launched the way a Host launches it: the shipped CLI
 * bundle, a pipe pair, and no argument beyond the subcommand.
 *
 * The in-memory test (agent.test.ts) proves the protocol's content; this one
 * proves the command a Host actually runs — that the subcommand exists in
 * dist/cli.js, that standard output carries protocol bytes and nothing else,
 * and that the agent goes away when its Host closes the channel.
 */

/** The bundle the standalone archive ships: `dist/cli.js`. */
const cli = path.resolve(__dirname, "../../../cli.js");

/** A real Git workspace with one Tour, as a Host would open it. */
function workspace(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-serve-"));
  spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" });
  mkdirSync(path.join(root, ".tours"));
  writeFileSync(
    path.join(root, ".tours", "architecture.tour"),
    JSON.stringify({
      title: "Architecture",
      steps: [
        { title: "Introduction", description: "Welcome." },
        { title: "The reader", description: "The reader loop." }
      ]
    })
  );
  return root;
}

/** Reads a child process's standard error while its standard output is the wire. */
function collect(stream: NodeJS.ReadableStream): () => string {
  let text = "";
  stream.setEncoding("utf8");
  stream.on("data", chunk => {
    text += chunk;
  });
  return () => text;
}

/** The exit code of a child, under a deadline: a hung agent fails one test. */
function exitOf(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("the agent did not exit when its Host closed the channel")),
      15_000
    );
    child.once("exit", code => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

test("codetour acp serve answers a Host on the standard channel", { timeout: 60_000 }, async () => {
  const root = workspace();
  const child = spawn(process.execPath, [cli, "acp", "serve"], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"]
  });
  const diagnostics = collect(child.stderr!);
  const connection = acp.client({ name: "host" }).connect(
    acp.ndJsonStream(
      Writable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>
    )
  );
  try {
    const initialized = await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: true }, session: { configOptions: {} } }
    });
    // The subcommand is an ACP agent, and the pinned protocol is the one it
    // speaks.
    assert.equal(initialized.protocolVersion, acp.PROTOCOL_VERSION);
    assert.equal(initialized.agentInfo?.name, "codetour");

    const session = await connection.agent.request(acp.methods.agent.session.new, {
      cwd: root,
      mcpServers: []
    });
    // The workspace this session serves is the one the Host named, so its Tour
    // is the one it announces — the agent process ran in the same directory
    // here, and in a Host it would not.
    assert.deepEqual(
      session.configOptions?.map(option => option.id),
      ["tour", "step"],
      "the session announces the Tour and the Step, and nothing else"
    );
    assert.equal(diagnostics(), "", "a healthy session writes no diagnostic");
  } finally {
    // The Host closes the channel; the agent owns nothing to keep alive.
    connection.close();
    child.stdin!.end();
  }
  assert.equal(await exitOf(child), 0, "the agent exits once the channel is closed");
  child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});
