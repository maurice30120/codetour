import { test } from "node:test";
import * as assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  commandExists,
  createAcpStepChatResponder,
  type AcpAgentProfile
} from "codetour-agent-management";
import { resolveReadonlyStepContext } from "./stepContext";
import {
  buildStepChatContext,
  NO_AGENT_INSTALLED_MESSAGE,
  openTerminalChat
} from "./stepChatSupport";

// The fake ACP agent is the package's test helper: its build compiles it next
// to the package entry point, so the test launches the built script.
const fakeAgent = path.join(
  path.dirname(require.resolve("codetour-agent-management")),
  "fakeAcpAgent.js"
);

function profile(name: string, command: string): AcpAgentProfile {
  return { name, entry: { command, cwd: process.cwd() } };
}

test("only the installed Agent Profiles reach the session's responder", async () => {
  const profiles = [profile("Vibe", "vibe-acp"), profile("Copilot", "copilot")];
  let disposed = 0;
  let received: AcpAgentProfile[] = [];
  const session = openTerminalChat(process.cwd(), {
    profiles,
    exists: command => command === "copilot",
    createResponder: candidates => {
      received = candidates;
      return {
        answer: () => "answer",
        dispose: async () => {
          disposed += 1;
        }
      };
    }
  });
  // The missing profile never becomes a candidate of the failover policy.
  assert.deepEqual(received.map(candidate => candidate.name), ["Copilot"]);
  assert.equal(session.profile?.name, "Copilot");
  assert.equal(await session.responder?.answer({
    question: "q", context: { available: false, description: "" }, history: [],
    workspaceRoot: process.cwd()
  }), "answer");
  await session.dispose();
  assert.equal(disposed, 1);

  const none = openTerminalChat(process.cwd(), {
    profiles, exists: () => false
  });
  assert.equal(none.responder, undefined);
  await none.dispose();
});

test("the session's responder failovers between the installed Agent Profiles by default", async () => {
  // The default responder is the terminal's ordered failover, over the
  // installed candidates in the catalogue's rank order.
  const session = openTerminalChat(process.cwd(), {
    profiles: [profile("Vibe", "vibe-acp")],
    exists: () => true,
    createResponder: undefined
  });
  assert.ok(session.responder);
  assert.equal(session.profile?.name, "Vibe");
  await session.dispose();
});

test("an explicit ACP command overrides the installed Agent Profiles", () => {
  let received: AcpAgentProfile[] = [];
  const session = openTerminalChat(process.cwd(), {
    env: { CODETOUR_ACP_COMMAND: "/opt/agent", CODETOUR_ACP_ARGS: "--stdio --flag" },
    exists: () => true,
    createResponder: profiles => {
      received = profiles;
      return { answer: () => "ok" };
    }
  });
  assert.deepEqual(received.map(candidate => candidate.entry.command), ["/opt/agent"]);
  assert.equal(session.profile?.name, "custom");
  assert.equal(session.profile?.entry.command, "/opt/agent");
  assert.deepEqual(session.profile?.entry.args, ["--stdio", "--flag"]);
});

