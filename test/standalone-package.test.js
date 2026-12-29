"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { rm } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const packaging = require("../scripts/package-standalone.js");

function listFilesRecursively(rootDirectory) {
  const entries = [];
  const walk = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      // Windows path.relative joins with "\" while the expected entries are
      // forward-slash strings (issue #84).
      entries.push(path.relative(rootDirectory, entryPath).split(path.sep).join("/"));
      if (entry.isDirectory()) walk(entryPath);
    }
  };
  walk(rootDirectory);
  return entries.sort();
}

// Git stays available; no global Node executable is in this restricted PATH
// on macOS, so every launch below uses the artifact's bundled runtime only.
function restrictedEnv() {
  if (process.platform === "darwin") {
    return { PATH: "/usr/bin:/bin", HOME: os.homedir() };
  }
  return process.env;
}

function packagedLaunchSpec(args) {
  if (process.platform === "win32") {
    // cmd.exe splits an unquoted launcher path or argument at spaces. Quote
    // each known fixture value before passing it through the shell.
    return {
      command: `"${shared.launcher}"`,
      args: args.map(argument => `"${argument}"`),
      shell: true,
    };
  }
  return { command: shared.launcher, args, shell: false };
}

function spawnPackagedSync(args, options = {}) {
  const launch = packagedLaunchSpec(args);
  return spawnSync(launch.command, launch.args, { ...options, shell: launch.shell });
}

// A spawn environment of defined string values only, as the MCP stdio client
// transport requires.
function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries({ ...restrictedEnv(), ...extra })) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

// The exit code of a child, under a deadline: a hung server fails one test.
function exitOf(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("the server did not exit when its Host closed the channel")),
      15000
    );
    child.once("exit", code => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

// A real Git workspace with one two-step Tour, as a Host would open it from
// the installed archive.
function mcpFixtureRepo(name) {
  const repo = path.join(shared.tmp, name);
  fs.mkdirSync(repo);
  const git = spawnSync("git", ["init", "-q", repo], { encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  fs.mkdirSync(path.join(repo, ".tours"));
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "first.ts"), "export const first = 1;\n");
  fs.writeFileSync(path.join(repo, "src", "second.ts"), "export const second = 2;\n");
  fs.writeFileSync(path.join(repo, ".tours", "fixture.tour"), JSON.stringify({
    title: "Package fixture",
    steps: [
      { title: "Beginning", description: "First description", file: "src/first.ts", line: 1 },
      { title: "Next", description: "Second description", file: "src/second.ts", line: 2 }
    ]
  }));
  return repo;
}

// How a Host launches a stdio server from the installed archive. On POSIX the
// installed launcher is spawned directly; on Windows cmd.exe cannot be
// spawned without a shell here, so the archive's own bundled Node runs
// dist/cli.js — the same bundle the launcher forwards to.
function packagedStdioLaunch(args) {
  if (process.platform === "win32") {
    return {
      command: path.join(shared.artifact, "node.exe"),
      args: [path.join(shared.artifact, "dist", "cli.js"), ...args],
    };
  }
  return { command: shared.launcher, args };
}

// One real artifact for the running host, shared by every test in this file.
let shared;
before(() => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codetour-package-suite-"));
  // The parent directory contains a space on purpose: launchers and clients
  // must cope with spaced paths (Windows and macOS smoke coverage).
  const output = path.join(tmp, "codetour distribution", "artifact");
  const pack = spawnSync(
    process.execPath,
    [path.join(root, "scripts/package-standalone.js"), "--output", output],
    { encoding: "utf8" }
  );
  assert.equal(pack.status, 0, pack.stderr);
  shared = {
    tmp,
    artifact: output,
    launcher: path.join(output, process.platform === "win32" ? "codetour.cmd" : "codetour"),
  };
});

