import { test } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,
  statSync, writeFileSync
} from "node:fs";
import * as os from "os";
import * as path from "path";
import { COPILOT_PLUGIN_FILES } from "./copilot-plugin.generated";

const cli = path.resolve(__dirname, "../../cli.js");

function temporaryDirectory(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Agent commands are machine-level actions: they must work outside any Git
// worktree, so every run uses an empty temporary directory as its workspace.
function agentEnvironment(cwd: string, overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // COPILOT_HOME redirects the user directory itself, so a test never reads
    // the real ~/.copilot directory.
    COPILOT_HOME: path.join(cwd, "copilot-home"),
    // The Agent Plugins 1.0 directory is installed directly in tests: the
    // real `copilot plugin install` is exercised by
    // test/copilot-plugin-install.test.mjs against the installed CLI.
    CODETOUR_COPILOT_PLUGIN_DIR: path.join(cwd, "copilot-plugin"),
    // Same for Pi: the package and its declaration stay in the workspace.
    PI_CODING_AGENT_DIR: path.join(cwd, "pi-agent"),
    ...overrides
  };
}

function run(cwd: string, args: string[], overrides: Record<string, string> = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd, encoding: "utf8", env: agentEnvironment(cwd, overrides)
  });
}

// The picker only runs on a terminal, which no test runner provides. The
// repository already drives its terminal surfaces through a Python
// pseudo-terminal (`test/standalone-terminal-smoke.py`); the same helper
// answers the picker. A host without `python3` skips the run.
const ptyDriver = path.resolve(__dirname, "../../../test/agent-picker-pty.py");
const python = spawnSync("python3", ["--version"], { encoding: "utf8" });
const ptySkip = process.platform === "win32"
  ? "the pseudo-terminal driver needs termios, which Windows does not provide"
  : python.status === 0 ? false : "python3 is not available for a pseudo-terminal run";

// The host CLIs are not installed on CI runners. These stubs answer the probes
// --agents and --doctor use, so a test about CodeTour's own installation state
// does not depend on a host being present.
function fakeHostPath(workspace: string): string {
  const bin = path.join(workspace, "host-bin");
  mkdirSync(bin, { recursive: true });
  const stubs: Record<string, string> = {
    copilot: "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'GitHub Copilot CLI 1.0.106'; fi\nexit 0\n",
    pi: "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '0.1.0'; fi\nexit 0\n",
    code: "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '1.101.0'; fi\nif [ \"$1\" = \"--list-extensions\" ]; then exit 0; fi\nexit 0\n"
  };
  for (const [name, content] of Object.entries(stubs)) {
    const file = path.join(bin, name);
    writeFileSync(file, content);
    chmodSync(file, 0o755);
  }
  return bin + path.delimiter + (process.env.PATH ?? "");
}

// Answer the picker at a real terminal: the transcript carries both the
// offered list and the outcome of the install.
// VS Code is disabled unless a test overrides it: an answer must never install
// the extension into the developer's real editor.
function answerPicker(cwd: string, answer: string, overrides: Record<string, string> = {}) {
  return spawnSync("python3", [ptyDriver, process.execPath, cli, answer], {
    cwd, encoding: "utf8", timeout: 180000,
    env: agentEnvironment(cwd, { CODETOUR_DISABLE_AGENTS: "vscode", ...overrides })
  });
}

function pluginDirectory(workspace: string): string {
  return path.join(workspace, "copilot-plugin");
}

// Every file under a managed directory: an install that leaves a current
// installation alone changes neither the list nor the timestamps.
function managedFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const entryPath = path.join(directory, entry.name);
    return entry.isDirectory() ? managedFiles(entryPath) : [entryPath];
  }).sort();
}

