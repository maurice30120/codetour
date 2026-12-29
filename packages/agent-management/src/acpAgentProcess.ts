import { spawn } from "node:child_process";
import * as acp from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";

/**
 * The environment marker every ACP agent process CodeTour launches carries
 * (spec #457 follow-up to #461, defense in depth). It is set only at this
 * spawn seam, never in user or Host configuration: a Host's own launch of
 * the reader server carries no marker, while every process an agent CodeTour
 * launched descends from one that does. `codetour mcp-app serve` refuses to
 * start when it inherits the marker, so a graphical reader server an agent
 * discovers on its own — outside the #461 relay guard's reach, under any
 * registration name and whichever agent discovered it — is inert.
 *
 * Presence refuses, whatever the value: the check fails closed. The marker is
 * deliberately not `CODETOUR_CLI_ENTRY`, which every CodeTour CLI process
 * self-stamps at startup and which therefore cannot distinguish an agent
 * child from a Host launch.
 */
export const ACP_AGENT_CHILD_ENV = "CODETOUR_ACP_AGENT_CHILD";

/**
 * How to launch an ACP agent entry, such as the locally installed Vibe
 * application, over its stdio transport.
 */
export interface AcpAgentEntry {
  command: string;
  args?: string[];
  cwd: string;
  env?: Record<string, string>;
  /** Exact agent mode id; defaults to Vibe Ask when omitted. */
  modeId?: string;
  /** Copilot: use its advertised default, with read-only tool filtering. */
  useDefaultMode?: boolean;
}

/**
 * The transport an ACP session runs on. `exited` settles when the transport is
 * gone for any reason; a session uses it to fail fast instead of waiting on a
 * connection that can never answer.
 */
export interface AcpAgentTransport {
  stream: acp.Stream;
  exited: Promise<unknown>;
  dispose(): Promise<void>;
}

/**
 * A real ACP agent process speaking NDJSON over stdio.
 */
export interface AcpAgentProcess extends AcpAgentTransport {
  /** Resolves with the agent's exit code once the process terminates. */
  exited: Promise<number | null>;
}

/**
 * Spawns an ACP agent entry and exposes its stdio as an ACP stream. The
 * process boundary is the transport seam: the session layer only ever sees
 * the {@link AcpAgentTransport} interface, so tests drive a fake agent
 * process exactly like the installed entry.
 *
 * Every spawn carries the {@link ACP_AGENT_CHILD_ENV} marker, stamped last so
 * no entry env can clear it and never written back into the parent
 * environment a Host-style spawn would inherit.
 */
export function spawnAcpAgent(entry: AcpAgentEntry): AcpAgentProcess {
  const child = spawn(entry.command, entry.args ?? [], {
    cwd: entry.cwd,
    env: { ...process.env, ...entry.env, [ACP_AGENT_CHILD_ENV]: "1" },
    stdio: ["pipe", "pipe", "inherit"]
  });

  const exited: Promise<number | null> = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code: number | null) => resolve(code));
  });
  /** Process exit can precede stdio close; disposal must cover both. */
  const closed: Promise<number | null> = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code: number | null) => resolve(code));
  });
  void closed.catch(() => undefined);

  const stream = acp.ndJsonStream(
    Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>
  );

  let disposal: Promise<void> | undefined;
  const dispose = (): Promise<void> => disposal ??= (async () => {
    if (child.exitCode === null && !child.killed) {
      child.kill("SIGTERM");
      const killTimeout = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, 3000);
      await exited.finally(() => clearTimeout(killTimeout));
    } else {
      await exited.catch(() => undefined);
    }
    // Node can emit exit before stdio close. Every caller shares this wait so
    // none can release the workspace while those handles remain open.
    await closed.catch(() => undefined);
  })();

  return { stream, exited, dispose };
}
