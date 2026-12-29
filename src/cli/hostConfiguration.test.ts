import { test } from "node:test";
import * as assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import * as os from "os";
import * as path from "path";
import { Readable, Writable } from "node:stream";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import * as acp from "@agentclientprotocol/sdk";
import { CODETOUR_GRAPHICAL_MCP_SERVER_NAME } from "codetour-agent-management";
import type { SelectionSession } from "./agentSelection";
import { planHostRegistrations, runHostRemove, runHostSetup } from "./hostConfiguration";
import { repositoryRoot } from "./workspaceTours";

// Host registration proposals (ticket #472): the CLI proposes the MCP and ACP
// registrations a Host reads, displays the exact changes before approval, and
// writes nothing on a refusal. Every test runs against temporary fixture
// homes and workspaces: no real user host setting is ever read or written.

/** The shipped CLI bundle, so a recorded launcher is real and launchable. */
const cli = path.resolve(__dirname, "../../cli.js");

/** A real Git workspace fixture: the VS Code registration lives at its root. */
function fixtureWorkspace(prefix: string): string {
  // The physical spelling, as `git rev-parse --show-toplevel` reports it: on
  // macOS the temporary directory is /var/... and Git answers /private/var/...,
  // and the registration records the canonical root (same rule as acpHost.ts).
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" });
  return root;
}

/** The approval seam: a scripted terminal, exactly like the picker tests. */
function session(answer: string | undefined, interactive = true) {
  const printed: string[] = [];
  const asked: string[] = [];
  const terminal: SelectionSession & { printed: string[]; asked: string[] } = {
    interactive,
    printed,
    asked,
    print: line => printed.push(line),
    ask: async (prompt: string) => {
      asked.push(prompt);
      return answer;
    }
  };
  return terminal;
}

/** Run a test with the CLI entry published, so the recorded launcher is this bundle. */
async function withCliEntry(run: () => Promise<void>): Promise<void> {
  const entry = process.env.CODETOUR_CLI_ENTRY;
  process.env.CODETOUR_CLI_ENTRY = cli;
  try {
    await run();
  } finally {
    if (entry === undefined) delete process.env.CODETOUR_CLI_ENTRY;
    else process.env.CODETOUR_CLI_ENTRY = entry;
  }
}

/** The explicit adapter declaration the VS Code Host registration must carry. */
function expectedEditorAdapter(command = "code"): string {
  return JSON.stringify({ type: "vscode-cli", command, args: ["--goto"] });
}

function assertRecordedLauncher(output: string, launcher: string): void {
  assert.ok(output.includes(JSON.stringify(launcher)), "the recorded launcher is shown");
}

/** Selects the VS Code CLI recorded by a proposal without probing a real Host. */
async function withVsCodeCli(command: string, run: () => Promise<void>): Promise<void> {
  const previous = process.env.CODETOUR_VSCODE_CLI;
  process.env.CODETOUR_VSCODE_CLI = command;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.CODETOUR_VSCODE_CLI;
    else process.env.CODETOUR_VSCODE_CLI = previous;
  }
}

/**
 * Run a test with the Zed settings redirected to a fixture file: a test never
 * reads or writes the real user settings.
 */
async function withZedSettings(file: string, run: () => Promise<void>): Promise<void> {
  const override = process.env.CODETOUR_ZED_SETTINGS;
  process.env.CODETOUR_ZED_SETTINGS = file;
  try {
    await run();
  } finally {
    if (override === undefined) delete process.env.CODETOUR_ZED_SETTINGS;
    else process.env.CODETOUR_ZED_SETTINGS = override;
  }
}

/**
 * Run a test with a controlled PATH: the registration records the PATH of the
 * shell that performed the setup, so a test names that PATH explicitly instead
 * of depending on the machine the test runs on.
 */
async function withPath(value: string, run: () => Promise<void>): Promise<void> {
  const previous = process.env.PATH;
  process.env.PATH = value;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
}

/** Locate only Git's executable directory on the runner's unmodified PATH. */
function windowsGitDirectory(inherited: string | undefined): string {
  const located = spawnSync("where", ["git"], {
    encoding: "utf8",
    env: { ...process.env, PATH: inherited }
  });
  const executable = located.stdout.split(/\r?\n/).map(line => line.trim()).find(Boolean);
  if (located.status !== 0 || !executable) {
    throw new Error("Git must be resolvable before constructing a controlled fixture PATH: " + located.stderr);
  }
  return path.win32.dirname(executable);
}

/** Explicit fixture entries plus Git itself, never the whole inherited PATH. */
function fixturePath(
  directories: string[],
  platform: NodeJS.Platform = process.platform,
  inherited = process.env.PATH,
  gitDirectory = platform === "win32" ? windowsGitDirectory(inherited) : undefined
): string {
  const delimiter = platform === "win32" ? ";" : ":";
  const entries = gitDirectory ? [gitDirectory, ...directories] : directories;
  return entries.join(delimiter);
}

test("the recorded launcher assertion reads a JSON-escaped Windows path", () => {
  const launcher = "D:\\a\\codetour\\codetour\\dist\\cli.js";
  assertRecordedLauncher(JSON.stringify({ args: [launcher] }), launcher);
});