test("an install writes the Agent Plugins 1.0 plugin", () => {
  const workspace = temporaryDirectory("codetour-plugin-install-");
  try {
    const install = run(workspace, ["--install", "copilot"]);
    assert.equal(install.status, 0, install.stderr);
    assert.match(install.stdout, /Installed the CodeTour plugin/);

    for (const [name, content] of Object.entries(COPILOT_PLUGIN_FILES)) {
      assert.equal(readFileSync(path.join(pluginDirectory(workspace), ...name.split("/")), "utf8"), content);
    }
    // The plugin declares no server of any kind.
    assert.equal(existsSync(path.join(pluginDirectory(workspace), "mcp.json")), false);

    // A correct installation is not rewritten.
    const pluginFile = path.join(pluginDirectory(workspace), "plugin.json");
    const before = readFileSync(pluginFile, "utf8");
    assert.equal(run(workspace, ["--install", "copilot"]).status, 0);
    assert.equal(readFileSync(pluginFile, "utf8"), before);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an uninstall removes the plugin", () => {
  const workspace = temporaryDirectory("codetour-plugin-uninstall-");
  try {
    assert.equal(run(workspace, ["--install", "copilot"]).status, 0);
    assert.ok(existsSync(path.join(pluginDirectory(workspace), "plugin.json")));
    const removed = run(workspace, ["--uninstall", "copilot"]);
    assert.equal(removed.status, 0, removed.stderr);
    assert.ok(!existsSync(path.join(pluginDirectory(workspace), "plugin.json")), "the owned plugin files are removed");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an uninstall preserves plugin files edited by the user", () => {
  const workspace = temporaryDirectory("codetour-plugin-uninstall-edited-");
  try {
    assert.equal(run(workspace, ["--install", "copilot"]).status, 0);
    const edited = path.join(pluginDirectory(workspace), "plugin.json");
    writeFileSync(edited, "// edited by the user\n");
    const foreign = path.join(pluginDirectory(workspace), "notes", "mine.txt");
    mkdirSync(path.dirname(foreign), { recursive: true });
    writeFileSync(foreign, "user notes\n");
    const removed = run(workspace, ["--uninstall", "copilot"]);
    assert.equal(removed.status, 0, removed.stderr);
    assert.match(removed.stdout, /Left plugin\.json .* untouched/);
    assert.equal(readFileSync(edited, "utf8"), "// edited by the user\n");
    assert.equal(readFileSync(foreign, "utf8"), "user notes\n", "foreign files in the managed directory are preserved");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("`--agents` and `--doctor` report an absent host with the command that installs it", () => {
  const workspace = temporaryDirectory("codetour-agents-absent-");
  const emptyPath = path.join(workspace, "empty-path");
  mkdirSync(emptyPath, { recursive: true });
  try {
    const agents = run(workspace, ["--agents"], { PATH: emptyPath });
    assert.equal(agents.status, 0, agents.stderr);
    for (const id of ["copilot", "pi", "vscode"]) {
      assert.match(agents.stdout, new RegExp(`^  absent: .*'codetour --install ${id}'`, "m"));
    }
    const doctor = run(workspace, ["--doctor"], { PATH: emptyPath });
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.match(doctor.stdout, /^copilot: absent\. /m);
    assert.match(doctor.stdout, /^pi: absent\. /m);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a host that cannot host the integration is reported incompatible and installs nothing", {
  skip: process.platform === "win32"
}, () => {
  const workspace = temporaryDirectory("codetour-agents-incompatible-");
  const bin = path.join(workspace, "bin");
  mkdirSync(bin);
  try {
    // A Copilot CLI old enough to answer --version but without the `plugin`
    // command: the host exists, it cannot host an Agent Plugins 1.0 plugin.
    const copilot = path.join(bin, "copilot");
    writeFileSync(copilot, [
      "#!/bin/sh",
      "if [ \"$1\" = \"--version\" ]; then echo 'GitHub Copilot CLI 0.0.4.'; exit 0; fi",
      "exit 64"
    ].join("\n") + "\n");
    chmodSync(copilot, 0o755);
    const env = {
      PATH: bin + path.delimiter + (process.env.PATH ?? ""),
      COPILOT_HOME: path.join(workspace, "copilot-home"),
      // No managed plugin override: the real prerequisite decides.
      CODETOUR_COPILOT_PLUGIN_DIR: "",
      PI_CODING_AGENT_DIR: path.join(workspace, "pi-agent")
    };
    const runCli = (args: string[]) => spawnSync(process.execPath, [cli, ...args], {
      cwd: workspace, encoding: "utf8", env: { ...process.env, ...env }
    });
    const agents = runCli(["--agents"]);
    assert.equal(agents.status, 0, agents.stderr);
    assert.match(agents.stdout, /^  incompatible: .*has no 'plugin' command/m);
    const installed = runCli(["--install", "copilot"]);
    assert.equal(installed.status, 1);
    assert.match(installed.stderr, /has no 'plugin' command/);
    assert.deepEqual(readdirSync(workspace), ["bin"], "nothing was written");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the agent diagnostics report a missing plugin", {
  skip: process.platform === "win32"
}, () => {
  const workspace = temporaryDirectory("codetour-plugin-status-");
  const pathWithHosts = fakeHostPath(workspace);
  try {
    assert.equal(run(workspace, ["--install", "copilot"], { PATH: pathWithHosts }).status, 0);
    rmSync(pluginDirectory(workspace), { recursive: true, force: true });

    // A machine without the plugin holds nothing CodeTour owns: the honest
    // state is `not-installed`, with the command that installs it.
    const agents = run(workspace, ["--agents"], { PATH: pathWithHosts });
    assert.equal(agents.status, 0, agents.stderr);
    assert.match(agents.stdout, /copilot\tGitHub Copilot CLI/);
    assert.match(agents.stdout, /pi\tPi coding agent/);
    assert.match(agents.stdout, /not-installed/);
    assert.match(agents.stdout, /Run 'codetour --install copilot' to install it/);
    assert.match(run(workspace, ["--doctor"], { PATH: pathWithHosts }).stdout, /^copilot: not-installed\. /m);

    assert.equal(run(workspace, ["--install", "copilot"], { PATH: pathWithHosts }).status, 0);
    assert.match(run(workspace, ["--doctor"], { PATH: pathWithHosts }).stdout, /^copilot: installed\. /m);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a repair install rewrites nothing that is already current", async () => {
  const workspace = temporaryDirectory("codetour-idempotent with spaces-");
  try {
    assert.equal(run(workspace, ["--install", "copilot"]).status, 0);
    // One missing file makes the Copilot integration outdated while every other
    // installed file is current: the repair must restore that file and leave
    // the others alone.
    const missing = path.join(pluginDirectory(workspace), "plugin.json");
    rmSync(missing);
    const files = () => managedFiles(pluginDirectory(workspace)).filter(file => file !== missing);
    const before = files().map(file => [file, statSync(file).mtimeMs]);
    assert.ok(before.length > 0, "the install wrote its files");
    // Filesystem timestamps are coarse on some filesystems: a rewrite in the
    // same tick as the first install would be invisible.
    await new Promise(resolve => setTimeout(resolve, 100));

    const repaired = run(workspace, ["--install", "copilot"]);
    assert.equal(repaired.status, 0, repaired.stderr);
    assert.equal(
      readFileSync(missing, "utf8"), COPILOT_PLUGIN_FILES["plugin.json"], "the missing file was restored"
    );
    assert.deepEqual(files().map(file => [file, statSync(file).mtimeMs]), before, "no current file is rewritten");
    assert.deepEqual(files(), before.map(([file]) => file), "no file is duplicated");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a repair install of a missing Pi declaration keeps the package files", async () => {
  const workspace = temporaryDirectory("codetour-idempotent-pi-");
  try {
    assert.equal(run(workspace, ["--install", "pi"]).status, 0);
    const packageDirectory = path.join(workspace, "pi-agent", "packages", "codetour-plugin");
    const before = managedFiles(packageDirectory).map(file => [file, statSync(file).mtimeMs]);
    await new Promise(resolve => setTimeout(resolve, 100));
    // The declaration is what drifted, not the package.
    writeFileSync(path.join(workspace, "pi-agent", "settings.json"), "{}\n");
    const repaired = run(workspace, ["--install", "pi"]);
    assert.equal(repaired.status, 0, repaired.stderr);
    assert.deepEqual(
      managedFiles(packageDirectory).map(file => [file, statSync(file).mtimeMs]), before,
      "no current package file is rewritten"
    );
    const settings = JSON.parse(readFileSync(path.join(workspace, "pi-agent", "settings.json"), "utf8"));
    assert.deepEqual(settings.packages, [path.resolve(packageDirectory)], "the declaration is written once");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("install, report and uninstall work in a path containing spaces", () => {
  const workspace = temporaryDirectory("codetour paths with spaces-");
  try {
    const installed = run(workspace, ["--install", "pi"]);
    assert.equal(installed.status, 0, installed.stderr);
    assert.ok(existsSync(path.join(workspace, "pi-agent", "packages", "codetour-plugin", "package.json")));
    const agents = run(workspace, ["--agents"]);
    assert.match(agents.stdout, /^pi\tPi coding agent$/m);
    assert.match(agents.stdout, /^  installed: .*with spaces/m);
    const removed = run(workspace, ["--uninstall", "pi"]);
    assert.equal(removed.status, 0, removed.stderr);
    assert.ok(!existsSync(path.join(workspace, "pi-agent", "packages", "codetour-plugin")));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the plugins still ship the critical review pack beside their skill", () => {
  for (const directory of [
    path.resolve(__dirname, "../../../packages/copilot-plugin"),
    path.resolve(__dirname, "../../../packages/pi-plugin")
  ]) {
    for (const name of [
      "skills/codetour-generate/references/codetour-adaptation.md",
      "skills/codetour-generate/references/upstream-code-review.md",
      "skills/codetour-generate/references/upstream-LICENSE.txt"
    ]) {
      assert.ok(existsSync(path.join(directory, ...name.split("/"))), `${name} in ${directory}`);
    }
  }
});

test("vscode is a valid explicit agent", () => {
  const workspace = temporaryDirectory("codetour-agents-vscode-");
  const emptyPath = path.join(workspace, "empty-path");
  mkdirSync(emptyPath, { recursive: true });
  try {
    // Naming the extension's Host is accepted; only its missing `code`
    // command stops it.
    const installed = run(workspace, ["--install", "vscode"], { PATH: emptyPath });
    assert.equal(installed.status, 1);
    assert.doesNotMatch(installed.stderr, /Unsupported agent/);
    assert.match(installed.stderr, /'code' command was not found on PATH/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an agent named explicitly is installed even when the batch excludes it", () => {
  const workspace = temporaryDirectory("codetour-agents-disabled-explicit-");
  try {
    const installed = run(workspace, ["--install", "pi"], { CODETOUR_DISABLE_AGENTS: "pi,vscode" });
    assert.equal(installed.status, 0, installed.stderr);
    assert.match(installed.stdout, /^  pi: installed$/m);
    assert.ok(existsSync(path.join(workspace, "pi-agent", "packages", "codetour-plugin", "package.json")));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an unsupported agent is explicit and an install works outside a Git worktree", () => {
  const workspace = temporaryDirectory("codetour-agents-");
  try {
    const unsupported = run(workspace, ["--install", "xxxxx"]);
    assert.notEqual(unsupported.status, 0);
    assert.match(unsupported.stderr, /Unsupported agent: xxxxx/);
    assert.match(unsupported.stderr, /Available agents: copilot, pi, vscode/);
    // --agents reports every registered agent without failing on machines
    // where an agent CLI is missing.
    const agents = run(workspace, ["--agents"]);
    assert.equal(agents.status, 0, agents.stderr);
    assert.match(agents.stdout, /copilot\tGitHub Copilot CLI/);
    assert.match(agents.stdout, /pi\tPi coding agent/);
    assert.match(agents.stdout, /vscode\tVisual Studio Code/);
    const doctor = run(workspace, ["--doctor"]);
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.match(doctor.stdout, /git/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("--install all installs every compatible agent and reports the rest", () => {
  const workspace = temporaryDirectory("codetour-agents-install-all-");
  try {
    // VS Code is excluded: a batch must never install an extension into the
    // developer's real editor from a test.
    const result = run(workspace, ["--install", "all"], { CODETOUR_DISABLE_AGENTS: "vscode" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Agent integrations:$/m);
    assert.match(result.stdout, /^  copilot: (installed|already-installed|skipped)/m);
    assert.match(result.stdout, /^  pi: (installed|already-installed|skipped)/m);
    assert.doesNotMatch(result.stdout, /vscode/, "a disabled agent takes no part in the batch");
    // Whatever the machine has, every agent the batch reports as `installed`
    // left its files behind. A `skipped` line carries the reason for it in
    // parentheses (`skipped (The 'pi' command was not found on PATH.)`), so the
    // outcome is matched on the result token alone: a machine with neither
    // agent CLI must not be read as "an agent was installed".
    const installed = (agent: string) =>
      new RegExp(`^  ${agent}: installed$`, "m").test(result.stdout);
    if (installed("copilot") || installed("pi")) {
      assert.ok(
        existsSync(path.join(workspace, "copilot-plugin", "plugin.json")) ||
          existsSync(path.join(workspace, "pi-agent", "packages", "codetour-plugin", "package.json")),
        "an agent reported installed, so its files must exist in the workspace"
      );
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("--install without a value and without a terminal names the alternatives and installs nothing", () => {
  const workspace = temporaryDirectory("codetour-agents-install-no-terminal-");
  try {
    // piped stdin is not a terminal: the picker cannot ask, and installing
    // every agent instead would decide for the caller.
    const result = run(workspace, ["--install"], { CODETOUR_DISABLE_AGENTS: "vscode" });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /Agent integrations:/, "nothing is reported as installed");
    assert.match(result.stderr, /needs an interactive terminal/);
    assert.match(result.stderr, /--install <agent>/);
    assert.match(result.stderr, /--install all/);
    assert.ok(!existsSync(path.join(workspace, "copilot-plugin", "plugin.json")));
    assert.ok(!existsSync(path.join(workspace, "pi-agent", "packages", "codetour-plugin")));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an absent host keeps an installed integration reported by its installation state", () => {
  const workspace = temporaryDirectory("codetour-agents-absent-installed-");
  const emptyPath = path.join(workspace, "empty-path");
  mkdirSync(emptyPath, { recursive: true });
  try {
    assert.equal(run(workspace, ["--install", "pi"]).status, 0);
    // The files are on disk, so `--agents` reports them even where no Pi
    // binary exists: an installed integration stays removable.
    const agents = run(workspace, ["--agents"], { PATH: emptyPath });
    assert.equal(agents.status, 0, agents.stderr);
    assert.match(agents.stdout, /^pi\tPi coding agent$/m);
    assert.match(agents.stdout, /^  installed: /m);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the picker installs the agent chosen at a real terminal", { skip: ptySkip }, () => {
  const workspace = temporaryDirectory("codetour picker with spaces-");
  try {
    const result = answerPicker(workspace, "2");
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /1\. \[ \] GitHub Copilot CLI \(/);
    assert.match(result.stdout, /2\. \[ \] Pi coding agent \(/);
    assert.match(result.stdout, /^  pi: installed$/m);
    assert.ok(existsSync(path.join(workspace, "pi-agent", "packages", "codetour-plugin", "package.json")));
    assert.ok(!existsSync(path.join(workspace, "copilot-plugin")), "the unselected agent is untouched");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the picker offers VS Code, preselected when code is detected", { skip: ptySkip }, () => {
  const workspace = temporaryDirectory("codetour picker vscode-");
  try {
    const vsix = path.join(workspace, "codetour-test.vsix");
    writeFileSync(vsix, "");
    const result = answerPicker(workspace, "none", {
      PATH: fakeHostPath(workspace), CODETOUR_VSIX: vsix, CODETOUR_DISABLE_AGENTS: ""
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /3\. \[x\] Visual Studio Code \(not-installed\)/);
    assert.match(result.stdout, /Enter for the preselected/);
    assert.match(result.stdout, /No agent selected; nothing was installed\./);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an empty answer at a real terminal installs nothing", { skip: ptySkip }, () => {
  const workspace = temporaryDirectory("codetour picker cancel-");
  try {
    const result = answerPicker(workspace, "");
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /No agent selected; nothing was installed\./);
    assert.ok(!existsSync(path.join(workspace, "pi-agent", "packages", "codetour-plugin")));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an absent agent is skipped with its reason and does not fail the batch", () => {
  const workspace = temporaryDirectory("codetour-agents-install-none-");
  const emptyPath = path.join(workspace, "empty-path");
  mkdirSync(emptyPath, { recursive: true });
  try {
    // No agent CLI is reachable: every integration reports why it is skipped,
    // and the exit code stays zero because nothing failed.
    const result = run(workspace, ["--install", "all"], { PATH: emptyPath });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^  copilot: skipped \(/m);
    assert.match(result.stdout, /^  pi: skipped \(/m);
    assert.match(result.stdout, /^  vscode: skipped \(/m);
    assert.ok(!existsSync(path.join(workspace, "pi-agent", "packages", "codetour-plugin")));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("--uninstall with no agent removes every integration this CLI installed", () => {
  const workspace = temporaryDirectory("codetour-agents-uninstall-all-");
  try {
    const installed = run(workspace, ["--install", "all"], { CODETOUR_DISABLE_AGENTS: "vscode" });
    assert.equal(installed.status, 0, installed.stderr);
    const removed = run(workspace, ["--uninstall"], { CODETOUR_DISABLE_AGENTS: "vscode" });
    assert.equal(removed.status, 0, removed.stderr);
    assert.match(removed.stdout, /^  copilot: (uninstalled|not-installed)/m);
    assert.match(removed.stdout, /^  pi: (uninstalled|not-installed)/m);
    assert.ok(!existsSync(path.join(workspace, "pi-agent", "packages", "codetour-plugin")));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
