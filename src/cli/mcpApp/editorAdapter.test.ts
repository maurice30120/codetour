import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { workspace } from "../../test/acpHost";
import { ReadingSessionManager } from "../readingSession";
import { createCodeTourAppServer } from "./server";

/**
 * Regression tests for the declared per-surface Editor Adapter, driven through
 * the production MCP server with the official client. The process the adapter
 * launches is a real fake CLI journal, never the user's editor.
 */

const TOUR = {
  title: "Editor adapter fixture",
  steps: [
    { title: "First", description: "First description", file: "src/first.ts", line: 2 },
    { title: "Second", description: "Second description", file: "src/second.ts", line: 2 }
  ]
};

function fixture(file = "src/first.ts"): string {
  const tour = {
    ...TOUR,
    steps: [{ ...TOUR.steps[0], file }, TOUR.steps[1]]
  };
  const root = workspace({ "fixture.tour": tour });
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, "const first = 1;\nconst second = 2;\n");
  writeFileSync(path.join(root, "src", "second.ts"), "const first = 1;\nconst second = 2;\n");
  return root;
}

interface ServerContext {
  client: Client;
}

async function withServer(
  root: string,
  adapter: unknown,
  run: (context: ServerContext) => Promise<void>,
  readingSessions?: ReadingSessionManager
): Promise<void> {
  const previousWorkspace = process.env.CODETOUR_WORKSPACE;
  const previousAdapter = process.env.CODETOUR_EDITOR_ADAPTER;
  process.env.CODETOUR_WORKSPACE = root;
  if (adapter === undefined) delete process.env.CODETOUR_EDITOR_ADAPTER;
  else process.env.CODETOUR_EDITOR_ADAPTER = typeof adapter === "string" ? adapter : JSON.stringify(adapter);
  const server = createCodeTourAppServer({
    loadReaderHtml: async () => "<!doctype html><title>CodeTour MCP App</title>",
    ...(readingSessions ? { readingSessions } : {})
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "editor-adapter-test", version: "0.1.0" });
  try {
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    await run({ client });
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    if (previousWorkspace === undefined) delete process.env.CODETOUR_WORKSPACE;
    else process.env.CODETOUR_WORKSPACE = previousWorkspace;
    if (previousAdapter === undefined) delete process.env.CODETOUR_EDITOR_ADAPTER;
    else process.env.CODETOUR_EDITOR_ADAPTER = previousAdapter;
  }
}

interface ReadingShape {
  sessionId: string;
  revision: number;
  selectedTourId: string;
  editorOpen?: boolean;
  step?: {
    diffLink?: {
      baseUrl?: string;
      arrivalUrl?: string;
    };
  } | null;
}

async function openAndRead(client: Client): Promise<ReadingShape> {
  const opened = await client.callTool({ name: "show_codetour", arguments: {} });
  assert.notEqual(opened.isError, true);
  const sessionId = (opened.structuredContent as { sessionId?: string } | undefined)?.sessionId;
  assert.ok(sessionId);
  const reading = await client.callTool({ name: "codetour_reading", arguments: { sessionId } });
  assert.notEqual(reading.isError, true);
  return reading.structuredContent as ReadingShape;
}