test("a Windows fixture PATH retains Git without leaking unrelated inherited directories", () => {
  assert.equal(
    fixturePath(
      ["/usr/bin", "/bin"],
      "win32",
      "C:\\Git\\bin;C:\\Windows\\system32;C:\\unrelated",
      "C:\\Git\\bin"
    ),
    "C:\\Git\\bin;/usr/bin;/bin"
  );
});

test("a refusal displays the exact proposed changes and writes nothing", async () => {
  const workspace = fixtureWorkspace("codetour-host-refusal-");
  try {
    await withCliEntry(async () => {
      const terminal = session("n");
      const report = await runHostSetup("vscode", terminal, workspace);
      // The exact change is displayed before any approval is asked.
      const output = terminal.printed.join("\n");
      assert.match(output, /\.mcp\.json/, "the target file is named");
      assert.match(output, /mcpServers\.codetourApp/, "the exact key path is named");
      assert.match(output, /mcp-app/, "the proposed entry names the shipped MCP entry");
      assert.match(output, /"--stdio"/, "the proposed entry names the stdio transport");
      assert.match(output, /CODETOUR_WORKSPACE/, "the proposed entry names the workspace env");
      assert.match(output, /CODETOUR_EDITOR_ADAPTER/, "the proposed entry declares its editor adapter");
      assert.match(output, /vscode-cli/);
      assert.match(output, /--goto/);
      assertRecordedLauncher(output, cli);
      // The approval was asked exactly once, after the display.
      assert.equal(terminal.asked.length, 1);
      // A refusal mutates nothing.
      assert.equal(report.refused, true);
      assert.equal(report.exitCode, 0);
      assert.deepEqual(report.applied, []);
      assert.ok(!existsSync(path.join(workspace, ".mcp.json")), "no file was written");
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("absent capabilities are reported and nothing is written for them", async () => {
  const workspace = fixtureWorkspace("codetour-host-absent-");
  const zedSettings = path.join(workspace, "zed-home", "settings.json");
  try {
    await withCliEntry(() => withZedSettings(zedSettings, async () => {
      // Every host proposes both protocols; the unsupported ones are reported.
      const plans = await planHostRegistrations("all", workspace);
      assert.deepEqual(plans.map(plan => [plan.id, plan.state]), [
        ["vscode-mcp", "ready"],
        ["vscode-acp", "capability-absent"],
        ["zed-acp", "ready"],
        ["zed-mcp", "capability-absent"]
      ]);
      const absent = plans.filter(plan => plan.state === "capability-absent");
      assert.ok(absent.every(plan => plan.detail.length > 0), "each absence carries a reason");
      assert.ok(absent.every(plan => plan.entry === undefined), "an absent capability proposes no entry");

      // Setting up VS Code reports its absent ACP capability and asks only
      // about the MCP change; a refusal still writes nothing at all.
      const vscode = session("n");
      const vscodeReport = await runHostSetup("vscode", vscode, workspace);
      assert.match(vscode.printed.join("\n"), /capability absent/i);
      assert.match(vscode.printed.join("\n"), /ACP/);
      assert.equal(vscodeReport.refused, true);
      assert.ok(!existsSync(path.join(workspace, ".mcp.json")));
      assert.ok(!existsSync(zedSettings), "an unselected host is untouched");
    }));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an approval writes the Zed ACP registration and no MCP registration", async () => {
  const workspace = fixtureWorkspace("codetour-host-zed-");
  const zedSettings = path.join(workspace, "zed-home", "settings.json");
  try {
    await withCliEntry(() => withZedSettings(zedSettings, async () => {
      const terminal = session("yes");
      const report = await runHostSetup("zed", terminal, workspace);
      assert.equal(report.refused, false);
      assert.equal(report.exitCode, 0, report.errors.join("\n"));
      assert.deepEqual(report.applied, ["zed-acp"]);
      // The exact entry the display proposed is what lands in the file.
      const written = JSON.parse(readFileSync(zedSettings, "utf8"));
      assert.deepEqual(Object.keys(written), ["agent_servers"], "no MCP key is written for Zed");
      const entry = written.agent_servers.CodeTour;
      assert.equal(entry.type, "custom");
      assert.equal(entry.command, process.execPath);
      assert.deepEqual(entry.args, [cli, "acp", "serve"]);
      // The display named the same file and key path.
      const output = terminal.printed.join("\n");
      assert.match(output, /agent_servers\.CodeTour/);
      assert.match(output, /"acp"/);
      assert.match(output, /capability absent/i, "the absent MCP capability is still reported");
    }));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an approval writes the registration into a fresh configuration", async () => {
  const workspace = fixtureWorkspace("codetour-host-fresh-");
  // Git for Windows uses forward slashes; expectations follow the product's
  // repositoryRoot spelling rather than realpath's native backslashes.
  const recordedWorkspace = repositoryRoot(workspace);
  const vscodeCli = path.join(workspace, "bin", "code-insiders");
  const setupPath = fixturePath(["/usr/bin", "/bin", "/fixture/agent-bin"]);
  try {
    await withCliEntry(() => withVsCodeCli(vscodeCli, () => withPath(setupPath, async () => {
      const terminal = session("y");
      const report = await runHostSetup("vscode", terminal, workspace);
      assert.equal(report.exitCode, 0, report.errors.join("\n"));
      assert.deepEqual(report.applied, ["vscode-mcp"]);
      const written = JSON.parse(readFileSync(path.join(workspace, ".mcp.json"), "utf8"));
      assert.deepEqual(Object.keys(written), ["mcpServers"]);
      // One owner of the server identity (spec #457 follow-up): the
      // registration key is the same constant the #461 relay guard filters by
      // and the Copilot launch entry disables — renaming that constant turns
      // this assertion red, proving the three owners share one name.
      assert.deepEqual(Object.keys(written.mcpServers), [CODETOUR_GRAPHICAL_MCP_SERVER_NAME]);
      const entry = written.mcpServers.codetourApp;
      assert.equal(entry.type, "stdio");
      assert.equal(entry.command, process.execPath);
      assert.deepEqual(entry.args, [cli, "mcp-app", "serve", "--stdio"]);
      assert.deepEqual(entry.env, {
        CODETOUR_WORKSPACE: recordedWorkspace,
        PATH: setupPath,
        CODETOUR_EDITOR_ADAPTER: expectedEditorAdapter(vscodeCli)
      });
      assert.deepEqual(entry.tools, ["*"]);
      assert.match(terminal.printed.join("\n"), /Applied mcpServers\.codetourApp/);
    })));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the VS Code registration records the setup shell's PATH for agent discovery", async () => {
  // A GUI-launched Host spawns the server with the minimal launchd PATH, on
  // which no agent CLI lives: the catalogue resolves its fixed commands on
  // PATH, so every profile would report not-installed. The registration
  // therefore records the PATH of the shell that performed the setup — the
  // exact entry, PATH included, is displayed before approval.
  const workspace = fixtureWorkspace("codetour-host-path-");
  const setupPath = fixturePath(["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/fixture/agent-bin"]);
  try {
    await withCliEntry(() => withPath(setupPath, async () => {
      // The plan carries the setup PATH before anything is written.
      const plans = await planHostRegistrations("vscode", workspace);
      const plan = plans.find(candidate => candidate.id === "vscode-mcp");
      assert.equal(plan?.state, "ready");
      const planned = (plan?.entry ?? {}) as { env?: Record<string, unknown> };
      assert.equal(planned.env?.PATH, setupPath, "the proposed entry records the setup shell's PATH");

      // The approval writes exactly what was displayed.
      const terminal = session("y");
      const report = await runHostSetup("vscode", terminal, workspace);
      assert.equal(report.exitCode, 0, report.errors.join("\n"));
      const written = JSON.parse(readFileSync(path.join(workspace, ".mcp.json"), "utf8"));
      assert.equal(written.mcpServers.codetourApp.env.PATH, setupPath);
      // The display showed the recorded PATH for approval.
      assert.match(terminal.printed.join("\n"), /"PATH"/);
    }));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the VS Code display warns before approval that its machine-specific entry must not be committed", async () => {
  const workspace = fixtureWorkspace("codetour-host-path-warning-");
  const setupPath = fixturePath(["/usr/bin", "/bin", "/fixture/agent-bin"]);
  try {
    await withCliEntry(() => withPath(setupPath, async () => {
      const terminal = session("n");
      let displayAtApproval = "";
      terminal.ask = async (prompt: string) => {
        terminal.asked.push(prompt);
        displayAtApproval = terminal.printed.join("\n");
        return "n";
      };
      const report = await runHostSetup("vscode", terminal, workspace);
      assert.equal(report.refused, true);
      assert.equal(terminal.asked.length, 1);
      assert.match(displayAtApproval, /WARNING/);
      assert.match(displayAtApproval, /machine-specific PATH/);
      assert.match(displayAtApproval, /workspace data/);
      assert.match(displayAtApproval, /must not be committed/);
      assert.match(displayAtApproval, /\.mcp\.json/);
      assert.equal(existsSync(path.join(workspace, ".mcp.json")), false, "a refusal still writes nothing");
    }));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an approval adds only the managed entry to an existing configuration", async () => {
  const workspace = fixtureWorkspace("codetour-host-existing-");
  const file = path.join(workspace, ".mcp.json");
  const thirdParty = {
    mcpServers: {
      playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"] }
    },
    otherSetting: { nested: [1, 2, 3] }
  };
  try {
    writeFileSync(file, JSON.stringify(thirdParty, null, 4) + "\n");
    await withCliEntry(async () => {
      const report = await runHostSetup("vscode", session("y"), workspace);
      assert.equal(report.exitCode, 0, report.errors.join("\n"));
      const written = JSON.parse(readFileSync(file, "utf8"));
      // Third-party settings survive with their exact values.
      assert.deepEqual(written.mcpServers.playwright, thirdParty.mcpServers.playwright);
      assert.deepEqual(written.otherSetting, thirdParty.otherSetting);
      // The managed entry is added alongside, not instead of.
      assert.equal(written.mcpServers.codetourApp.type, "stdio");
      assert.deepEqual(Object.keys(written.mcpServers).sort(), ["codetourApp", "playwright"]);
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a conflicting entry is reported and never overwritten", async () => {
  const workspace = fixtureWorkspace("codetour-host-conflict-");
  const file = path.join(workspace, ".mcp.json");
  const foreign = { mcpServers: { codetourApp: { command: "someone-elses-server", args: [] } } };
  try {
    writeFileSync(file, JSON.stringify(foreign, null, 2) + "\n");
    const before = readFileSync(file, "utf8");
    await withCliEntry(async () => {
      const terminal = session("y");
      const report = await runHostSetup("vscode", terminal, workspace);
      // The conflict is displayed; no approval is asked because nothing is writable.
      assert.match(terminal.printed.join("\n"), /CONFLICT/);
      assert.match(terminal.printed.join("\n"), /someone-elses-server/);
      assert.equal(terminal.asked.length, 0);
      assert.equal(report.exitCode, 1);
      assert.deepEqual(report.applied, []);
      assert.equal(readFileSync(file, "utf8"), before, "the conflicting file is byte-identical");
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an edit made between the display and the approval is never overwritten", async () => {
  const workspace = fixtureWorkspace("codetour-host-race-");
  const file = path.join(workspace, ".mcp.json");
  try {
    await withCliEntry(async () => {
      const terminal = session("y");
      // The user edits the file after the proposal was displayed but before
      // answering: the ask seam edits the file when the question arrives.
      terminal.ask = async (prompt: string) => {
        terminal.asked.push(prompt);
        writeFileSync(file, JSON.stringify({
          mcpServers: { codetourApp: { command: "edited-while-asking" } }
        }) + "\n");
        return "y";
      };
      const report = await runHostSetup("vscode", terminal, workspace);
      assert.equal(report.exitCode, 1);
      assert.deepEqual(report.applied, []);
      assert.match(report.errors.join("\n"), /left untouched/);
      const written = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(written.mcpServers.codetourApp.command, "edited-while-asking");
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an unparseable configuration is refused before any write", async () => {
  const workspace = fixtureWorkspace("codetour-host-unparseable-");
  const file = path.join(workspace, ".mcp.json");
  try {
    writeFileSync(file, "{ this is not json\n");
    const before = readFileSync(file, "utf8");
    await withCliEntry(async () => {
      const terminal = session("y");
      const report = await runHostSetup("vscode", terminal, workspace);
      assert.equal(report.exitCode, 1);
      assert.equal(terminal.asked.length, 0, "nothing approvable, so no approval is asked");
      assert.match(terminal.printed.join("\n"), /blocked/);
      assert.equal(readFileSync(file, "utf8"), before);
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("running setup twice changes nothing the second time", async () => {
  const workspace = fixtureWorkspace("codetour-host-twice-");
  const file = path.join(workspace, ".mcp.json");
  try {
    await withCliEntry(async () => {
      const first = await runHostSetup("vscode", session("y"), workspace);
      assert.equal(first.exitCode, 0, first.errors.join("\n"));
      const afterFirst = readFileSync(file, "utf8");
      // The second run finds the entry already current: no approval, no write.
      const terminal = session("y");
      const second = await runHostSetup("vscode", terminal, workspace);
      assert.equal(second.exitCode, 0, second.errors.join("\n"));
      assert.equal(terminal.asked.length, 0, "nothing writable, so no approval is asked");
      assert.deepEqual(second.applied, []);
      assert.match(terminal.printed.join("\n"), /already current/);
      assert.equal(readFileSync(file, "utf8"), afterFirst, "the file is not rewritten");
      // And no duplicate key appeared.
      const written = JSON.parse(afterFirst);
      assert.deepEqual(Object.keys(written.mcpServers), ["codetourApp"]);
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an unknown host and a non-interactive approval are explicit refusals", async () => {
  const workspace = fixtureWorkspace("codetour-host-refusals-");
  try {
    await withCliEntry(async () => {
      const unknown = await runHostSetup("emacs", session("y"), workspace);
      assert.equal(unknown.exitCode, 1);
      assert.match(unknown.errors.join("\n"), /Unknown host: emacs/);
      assert.match(unknown.errors.join("\n"), /vscode, zed/);

      // Without a terminal the plan is still displayed, but nothing can be
      // approved, so nothing is written.
      const terminal = session("y", false);
      const nonInteractive = await runHostSetup("vscode", terminal, workspace);
      assert.equal(nonInteractive.exitCode, 1);
      assert.match(nonInteractive.errors.join("\n"), /interactive terminal/);
      assert.match(terminal.printed.join("\n"), /mcpServers\.codetourApp/, "the plan is still displayed");
      assert.equal(terminal.asked.length, 0);
      assert.ok(!existsSync(path.join(workspace, ".mcp.json")));
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a setup outside a Git worktree is blocked for the workspace registration", async () => {
  const somewhere = mkdtempSync(path.join(os.tmpdir(), "codetour-host-noworktree-"));
  try {
    await withCliEntry(async () => {
      const terminal = session("y");
      const report = await runHostSetup("vscode", terminal, somewhere);
      assert.equal(report.exitCode, 1);
      assert.match(terminal.printed.join("\n"), /blocked/);
      assert.match(terminal.printed.join("\n"), /Git worktree/);
      assert.ok(!existsSync(path.join(somewhere, ".mcp.json")));
    });
  } finally {
    rmSync(somewhere, { recursive: true, force: true });
  }
});

test("remove deletes only the managed entry and preserves third-party settings", async () => {
  const workspace = fixtureWorkspace("codetour-host-remove-");
  const file = path.join(workspace, ".mcp.json");
  try {
    writeFileSync(file, JSON.stringify({
      mcpServers: { playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"] } },
      otherSetting: true
    }) + "\n");
    await withCliEntry(async () => {
      assert.equal((await runHostSetup("vscode", session("y"), workspace)).exitCode, 0);
      const report = await runHostRemove("vscode", workspace);
      assert.equal(report.exitCode, 0, report.errors.join("\n"));
      const written = JSON.parse(readFileSync(file, "utf8"));
      assert.deepEqual(written.mcpServers, {
        playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"] }
      }, "the third-party server survives untouched");
      assert.equal(written.otherSetting, true);
      assert.equal(written.mcpServers.codetourApp, undefined, "the managed entry is gone");
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("remove deletes a file it emptied, and a second remove is a no-op", async () => {
  const workspace = fixtureWorkspace("codetour-host-remove-empty-");
  const file = path.join(workspace, ".mcp.json");
  try {
    await withCliEntry(async () => {
      assert.equal((await runHostSetup("vscode", session("y"), workspace)).exitCode, 0);
      assert.ok(existsSync(file));
      const first = await runHostRemove("vscode", workspace);
      assert.equal(first.exitCode, 0, first.errors.join("\n"));
      assert.ok(!existsSync(file), "the file the removal emptied is deleted");
      const second = await runHostRemove("vscode", workspace);
      assert.equal(second.exitCode, 0);
      assert.ok(second.results.every(result => result.state !== "removed"), "nothing left to remove");
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("remove preserves a user-modified entry and reports it", async () => {
  const workspace = fixtureWorkspace("codetour-host-remove-modified-");
  const file = path.join(workspace, ".mcp.json");
  try {
    await withCliEntry(async () => {
      assert.equal((await runHostSetup("vscode", session("y"), workspace)).exitCode, 0);
      // The user edits the managed entry after the setup.
      const written = JSON.parse(readFileSync(file, "utf8"));
      written.mcpServers.codetourApp.env.CODETOUR_EXTRA = "user-edit";
      writeFileSync(file, JSON.stringify(written, null, 2) + "\n");
      const before = readFileSync(file, "utf8");
      const report = await runHostRemove("vscode", workspace);
      assert.equal(report.exitCode, 1);
      const result = report.results.find(r => r.id === "vscode-mcp");
      assert.equal(result?.state, "modified");
      assert.match(result?.detail ?? "", /left untouched|differs/);
      assert.equal(readFileSync(file, "utf8"), before, "the user-modified entry is preserved byte for byte");
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("remove on a fresh configuration is a no-op", async () => {
  const workspace = fixtureWorkspace("codetour-host-remove-fresh-");
  try {
    await withCliEntry(async () => {
      const report = await runHostRemove("vscode", workspace);
      assert.equal(report.exitCode, 0, report.errors.join("\n"));
      assert.ok(report.results.every(result => result.state === "absent" || result.state === "capability-absent"));
      assert.ok(!existsSync(path.join(workspace, ".mcp.json")));
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("remove targets the Zed registration and preserves third-party agents", async () => {
  const workspace = fixtureWorkspace("codetour-host-remove-zed-");
  const zedSettings = path.join(workspace, "zed-home", "settings.json");
  try {
    mkdirSync(path.dirname(zedSettings), { recursive: true });
    writeFileSync(zedSettings, JSON.stringify({
      agent_servers: { "Someone Else": { type: "custom", command: "other-agent", args: [] } },
      theme: "One Dark"
    }) + "\n");
    await withCliEntry(() => withZedSettings(zedSettings, async () => {
      assert.equal((await runHostSetup("zed", session("y"), workspace)).exitCode, 0);
      const report = await runHostRemove("zed", workspace);
      assert.equal(report.exitCode, 0, report.errors.join("\n"));
      const written = JSON.parse(readFileSync(zedSettings, "utf8"));
      assert.deepEqual(written.agent_servers, {
        "Someone Else": { type: "custom", command: "other-agent", args: [] }
      });
      assert.equal(written.theme, "One Dark");
      assert.equal(written.agent_servers.CodeTour, undefined);
    }));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

/** The Host environment for a spawned entry: the process env plus the entry's own. */
function envWith(extra: Record<string, unknown>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (typeof value === "string") env[key] = value;
  }
  return env;
}

test("the written MCP registration launches from the host configuration", { timeout: 60_000 }, async () => {
  const workspace = fixtureWorkspace("codetour-host-launch-mcp-");
  try {
    await withCliEntry(async () => {
      const report = await runHostSetup("vscode", session("y"), workspace);
      assert.equal(report.exitCode, 0, report.errors.join("\n"));
      // The setup verified the launch of the entry it wrote.
      const check = report.launch.find(l => l.id === "vscode-mcp");
      assert.equal(check?.status, "verified", check?.detail);
      // Independent seam: the official MCP client launches exactly the entry
      // the Host would read from the written file, over the stdio transport
      // VS Code uses.
      const entry = JSON.parse(readFileSync(path.join(workspace, ".mcp.json"), "utf8")).mcpServers.codetourApp;
      const transport = new StdioClientTransport({
        command: entry.command,
        args: entry.args,
        env: envWith(entry.env),
        stderr: "pipe",
        cwd: workspace
      });
      const client = new Client({ name: "codetour-host-configuration-test", version: "0.1.0" });
      try {
        await client.connect(transport);
        const tools = (await client.listTools()).tools;
        // The reader's catalogue includes the app-only codetour_reading tool
        // added by ticket #461, the app-only conversation tools added by
        // ticket #465 and the app-only review comment tools added by ticket
        // #469 (integrated after this test was written), plus the app-only
        // agent picker added by the spec #457 follow-up and the app-only
        // codetour_open port this VS Code registration declares through its
        // trusted editor adapter (ADR 0056).
        assert.deepEqual(
          tools.map(tool => tool.name).sort(),
          [
            "codetour_agent",
            "codetour_ask",
            "codetour_close",
            "codetour_open",
            "codetour_reading",
            "codetour_release",
            "codetour_review_ask",
            "codetour_review_comment",
            "codetour_review_comments",
            "codetour_step",
            "codetour_stop",
            "show_codetour"
          ]
        );
        const open = tools.find(tool => tool.name === "codetour_open");
        const openUi = (open?._meta as {
          ui?: { visibility?: string[]; entrypoints?: unknown };
        } | undefined)?.ui;
        assert.deepEqual(openUi?.visibility, ["app"]);
        assert.equal(openUi?.entrypoints, undefined);
      } finally {
        await client.close().catch(() => {});
      }
    });
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// ---------------------------------------------------------------------------
// Agent discovery under a GUI launch PATH (spec #457 agent-path fix)
// ---------------------------------------------------------------------------

/** The minimal PATH a GUI-launched Host (Dock/Spotlight) gives its children. */
const GUI_LAUNCH_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter);

/** The deterministic fake ACP agent the agent-management package builds. */
const fakeAgentScript = path.resolve(
  __dirname, "../../../packages/agent-management/dist/src/fakeAcpAgent.js"
);

const fakeAgentSkip = process.platform === "win32"
  ? "the fixture agent is a POSIX shell wrapper, which Windows does not provide"
  : existsSync(fakeAgentScript)
    ? false
    : "the agent-management package build (packages/agent-management/dist) is missing";

/** Single-quote one word for the POSIX shell the fixture wrapper runs on. */
function shellWord(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The environment a GUI-launched Host gives the server it spawns from the
 * written registration: its own minimal PATH and HOME, with the entry's
 * declared env merged over them — exactly the merge the reproduction script
 * performs. `withRecordedPath` false simulates a registration that declares
 * no PATH (the pre-fix shape).
 */
function guiLaunchEnv(entryEnv: Record<string, unknown>, withRecordedPath: boolean): Record<string, string> {
  const env: Record<string, string> = { PATH: GUI_LAUNCH_PATH };
  if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
  for (const [key, value] of Object.entries(entryEnv)) {
    if (typeof value !== "string") continue;
    if (!withRecordedPath && key === "PATH") continue;
    env[key] = value;
  }
  return env;
}

/**
 * Open the reader and ask its agent picker, on a server launched the way a
 * GUI Host launches the written registration. Returns the picker's catalogue.
 */
async function pickAgents(
  entry: { command: string; args: string[]; env: Record<string, unknown> },
  workspace: string,
  withRecordedPath: boolean
): Promise<Array<{ name: string; state: string; selected: boolean }>> {
  const transport = new StdioClientTransport({
    command: entry.command,
    args: entry.args,
    env: guiLaunchEnv(entry.env, withRecordedPath),
    stderr: "pipe",
    cwd: workspace
  });
  const client = new Client({ name: "codetour-host-agent-path-test", version: "0.1.0" });
  try {
    await client.connect(transport);
    const opened = await client.callTool({ name: "show_codetour", arguments: {} });
    const sessionId = (opened.structuredContent as { sessionId?: string } | undefined)?.sessionId;
    assert.ok(sessionId, "the opening issued a reading session");
    const picked = await client.callTool({ name: "codetour_agent", arguments: { sessionId } });
    assert.ok(!picked.isError, JSON.stringify(picked.content));
    const agents = (picked.structuredContent as { agents?: { agents?: unknown } } | undefined)
      ?.agents as { agents?: Array<{ name: string; state: string; selected: boolean }> } | undefined;
    return agents?.agents ?? [];
  } finally {
    await client.close().catch(() => {});
  }
}

test("a GUI-PATH launch discovers and spawns the agents on the recorded PATH", { skip: fakeAgentSkip, timeout: 120_000 }, async () => {
  const workspace = fixtureWorkspace("codetour-host-agent-path-");
  try {
    // A fixture agent CLI on a bin directory the GUI PATH does not have: the
    // same shape as an installed agent CLI living in a user bin directory.
    const bin = path.join(workspace, "fixture-bin");
    mkdirSync(bin, { recursive: true });
    const agentLog = path.join(workspace, "fixture-agent.log");
    writeFileSync(
      path.join(bin, "copilot"),
      `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(fakeAgentScript)} ${shellWord(agentLog)}\n`,
      { mode: 0o755 }
    );
    const setupPath = [bin, GUI_LAUNCH_PATH].join(path.delimiter);
    await withCliEntry(() => withPath(setupPath, async () => {
      const report = await runHostSetup("vscode", session("y"), workspace);
      assert.equal(report.exitCode, 0, report.errors.join("\n"));
    }));
    const entry = JSON.parse(readFileSync(path.join(workspace, ".mcp.json"), "utf8")).mcpServers.codetourApp as {
      command: string; args: string[]; env: Record<string, unknown>;
    };
    assert.equal(entry.env.PATH, setupPath, "the registration recorded the setup shell's PATH");

    // The Host launch merges the entry env over its own minimal GUI PATH, so
    // the server discovers and really spawns the fixture agent through the
    // recorded PATH: the probe's ACP handshake reached the fake agent.
    const discovered = await pickAgents(entry, workspace, true);
    const copilot = discovered.find(agent => agent.name === "Copilot");
    assert.equal(copilot?.state, "available", JSON.stringify(discovered));
    assert.equal(copilot?.selected, true);
    const records = readFileSync(agentLog, "utf8").split("\n").filter(line => line.trim())
      .map(line => (JSON.parse(line) as { method?: string }).method);
    assert.ok(records.includes("initialize"), "the probe spawned the agent and initialized it");
    assert.ok(records.includes("session/new"), "the probe opened and released a session");

    // The contrast that proves the mechanism: the same server launched under
    // the GUI PATH without the recorded PATH finds nothing — the reproduced
    // failure — so discovery genuinely depends on the registration's PATH,
    // not on a path hardcoded into the product.
    const withoutRecorded = await pickAgents(entry, workspace, false);
    assert.equal(
      withoutRecorded.find(agent => agent.name === "Copilot")?.state,
      "not-installed",
      JSON.stringify(withoutRecorded)
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the written Zed ACP registration launches from the host configuration", { timeout: 60_000 }, async () => {
  const workspace = fixtureWorkspace("codetour-host-launch-acp-");
  const zedSettings = path.join(workspace, "zed-home", "settings.json");
  try {
    await withCliEntry(() => withZedSettings(zedSettings, async () => {
      const report = await runHostSetup("zed", session("y"), workspace);
      assert.equal(report.exitCode, 0, report.errors.join("\n"));
      const check = report.launch.find(l => l.id === "zed-acp");
      assert.equal(check?.status, "verified", check?.detail);
      // Independent seam: the ACP SDK client launches exactly the entry the
      // Host would read from the written settings file.
      const entry = JSON.parse(readFileSync(zedSettings, "utf8")).agent_servers.CodeTour;
      const child = spawn(entry.command, entry.args, {
        cwd: workspace, env: envWith({}), stdio: ["pipe", "pipe", "pipe"]
      });
      const closed = once(child, "close");
      const connection = acp.client({ name: "codetour-host-configuration-test" }).connect(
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
        assert.equal(initialized.agentInfo?.name, "codetour");
      } finally {
        connection.close();
        child.stdin.end();
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await closed;
      }
    }));
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// ---------------------------------------------------------------------------
// The CLI bundle seam: `codetour host ...` spawned from dist/cli.js
// ---------------------------------------------------------------------------

function runCli(cwd: string, args: string[], overrides: Record<string, string> = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd, encoding: "utf8", timeout: 120_000,
    env: { ...process.env, ...overrides }
  });
}

// The approval only runs on a terminal: the same pseudo-terminal pattern the
// agent picker tests use, with this ticket's own driver.
const ptyDriver = path.resolve(__dirname, "../../../test/host-setup-pty.py");
const python = spawnSync("python3", ["--version"], { encoding: "utf8" });
const ptySkip = process.platform === "win32"
  ? "the pseudo-terminal driver needs termios, which Windows does not provide"
  : python.status === 0 ? false : "python3 is not available for a pseudo-terminal run";

function answerHostSetup(cwd: string, host: string, answer: string, overrides: Record<string, string> = {}) {
  return spawnSync("python3", [ptyDriver, process.execPath, cli, host, answer], {
    cwd, encoding: "utf8", timeout: 180_000,
    env: { ...process.env, ...overrides }
  });
}

test("the CLI lists every host registration proposal and its state", () => {
  const workspace = fixtureWorkspace("codetour-host-cli-list-");
  const zedSettings = path.join(workspace, "zed-home", "settings.json");
  try {
    const listed = runCli(workspace, ["host", "list"], { CODETOUR_ZED_SETTINGS: zedSettings });
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /Host registrations:/);
    assert.match(listed.stdout, /\[mcp\] Visual Studio Code — MCP Apps reader: ready/);
    assert.match(listed.stdout, /mcpServers\.codetourApp/);
    assert.match(listed.stdout, /\[acp\] Visual Studio Code — ACP agent: capability absent/);
    assert.match(listed.stdout, /\[acp\] Zed — ACP agent: ready/);
    assert.match(listed.stdout, /agent_servers\.CodeTour/);
    assert.match(listed.stdout, /\[mcp\] Zed — MCP Apps reader: capability absent/);
    assert.ok(!existsSync(path.join(workspace, ".mcp.json")), "listing writes nothing");
    assert.ok(!existsSync(zedSettings));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the CLI refuses a non-interactive setup after displaying the plan", () => {
  const workspace = fixtureWorkspace("codetour-host-cli-nontty-");
  try {
    const setup = runCli(workspace, ["host", "setup", "vscode"]);
    assert.equal(setup.status, 1);
    assert.match(setup.stdout, /Host registration proposal \(vscode\):/);
    assert.match(setup.stdout, /mcpServers\.codetourApp/, "the exact change is displayed");
    assert.match(setup.stderr, /interactive terminal/);
    assert.ok(!existsSync(path.join(workspace, ".mcp.json")), "nothing was written");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the CLI rejects an unknown host explicitly", () => {
  const workspace = fixtureWorkspace("codetour-host-cli-unknown-");
  try {
    const setup = runCli(workspace, ["host", "setup", "emacs"]);
    assert.equal(setup.status, 1);
    assert.match(setup.stderr, /Unknown host: emacs/);
    assert.match(setup.stderr, /vscode, zed/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the CLI removes only the managed entry from a pre-existing configuration", () => {
  const workspace = fixtureWorkspace("codetour-host-cli-remove-");
  const recordedWorkspace = repositoryRoot(workspace);
  const file = path.join(workspace, ".mcp.json");
  const setupPath = fixturePath(["/usr/bin", "/bin", "/fixture/agent-bin"]);
  try {
    // The exact entry the CLI would write, next to a third-party server.
    writeFileSync(file, JSON.stringify({
      mcpServers: {
        codetourApp: {
          type: "stdio",
          command: process.execPath,
          args: [cli, "mcp-app", "serve", "--stdio"],
          env: {
            CODETOUR_WORKSPACE: recordedWorkspace,
            PATH: setupPath,
            CODETOUR_EDITOR_ADAPTER: expectedEditorAdapter()
          },
          tools: ["*"]
        },
        playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"] }
      }
    }, null, 2) + "\n");
    const removed = runCli(workspace, ["host", "remove", "vscode"], { PATH: setupPath });
    assert.equal(removed.status, 0, removed.stderr);
    assert.match(removed.stdout, /vscode-mcp: removed/);
    const written = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(written.mcpServers, {
      playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"] }
    });
    // A second remove is a no-op.
    const again = runCli(workspace, ["host", "remove", "vscode"]);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /vscode-mcp: absent/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the CLI approves a setup in a real terminal and verifies the launch", { skip: ptySkip, timeout: 180_000 }, () => {
  const workspace = fixtureWorkspace("codetour-host-cli-pty-yes-");
  try {
    const setup = answerHostSetup(workspace, "vscode", "y");
    assert.equal(setup.status, 0, setup.stderr + setup.stdout);
    assert.match(setup.stdout, /Apply the 1 proposed change\(s\)\? \[y\/N\]/);
    assert.match(setup.stdout, /Applied mcpServers\.codetourApp/);
    assert.match(setup.stdout, /Launch check vscode-mcp: verified/);
    const written = JSON.parse(readFileSync(path.join(workspace, ".mcp.json"), "utf8"));
    assert.equal(written.mcpServers.codetourApp.type, "stdio");
    // Re-running the approved setup changes nothing.
    const again = answerHostSetup(workspace, "vscode", "y");
    assert.equal(again.status, 0, again.stderr + again.stdout);
    assert.match(again.stdout, /already current/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the CLI refusal in a real terminal mutates nothing", { skip: ptySkip, timeout: 180_000 }, () => {
  const workspace = fixtureWorkspace("codetour-host-cli-pty-no-");
  try {
    const setup = answerHostSetup(workspace, "vscode", "n");
    assert.equal(setup.status, 0, setup.stderr + setup.stdout);
    assert.match(setup.stdout, /Refused; no file was changed\./);
    assert.ok(!existsSync(path.join(workspace, ".mcp.json")), "a refusal writes nothing");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("setup all proposes every host and applies both supported registrations", async () => {
  const workspace = fixtureWorkspace("codetour-host-all-");
  const zedSettings = path.join(workspace, "zed-home", "settings.json");
  try {
    await withCliEntry(() => withZedSettings(zedSettings, async () => {
      const terminal = session("y");
      const report = await runHostSetup("all", terminal, workspace);
      assert.equal(report.exitCode, 0, report.errors.join("\n"));
      assert.deepEqual(report.applied.slice().sort(), ["vscode-mcp", "zed-acp"]);
      assert.deepEqual(report.plans.map(plan => [plan.id, plan.state]), [
        ["vscode-mcp", "ready"],
        ["vscode-acp", "capability-absent"],
        ["zed-acp", "ready"],
        ["zed-mcp", "capability-absent"]
      ]);
      assert.ok(existsSync(path.join(workspace, ".mcp.json")));
      assert.ok(existsSync(zedSettings));
      assert.deepEqual(
        report.launch.map(check => [check.id, check.status]).sort(),
        [["vscode-mcp", "verified"], ["zed-acp", "verified"]]
      );
      // remove all takes both back out.
      const removed = await runHostRemove("all", workspace);
      assert.equal(removed.exitCode, 0, removed.errors.join("\n"));
      assert.ok(!existsSync(path.join(workspace, ".mcp.json")), "the emptied workspace file is deleted");
      assert.ok(!existsSync(zedSettings), "the emptied settings file is deleted");
    }));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
