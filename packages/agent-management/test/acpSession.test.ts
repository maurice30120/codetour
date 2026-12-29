import { test } from "node:test";
import * as assert from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import * as acp from "@agentclientprotocol/sdk";

import type { AcpAgentEntry } from "../src/acpAgentProcess";
import { spawnAcpAgent } from "../src/acpAgentProcess";
import { openAskSession } from "../src/acpSession";
import { CODETOUR_GRAPHICAL_MCP_SERVER_NAME } from "../src/mcpServerGuard";

/**
 * Session-layer tests drive a deterministic fake ACP agent at the real
 * transport boundary: the fake agent runs as a separate process speaking
 * ACP over NDJSON stdio, exactly like the installed Vibe entry does, and
 * records every request it receives so tests can assert on the wire.
 */

interface FakeAgentLogRecord {
  method: string;
  params?: Record<string, unknown>;
  outcome?: string;
  refused?: { code: number; message: string };
  error?: string;
  content?: string;
}

const fakeAgentScript = path.join(__dirname, "..", "src", "fakeAcpAgent.js");

function fakeAgentEntry(logPath: string, behavior?: string): AcpAgentEntry {
  return {
    command: process.execPath,
    args: behavior
      ? [fakeAgentScript, logPath, behavior]
      : [fakeAgentScript, logPath],
    cwd: process.cwd()
  };
}

function readLog(logPath: string): FakeAgentLogRecord[] {
  try {
    return readFileSync(logPath, "utf8")
      .split("\n")
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line) as FakeAgentLogRecord);
  } catch {
    return [];
  }
}

async function waitForLog(
  logPath: string,
  predicate: (records: FakeAgentLogRecord[]) => boolean
): Promise<FakeAgentLogRecord[]> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const records = readLog(logPath);
    if (predicate(records)) {
      return records;
    }
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for the fake agent log");
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function createWorkspace(): { workspace: string; cleanup: () => Promise<void> } {
  const workspace = mkdtempSync(path.join(tmpdir(), "codetour-acp-"));
  writeFileSync(
    path.join(workspace, "anchor.js"),
    "const first = 1;\nconst second = 2;\n"
  );
  return {
    workspace,
    cleanup: async () => {
      await rm(workspace, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100
      });
    }
  };
}

test("an Ask mode is also selected by name when its id differs", async () => {
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath, "ask-mode-by-name"));
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace
    });
    try {
      // The agent names its Ask mode "Ask" but identifies it as "qa": the
      // session must still select it and allow prompting against that id.
      assert.equal(session.modeId, "qa");
      const outcome = await session.prompt("Question", {
        filePath: "src/anchor.js",
        description: "Two constants",
        code: "const first = 1;"
      });
      assert.equal(outcome.stopReason, "end_turn");

      const records = await waitForLog(logPath, found =>
        found.some(record => record.method === "session/set_mode")
      );
      const setMode = records.find(
        record => record.method === "session/set_mode"
      );
      assert.equal((setMode!.params as { modeId: string }).modeId, "qa");
    } finally {
      await session.close();
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});

test("a mode change away from Ask is detected and the next question is refused", async () => {
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath, "mode-drift"));
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace
    });
    try {
      assert.equal(session.modeId, "ask");
      const context = {
        filePath: "src/anchor.js",
        description: "Two constants",
        code: "const first = 1;"
      };

      const outcome = await session.prompt("Question", context);
      assert.equal(outcome.stopReason, "end_turn");
      assert.equal(outcome.message, "Answered from Edit mode.");

      // The drift was tracked from the agent's own mode update, so the
      // session refuses to prompt outside Ask even though it never saw a
      // set_mode request.
      assert.equal(session.modeId, "edit");
      await assert.rejects(
        session.prompt("Another question", context),
        /only prompts in Ask mode/
      );
    } finally {
      await session.close();
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});

test("a session refuses to open without an Ask mode", async () => {
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath, "no-ask-mode"));
  try {
    await assert.rejects(
      openAskSession({ agentProfileName: "Copilot", transport: agent, cwd: workspace.workspace }),
      /does not offer an Ask mode/
    );
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});