test("a declared VS Code adapter exposes one app-only open action on the current reading", async () => {
  const root = fixture();
  try {
    await withServer(root, {
      type: "vscode-cli",
      command: process.execPath,
      args: ["--goto"]
    }, async ({ client }) => {
      const tools = (await client.listTools()).tools;
      const open = tools.find(tool => tool.name === "codetour_open");
      assert.ok(open, "the declared adapter adds the common open port");
      assert.deepEqual(open._meta?.ui, {
        resourceUri: "ui://codetour/reader",
        visibility: ["app"]
      });
      assert.deepEqual((open.inputSchema.required ?? []).slice().sort(), [
        "revision",
        "sessionId",
        "target"
      ]);

      const reading = await openAndRead(client);
      assert.equal(reading.editorOpen, true, "the View can discover the declared adapter without its command");
      assert.equal(JSON.stringify(reading).includes(process.execPath), false, "the trusted command stays server-side");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the open action uses only the configured CLI argv and never a shell", async () => {
  const file = "src/first; touch adapter-pwned .ts";
  const root = fixture(file);
  const log = path.join(root, "editor.jsonl");
  const fakeCli = path.join(root, "fake-editor.cjs");
  writeFileSync(fakeCli,
    "const fs = require('node:fs');\n" +
    `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');\n`
  );
  try {
    await withServer(root, {
      type: "vscode-cli",
      command: process.execPath,
      args: [fakeCli, "--goto"]
    }, async ({ client }) => {
      const reading = await openAndRead(client);
      const result = await client.callTool({
        name: "codetour_open",
        arguments: {
          sessionId: reading.sessionId,
          revision: reading.revision,
          target: "target"
        }
      });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.deepEqual(result.structuredContent, {
        sessionId: reading.sessionId,
        revision: reading.revision,
        target: "target",
        opened: true
      });

      const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as {
        argv: string[];
        cwd: string;
      });
      assert.equal(calls.length, 1, "exactly one editor CLI was launched");
      assert.deepEqual(calls[0].argv, [
        "--goto",
        `${realpathSync.native(path.join(root, file))}:2`
      ], "the complete location is one argument after the configured --goto");
      assert.equal(calls[0].cwd, root, "the CLI runs in the canonical Tour Workspace");
      assert.equal(existsSync(path.join(root, "adapter-pwned")), false, "shell metacharacters executed nothing");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the open action refuses a symlink escaping the canonical Tour Workspace without spawning", {
  skip: process.platform === "win32" ? "directory symlinks need additional Windows privileges" : false
}, async () => {
  const root = workspace({
    "fixture.tour": {
      ...TOUR,
      steps: [{ ...TOUR.steps[0], file: "src/link.ts" }]
    }
  });
  const outside = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "codetour-editor-outside-")));
  const log = path.join(root, "editor.jsonl");
  const fakeCli = path.join(root, "fake-editor.cjs");
  try {
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(outside, "secret.ts"), "const secret = true;\n");
    symlinkSync(path.join(outside, "secret.ts"), path.join(root, "src", "link.ts"));
    writeFileSync(fakeCli,
      "const fs = require('node:fs');\n" +
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv) + '\\n');\n`
    );
    await withServer(root, {
      type: "vscode-cli",
      command: process.execPath,
      args: [fakeCli, "--goto"]
    }, async ({ client }) => {
      const reading = await openAndRead(client);
      const result = await client.callTool({
        name: "codetour_open",
        arguments: { sessionId: reading.sessionId, revision: reading.revision, target: "target" }
      });
      assert.equal(result.isError, true, JSON.stringify(result));
      assert.match(JSON.stringify(result), /outside the canonical Tour Workspace/);
      assert.equal(existsSync(log), false, "no editor process was launched for the escaping target");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("the open schema refuses command, argument, shell and path injection without spawning", async () => {
  const root = fixture();
  const log = path.join(root, "editor.jsonl");
  const fakeCli = path.join(root, "fake-editor.cjs");
  writeFileSync(fakeCli,
    "const fs = require('node:fs');\n" +
    `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv) + '\\n');\n`
  );
  try {
    await withServer(root, {
      type: "vscode-cli",
      command: process.execPath,
      args: [fakeCli, "--goto"]
    }, async ({ client }) => {
      const reading = await openAndRead(client);
      const open = (await client.listTools()).tools.find(tool => tool.name === "codetour_open");
      const attacks: Record<string, unknown>[] = [
        { command: "/bin/sh" },
        { args: ["-c", "touch adapter-pwned"] },
        { shell: true },
        { path: "/etc/passwd" },
        { url: "file:///etc/passwd" },
        { target: "/etc/passwd" }
      ];
      for (const attack of attacks) {
        const result = await client.callTool({
          name: "codetour_open",
          arguments: {
            sessionId: reading.sessionId,
            revision: reading.revision,
            target: "target",
            ...attack
          }
        });
        assert.equal(result.isError, true, `accepted injection fields: ${JSON.stringify(attack)}`);
      }
      assert.equal(open?.inputSchema.additionalProperties, false, "unknown action fields are forbidden");
      assert.equal(existsSync(log), false, "no rejected action reached the configured CLI");
      assert.equal(existsSync(path.join(root, "adapter-pwned")), false);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the common open action opens each validated diff side at its own snapshot", { timeout: 20_000 }, async () => {
  const root = workspace({});
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const log = path.join(root, "editor.jsonl");
  const fakeCli = path.join(root, "fake-editor.cjs");
  try {
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    git("config", "core.autocrlf", "false");
    mkdirSync(path.join(root, "src"));
    writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\nconst beta = 2;\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const baseRef = git("rev-parse", "HEAD");
    writeFileSync(path.join(root, "src", "example.ts"), "const alpha = 1;\nconst beta = 22;\n");
    git("add", "-A");
    git("commit", "-qm", "arrival");
    const ref = git("rev-parse", "HEAD");
    writeFileSync(path.join(root, ".tours", "changes.tour"), JSON.stringify({
      title: "Changes",
      baseRef,
      ref,
      steps: [
        { title: "Modified", description: "The modification.", file: "src/example.ts", display: "diff", line: 2 }
      ]
    }));
    writeFileSync(fakeCli,
      "const fs = require('node:fs');\n" +
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');\n`
    );

    await withServer(root, {
      type: "vscode-cli",
      command: process.execPath,
      args: [fakeCli, "--goto"]
    }, async ({ client }) => {
      const reading = await openAndRead(client);
      const baseUrl = reading.step?.diffLink?.baseUrl;
      const arrivalUrl = reading.step?.diffLink?.arrivalUrl;
      assert.ok(baseUrl && arrivalUrl, "the reading carries both validated snapshot URLs");
      for (const target of ["base", "arrival"] as const) {
        const result = await client.callTool({
          name: "codetour_open",
          arguments: { sessionId: reading.sessionId, revision: reading.revision, target }
        });
        assert.notEqual(result.isError, true, JSON.stringify(result));
        assert.deepEqual(result.structuredContent, {
          sessionId: reading.sessionId,
          revision: reading.revision,
          target,
          opened: true
        });
      }

      const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as {
        argv: string[];
        cwd: string;
      });
      assert.equal(calls.length, 2);
      assert.deepEqual(calls.map(call => call.argv), [
        ["--goto", `${realpathSync.native(fileURLToPath(baseUrl))}:1`],
        ["--goto", `${realpathSync.native(fileURLToPath(arrivalUrl))}:1`]
      ], "base and arrival never substitute one another and default to line 1");
      assert.ok(calls.every(call => call.cwd === root));
      assert.match(calls[0].argv[1], new RegExp(`${baseRef.slice(0, 7)}\\.\\.${ref.slice(0, 7)}.*base`));
      assert.match(calls[1].argv[1], new RegExp(`${baseRef.slice(0, 7)}\\.\\.${ref.slice(0, 7)}.*arrival`));
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stale reading revision cannot open the newly selected Step", async () => {
  const root = fixture();
  const log = path.join(root, "editor.jsonl");
  const fakeCli = path.join(root, "fake-editor.cjs");
  writeFileSync(fakeCli,
    "const fs = require('node:fs');\n" +
    `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv) + '\\n');\n`
  );
  try {
    await withServer(root, {
      type: "vscode-cli",
      command: process.execPath,
      args: [fakeCli, "--goto"]
    }, async ({ client }) => {
      const stale = await openAndRead(client);
      const navigated = await client.callTool({
        name: "codetour_step",
        arguments: {
          sessionId: stale.sessionId,
          tourId: stale.selectedTourId,
          stepIndex: 1
        }
      });
      assert.notEqual(navigated.isError, true);
      assert.equal((navigated.structuredContent as { revision?: number }).revision, stale.revision + 1);

      const result = await client.callTool({
        name: "codetour_open",
        arguments: {
          sessionId: stale.sessionId,
          revision: stale.revision,
          target: "target"
        }
      });
      assert.equal(result.isError, true, JSON.stringify(result));
      assert.match(JSON.stringify(result), /reading moved/);
      assert.equal(existsSync(log), false, "the stale click launched no editor");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a later first Tour cannot reuse the empty session's revision for a stale response", async () => {
  const root = workspace({});
  const manager = new ReadingSessionManager();
  const log = path.join(root, "editor.jsonl");
  const fakeCli = path.join(root, "fake-editor.cjs");
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "first.ts"), "const first = 1;\nconst second = 2;\n");
  writeFileSync(path.join(root, "src", "second.ts"), "const first = 1;\nconst second = 2;\n");
  writeFileSync(fakeCli,
    "const fs = require('node:fs');\n" +
    `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv) + '\\n');\n`
  );
  try {
    await withServer(root, {
      type: "vscode-cli",
      command: process.execPath,
      args: [fakeCli, "--goto"]
    }, async ({ client }) => {
      const opened = await client.callTool({ name: "show_codetour", arguments: {} });
      const sessionId = (opened.structuredContent as { sessionId?: string } | undefined)?.sessionId;
      assert.ok(sessionId);
      const emptyResult = await client.callTool({
        name: "codetour_reading",
        arguments: { sessionId }
      });
      const empty = emptyResult.structuredContent as {
        sessionId: string;
        revision: number;
        selectedTourId: string | null;
        step: unknown;
      };
      assert.equal(empty.revision, 0, "the initial empty opening keeps revision zero");
      assert.equal(empty.selectedTourId, null);
      assert.equal(empty.step, null);

      // Tours appear after the empty reading was displayed. Restoring the same
      // identity must make none -> first Tour/Step a new selection revision.
      writeFileSync(path.join(root, ".tours", "fixture.tour"), JSON.stringify(TOUR));
      const restoredResult = await client.callTool({
        name: "codetour_reading",
        arguments: { sessionId }
      });
      const restored = restoredResult.structuredContent as ReadingShape;
      assert.ok(restored.selectedTourId, "the restore discovers the new first Tour");

      // This is the old revision-0 response arriving after the restore. On the
      // defective manager it is indistinguishable from the new reading and
      // actually launches the editor on the newly appeared Step.
      const stale = await client.callTool({
        name: "codetour_open",
        arguments: { sessionId, revision: empty.revision, target: "target" }
      });
      assert.equal(
        stale.isError,
        true,
        `stale equal-revision response was accepted; restoredRevision=${restored.revision}; editorLaunched=${existsSync(log)}; result=${JSON.stringify(stale)}`
      );
      assert.equal(existsSync(log), false, "the stale response launched no editor");
      assert.equal(
        restored.revision,
        empty.revision + 1,
        "the later none-to-first transition bumps the revision so stale guards can distinguish it"
      );

      // A separate opening still starts at the initial revision zero and does
      // not inherit the restored session's selection or revision.
      const freshOpened = await client.callTool({ name: "show_codetour", arguments: {} });
      const freshId = (freshOpened.structuredContent as { sessionId?: string } | undefined)?.sessionId;
      assert.ok(freshId);
      assert.notEqual(freshId, sessionId);
      const freshResult = await client.callTool({
        name: "codetour_reading",
        arguments: { sessionId: freshId }
      });
      const fresh = freshResult.structuredContent as ReadingShape;
      assert.equal(fresh.revision, 0, "a new session keeps the initial-open revision baseline");
      assert.equal(fresh.selectedTourId, restored.selectedTourId, "the new session starts on the first Tour");
    }, manager);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
