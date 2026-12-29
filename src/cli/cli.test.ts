import { test } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, chmodSync, realpathSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const cli = path.resolve(__dirname, "../../cli.js");

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-cli-e2e-"));
  spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8" });
  mkdirSync(path.join(root, ".tours"));
  mkdirSync(path.join(root, "nested", "deep"), { recursive: true });
  const tour = {
    title: "Architecture",
    description: "Existing Project Tour",
    steps: [
      { title: "Introduction", description: "Welcome to **CodeTour**." },
      { title: "Second step", description: "The second explanation." }
    ]
  };
  const original = JSON.stringify(tour, null, 2);
  writeFileSync(path.join(root, ".tours", "architecture.tour"), original);
  writeFileSync(path.join(root, ".tours", "another.tour"), JSON.stringify({
    title: "Other",
    steps: [{ title: "Other step", description: "Other explanation." }]
  }));
  return { root, original };
}

function run(cwd: string, args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd, encoding: "utf8", env: process.env
  });
}

test("the CLI revalidates an existing Tour using whole-file patterns", () => {
  const { root } = fixture();
  try {
    writeFileSync(path.join(root, "source.ts"), "first line\nsecond line\n");
    const tour = path.join(root, ".tours", "validate.tour");
    writeFileSync(tour, JSON.stringify({ title: "Example", steps: [
      { title: "Intro", description: "Welcome" },
      { title: "Code", description: "Example", file: "source.ts", pattern: "first line\nsecond line" }
    ] }));
    const valid = run(root, ["--internal-validate-tour", tour]);
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(JSON.parse(valid.stdout).ok, true);
    writeFileSync(path.join(root, "source.ts"), "changed\n");
    const invalid = run(root, ["--internal-validate-tour", tour]);
    assert.equal(invalid.status, 1, invalid.stderr);
    assert.equal(JSON.parse(invalid.stdout).ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the VS Code renderer opens a named Tour from a nested directory without a TTY", {
  skip: process.platform === "win32"
}, () => {
  const { root } = fixture();
  try {
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    const code = path.join(bin, "code");
    const invocations = path.join(root, "code.log");
    writeFileSync(code, '#!/bin/sh\nif [ "$1" = --version ]; then echo 1.147.0; else printf "%s\\n" "$@" >> "$CODETOUR_CODE_LOG"; fi\n');
    chmodSync(code, 0o755);
    const result = spawnSync(process.execPath, [cli, "architecture", "--renderer", "vscode"], {
      cwd: path.join(root, "nested", "deep"),
      encoding: "utf8",
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, CODETOUR_CODE_LOG: invocations }
    });
    assert.equal(result.status, 0, result.stderr);
    const [workspace, flag, uri] = readFileSync(invocations, "utf8").trim().split("\n");
    // The CLI answers the canonical spelling (ADR 0037): the native real path,
    // which is the form `fs.promises.realpath` returns on an 8.3 short path.
    assert.equal(workspace, realpathSync.native(root));
    assert.equal(flag, "--open-url");
    assert.equal(new URL(uri).searchParams.get("tour"), ".tours/architecture.tour");
    assert.equal(new URL(uri).searchParams.get("step"), "1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI errors do not write or launch", () => {
  const { root } = fixture();
  const empty = mkdtempSync(path.join(os.tmpdir(), "codetour-no-git-"));
  try {
    assert.notEqual(run(empty, ["Architecture"]).status, 0);
    assert.match(run(empty, ["Architecture"]).stderr, /Git worktree/);
    assert.notEqual(run(root, ["Missing Tour"]).status, 0);
    assert.match(run(root, ["Missing Tour"]).stderr, /not found/);
    // The web and html renderers were removed with the bespoke browser reader
    // (PR #458, ticket #459): only terminal and vscode remain, and the removed
    // names must keep being refused rather than silently accepted.
    for (const removed of ["unknown", "web", "html"]) {
      assert.match(run(root, ["Architecture", "--renderer", removed]).stderr, /Unknown renderer/);
    }
    assert.match(run(root, ["Architecture", "--unexpected"]).stderr, /Unknown option/);
    assert.match(run(root, ["Architecture", "--renderer"]).stderr, /Missing value/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
  }
});

test("a bare experimental-tty-handoff flag fails cleanly, never `boolean true is not iterable`", () => {
  // Commander maps a variadic option without a value to `true`; the real
  // handoff crash (review F1) reproduced exactly through this argv shape:
  // `--internal-tour /tmp/x.tour --experimental-tty-handoff`.
  const { root } = fixture();
  try {
    const tourPath = path.join(root, ".tours", "architecture.tour");
    for (const args of [
      ["--experimental-tty-handoff"],
      ["--internal-tour", tourPath, "--experimental-tty-handoff"]
    ]) {
      const result = run(root, args);
      assert.notEqual(result.status, 0);
      const output = result.stderr + result.stdout;
      assert.doesNotMatch(output, /is not iterable/i);
      assert.match(output, /The experimental TTY handoff requires a Tour file path\./);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the reader entry rejects a non-TTY host without hiding the error", () => {
  // The TermDOM reader needs an interactive terminal; run() drives the
  // bundled CLI over pipes, so no TTY is attached. The guard lives at the
  // entry point — the adapter and the reading module are never reached.
  const { root } = fixture();
  try {
    const tourPath = path.join(root, ".tours", "architecture.tour");
    const result = run(root, ["--internal-tour", tourPath]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /TermDOM requires an interactive terminal/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test("the Copilot adapter can list discoverable Tours without a TTY", () => {
  const { root } = fixture();
  try {
    const result = run(path.join(root, "nested", "deep"), ["--internal-list-tours"]);
    assert.equal(result.status, 0, result.stderr);
    const tours = JSON.parse(result.stdout);
    assert.deepEqual(tours.map((tour: {title: string}) => tour.title), ["Architecture", "Other"]);
    assert.ok(tours.every((tour: {id: string}) => tour.id.startsWith("file:")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("the CLI help documents the terminal renderer as the default", () => {
  const { root } = fixture();
  try {
    const result = run(root, ["--help"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /--renderer <type>\s+open the Tour as terminal \(default\) or vscode/);
    assert.doesNotMatch(result.stdout, /--no-open/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the CLI reads in the calling terminal and never opens an independent window", () => {
  const { root } = fixture();
  try {
    // run() spawns the CLI over pipes: no terminal. The default renderer and
    // the explicit `terminal` renderer must both reject such a host at the
    // composition root's TTY validation (ticket #241) — never fall back to
    // an independent terminal window, and never print an opened message.
    for (const args of [["architecture"], ["architecture", "--renderer", "terminal"]]) {
      const result = run(root, args);
      assert.notEqual(result.status, 0, args.join(" "));
      assert.match(result.stderr, /TermDOM requires an interactive terminal/);
      assert.doesNotMatch(result.stdout, /CodeTour: opened/);
    }
  } finally { rmSync(root, {recursive:true, force:true}); }
});

test("the CLI help names the ACP command a Host launches", () => {
  const { root } = fixture();
  try {
    const help = run(root, ["--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /acp\s+speak the Agent Client Protocol/);
    const acpHelp = run(root, ["acp", "--help"]);
    assert.equal(acpHelp.status, 0, acpHelp.stderr);
    assert.match(acpHelp.stdout, /serve\s+serve an agent session on stdin and stdout/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the CLI help names the MCP App command a Host launches", () => {
  const { root } = fixture();
  try {
    const help = run(root, ["--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /mcp-app\s+serve the CodeTour MCP App reader/);
    const appHelp = run(root, ["mcp-app", "--help"]);
    assert.equal(appHelp.status, 0, appHelp.stderr);
    assert.match(appHelp.stdout, /serve \[options\]\s+serve the reader MCP App on one explicit local transport/);
    const serveHelp = run(root, ["mcp-app", "serve", "--help"]);
    assert.equal(serveHelp.status, 0, serveHelp.stderr);
    assert.match(serveHelp.stdout, /--stdio/);
    assert.match(serveHelp.stdout, /--http/);
    assert.match(serveHelp.stdout, /--port/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