test("a session fails fast when the ACP entry exits at launch", async () => {
  const workspace = createWorkspace();
  try {
    const agent = spawnAcpAgent({
      command: process.execPath,
      args: ["-e", "process.exit(1)"],
      cwd: workspace.workspace
    });
    try {
      await assert.rejects(
        openAskSession({ agentProfileName: "Copilot", transport: agent, cwd: workspace.workspace }),
        /before the session could start|ENOENT/
      );
    } finally {
      await agent.dispose();
    }
  } finally {
    await workspace.cleanup();
  }
});

test("closing the session interrupts the in-flight turn and releases the agent process", async () => {
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath, "slow"));
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace
    });
    const outcomePromise = session.prompt("A slow question", {
      filePath: "src/anchor.js",
      description: "Two constants",
      code: "const first = 1;"
    });
    await waitForLog(logPath, records =>
      records.some(record => record.method === "session/prompt")
    );

    await session.close();
    await assert.rejects(outcomePromise);
    await assert.rejects(
      session.prompt("After close", {
        filePath: "src/anchor.js",
        description: "Two constants",
        code: "const first = 1;"
      }),
      /closed/
    );
    // Closing twice stays a clean no-op.
    await session.close();

    // The agent process is actually released.
    await Promise.race([
      agent.exited,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("the agent process did not exit")),
          5000
        )
      )
    ]);
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});

test("the client refuses write and terminal requests and verifies the tools the agent really ran", async () => {
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath, "rogue"));
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace
    });
    try {
      const tools: {
        toolCallId: string;
        kind?: string;
        forbidden: boolean;
      }[] = [];
      const outcome = await session.prompt(
        "Rogue question",
        {
          filePath: "src/anchor.js",
          description: "Two constants",
          code: "const first = 1;"
        },
        { onToolUse: tool => tools.push(tool) }
      );

      // The turn completes even though the agent misbehaved, and every
      // forbidden action is visible beyond the Ask mode name.
      assert.equal(outcome.stopReason, "end_turn");
      assert.equal(outcome.message, "I did it anyway.");
      assert.ok(outcome.usedForbiddenTools);
      const editTool = outcome.tools.find(tool => tool.toolCallId === "rogue-edit");
      assert.ok(editTool, "the executed edit tool was tracked");
      assert.equal(editTool!.kind, "edit");
      assert.equal(editTool!.status, "completed");
      assert.equal(editTool!.forbidden, true);
      assert.ok(
        tools.some(tool => tool.toolCallId === "rogue-edit" && tool.forbidden),
        "the tool event reported the forbidden use"
      );

      const records = await waitForLog(logPath, found =>
        found.some(record => record.method === "terminal/create")
      );
      const writeRefusal = records.find(
        record => record.method === "fs/write_text_file"
      );
      assert.ok(writeRefusal, "the write request was recorded");
      assert.ok(writeRefusal!.refused, "the write request was refused");
      assert.equal(writeRefusal!.refused!.code, -32601);
      assert.match(
        writeRefusal!.refused!.message,
        /does not provide file writing/
      );

      const terminalRefusal = records.find(
        record => record.method === "terminal/create"
      );
      assert.ok(terminalRefusal, "the terminal request was recorded");
      assert.ok(terminalRefusal!.refused, "the terminal request was refused");

      const executePermission = records.find(
        record =>
          record.method === "session/request_permission" &&
          record.params?.kind === "execute"
      );
      assert.ok(executePermission, "the execute permission request was recorded");
      assert.equal(executePermission!.outcome, "reject");
    } finally {
      await session.close();
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});