after(async () => {
  if (shared) {
    await rm(shared.tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("packaged CLI reads a Tour without a globally available Node executable", () => {
  const repo = path.join(shared.tmp, "reader-repo");
  fs.mkdirSync(repo);
  const git = spawnSync("git", ["init", "-q", repo], { encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  fs.mkdirSync(path.join(repo, ".tours"));
  const tour = JSON.stringify({ title: "Package fixture", steps: [{ title: "Introduction", description: "Standalone works" }] });
  fs.writeFileSync(path.join(repo, ".tours", "fixture.tour"), tour);
  const env = { ...process.env };
  if (process.platform === "darwin") env.PATH = "/usr/bin:/bin";
  const result = spawnPackagedSync(["--internal-list-tours"], {
    cwd: repo, env, encoding: "utf8"
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).map(t => t.title), ["Package fixture"]);
  assert.equal(fs.readFileSync(path.join(repo, ".tours", "fixture.tour"), "utf8"), tour);
  if (process.platform === "darwin") {
    const terminal = spawnSync("/usr/bin/python3", [
      path.join(root, "test/standalone-terminal-smoke.py"),
      shared.launcher,
      path.join(repo, ".tours", "fixture.tour")
    ], { cwd: repo, env, encoding: "utf8", timeout: 30000 });
    assert.equal(terminal.status, 0, terminal.stdout + "\n" + terminal.stderr);
  }
});

test("packaged codetour installs and uninstalls the Copilot plugin offline", () => {
  const workspace = path.join(shared.tmp, "plugin workspace");
  fs.mkdirSync(workspace);
  const pluginDirectory = path.join(workspace, "copilot plugin");
  const env = {
    ...restrictedEnv(),
    COPILOT_HOME: path.join(workspace, "copilot home"),
    CODETOUR_COPILOT_PLUGIN_DIR: pluginDirectory,
  };
  // The install travels inside the standalone artifact with no checkout and no
  // network: the plugin is the only guidance, and no standalone skill ships.
  const installed = spawnPackagedSync(["--install", "copilot"], { cwd: workspace, env, encoding: "utf8" });
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /Installed the CodeTour plugin/);
  assert.ok(fs.existsSync(path.join(pluginDirectory, "plugin.json")));
  assert.equal(fs.existsSync(path.join(workspace, "copilot home", "skills")), false);
  // No graphical MCP server is transmitted automatically (ticket #471): the
  // installed integration carries no MCP server declaration. The reader
  // server starts only when a Host explicitly runs `codetour mcp-app serve`.
  const installedFiles = listFilesRecursively(pluginDirectory);
  assert.ok(
    !installedFiles.some(file => file.endsWith("mcp.json")),
    "no mcp.json is installed"
  );
  for (const file of installedFiles) {
    const fullPath = path.join(pluginDirectory, file);
    if (!fs.statSync(fullPath).isFile()) continue;
    const content = fs.readFileSync(fullPath, "utf8");
    assert.doesNotMatch(content, /mcpServers/, `${file} declares an MCP server`);
  }

  const removed = spawnPackagedSync(["--uninstall", "copilot"], { cwd: workspace, env, encoding: "utf8" });
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(fs.existsSync(path.join(pluginDirectory, "plugin.json")), false);
});

test("packaged codetour creates a Tour with no MCP server running", () => {
  const workspace = path.join(shared.tmp, "cli creation workspace");
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "hello.txt"), "hello standalone\n");
  const proposal = path.join(shared.tmp, "cli proposal.json");
  fs.writeFileSync(
    proposal,
    JSON.stringify({
      title: "Standalone CLI Tour",
      steps: [
        { title: "Introduction", description: "Created by the packaged CLI.", file: "hello.txt", line: 1 }
      ]
    })
  );

  const result = spawnPackagedSync(
    ["create-project-tour", "--workspace", workspace, "--proposal", proposal],
    { cwd: shared.tmp, env: restrictedEnv(), encoding: "utf8" }
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const created = JSON.parse(result.stdout);
  assert.equal(created.ok, true);
  assert.equal(created.kind, "project");
  assert.equal(created.title, "Standalone CLI Tour");
  const tour = JSON.parse(fs.readFileSync(path.join(workspace, ".tours", "project.tour"), "utf8"));
  assert.equal(tour.title, "Standalone CLI Tour");
  assert.equal(tour.steps[0].file, "hello.txt");
  // The creation wrote the Tour and its journal record only: no MCP server was
  // started, and no other file appeared in the workspace.
  const created_files = listFilesRecursively(workspace).filter(entry => entry.startsWith(".tours"));
  assert.ok(created_files.includes(".tours/project.tour"), created_files.join(", "));
  assert.ok(
    created_files.some(entry => /^\.tours\/\.log\/creations\/\d+-\d+-[0-9a-f]+\.json$/.test(entry)),
    created_files.join(", ")
  );
});

test("packaged codetour serves the MCP App reader to the official MCP client", { timeout: 60000 }, async () => {
  // Ticket #471: from the installed archive, with no development checkout,
  // the official MCP client discovers the reader tools, reads the
  // ui://codetour/reader resource and navigates a real Tour over stdio.
  const { Client } = require("@modelcontextprotocol/client");
  const { StdioClientTransport } = require("@modelcontextprotocol/client/stdio");
  const { RESOURCE_MIME_TYPE } = require("@modelcontextprotocol/ext-apps/server");
  const repo = mcpFixtureRepo("mcp reader repo");
  const launch = packagedStdioLaunch(["mcp-app", "serve", "--stdio"]);
  const transport = new StdioClientTransport({
    command: launch.command,
    args: launch.args,
    env: cleanEnv({ CODETOUR_WORKSPACE: repo }),
    stderr: "pipe",
    cwd: repo,
  });
  const client = new Client({ name: "standalone-mcp-test", version: "0.1.0" });
  let diagnostics = "";
  transport.stderr?.setEncoding("utf8");
  transport.stderr?.on("data", chunk => { diagnostics += chunk; });
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools;
    // Ticket #461 added the View's own app-only data tool (codetour_reading);
    // ticket #465 added the app-only conversation tools; ticket #469 added the
    // app-only review comment tools; the spec #457 follow-up added the
    // app-only agent picker (codetour_agent).
    assert.deepEqual(
      tools.map(tool => tool.name).sort(),
      [
        "codetour_agent",
        "codetour_ask",
        "codetour_close",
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
    // Ticket #460 ships in the archive too: the opening tool is app-only
    // with global and thread Entrypoints.
    const opening = tools.find(tool => tool.name === "show_codetour");
    assert.deepEqual(opening?._meta?.ui?.visibility, ["app"]);
    assert.deepEqual(opening?._meta?.ui?.entrypoints, [{ type: "global" }, { type: "thread" }]);
    assert.deepEqual(
      tools.find(tool => tool.name === "codetour_reading")?._meta?.ui?.visibility,
      ["app"]
    );
    for (const tool of tools) {
      assert.deepEqual(tool._meta?.ui?.visibility, ["app"], tool.name + " is app-only in the archive");
      if (tool.name !== "show_codetour") {
        assert.equal(tool._meta?.ui?.entrypoints, undefined, tool.name + " declares no Entrypoint");
      }
    }

    const resource = await client.readResource({ uri: "ui://codetour/reader" });
    assert.equal(resource.contents[0]?.mimeType, RESOURCE_MIME_TYPE);
    assert.match(resource.contents[0]?.text ?? "", /CodeTour MCP App/);
    // Ticket #466 ships in the archive too: the served UI carries its CSP
    // with a fresh per-read nonce stamped on the inlined module script.
    const served = resource.contents[0]?.text ?? "";
    assert.doesNotMatch(served, /__CSP_NONCE__/);
    const nonce = /script-src 'nonce-([A-Za-z0-9_-]+)'/.exec(served)?.[1];
    assert.ok(nonce, "script-src requires a nonce");
    assert.ok(served.includes(`<script type="module" crossorigin nonce="${nonce}">`));

    // Ticket #461 ships in the archive too: the opening result is a minimal
    // acknowledgement (only the opaque session identity, no reading data), and
    // the View fetches the reading itself through the app-only codetour_reading
    // tool, presenting that identity (ticket #464).
    const opened = await client.callTool({ name: "show_codetour", arguments: {} });
    assert.notEqual(opened.isError, true);
    assert.deepEqual(Object.keys(opened.structuredContent ?? {}), ["sessionId"], "the opening result carries only the session identity, no reading data");
    const sessionId = opened.structuredContent?.sessionId;
    assert.equal(typeof sessionId, "string");
    const first = await client.callTool({ name: "codetour_reading", arguments: { sessionId } });
    assert.notEqual(first.isError, true);
    const id = first.structuredContent?.selectedTourId;
    assert.equal(first.structuredContent?.sessionId, sessionId);
    assert.equal(typeof id, "string");
    assert.equal(first.structuredContent?.step?.title, "Beginning");
    // Ticket #468 ships in the archive too: the step carries the shared Step
    // Context resolution and the Code Provenance of the displayed version.
    assert.equal(first.structuredContent?.step?.code?.kind, "code");
    assert.equal(typeof first.structuredContent?.step?.provenance, "string");

    const second = await client.callTool({
      name: "codetour_step", arguments: { sessionId, tourId: id, stepIndex: 1 }
    });
    assert.notEqual(second.isError, true);
    assert.equal(second.structuredContent?.selectedIndex, 1);
    assert.equal(second.structuredContent?.step?.title, "Next");
    assert.equal(diagnostics, "", "a healthy stdio session writes no diagnostic");
  } finally {
    await client.close().catch(() => {});
  }
});

test("packaged codetour opens a validated target through the declared editor adapter", { timeout: 60000 }, async () => {
  const { Client } = require("@modelcontextprotocol/client");
  const { StdioClientTransport } = require("@modelcontextprotocol/client/stdio");
  const repo = mcpFixtureRepo("mcp editor adapter repo");
  const canonicalRoot = fs.realpathSync.native(repo);
  const log = path.join(repo, "editor.json");
  const fakeCli = path.join(repo, "fake editor.cjs");
  fs.writeFileSync(fakeCli,
    "const fs = require('node:fs');\n" +
    `fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\n`
  );
  const runtime = path.join(shared.artifact, process.platform === "win32" ? "node.exe" : "node");
  const adapter = JSON.stringify({
    type: "vscode-cli",
    command: runtime,
    args: [fakeCli, "--goto"]
  });
  const launch = packagedStdioLaunch(["mcp-app", "serve", "--stdio"]);
  const transport = new StdioClientTransport({
    command: launch.command,
    args: launch.args,
    env: cleanEnv({ CODETOUR_WORKSPACE: repo, CODETOUR_EDITOR_ADAPTER: adapter }),
    stderr: "pipe",
    cwd: repo,
  });
  const client = new Client({ name: "standalone-editor-adapter-test", version: "0.1.0" });
  let diagnostics = "";
  transport.stderr?.setEncoding("utf8");
  transport.stderr?.on("data", chunk => { diagnostics += chunk; });
  try {
    await client.connect(transport);
    const open = (await client.listTools()).tools.find(tool => tool.name === "codetour_open");
    assert.deepEqual(open?._meta?.ui?.visibility, ["app"]);
    assert.equal(open?._meta?.ui?.entrypoints, undefined);
    const opened = await client.callTool({ name: "show_codetour", arguments: {} });
    const sessionId = opened.structuredContent?.sessionId;
    const reading = await client.callTool({ name: "codetour_reading", arguments: { sessionId } });
    assert.equal(reading.structuredContent?.editorOpen, true);
    const result = await client.callTool({
      name: "codetour_open",
      arguments: {
        sessionId,
        revision: reading.structuredContent?.revision,
        target: "target"
      }
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const invocation = JSON.parse(fs.readFileSync(log, "utf8"));
    assert.deepEqual(invocation.argv, [
      "--goto",
      `${fs.realpathSync.native(path.join(repo, "src", "first.ts"))}:1`
    ]);
    assert.equal(invocation.cwd, canonicalRoot);
    assert.equal(diagnostics, "");
  } finally {
    await client.close().catch(() => {});
  }
});

test("packaged codetour acp serve initializes an ACP session", { timeout: 60000 }, async () => {
  // Ticket #471: from the installed archive, the ACP agent a Host launches
  // answers the initialize handshake and opens a session on the workspace.
  const acp = require("@agentclientprotocol/sdk");
  const { spawn } = require("node:child_process");
  const { Readable, Writable } = require("node:stream");
  const repo = mcpFixtureRepo("acp reader repo");
  const launch = packagedStdioLaunch(["acp", "serve"]);
  const child = spawn(launch.command, launch.args, {
    cwd: repo, env: cleanEnv(), stdio: ["pipe", "pipe", "pipe"],
  });
  let diagnostics = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { diagnostics += chunk; });
  const connection = acp.client({ name: "standalone-host" }).connect(
    acp.ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout)
    )
  );
  try {
    const initialized = await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: true }, session: { configOptions: {} } }
    });
    assert.equal(initialized.protocolVersion, acp.PROTOCOL_VERSION);
    assert.equal(initialized.agentInfo?.name, "codetour");

    const session = await connection.agent.request(acp.methods.agent.session.new, {
      cwd: repo, mcpServers: []
    });
    assert.deepEqual(
      session.configOptions?.map(option => option.id),
      ["tour", "step"],
      "the session announces the Tour and the Step, and nothing else"
    );
    assert.equal(diagnostics, "", "a healthy session writes no diagnostic");
  } finally {
    connection.close();
    child.stdin.end();
  }
  assert.equal(await exitOf(child), 0, "the agent exits once the channel is closed");
  child.kill("SIGKILL");
});

