import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";
import { recordsOf } from "../../test/fakeAgentJournal";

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
    // here, and in a Host it would not. Which agent answers is the machine's own
    // business: the profile is announced when this machine holds one that can
    // answer, and absent when it holds none (ADR 0051), so the pair a Host always
    // gets is what this test names.
    const ids = session.configOptions?.map(option => option.id) ?? [];
    assert.deepEqual(ids.slice(0, 2), ["tour", "step"], "the session announces the Tour and the Step");
    assert.ok(
      ids.length === 2 || (ids.length === 3 && ids[2] === "agent"),
      `Expected the Tour, the Step and at most the agent that answers, got ${JSON.stringify(ids)}`
    );
    // Standard output is the wire, so a diagnostic is written to standard
    // error, and a healthy session writes none of its own. What this can see
    // there is the probed agent's: an ACP agent's standard error is inherited
    // from its parent (`acpAgentProcess`), which is how the agent's own noise
    // stays off the wire without this command buffering it.
    assert.ok(
      !diagnostics().includes("CodeTour:"),
      `Expected no CodeTour diagnostic in:\n${diagnostics()}`
    );
  } finally {
    // The Host closes the channel; the agent owns nothing to keep alive.
    connection.close();
    child.stdin!.end();
  }
  assert.equal(await exitOf(child), 0, "the agent exits once the channel is closed");
  child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

/** The fake ACP agent the package ships as its test double, as a real child process. */
const fakeAgent = path.join(
  path.dirname(require.resolve("codetour-agent-management")),
  "fakeAcpAgent.js"
);

test(
  "codetour acp serve answers a question with the agent the catalogue chose",
  { timeout: 120_000 },
  async () => {
    const root = workspace();
    const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-serve-agent-"));
    const log = path.join(agentHome, "agent.log");
    // The Host names the workspace; the machine names the agent, through the
    // escape hatch the terminal reader already has (ADR 0033). Everything
    // between them is the shipped path: the catalogue, the Agent Controller and
    // the ACP Session a Step's question opens.
    const child = spawn(process.execPath, [cli, "acp", "serve"], {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        CODETOUR_ACP_COMMAND: process.execPath,
        CODETOUR_ACP_ARGS: fakeAgent + " " + log
      }
    });
    const diagnostics = collect(child.stderr!);
    const blocks: string[] = [];
    const connection = acp
      .client({ name: "host" })
      .onNotification(acp.methods.client.session.update, context => {
        const update = context.params.update;
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          blocks.push(update.content.text);
        }
      })
      .connect(
        acp.ndJsonStream(
          Writable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>,
          Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>
        )
      );
    try {
      await connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: true }, session: { configOptions: {} } }
      });
      const session = await connection.agent.request(acp.methods.agent.session.new, {
        cwd: root,
        mcpServers: []
      });

      // A conversation wired in adds the one selector it is about: the agent that
      // answers. The escape hatch declares a single profile, so that profile is
      // what the Host is offered — and no model and no mode list beside it
      // (ADR 0051).
      assert.deepEqual(
        session.configOptions?.map(option => option.id),
        ["tour", "step", "agent"],
        "the answering agent is the one selector a conversation adds"
      );
      const answering = session.configOptions![2] as acp.SessionConfigSelect;
      assert.equal(answering.currentValue, "custom", "the profile the escape hatch declares is the one named");
      assert.equal(session.modes, undefined, "no mode list is announced either");

      // The panel's input field, on the Step the session opened on: the shipped
      // command answers, where it used to refuse every question.
      const answered = await connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "What is this Step about?" }]
      });
      assert.equal(answered.stopReason, "end_turn", "the shipped command answers the question");

      // The Step the session opened on, then the answer it was given.
      const deadline = Date.now() + 10_000;
      while (blocks.length < 2 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.deepEqual(
        blocks,
        [ "## 1 / 2 — Introduction\n\nWelcome.\n\n---", "Tour answer, part two." ],
        "the Step the session opened on and the answer both reach the panel"
      );

      // The question was grounded in the Step the reader is on, over the wire
      // the Host opened.
      const prompts = recordsOf(log).filter(record => record.method === "session/prompt");
      assert.equal(prompts.length, 1, "one question, one prompt to the agent");
      const sent = ((prompts[0].params as { prompt?: acp.ContentBlock[] })?.prompt ?? [])
        .flatMap(block => (block.type === "text" ? [ block.text ] : []))
        .join("\n");
      assert.ok(sent.includes("Description: Welcome."), `Expected the Step's description in:\n${sent}`);
      assert.ok(sent.endsWith("What is this Step about?"), "the question comes last");

      assert.equal(diagnostics(), "", "a healthy session writes no diagnostic");
    } finally {
      connection.close();
      child.stdin!.end();
    }
    // The conversation's agent is released with the channel: were it not, the
    // command would keep the host's terminal open forever.
    assert.equal(await exitOf(child), 0, "the agent exits once the channel is closed");
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
    rmSync(agentHome, { recursive: true, force: true });
  }
);