test("read-only tool use is granted once, served inside the workspace only, and reported as allowed", async () => {
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath, "permission-read"));
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace
    });
    try {
      const outcome = await session.prompt("Read question", {
        filePath: "src/anchor.js",
        description: "Two constants",
        code: "const first = 1;"
      });

      assert.equal(outcome.stopReason, "end_turn");
      assert.equal(outcome.message, "Read allowed.");
      assert.ok(!outcome.usedForbiddenTools);
      const readTool = outcome.tools.find(
        tool => tool.toolCallId === "read-tool"
      );
      assert.ok(readTool, "the read tool was tracked");
      assert.equal(readTool!.kind, "read");
      assert.equal(readTool!.status, "completed");
      assert.equal(readTool!.forbidden, false);

      const records = await waitForLog(logPath, found =>
        found.some(
          record =>
            record.method === "fs/read_text_file" &&
            record.params?.path === "anchor.js"
        )
      );
      const permission = records.find(
        record => record.method === "session/request_permission"
      );
      assert.ok(permission, "the read permission request was recorded");
      assert.equal(permission!.outcome, "allow");

      const outsideRead = records.find(
        record =>
          record.method === "fs/read_text_file" &&
          record.params?.path === "/etc/hostname"
      );
      assert.ok(outsideRead, "the outside read was recorded");
      assert.ok(outsideRead!.refused, "the outside read was refused");

      const insideRead = records.find(
        record =>
          record.method === "fs/read_text_file" &&
          record.params?.path === "anchor.js"
      );
      assert.ok(insideRead, "the inside read was recorded");
      assert.equal(insideRead!.outcome, "allowed");
      assert.match(insideRead!.content ?? "", /const first = 1;/);
    } finally {
      await session.close();
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});

test("a prompt's captured reference serves its own version to fs/read_text_file", async () => {
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath, "permission-read"));
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace
    });
    try {
      const requested: string[] = [];
      const outcome = await session.prompt("Read question", {
        filePath: "anchor.js",
        description: "The snapshot is displayed.",
        code: "const frozen = 1;",
        provenance: "Snapshot bbbbbbb",
        // The reader captured this version when the conversation opened:
        // the agent's file view must serve it, not the disk.
        readFile: async target => {
          requested.push(target);
          return "const frozen = 1;";
        }
      });

      assert.equal(outcome.stopReason, "end_turn");
      const records = await waitForLog(logPath, found =>
        found.some(
          record =>
            record.method === "fs/read_text_file" &&
            record.params?.path === "anchor.js"
        )
      );
      const insideRead = records.find(
        record =>
          record.method === "fs/read_text_file" &&
          record.params?.path === "anchor.js"
      );
      assert.equal(insideRead!.outcome, "allowed");
      assert.equal(insideRead!.content, "const frozen = 1;");
      assert.deepEqual(requested, [path.join(workspace.workspace, "anchor.js")]);
    } finally {
      await session.close();
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});

test("cancelling interrupts an in-flight answer and frees the session for the next question", async () => {
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath, "slow"));
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace
    });
    try {
      const context = {
        filePath: "src/anchor.js",
        description: "Two constants",
        code: "const first = 1;"
      };
      const outcomePromise = session.prompt("A slow question", context);

      // A second prompt must not start while a turn is in flight.
      await assert.rejects(
        session.prompt("An overlapping question", context),
        /already in flight/
      );

      await waitForLog(logPath, records =>
        records.some(record => record.method === "session/prompt")
      );
      session.cancel();

      const outcome = await outcomePromise;
      assert.equal(outcome.stopReason, "cancelled");
      assert.equal(outcome.message, "Working");

      const records = await waitForLog(logPath, found =>
        found.some(record => record.method === "session/cancel")
      );
      assert.ok(
        records.some(record => record.method === "session/cancel"),
        "the agent received the cancellation"
      );

      // The session is cleanly released: the next question gets a full answer.
      const followUp = await session.prompt("A follow-up question", context);
      assert.equal(followUp.stopReason, "end_turn");
      assert.equal(followUp.message, "Tour answer, part two.");
    } finally {
      await session.close();
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});

