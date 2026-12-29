import { test } from "node:test";
import * as assert from "node:assert";
import * as childProcess from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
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

/** A child whose process and stdio lifetimes the test controls explicitly. */
class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = null;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly killCalls: Array<NodeJS.Signals | number> = [];
  private exitEmitted = false;
  private closeEmitted = false;

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    this.killCalls.push(signal);
    this.killed = true;
    return true;
  }

  emitExit(code: number): void {
    if (this.exitEmitted) return;
    this.exitEmitted = true;
    this.exitCode = code;
    this.emit("exit", code);
  }

  emitClose(code: number): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.stdin.end();
    this.stdout.end();
    this.emit("close", code);
  }

  destroyStreams(): void {
    this.stdin.destroy();
    this.stdout.destroy();
  }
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
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("dispose waits for stdio close and shares an in-flight disposal", async t => {
  const child = new FakeChildProcess();
  const spawnModule = childProcess as unknown as Record<string, unknown>;
  const originalSpawn = childProcess.spawn;
  const spawnCalls: unknown[][] = [];
  t.after(() => {
    spawnModule.spawn = originalSpawn;
  });

  let agent: ReturnType<typeof spawnAcpAgent> | undefined;
  let first: Promise<void> | undefined;
  let second: Promise<void> | undefined;
  let firstSettled = false;
  let secondSettled = false;
  let sharedDisposal: boolean | undefined;
  let afterExit: { first: boolean; second: boolean } | undefined;
  let afterClose: { first: boolean; second: boolean } | undefined;
  try {
    spawnModule.spawn = (...args: unknown[]) => {
      spawnCalls.push(args);
      return child as unknown as ChildProcess;
    };
    agent = spawnAcpAgent({ command: "fake-acp-agent", cwd: "/fake-workspace" });
    const firstDisposal = agent.dispose();
    const secondDisposal = agent.dispose();
    sharedDisposal = firstDisposal === secondDisposal;
    first = firstDisposal.then(() => { firstSettled = true; });
    second = secondDisposal.then(() => { secondSettled = true; });
    // Cleanup below observes and rethrows any rejection.
    void first.catch(() => undefined);
    void second.catch(() => undefined);

    // kill() records the signal but does not emit exit: this test owns both
    // lifetime events and their ordering.
    child.emitExit(0);
    assert.equal(await agent.exited, 0);
    // Drain promise reactions without a clock delay. The fixed disposal remains
    // pending on close; the original boolean-guard disposal has settled by now.
    await new Promise<void>(resolve => setImmediate(resolve));
    afterExit = { first: firstSettled, second: secondSettled };

    child.emitClose(0);
    await Promise.all([first, second]);
    afterClose = { first: firstSettled, second: secondSettled };
  } finally {
    // Restore before any await so no failure can leak the mock into another test.
    spawnModule.spawn = originalSpawn;
    child.emitExit(0);
    child.emitClose(0);
    const settled = await Promise.allSettled(
      [first, second, agent?.dispose()].filter(
        (promise): promise is Promise<void> => promise !== undefined
      )
    );
    child.destroyStreams();
    for (const result of settled) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  assert.equal(spawnCalls.length, 1, "the product used the controlled child");
  assert.deepEqual(child.killCalls, ["SIGTERM"], "kill is controlled and called once");
  assert.deepEqual(
    afterExit,
    { first: false, second: false },
    "both callers must remain pending after exit and before close"
  );
  assert.deepEqual(
    afterClose,
    { first: true, second: true },
    "both callers must settle after close"
  );
  assert.equal(sharedDisposal, true, "concurrent callers share one disposal promise");
  assert.strictEqual(spawnModule.spawn, originalSpawn, "the spawn mock is restored");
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
    // writes the marker back into the parent environment. This real spawn also
    // proves the preceding fake-spawn test restored the module.
    const hostOut = path.join(dir, "host.json");
    const entry = envProbeEntry(hostOut);
    const host = childProcess.spawn(process.execPath, entry.args ?? [], {
      cwd: entry.cwd,
      env: process.env,
      stdio: ["ignore", "ignore", "inherit"]
    });
    const code = await new Promise<number | null>(resolve => host.once("exit", resolve));
    assert.equal(code, 0);
    assert.equal(readEnv(hostOut).marker, null, "a host-style spawn carries no marker");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