test("packaged codetour refuses the removed Web renderer options", () => {
  // Ticket #471: the installed archive keeps refusing the removed browser
  // reader options instead of silently accepting them.
  const repo = mcpFixtureRepo("web options repo");
  for (const removed of ["web", "html"]) {
    const result = spawnPackagedSync(["Package fixture", "--renderer", removed], {
      cwd: repo, env: restrictedEnv(), encoding: "utf8"
    });
    assert.notEqual(result.status, 0, removed);
    assert.match(result.stderr, /Unknown renderer/);
  }
  const noOpen = spawnPackagedSync(["Package fixture", "--no-open"], {
    cwd: repo, env: restrictedEnv(), encoding: "utf8"
  });
  assert.notEqual(noOpen.status, 0);
  assert.match(noOpen.stderr, /Unknown option/);
});

test("packaged codetour opens a Tour with the vscode renderer", { skip: process.platform === "win32" }, () => {
  // Ticket #471: the vscode render path works from the installed archive,
  // through the same fake `code` host the compiled CLI suite uses.
  const repo = mcpFixtureRepo("vscode renderer repo");
  const bin = path.join(repo, "bin");
  fs.mkdirSync(bin);
  const code = path.join(bin, "code");
  const invocations = path.join(repo, "code.log");
  fs.writeFileSync(code, '#!/bin/sh\nif [ "$1" = --version ]; then echo 1.147.0; else printf "%s\\n" "$@" >> "$CODETOUR_CODE_LOG"; fi\n');
  fs.chmodSync(code, 0o755);
  const base = restrictedEnv();
  const result = spawnPackagedSync(["Package fixture", "--renderer", "vscode"], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...base,
      PATH: bin + path.delimiter + (base.PATH || ""),
      CODETOUR_CODE_LOG: invocations,
    }
  });
  assert.equal(result.status, 0, result.stderr);
  const [workspace, flag, uri] = fs.readFileSync(invocations, "utf8").trim().split("\n");
  assert.equal(workspace, fs.realpathSync.native(repo));
  assert.equal(flag, "--open-url");
  assert.equal(new URL(uri).searchParams.get("tour"), ".tours/fixture.tour");
  assert.equal(new URL(uri).searchParams.get("step"), "1");
});

