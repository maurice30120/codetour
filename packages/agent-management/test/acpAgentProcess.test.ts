import { test } from "node:test";
import * as assert from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ACP_AGENT_CHILD_ENV,
  spawnAcpAgent,
  type AcpAgentEntry
} from "../src/acpAgentProcess";

/**
 * Spec #457 follow-up to #461 (defense in depth): every ACP agent process
 * CodeTour launches carries a dedicated environment marker, so a graphical
 * reader server that the agent discovers and spawns itself — outside the #461
 * relay guard's reach, under any registration name — can recognize the
 * inheritance and refuse to start. These tests pin the marker at the real
 * spawn seam: a real child process observes the environment it inherited.
 */

interface SeenEnv {
  marker: string | null;
  probe: string | null;
}

/**
 * An entry whose child writes the environment it inherited to a file, then
 * exits. The marker's name travels as an argument, so this test never spells
 * the wire literal itself.
 */
function envProbeEntry(outPath: string, env?: Record<string, string>): AcpAgentEntry {
  return {
    command: process.execPath,
    args: [
      "-e",
      "require(\"fs\").writeFileSync(process.argv[1], JSON.stringify({" +
        "marker: process.env[process.argv[2]] ?? null," +
        "probe: process.env.CODETOUR_TEST_PROBE ?? null" +
        "}))",
      outPath,
      ACP_AGENT_CHILD_ENV
    ],
    cwd: os.tmpdir(),
    env
  };
}

function readEnv(outPath: string): SeenEnv {
  return JSON.parse(readFileSync(outPath, "utf8")) as SeenEnv;
}

test("every ACP agent CodeTour launches carries the child marker", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-agent-child-"));
  try {
    const outPath = path.join(dir, "env.json");
    // The entry env merges exactly as before, and even an entry that tried to
    // clear the marker cannot: the launch seam stamps it unconditionally.
    const agent = spawnAcpAgent(
      envProbeEntry(outPath, {
        CODETOUR_TEST_PROBE: "present",
        [ACP_AGENT_CHILD_ENV]: "0"
      })
    );
    assert.equal(await agent.exited, 0);
    await agent.dispose();
    const seen = readEnv(outPath);
    assert.equal(seen.marker, "1", "the launched agent carries the marker");
    assert.equal(seen.probe, "present", "the entry env still merges unchanged");
    // The marker is stamped on the child only: the parent environment — what
    // a Host-style spawn would inherit — stays unmarked.
    assert.equal(process.env[ACP_AGENT_CHILD_ENV], undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a host-style spawn from the same process carries no marker", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codetour-host-spawn-"));
  try {
    // An agent spawn happens first in this same process and carries the marker.
    const agentOut = path.join(dir, "agent.json");
    const agent = spawnAcpAgent(envProbeEntry(agentOut));
    assert.equal(await agent.exited, 0);
    await agent.dispose();
    assert.equal(readEnv(agentOut).marker, "1");

    // A direct spawn — how a Host launches the reader server, with no
    // CodeTour seam in between — inherits no marker, because the seam never
    // writes the marker back into the parent environment.
    const hostOut = path.join(dir, "host.json");
    const entry = envProbeEntry(hostOut);
    const host = spawn(process.execPath, entry.args ?? [], {
      cwd: entry.cwd,
      env: process.env,
      stdio: ["ignore", "ignore", "inherit"]
    });
    const code = await new Promise<number | null>(resolve => host.once("exit", resolve));
    assert.equal(code, 0);
    assert.equal(readEnv(hostOut).marker, null, "a host-style spawn carries no marker");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dispose waits for stdio close and shares an in-flight disposal", {
  timeout: 20_000
}, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codetour-acp-close-"));
  const releasePath = path.join(dir, "release");
  const holderScript = `
    const fs = require("fs");
    const path = require("path");
    const release = process.argv[1];
    const name = path.basename(release);
    let watcher;
    const exitIfReleased = () => {
      if (!fs.existsSync(release)) return;
      watcher.close();
      process.exit(0);
    };
    watcher = fs.watch(path.dirname(release), (event, filename) => {
      if (filename && filename.toString() !== name) return;
      exitIfReleased();
    });
    watcher.on("error", error => { throw error; });
    exitIfReleased();
    // Failure backstop only: readiness and release are event-driven, not sleeps.
    setTimeout(() => process.exit(0), 10_000).unref();
    process.stdout.write(JSON.stringify({ type: "holder-ready" }) + "\\n");
  `;
  const directScript = `
    const { spawn } = require("child_process");
    const holder = spawn(process.execPath,
      ["-e", ${JSON.stringify(holderScript)}, process.argv[1]],
      { cwd: process.cwd(), stdio: ["ignore", "inherit", "inherit"] }
    );
    holder.once("error", error => { throw error; });
    holder.once("spawn", () => process.exit(0));
  `;
  const agent = spawnAcpAgent({
    command: process.execPath,
    args: ["-e", directScript, releasePath],
    cwd: dir
  });

  let resolveReady: () => void = () => {};
  let rejectReady: (error: unknown) => void = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let readyReceived = false;
  const reader = agent.stream.readable.getReader();
  const closed = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          if (!readyReceived) {
            rejectReady(new Error("stdio closed before the descendant was ready"));
          }
          return;
        }
        if (!readyReceived &&
            (value as { type?: string } | null | undefined)?.type === "holder-ready") {
          readyReceived = true;
          resolveReady();
        }
      }
    } catch (error) {
      if (!readyReceived) rejectReady(error);
      throw error;
    } finally {
      reader.releaseLock();
    }
  })();
  // Observe rejections until cleanup awaits them below; none is swallowed there.
  void ready.catch(() => undefined);
  void closed.catch(() => undefined);

  let first: Promise<void> | undefined;
  let second: Promise<void> | undefined;
  let disposedBeforeRelease: { first: boolean; second: boolean } | undefined;
  try {
    assert.equal(await agent.exited, 0, "the direct child exited");
    // This message can only arrive after the descendant installed its watcher
    // and wrote to the inherited stdout. It replaces PID/liveness guesses.
    await ready;

    let firstDisposed = false;
    let secondDisposed = false;
    first = agent.dispose().then(() => { firstDisposed = true; });
    second = agent.dispose().then(() => { secondDisposed = true; });
    void first.catch(() => undefined);
    void second.catch(() => undefined);
    // One event-loop turn lets an already-settled disposal report itself.
    await new Promise<void>(resolve => setImmediate(resolve));
    disposedBeforeRelease = { first: firstDisposed, second: secondDisposed };
  } finally {
    writeFileSync(releasePath, "release");
    // EOF independently proves that every inherited stdout writer closed,
    // including when an original product bug let the dispose callers finish early.
    const settled = await Promise.allSettled(
      [closed, ready, first, second, agent.dispose()].filter(
        (promise): promise is Promise<void> => promise !== undefined
      )
    );
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    for (const result of settled) {
      if (result.status === "rejected") throw result.reason;
    }
  }
  assert.deepEqual(
    disposedBeforeRelease,
    { first: false, second: false },
    "both callers must wait for stdio close, not only the direct child's exit"
  );
});