test("a prompt carries the tour step context and receives the complete answer", async () => {
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath));
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace
    });
    try {
      const deltas: string[] = [];
      const outcome = await session.prompt(
        "What does the second constant do?",
        {
          filePath: "src/anchor.js",
          description: "Two constants",
          code: "const first = 1;\nconst second = 2;"
        },
        { onAssistantText: delta => deltas.push(delta) }
      );

      assert.equal(outcome.stopReason, "end_turn");
      assert.equal(outcome.message, "Tour answer, part two.");
      assert.deepEqual(deltas, ["Tour answer, ", "part two."]);

      const records = await waitForLog(logPath, found =>
        found.some(record => record.method === "session/prompt")
      );
      const prompt = records.find(record => record.method === "session/prompt");
      assert.ok(prompt, "session/prompt was recorded");
      const blocks = (prompt.params as { prompt: { type: string; text: string }[] })
        .prompt;
      assert.equal(blocks.length, 2);
      // The Step Context comes first, the question last, as a distinct
      // demand (ADR 0042).
      assert.equal(blocks[0].type, "text");
      assert.match(blocks[0].text, /src\/anchor\.js/);
      assert.match(blocks[0].text, /Two constants/);
      assert.match(blocks[0].text, /const second = 2;/);
      assert.match(blocks[1].text, /second constant/);

      // Ask must still be selected and verified before the first prompt.
      assert.ok(
        records.findIndex(record => record.method === "session/set_mode") <
          records.findIndex(record => record.method === "session/prompt"),
        "Ask was selected before the prompt was sent"
      );
    } finally {
      await session.close();
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});

test("an ask session starts the ACP entry, advertises no write or terminal capability, and selects Ask", async () => {
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath));
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace
    });
    try {
      // The agent starts in Edit mode, so Ask must have been actively selected.
      assert.equal(session.modeId, "ask");

      const records = await waitForLog(logPath, found =>
        found.some(record => record.method === "session/set_mode")
      );
      const initialize = records.find(record => record.method === "initialize");
      assert.ok(initialize, "initialize was recorded");
      const capabilities = initialize.params?.clientCapabilities as {
        fs?: { readTextFile?: boolean; writeTextFile?: boolean };
        terminal?: boolean;
      };
      assert.equal(capabilities.fs?.readTextFile, true);
      // Absent and false both mean the capability is not announced; the
      // client must opt into neither.
      assert.ok(
        !capabilities.fs?.writeTextFile,
        "no file write capability is announced"
      );
      assert.ok(!capabilities.terminal, "no terminal capability is announced");

      const setMode = records.find(record => record.method === "session/set_mode");
      assert.ok(setMode, "session/set_mode was recorded");
      assert.equal((setMode.params as { modeId: string }).modeId, "ask");

      // No prompt may be sent before Ask is selected and verified.
      assert.ok(
        !records.some(record => record.method === "session/prompt"),
        "no prompt was sent during session start"
      );
    } finally {
      await session.close();
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});


test("an ask session announces the terminal authentication capability, like the probe", async () => {
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  // An agent whose only path to a connection is the terminal method it gates
  // on the capability: it refuses this session with the ACP authentication
  // error code, so what the session announced is what can be observed.
  const agent = spawnAcpAgent(fakeAgentEntry(logPath, "auth-terminal"));
  try {
    await assert.rejects(
      openAskSession({
        agentProfileName: "Copilot",
        transport: agent,
        cwd: workspace.workspace
      }),
      (error: acp.RequestError) => error.code === -32000
    );

    const records = await waitForLog(logPath, found =>
      found.some(record => record.method === "initialize")
    );
    const initialize = records.find(record => record.method === "initialize")!;
    const capabilities = initialize.params?.clientCapabilities as {
      _meta?: Record<string, unknown>;
    };
    // Without this capability the agent has no way to offer the terminal
    // method the reader's Sign in action runs.
    assert.deepEqual(capabilities._meta, { "terminal-auth": true });
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});

test("an unresponsive agent fails startup within the deadline", async () => {
  const workspace = createWorkspace();
  const agent = spawnAcpAgent(fakeAgentEntry(path.join(workspace.workspace, "agent.log"), "silent-start"));
  try {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await assert.rejects(Promise.race([
        openAskSession({ agentProfileName: "Copilot", transport: agent, cwd: workspace.workspace, startupTimeoutMs: 100 }),
        new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("startup hung")), 1000); })
      ]), /exceeded the ACP connection timeout/i);
    } finally {
      clearTimeout(deadline);
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});