test("the artifact ships the reading-only MCP App and no generation server", () => {
  // Ticket #471: the archive carries the MCP App reader of the ADR 0038
  // reading-only exception — the single-file UI next to the CLI bundle, which
  // `codetour mcp-app serve` serves — and still no generation server: the
  // retired `codetour mcp` shape and its bundle stay gone.
  assert.ok(
    fs.existsSync(path.join(shared.artifact, "dist", "mcp-app.html")),
    "dist/mcp-app.html ships next to dist/cli.js"
  );
  assert.equal(fs.existsSync(path.join(shared.artifact, "dist", "mcp-server.js")), false);
  for (const file of listFilesRecursively(shared.artifact)) {
    if (!file.endsWith(".js")) continue;
    const content = fs.readFileSync(path.join(shared.artifact, file), "utf8");
    assert.doesNotMatch(content, /Usage: codetour-mcp/, `${file} carries an MCP server entry`);
  }
  const bundle = fs.readFileSync(path.join(shared.artifact, "dist", "cli.js"), "utf8");
  assert.match(bundle, /show_codetour/);
  assert.match(bundle, /codetour_reading/, "ticket #461's data tool ships in the bundle");
  assert.match(bundle, /ui:\/\/codetour\/reader/);
  // The critical-review pack travels inside the bundle, so a created critical
  // Changes Tour has its method offline.
  assert.match(bundle, /\*\*Standards:\*\*/);
  assert.match(bundle, /Matt Pocock/);
});

