import { test } from "node:test";
import * as assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { get, openBrowserSession, openStateStream, post } from "../../test/webReaderClient";
import { aliveAt, sessionClosed } from "../../test/fakeAgentJournal";

// The built CLI, as `npm test` leaves it: the web reader is a process-level
// contract, so these tests drive the real executable and its real HTTP/SSE
// server, never an in-process shortcut.
const cli = path.resolve(__dirname, "../../../cli.js");
const WAIT_MS = 20_000;

function fixture(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-web-cli-"));
  spawnSync("git", ["init", "-q"], { cwd: root });
  mkdirSync(path.join(root, ".tours"));
  writeFileSync(path.join(root, ".tours", "architecture.tour"), JSON.stringify({
    title: "Architecture",
    steps: [
      { title: "Introduction", description: "Welcome to **CodeTour**." },
      { title: "Second step", description: "The second explanation." }
    ]
  }));
  writeFileSync(path.join(root, ".tours", "other.tour"), JSON.stringify({
    title: "Other",
    steps: [{ title: "Other step", description: "Other explanation." }]
  }));
  return root;
}

interface Running {
  child: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  output(): { stdout: string; stderr: string };
}

function launch(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Running {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout!.setEncoding("utf8");
  child.stderr!.setEncoding("utf8");
  child.stdout!.on("data", chunk => {
    stdout += chunk;
  });
  child.stderr!.on("data", chunk => {
    stderr += chunk;
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  return { child, exited, output: () => ({ stdout, stderr }) };
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForUrl(running: Running): Promise<string> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const found = running.output().stdout.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{64}/);
    if (found) return found[0];
    if (running.child.exitCode !== null) break;
    await delay(20);
  }
  throw new Error("the reader never printed a URL: " + JSON.stringify(running.output()));
}

async function waitUntil(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!condition() && Date.now() < deadline) await delay(20);
  if (!condition()) throw new Error(what);
}

async function waitForExit(running: Running): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const timeout = delay(WAIT_MS).then(() => {
    throw new Error("the CLI did not exit: " + JSON.stringify(running.output()));
  });
  return Promise.race([running.exited, timeout]);
}

function stopQuietly(running: Running): void {
  if (running.child.exitCode === null && running.child.signalCode === null) {
    running.child.kill("SIGKILL");
  }
}

test("codetour --renderer web prints its URL, lists every Tour and stops on Quit", async () => {
  const root = fixture();
  const running = launch(root, ["--renderer", "web", "--no-open"]);
  try {
    const url = await waitForUrl(running);
    assert.match(running.output().stdout, /CodeTour: web reader listening on http:\/\/127\.0\.0\.1:/);

    const session = await openBrowserSession(url);
    // The page lists every Tour and opens on the first one; there is no
    // terminal prompt in a terminal the reader does not own.
    const tours = JSON.parse((await get(session, "/api/tours")).body).tours;
    assert.deepEqual(tours.map((tour: any) => [tour.title, tour.active]), [
      ["Architecture", true],
      ["Other", false]
    ]);
    const stream = openStateStream(session);
    assert.equal((await stream.next()).step?.title, "Introduction");
    stream.close();

    const quit = await post(session, "/api/quit", {});
    assert.equal(quit.status, 200);
    assert.deepEqual(JSON.parse(quit.body), { stopping: true });

    const exit = await waitForExit(running);
    assert.equal(exit.code, 0, running.output().stderr);
    assert.match(running.output().stdout, /CodeTour: web reader stopped\./);
    // Nothing is left listening, and no child process outlives the reader.
    await assert.rejects(fetch(url));
    assert.throws(() => process.kill(running.child.pid!, 0));
  } finally {
    stopQuietly(running);
    rmSync(root, { recursive: true, force: true });
  }
});

test("the argument preselects a Tour and switching Tours keeps one reader", async () => {
  const root = fixture();
  const running = launch(root, ["Other", "--renderer", "web", "--no-open"]);
  try {
    const session = await openBrowserSession(await waitForUrl(running));
    const stream = openStateStream(session);
    assert.equal((await stream.next()).tour.title, "Other");

    const switched = await post(session, "/api/tour", {
      id: JSON.parse((await get(session, "/api/tours")).body).tours[0].id
    });
    assert.equal(switched.status, 200, switched.body);
    const state = await stream.next();
    assert.equal(state.tour.title, "Architecture");
    assert.deepEqual(state.steps.map(step => step.title), ["Introduction", "Second step"]);
    stream.close();

    await post(session, "/api/quit", {});
    assert.equal((await waitForExit(running)).code, 0);
  } finally {
    stopQuietly(running);
    rmSync(root, { recursive: true, force: true });
  }
});