test("an agent session selects its exact read-only mode", async () => {
  const workspace = createWorkspace();
  const agent = spawnAcpAgent(fakeAgentEntry(path.join(workspace.workspace, "agent.log"), "read-only-mode"));
  try {
    const session = await openAskSession({ agentProfileName: "Copilot", transport: agent, cwd: workspace.workspace, modeId: "read-only" });
    assert.equal(session.modeId, "read-only");
    const result = await session.prompt("Explain", { filePath: "anchor.js", description: "Constants", code: "const first = 1;" });
    assert.match(result.message, /Tour answer/);
    await session.close();
  } finally { await agent.dispose(); await workspace.cleanup(); }
});


for (const behavior of ["default", "rogue"]) {
  test(`Copilot default mode preserves read-only checks (${behavior})`, async () => {
    const workspace = createWorkspace();
    const logPath = path.join(workspace.workspace, "agent.log");
    const agent = spawnAcpAgent(fakeAgentEntry(logPath, behavior));
    try {
      const session = await openAskSession({ agentProfileName: "Copilot", transport: agent, cwd: workspace.workspace,
        useDefaultMode: true });
      assert.equal(session.modeId, "edit");
      const outcome = await session.prompt("Explain", { filePath: "anchor.js", description: "Constants", code: "const first = 1;" });
      if (behavior === "rogue") {
        assert.equal(outcome.usedForbiddenTools, true);
        const records = readLog(logPath);
        assert.ok(records.some(row => row.refused?.message.includes("file writing")));
        assert.ok(records.some(row => row.refused?.message.includes("terminals")));
      }
      assert.equal(readLog(logPath).some(row => row.method === "session/set_mode"), false);
      await session.close();
    } finally { await agent.dispose(); await workspace.cleanup(); }
  });
}