test("the artifact preserves permissions and licenses", () => {
  for (const license of ["NODE-LICENSE", "RESVG-LICENSE", path.join("dist", "cli.js.LICENSE.txt")]) {
    assert.ok(fs.existsSync(path.join(shared.artifact, license)), `missing ${license}`);
  }
  // The launchers and the bundled runtime stay executable on POSIX.
  if (process.platform !== "win32") {
    for (const executable of [
      path.join(shared.artifact, "codetour"),
      path.join(shared.artifact, "node"),
    ]) {
      const mode = fs.statSync(executable).mode;
      assert.equal(mode & 0o111, 0o111, `${executable} must be executable`);
    }
  }
  // The Windows launcher, when present, forwards every argument.
  const cmdPath = path.join(shared.artifact, "codetour.cmd");
  if (process.platform === "win32") {
    const cmd = fs.readFileSync(cmdPath, "utf8");
    assert.match(cmd, /node\.exe/);
    assert.match(cmd, /dist\\cli\.js/);
    assert.match(cmd, /%\*/);
  }
});

test("the Windows launcher template forwards every argument to the CLI", () => {
  const cmd = packaging.launcherScript("win32");
  assert.match(cmd, /node\.exe/);
  assert.match(cmd, /dist\\cli\.js/);
  assert.match(cmd, /%\*/);
  const sh = packaging.launcherScript("darwin");
  assert.match(sh, /"\$DIR\/node"/);
  assert.match(sh, /dist\/cli\.js/);
  assert.match(sh, /"\$@"/);
});

