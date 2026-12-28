import { test } from "node:test";
import * as assert from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
