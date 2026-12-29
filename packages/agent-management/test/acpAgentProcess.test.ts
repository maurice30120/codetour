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

async function waitFor<T>(check: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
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
  const holderPath = path.join(dir, "holder-pid");
  const holderScript = `
    const fs = require("fs");
    const release = process.argv[1];
    const timer = setInterval(() => {
      try { fs.readFileSync(release); } catch { return; }
      clearInterval(timer);
      process.exit(0);
    }, 10);
    setTimeout(() => process.exit(0), 10_000).unref();
  `;
  const directScript = `
    const fs = require("fs");
    const { spawn } = require("child_process");
    const holder = spawn(process.execPath,
      ["-e", ${JSON.stringify(holderScript)}, process.argv[2]],
      { cwd: process.cwd(), stdio: ["ignore", "inherit", "inherit"] }
    );
    holder.unref();
    fs.writeFileSync(process.argv[1], String(holder.pid));
    setTimeout(() => process.exit(0), 50);
  `;
  const agent = spawnAcpAgent({
    command: process.execPath,
    args: ["-e", directScript, holderPath, releasePath],
    cwd: dir
  });
  let first: Promise<void> | undefined;
  let second: Promise<void> | undefined;
  let holderPid: number | undefined;
  let disposedBeforeRelease: { first: boolean; second: boolean } | undefined;
  try {
    assert.equal(await agent.exited, 0, "the direct child exited");
    holderPid = Number(readFileSync(holderPath, "utf8"));
    assert.ok(holderPid > 0 && alive(holderPid), "the descendant still holds stdio");

    let firstDisposed = false;
    let secondDisposed = false;
    first = agent.dispose().then(() => { firstDisposed = true; });
    second = agent.dispose().then(() => { secondDisposed = true; });
    void first.catch(() => undefined);
    void second.catch(() => undefined);
    for (let turn = 0; turn < 3; turn++) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    disposedBeforeRelease = { first: firstDisposed, second: secondDisposed };
  } finally {
    writeFileSync(releasePath, "release");
    const pending = [first, second].filter(
      (promise): promise is Promise<void> => promise !== undefined
    );
    const settled = await Promise.allSettled(pending);
    if (holderPid !== undefined) {
      await waitFor(() => (alive(holderPid!) ? undefined : true), "the stdio holder to exit");
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    await agent.dispose();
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