test("a command is found only when it is an executable on PATH", {
  skip: process.platform === "win32"
}, () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codetour-path-"));
  try {
    const executable = path.join(directory, "codetour-agent");
    writeFileSync(executable, "#!/bin/sh\nexit 0\n");
    chmodSync(executable, 0o755);
    assert.equal(commandExists("codetour-agent", { PATH: directory }), true);
    assert.equal(commandExists("codetour-agent", { PATH: "/nonexistent" }), false);
    assert.equal(commandExists(executable, { PATH: "" }), true);
    assert.equal(commandExists("codetour-missing-agent", { PATH: directory }), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const BASE_REF = "a".repeat(40);
const HEAD_REF = "b".repeat(40);

test("a question is grounded in the code, the displayed comparison or its absence", () => {
  const code = buildStepChatContext(
    { title: "Step", description: "Explains", file: "src/a.ts" },
    { kind: "code", label: "src/a.ts", text: "const a = 1;" }
  );
  // A step without an anchor is sent whole, numbered under its header.
  assert.deepEqual(code, {
    available: true,
    path: "src/a.ts",
    code: "src/a.ts:1-1 (total 1 line)\n    1  const a = 1;",
    description: "Explains"
  });

  const comparison = {
    baseFile: "src/a.ts", baseRef: BASE_REF, file: "src/a.ts", ref: HEAD_REF
  };
  const diff = buildStepChatContext(
    { title: "Step", description: "Explains", file: "src/a.ts", display: "diff" },
    { kind: "diff", label: "src/a.ts", text: "@@ -1 +1 @@", comparison }
  );
  // The complete unified diff the reader displays travels with the commits
  // and paths it compares: one resolution, never two whole files.
  assert.deepEqual(diff, {
    available: true,
    path: "src/a.ts",
    diff: { text: "@@ -1 +1 @@", ...comparison },
    description: "Explains"
  });

  const reason = "The comparison of src/a.ts between " + BASE_REF + " and " +
    HEAD_REF + " is unavailable: Invalid persisted Git commit " + HEAD_REF + ".";
  const unavailableComparison = buildStepChatContext(
    { title: "Step", description: "Explains", file: "src/a.ts", display: "diff" },
    { kind: "unavailable", label: "src/a.ts", diagnostic: reason, comparison }
  );
  // A comparison that cannot be resolved keeps its description and tells the
  // agent which commits and paths are missing — no other file stands in.
  assert.deepEqual(unavailableComparison, {
    available: false,
    path: "src/a.ts",
    description: "Explains",
    reason,
    comparison
  });

  const unavailable = buildStepChatContext(
    { title: "Step", description: "Explains", directory: "src" },
    { kind: "directory", label: "src" }
  );
  assert.deepEqual(unavailable,
    { available: false, path: undefined, description: "Explains" });
});

/** A source of `count` lines, each naming its own 1-based number. */
function source(count: number): string {
  return Array.from(
    { length: count },
    (_, index) => `const line${index + 1} = ${index + 1};`
  ).join("\n");
}

function displayedFile(count: number) {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-step-window-"));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "long.ts"), source(count));
  return root;
}

test("the terminal sends the shared window, not the five lines it displays", () => {
  const root = displayedFile(300);
  try {
    const tour = { id: "t", title: "T", steps: [] };
    const step = { description: "Explains", file: "src/long.ts", line: 150 };
    const displayed = resolveReadonlyStepContext(root, tour, step);

    // The reader still displays five lines around the anchor...
    assert.equal(displayed.kind, "code");
    assert.equal((displayed.text ?? "").split("\n").length, 11);

    // ...while the agent receives the hundred-line window of the shared
    // policy, computed on the same full source.
    const built = buildStepChatContext(step, displayed);
    assert.equal(built.available, true);
    assert.ok(built.available && !("diff" in built));
    const rows = built.code.split("\n");
    assert.equal(rows[0], "src/long.ts:100-199 (total 300 lines)");
    assert.equal(rows[1], "  100  const line100 = 100;");
    assert.equal(rows[rows.length - 1], "  199  const line199 = 199;");
    assert.equal(rows.length, 101);
    assert.equal(built.diagnostic, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an anchor the terminal cannot resolve sends the whole file with its diagnostic", () => {
  const root = displayedFile(40);
  try {
    const tour = { id: "t", title: "T", steps: [] };
    const step = { description: "Explains", file: "src/long.ts", pattern: "nowhere" };
    const displayed = resolveReadonlyStepContext(root, tour, step);

    const built = buildStepChatContext(step, displayed);

    assert.ok(built.available && !("diff" in built));
    // Nothing is truncated and nothing is silently replaced: the whole file
    // travels, and the reader and the agent are told what failed.
    assert.equal(built.code.split("\n")[0], "src/long.ts:1-40 (total 40 lines)");
    assert.equal(built.code.split("\n").length, 41);
    assert.equal(built.diagnostic, "The anchor was not found; the whole file is sent.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a restored path answers through the real ACP responder", { timeout: 60_000 }, async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codetour-cli-acp-"));
  try {
    const responder = createAcpStepChatResponder({
      name: "Copilot",
      entry: {
        command: process.execPath,
        args: [fakeAgent, path.join(directory, "agent.log")],
        cwd: directory
      }
    });
    const answer = await responder.answer({
      question: "Why?",
      context: { available: true, path: "a.ts", code: "const a = 1;", description: "Step" },
      history: [],
      workspaceRoot: directory
    });
    assert.match(answer, /Tour answer/);
    await responder.dispose();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the agent is told the diagnostic of the context it receives", {
  timeout: 60_000
}, async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codetour-cli-notice-"));
  try {
    const log = path.join(directory, "agent.log");
    const responder = createAcpStepChatResponder({
      name: "Copilot",
      entry: { command: process.execPath, args: [fakeAgent, log], cwd: directory }
    });
    await responder.answer({
      question: "Où est l'ancre ?",
      context: {
        available: true,
        path: "a.ts",
        code: "a.ts:1-2 (total 2 lines)\n    1  const a = 1;",
        description: "Step",
        diagnostic: "The anchor was not found; the whole file is sent."
      },
      history: [],
      workspaceRoot: directory
    });
    await responder.dispose();

    const prompt = readFileSync(log, "utf8")
      .split("\n")
      .filter(line => line.trim())
      .map(line => JSON.parse(line) as { method?: string; params?: unknown })
      .find(entry => entry.method === "session/prompt");
    // The diagnostic reaches the prompt with the code it explains: the agent
    // knows the whole file was sent because the anchor matched nothing.
    assert.match(JSON.stringify(prompt?.params),
      /The anchor was not found; the whole file is sent\./);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the agent is told which comparison is missing, never given another version", {
  timeout: 60_000
}, async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codetour-cli-comparison-"));
  try {
    const log = path.join(directory, "agent.log");
    const responder = createAcpStepChatResponder({
      name: "Copilot",
      entry: { command: process.execPath, args: [fakeAgent, log], cwd: directory }
    });
    const reason = "The comparison of src/a.ts between " + BASE_REF + " and " +
      HEAD_REF + " is unavailable: Invalid persisted Git commit " + HEAD_REF + ".";
    await responder.answer({
      question: "Que compare cette étape ?",
      context: {
        available: false,
        path: "src/a.ts",
        description: "Step",
        reason,
        comparison: {
          baseFile: "src/a.ts", baseRef: BASE_REF, file: "src/a.ts", ref: HEAD_REF
        }
      },
      history: [],
      workspaceRoot: directory
    });
    await responder.dispose();

    const prompt = readFileSync(log, "utf8")
      .split("\n")
      .filter(line => line.trim())
      .map(line => JSON.parse(line) as { method?: string; params?: unknown })
      .find(entry => entry.method === "session/prompt");
    const sent = JSON.stringify(prompt?.params);
    // The agent receives the commit identities the reader was missing, is
    // told no code is displayed, and is given no substitute file.
    assert.match(sent, new RegExp(BASE_REF));
    assert.match(sent, new RegExp(HEAD_REF));
    assert.match(sent, /No code is currently displayed for this tour step/);
    assert.match(sent, /The comparison of src\/a\.ts between/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the no-agent explanation spells the catalogue in its rank order", () => {
  // The terminal names the whole catalogue from the versioned constant, so a
  // new profile appears there without a second list to maintain.
  assert.equal(
    NO_AGENT_INSTALLED_MESSAGE,
    "No ACP agent is installed (Copilot, Vibe, Pi, Codex or Claude Code)."
  );
});

/** The model option the fake agent announces, as the reader's picker lists it (ADR 0033). */
const announcedModelOptions = {
  optionId: "model",
  value: "smart",
  values: [
    { value: "fast", name: "Fast" },
    { value: "balanced", name: "Balanced" },
    { value: "smart", name: "Smart" }
  ]
};

test("the terminal's responder announces the models its agent offers and applies the choice", {
  timeout: 60_000
}, async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codetour-cli-model-"));
  try {
    const session = openTerminalChat(directory, {
      profiles: [{
        name: "Copilot",
        entry: {
          command: process.execPath,
          args: [fakeAgent, path.join(directory, "agent.log"), "model-option"],
          cwd: directory
        }
      }],
      exists: () => true
    });
    const responder = session.responder;
    assert.ok(responder);
    // No session yet: the agent announced nothing, and the picker must not
    // invent a list before the handshake.
    assert.equal(responder.model?.(), undefined);
    await responder.answer({
      question: "Which model?",
      context: { available: true, path: "a.ts", code: "const a = 1;", description: "Step" },
      history: [],
      workspaceRoot: directory
    });
    // The open session announced its model option, groups flattened: exactly
    // the values ticket #266 lists in the terminal.
    assert.deepEqual(responder.model?.(), announcedModelOptions);
    // The reader's choice reaches the agent, and its confirmation is what the
    // responder reports back.
    await responder.selectModel?.("fast");
    assert.equal(responder.model?.()?.value, "fast");
    assert.deepEqual(responder.identity?.(), { agent: "Copilot", model: "fast", effective: true });
    await session.dispose();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a refused model keeps the agent's own value on the terminal's responder", {
  timeout: 60_000
}, async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codetour-cli-model-refused-"));
  try {
    const session = openTerminalChat(directory, {
      profiles: [{
        name: "Copilot",
        entry: {
          command: process.execPath,
          args: [fakeAgent, path.join(directory, "agent.log"), "model-refused"],
          cwd: directory
        }
      }],
      exists: () => true
    });
    const responder = session.responder;
    assert.ok(responder);
    await responder.answer({
      question: "Which model?",
      context: { available: true, path: "a.ts", code: "const a = 1;", description: "Step" },
      history: [],
      workspaceRoot: directory
    });
    await responder.selectModel?.("fast");
    // The agent kept its own model: the reader's readback sees no adoption,
    // which is what turns a refusal into its visible warning.
    assert.equal(responder.model?.()?.value, "smart");
    await session.dispose();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