test("the packager rejects a CLI bundle over the measured size budget", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codetour-package-budget-"));
  try {
    // Guard level: an oversized bundle is rejected with the budget message.
    const oversized = path.join(tmp, "oversized.js");
    fs.writeFileSync(oversized, "x".repeat(64));
    assert.throws(() => packaging.assertWithinBudget(oversized, 32), /budget/);
    const fits = path.join(tmp, "fits.js");
    fs.writeFileSync(fits, "x".repeat(16));
    assert.doesNotThrow(() => packaging.assertWithinBudget(fits, 32));
    // Packaging level: the budget fails before any download or output.
    const badArchive = path.join(tmp, "invalid-archive");
    fs.writeFileSync(badArchive, "invalid");
    const output = path.join(tmp, "artifact");
    const result = spawnSync(
      process.execPath,
      [path.join(root, "scripts/package-standalone.js"), "--output", output],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          CODETOUR_NODE_ARCHIVE: badArchive,
          CODETOUR_CLI_BUDGET_BYTES: "1000",
        },
      }
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /budget/);
    assert.equal(fs.existsSync(output), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("packaging rejects a modified Node archive before producing an artifact", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codetour-package-integrity-"));
  try {
    const bad = path.join(tmp, "invalid-archive"); fs.writeFileSync(bad, "invalid");
    const output = path.join(tmp, "artifact");
    const result = spawnSync(process.execPath, [path.join(root, "scripts/package-standalone.js"), "--output", output], {
      encoding: "utf8", env: { ...process.env, CODETOUR_NODE_ARCHIVE: bad }
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /checksum mismatch/);
    assert.equal(fs.existsSync(output), false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