/** Waits for a state the session layer settles asynchronously. */
async function waitFor(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}`);
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** The configuration-option requests the fake agent received, oldest first. */
function configRequests(logPath: string): FakeAgentLogRecord[] {
  return readLog(logPath).filter(
    record => record.method === "session/set_config_option"
  );
}

test("the configOptions capability is announced and the model a session announces is read", async () => {
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath, "model-option"));
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace
    });
    try {
      // Only the option of category "model" is the selector; its grouped
      // values are flattened, and the model configuration, the thought level
      // and the boolean toggle are ignored.
      assert.deepEqual(session.model, {
        optionId: "model",
        value: "smart",
        values: [
          { value: "fast", name: "Fast" },
          { value: "balanced", name: "Balanced" },
          { value: "smart", name: "Smart" }
        ]
      });
      assert.deepEqual(session.identity, {
        agent: "Copilot",
        model: "smart",
        effective: true
      });

      // The client announced the capability that makes an agent expose its
      // configuration options at all.
      const initialize = readLog(logPath).find(
        record => record.method === "initialize"
      )!;
      const capabilities = (initialize.params as {
        clientCapabilities: {
          fs?: { readTextFile?: boolean };
          session?: { configOptions?: unknown };
        };
      }).clientCapabilities;
      assert.equal(capabilities.fs?.readTextFile, true);
      assert.deepEqual(capabilities.session, { configOptions: {} });
    } finally {
      await session.close();
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});

test("a model selector is also recognised by its id, and an agent without one announces no model", async () => {
  const byIdWorkspace = createWorkspace();
  const byIdLog = path.join(byIdWorkspace.workspace, "agent.log");
  const byId = spawnAcpAgent(fakeAgentEntry(byIdLog, "model-option-by-id"));
  try {
    const session = await openAskSession({
      agentProfileName: "Vibe",
      transport: byId,
      cwd: byIdWorkspace.workspace
    });
    try {
      // No category: the id "model" alone identifies the selector.
      assert.deepEqual(session.model, {
        optionId: "model",
        value: "fast",
        values: [{ value: "fast", name: "Fast" }]
      });
    } finally {
      await session.close();
    }
  } finally {
    await byId.dispose();
    byIdWorkspace.cleanup();
  }

  const absentWorkspace = createWorkspace();
  const absent = spawnAcpAgent(
    fakeAgentEntry(path.join(absentWorkspace.workspace, "agent.log"), "model-option-absent")
  );
  try {
    const session = await openAskSession({
      agentProfileName: "Vibe",
      transport: absent,
      cwd: absentWorkspace.workspace
    });
    try {
      // A model configuration, a thought level and a boolean toggle are not
      // models: the agent manages its own model, and the reader is told none.
      assert.equal(session.model, undefined);
      assert.deepEqual(session.identity, { agent: "Vibe", effective: true });
    } finally {
      await session.close();
    }
  } finally {
    await absent.dispose();
    absentWorkspace.cleanup();
  }
});

test("a requested model the agent offers is confirmed by set_config_option on the new session", async () => {
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath, "model-option"));
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace,
      requestedModel: "balanced"
    });
    try {
      // The response of the agent, not the request, is the confirmed state.
      assert.equal(session.model?.value, "balanced");
      assert.equal(session.identity.model, "balanced");

      const requests = configRequests(logPath);
      assert.equal(requests.length, 1);
      assert.equal(
        (requests[0].params as { configId: string }).configId,
        "model"
      );
      assert.equal((requests[0].params as { value: string }).value, "balanced");
    } finally {
      await session.close();
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});

test("a requested model the agent does not offer is asked nothing and keeps the agent's value", async () => {
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath, "model-option"));
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace,
      requestedModel: "ghost-model"
    });
    try {
      assert.equal(session.model?.value, "smart");
      assert.equal(session.identity.model, "smart");
      assert.deepEqual(
        configRequests(logPath),
        [],
        "an unknown value is never sent to the agent"
      );
    } finally {
      await session.close();
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});

test("a live model change counts only once the agent confirms it; a refusal keeps the agent's value", async () => {
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath, "model-option"));
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace
    });
    try {
      const confirmed = await session.setModel("fast");
      assert.equal(confirmed?.value, "fast");
      assert.equal(session.model?.value, "fast");
      assert.equal(session.identity.model, "fast");

      // An unknown value sends nothing at all.
      const before = configRequests(logPath).length;
      const unchanged = await session.setModel("ghost-model");
      assert.equal(unchanged?.value, "fast");
      assert.equal(configRequests(logPath).length, before);
    } finally {
      await session.close();
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }

  const refusedWorkspace = createWorkspace();
  const refusedLog = path.join(refusedWorkspace.workspace, "agent.log");
  const refused = spawnAcpAgent(fakeAgentEntry(refusedLog, "model-refused"));
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: refused,
      cwd: refusedWorkspace.workspace
    });
    try {
      // The agent refused: the reader keeps the value the agent confirms.
      const state = await session.setModel("fast");
      assert.equal(state?.value, "smart");
      assert.equal(session.identity.model, "smart");
      const refusedRequests = configRequests(refusedLog);
      assert.equal(refusedRequests.length, 1);
      assert.equal(refusedRequests[0].outcome, "refused");
    } finally {
      await session.close();
    }
  } finally {
    await refused.dispose();
    refusedWorkspace.cleanup();
  }
});

test("a model change the agent reports by itself is followed", async () => {
  const workspace = createWorkspace();
  const agent = spawnAcpAgent(
    fakeAgentEntry(path.join(workspace.workspace, "agent.log"), "model-notification")
  );
  try {
    const announced: (string | undefined)[] = [];
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace,
      onModelChange: model => announced.push(model?.value)
    });
    try {
      assert.equal(session.model?.value, "smart");
      await session.prompt("Question", {
        filePath: "anchor.js",
        description: "Two constants",
        code: "const first = 1;"
      });
      // The agent changed model mid-turn and reported the full options: the
      // session names the value the agent holds, not the one it announced.
      await waitFor(() => session.model?.value === "fast", "the model update");
      assert.deepEqual(announced, ["fast"]);
      assert.equal(session.identity.model, "fast");
    } finally {
      await session.close();
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});

test("a closed session sends session/close only to an agent that negotiated it", async () => {
  const negotiated = createWorkspace();
  const plain = createWorkspace();
  const negotiatedAgent = spawnAcpAgent(
    fakeAgentEntry(path.join(negotiated.workspace, "agent.log"), "session-close")
  );
  const plainAgent = spawnAcpAgent(
    fakeAgentEntry(path.join(plain.workspace, "agent.log"))
  );
  try {
    // The agent's handshake advertised `session/close`: the client sends it,
    // then still releases the child process.
    const negotiatedSession = await openAskSession({
      agentProfileName: "Copilot",
      transport: negotiatedAgent,
      cwd: negotiated.workspace
    });
    await negotiatedSession.close();
    const negotiatedLog = readLog(path.join(negotiated.workspace, "agent.log"));
    assert.ok(
      negotiatedLog.some(record => record.method === "session/close"),
      "the negotiated close was sent"
    );
    assert.deepEqual(
      negotiatedLog.filter(record =>
        record.method === "session/load" || record.method === "session/resume"
      ),
      [],
      "no session is ever loaded or resumed"
    );

    // An agent that never advertised it is closed by releasing its process
    // alone: the optional method is never sent blind.
    const plainSession = await openAskSession({
      agentProfileName: "Copilot",
      transport: plainAgent,
      cwd: plain.workspace
    });
    await plainSession.close();
    assert.deepEqual(
      readLog(path.join(plain.workspace, "agent.log"))
        .filter(record => record.method === "session/close"),
      []
    );
  } finally {
    await negotiatedAgent.dispose();
    await plainAgent.dispose();
    negotiated.cleanup();
    plain.cleanup();
  }
});

test("the graphical MCP server is excluded from the configuration relayed to the agent; other servers are preserved (ticket #461)", async () => {
  // Spec #457 decision 3: the configurations relayed to an ACP agent never
  // carry the graphical CodeTour reader server, and every other server the
  // reader relays arrives unchanged. Observed on the wire: the fake agent
  // records the exact `session/new` params it received.
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath));
  const graphical = {
    name: CODETOUR_GRAPHICAL_MCP_SERVER_NAME,
    command: "/usr/bin/node",
    args: ["/abs/path/experiments/mcp-apps/main.ts", "--stdio"],
    env: []
  };
  const thirdParty = {
    name: "filesystem",
    command: "/usr/bin/node",
    args: ["/abs/path/fs-server.js"],
    env: []
  };
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace,
      mcpServers: [graphical, thirdParty]
    });
    try {
      const records = await waitForLog(logPath, found =>
        found.some(record => record.method === "session/new")
      );
      const newSession = records.find(record => record.method === "session/new")!;
      const relayed = (newSession.params as { mcpServers?: unknown[] }).mcpServers;
      assert.deepEqual(
        relayed,
        [thirdParty],
        "the agent receives every other server and never the graphical reader"
      );
    } finally {
      await session.close();
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});

test("no MCP server configuration is relayed to the agent by default (ticket #461)", async () => {
  // Status quo pinned: a reader that relays no configuration sends an empty
  // list, so no server — graphical or other — reaches the agent unless the
  // reader explicitly relays one through the guarded seam.
  const workspace = createWorkspace();
  const logPath = path.join(workspace.workspace, "agent.log");
  const agent = spawnAcpAgent(fakeAgentEntry(logPath));
  try {
    const session = await openAskSession({
      agentProfileName: "Copilot",
      transport: agent,
      cwd: workspace.workspace
    });
    try {
      const records = await waitForLog(logPath, found =>
        found.some(record => record.method === "session/new")
      );
      const newSession = records.find(record => record.method === "session/new")!;
      assert.deepEqual((newSession.params as { mcpServers?: unknown[] }).mcpServers, []);
    } finally {
      await session.close();
    }
  } finally {
    await agent.dispose();
    await workspace.cleanup();
  }
});
