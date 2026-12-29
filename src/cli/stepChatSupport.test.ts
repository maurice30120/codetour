import { test } from "node:test";
import * as assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createAcpStepChatResponder } from "codetour-agent-management";
import {
  BINARY_NOT_DISPLAYABLE,
  FILE_NOT_FOUND,
  VSCODE_ONLY_NOTE
} from "../core/stepContextTarget";
import { STEP_CONTEXT_MAX_BYTES } from "../core/stepContextWindow";
import { resolveReadonlyStepContext } from "./stepContext";
import {
  buildReviewAnalysisDemand,
  buildStepChatContext,
  createReaderAgentController,
  NO_AGENT_INSTALLED_MESSAGE,
  terminalAgentProfiles
} from "./stepChatSupport";

// The fake ACP agent is the package's test helper: its build compiles it next
// to the package entry point, so the test launches the built script.
const fakeAgent = path.join(
  path.dirname(require.resolve("codetour-agent-management")),
  "fakeAcpAgent.js"
);

test("the terminal's controller probes the catalogue instead of trusting PATH", { timeout: 60_000 }, async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codetour-cli-probe-"));
  try {
    // Copilot answers the Agent Probe; Vibe's command is not on this machine.
    // Availability is established by speaking ACP, not by the executable
    // being present: the catalogue is the same one VS Code probes.
    const controller = createReaderAgentController(directory, {
      profiles: [
        { name: "Vibe", rank: 1, entry: cwd => ({ command: path.join(directory, "absent-vibe"), cwd }) },
        {
          name: "Copilot",
          rank: 0,
          entry: cwd => ({
            command: process.execPath,
            args: [fakeAgent, path.join(directory, "agent.log")],
            cwd
          })
        }
      ]
    });
    try {
      await controller.open();
      const state = controller.state();
      assert.equal(state.settled, true, "the initial probe settled");
      assert.equal(state.unavailable, false);
      assert.deepEqual(
        state.agents.map(agent => [agent.name, agent.state, agent.selected]),
        [["Copilot", "available", true], ["Vibe", "not-installed", false]]
      );
      // The probe really spoke ACP to the answering profile.
      const probed = readFileSync(path.join(directory, "agent.log"), "utf8");
      assert.match(probed, /"method":"initialize"/);
      assert.match(probed, /"method":"session\/new"/);
    } finally {
      await controller.dispose();
    }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("an explicit ACP command replaces the catalogue behind the controller", { timeout: 60_000 }, async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codetour-cli-acp-env-"));
  const log = path.join(directory, "agent.log");
  const env = {
    CODETOUR_ACP_COMMAND: process.execPath,
    CODETOUR_ACP_ARGS: [fakeAgent, log].join(" ")
  };
  try {
    // `CODETOUR_ACP_COMMAND` (and its args) is the one explicit Agent Profile:
    // a reader who names an agent keeps it, whatever the catalogue says.
    const profiles = terminalAgentProfiles(env);
    assert.deepEqual(profiles.map(profile => [profile.name, profile.rank]), [["custom", 0]]);
    assert.deepEqual(profiles[0].entry(directory), {
      command: process.execPath,
      args: [fakeAgent, log],
      cwd: directory
    });

    // And the controller the terminal composes runs that command for real.
    const controller = createReaderAgentController(directory, { env });
    try {
      await controller.open();
      assert.deepEqual(
        controller.state().agents.map(agent => [agent.name, agent.state, agent.selected]),
        [["custom", "available", true]]
      );
    } finally {
      await controller.dispose();
    }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("CODETOUR_ACP_PROVIDER restricts the catalogue by name, as it always did", () => {
  // The filter is the same case-insensitive substring match as before.
  const profiles = terminalAgentProfiles({ CODETOUR_ACP_PROVIDER: "codex" });
  assert.deepEqual(profiles.map(profile => profile.name), ["Codex"]);
  // An unmatched filter leaves nothing to run, exactly like the old list.
  assert.deepEqual(terminalAgentProfiles({ CODETOUR_ACP_PROVIDER: "nowhere" }), []);
  // Without it, the whole versioned catalogue is the terminal's catalogue.
  assert.deepEqual(
    terminalAgentProfiles({}).map(profile => profile.name),
    ["Copilot", "Vibe", "Pi", "Codex", "Claude Code"]
  );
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
    diagnostic: reason,
    comparison
  });

  const unavailable = buildStepChatContext(
    { title: "Step", description: "Explains", directory: "src" },
    { kind: "directory", label: "src" }
  );
  // The declared directory is the only path a directory step sends: no code
  // ever stands in for it.
  assert.deepEqual(unavailable,
    { available: false, path: "src", description: "Explains" });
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

/** A scratch workspace for the read cases that need real files. */
function readCaseRoot(): { root: string; tour: { id: string; title: string; steps: never[] } } {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-read-cases-"));
  mkdirSync(path.join(root, "src"));
  return { root, tour: { id: "t", title: "T", steps: [] } };
}

test("a binary target is reported to the reader and the agent, never sent", () => {
  const { root, tour } = readCaseRoot();
  try {
    mkdirSync(path.join(root, "assets"));
    writeFileSync(path.join(root, "assets", "logo.bin"),
      Buffer.from([0x89, 0x50, 0x4e, 0x00, 0x47]));
    const step = { description: "The logo is mentioned, not shown.", file: "assets/logo.bin" };
    const displayed = resolveReadonlyStepContext(root, tour, step);
    assert.equal(displayed.kind, "unavailable");
    assert.equal(displayed.diagnostic, BINARY_NOT_DISPLAYABLE);

    const built = buildStepChatContext(step, displayed);
    // No code, no substitute bytes: only the target and the same diagnostic.
    assert.deepEqual(built, {
      available: false,
      path: "assets/logo.bin",
      diagnostic: BINARY_NOT_DISPLAYABLE,
      description: "The logo is mentioned, not shown."
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an oversized target is one diagnostic, never a truncated context", () => {
  const { root, tour } = readCaseRoot();
  try {
    writeFileSync(path.join(root, "src", "bundle.js"),
      Buffer.alloc(STEP_CONTEXT_MAX_BYTES + 1, 0x61));
    const step = { description: "The bundle is too large to send.", file: "src/bundle.js", line: 1 };
    const displayed = resolveReadonlyStepContext(root, tour, step);
    assert.equal(displayed.kind, "unavailable");

    const built = buildStepChatContext(step, displayed);
    assert.equal(built.available, false);
    assert.ok(!("code" in built));
    assert.match((built as { diagnostic?: string }).diagnostic ?? "", /context too large/);
    assert.equal((built as { diagnostic?: string }).diagnostic, displayed.diagnostic);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing current file is file not found for the reader and the agent", () => {
  const { root, tour } = readCaseRoot();
  try {
    writeFileSync(path.join(root, "src", "present.ts"), "const present = true;\n");
    const step = { description: "The file is mentioned, not shown.", file: "src/gone.ts", line: 1 };
    const displayed = resolveReadonlyStepContext(root, tour, step);
    assert.equal(displayed.diagnostic, FILE_NOT_FOUND);
    assert.equal(displayed.source, undefined);

    assert.deepEqual(buildStepChatContext(step, displayed), {
      available: false,
      path: "src/gone.ts",
      diagnostic: FILE_NOT_FOUND,
      description: "The file is mentioned, not shown."
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the display and the sent text carry the one replacement character", () => {
  const { root, tour } = readCaseRoot();
  try {
    writeFileSync(path.join(root, "src", "latin1.ts"),
      Buffer.from([0x61, 0x0a, 0xff, 0x0a, 0x62]));
    const step = { description: "The file carries a stray byte.", file: "src/latin1.ts", line: 2 };
    const displayed = resolveReadonlyStepContext(root, tour, step);
    const built = buildStepChatContext(step, displayed);
    assert.equal(displayed.source, "a\n\uFFFD\nb");
    assert.ok(built.available && !("diff" in built));

    const replacement = /\uFFFD/g;
    assert.equal((displayed.text || "").match(replacement)?.length, 1);
    assert.equal(built.code.match(replacement)?.length, 1);
    assert.match(built.code, /^    2  \uFFFD$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("embedded contents gets the ordinary window and anchors of a file", () => {
  const { root, tour } = readCaseRoot();
  try {
    const text = ["const first = 1;", "const second = 2;", "const third = 3;"].join("\n");
    writeFileSync(path.join(root, "src", "snippet.ts"), text);
    const contentsStep = {
      description: "The snippet is embedded.", file: "src/snippet.ts", contents: text, line: 2
    };
    const fileStep = { description: "The snippet is embedded.", file: "src/snippet.ts", line: 2 };

    const embeddedDisplayed = resolveReadonlyStepContext(root, tour, contentsStep);
    const fileDisplayed = resolveReadonlyStepContext(root, tour, fileStep);
    assert.equal(embeddedDisplayed.provenance, "Embedded content");
    assert.equal(embeddedDisplayed.source, fileDisplayed.source);
    assert.equal(embeddedDisplayed.text, fileDisplayed.text);

    // Same window, same anchors: only the provenance differs.
    assert.deepEqual(
      buildStepChatContext(contentsStep, embeddedDisplayed),
      buildStepChatContext(fileStep, fileDisplayed)
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an action only VS Code runs is a note, with no code sent", () => {
  const { root, tour } = readCaseRoot();
  try {
    const uriStep = { description: "Opens the document.", uri: "https://example.com/doc" };
    const displayed = resolveReadonlyStepContext(root, tour, uriStep);
    assert.equal(displayed.kind, "none");
    assert.equal(displayed.note, VSCODE_ONLY_NOTE);
    assert.equal(displayed.source, undefined);
    assert.equal(displayed.text, undefined);

    assert.deepEqual(buildStepChatContext(uriStep, displayed), {
      available: false,
      path: "https://example.com/doc",
      description: "Opens the document."
    });

    const viewStep = { description: "Focuses a view.", view: "explorer" };
    const viewDisplayed = resolveReadonlyStepContext(root, tour, viewStep);
    assert.equal(viewDisplayed.note, VSCODE_ONLY_NOTE);
    assert.deepEqual(buildStepChatContext(viewStep, viewDisplayed), {
      available: false,
      description: "Focuses a view."
    });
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
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("the agent is told why a target cannot be displayed", {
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
      question: "Que contient ce fichier ?",
      context: {
        available: false,
        path: "assets/logo.bin",
        description: "The logo is mentioned, not shown.",
        diagnostic: BINARY_NOT_DISPLAYABLE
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
    // The reader's diagnostic reaches the agent even when no code is sent,
    // next to the instruction not to substitute another file.
    assert.match(JSON.stringify(prompt?.params),
      /Context notice: binary file not displayable/);
    assert.match(JSON.stringify(prompt?.params),
      /do not guess or read another file as a stand-in/);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
        diagnostic: reason,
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
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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

test("the review analysis demand spells each selected comment with its target, oldest first", () => {
  // Ticket #469: the explicit action sends the selected comments and nothing
  // else of the store — each with the target it annotates, in retention order.
  const demand = buildReviewAnalysisDemand({
    comments: [
      {
        id: "c1",
        target: { tourId: "file:///architecture.tour", stepIndex: 0, file: "src/pipeline.ts", line: 70 },
        body: "This loop looks quadratic.",
        createdAt: "2026-12-28T10:00:00.000Z"
      },
      {
        id: "c2",
        target: {
          tourId: "file:///architecture.tour",
          stepIndex: 0,
          file: "src/pipeline.ts",
          line: 88,
          endLine: 92
        },
        body: "Should this be a separate function?",
        createdAt: "2026-12-28T10:01:00.000Z"
      }
    ]
  });
  assert.equal(
    demand,
    [
      "Analyze the selected review comments on this tour step, in the step context this session opened with.",
      "",
      "Selected review comments, oldest first:",
      "1. src/pipeline.ts:70 — This loop looks quadratic.",
      "2. src/pipeline.ts:88-92 — Should this be a separate function?"
    ].join("\n")
  );
});

test("the review analysis demand names the comparison a diff-step comment annotates", () => {
  const baseRef = "a".repeat(40);
  const ref = "b".repeat(40);
  const demand = buildReviewAnalysisDemand({
    comments: [
      {
        id: "c1",
        target: {
          tourId: "file:///changes.tour",
          stepIndex: 2,
          file: "src/pipeline.ts",
          line: 14,
          comparison: { baseFile: "src/old-pipeline.ts", baseRef, file: "src/pipeline.ts", ref }
        },
        body: "This hunk drops the error handling.",
        createdAt: "2026-12-28T10:00:00.000Z"
      }
    ],
    question: "  Does this overlap the previous comment?  "
  });
  assert.equal(
    demand,
    [
      "Analyze the selected review comments on this tour step, in the step context this session opened with.",
      "",
      "Selected review comments, oldest first:",
      `1. src/old-pipeline.ts → src/pipeline.ts:14 (Comparison ${"a".repeat(7)} → ${"b".repeat(7)}) — This hunk drops the error handling.`,
      "",
      "The reader asks: Does this overlap the previous comment?"
    ].join("\n")
  );
});

test("the review analysis demand refuses to send nothing", () => {
  assert.throws(() => buildReviewAnalysisDemand({ comments: [] }), /at least one/i);
});