test("the reader opens the default browser unless --no-open is given", {
  skip: process.platform === "win32" ? "the Windows launcher is powershell.exe" : false
}, async () => {
  const root = fixture();
  const bin = path.join(root, "bin");
  const opened = path.join(root, "opened.txt");
  mkdirSync(bin);
  // Shadow the platform launcher on PATH: the reader's own call is what the
  // test observes, and no real browser window opens.
  for (const name of ["open", "xdg-open"]) {
    const launcher = path.join(bin, name);
    writeFileSync(launcher, "#!/bin/sh\nprintf '%s' \"$1\" > '" + opened + "'\n");
    chmodSync(launcher, 0o755);
  }
  const env = { PATH: bin + path.delimiter + process.env.PATH };
  const openedRun = launch(root, ["Architecture", "--renderer", "web"], env);
  try {
    const url = await waitForUrl(openedRun);
    const deadline = Date.now() + WAIT_MS;
    while (!existsSync(opened) && Date.now() < deadline) await delay(20);
    assert.equal(readFileSync(opened, "utf8"), url);
    const session = await openBrowserSession(url);
    await post(session, "/api/quit", {});
    assert.equal((await waitForExit(openedRun)).code, 0);
  } finally {
    stopQuietly(openedRun);
    rmSync(opened, { force: true });
  }

  const quietRun = launch(root, ["Architecture", "--renderer", "web", "--no-open"], env);
  try {
    const url = await waitForUrl(quietRun);
    await delay(300);
    assert.equal(existsSync(opened), false, "--no-open must not launch a browser");
    const session = await openBrowserSession(url);
    await post(session, "/api/quit", {});
    assert.equal((await waitForExit(quietRun)).code, 0);
  } finally {
    stopQuietly(quietRun);
    rmSync(root, { recursive: true, force: true });
  }
});

test("SIGINT, SIGTERM and SIGHUP stop the reader cleanly", {
  skip: process.platform === "win32" ? "Windows has no POSIX signals" : false
}, async () => {
  const root = fixture();
  try {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      const running = launch(root, ["Architecture", "--renderer", "web", "--no-open"]);
      try {
        const url = await waitForUrl(running);
        running.child.kill(signal);
        const exit = await waitForExit(running);
        assert.equal(exit.signal, null, signal + " killed the reader instead of stopping it");
        assert.equal(exit.code, 0, signal + ": " + running.output().stderr);
        assert.match(running.output().stdout, /CodeTour: web reader stopped\./);
        await assert.rejects(fetch(url), signal + " left the server listening");
      } finally {
        stopQuietly(running);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a signal stops the reader and closes the agent it was holding", {
  skip: process.platform === "win32" ? "Windows has no POSIX signals" : false
}, async () => {
  const root = fixture();
  // The agent's journal lives outside the Tour Workspace: it is the agent's
  // state, and the reader's provenance must not see it.
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-web-cli-agent-"));
  const log = path.join(agentHome, "agent.log");
  const fake = path.join(path.dirname(require.resolve("codetour-agent-management")), "fakeAcpAgent.js");
  const running = launch(root, ["Architecture", "--renderer", "web", "--no-open"], {
    CODETOUR_ACP_COMMAND: process.execPath,
    CODETOUR_ACP_ARGS: [fake, log, "session-close"].join(" ")
  });
  try {
    const session = await openBrowserSession(await waitForUrl(running));
    const stream = openStateStream(session);
    await stream.next();
    await post(session, "/api/ask", { question: "Why?" });
    // Wait for the answer, as a reader would: the reader then holds an idle
    // conversation, and the agent process answering it.
    let answer;
    do { answer = await stream.next(); }
    while (!answer.conversation.exchanges[0]?.answer || answer.conversation.responding);
    await waitUntil(() => aliveAt(log), "the question never reached the fake agent");

    running.child.kill("SIGTERM");
    const exit = await waitForExit(running);
    assert.equal(exit.signal, null, "the signal killed the reader instead of stopping it");
    assert.equal(exit.code, 0, running.output().stderr);
    assert.match(running.output().stdout, /CodeTour: web reader stopped\./);
    // The reader closed the conversation it held, and nothing it started
    // outlives it.
    await waitUntil(() => sessionClosed(log), "the reader never closed the session it held");
    await waitUntil(() => !aliveAt(log), "an agent process outlived the reader");
    stream.close();
  } finally {
    stopQuietly(running);
    rmSync(root, { recursive: true, force: true });
    rmSync(agentHome, { recursive: true, force: true });
  }
});

test("a Git worktree without a Tour fails in the terminal", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-web-empty-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    const running = launch(root, ["--renderer", "web", "--no-open"]);
    try {
      const exit = await waitForExit(running);
      assert.equal(exit.code, 1);
      assert.match(running.output().stderr,
        /CodeTour: No existing Tours found in this Git worktree\./);
      assert.doesNotMatch(running.output().stdout, /web reader listening/);
    } finally {
      stopQuietly(running);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unknown Tour title fails before the reader starts", async () => {
  const root = fixture();
  const running = launch(root, ["Nope", "--renderer", "web", "--no-open"]);
  try {
    const exit = await waitForExit(running);
    assert.equal(exit.code, 1);
    assert.match(running.output().stderr, /Tour 'Nope' not found or ambiguous\./);
    assert.doesNotMatch(running.output().stdout, /web reader listening/);
  } finally {
    stopQuietly(running);
    rmSync(root, { recursive: true, force: true });
  }
});
