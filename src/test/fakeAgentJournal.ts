import { readFileSync } from "node:fs";

/**
 * The fake ACP agent's journal, as a test observes it: one JSON record per
 * line, written as the agent serves. A test reads what the agent really did —
 * which process answered, when a session was opened or closed — instead of
 * inferring it from a message the reader displays.
 */
export interface FakeAgentRecord {
  method: string;
  params?: Record<string, unknown>;
  pid?: number;
  outcome?: string;
  /** The text of an emitted fragment, for `agent_message_chunk` records. */
  content?: string;
}

/** The records a fake ACP agent wrote, empty while its log does not exist. */
export function recordsOf(logPath: string): FakeAgentRecord[] {
  try {
    return readFileSync(logPath, "utf8")
      .split("\n")
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line) as FakeAgentRecord);
  } catch {
    return [];
  }
}

/** True while a process id still runs. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** True while the process of the last agent launch the log recorded runs. */
export function aliveAt(logPath: string): boolean {
  const launches = recordsOf(logPath).filter(record => record.method === "agent-process");
  const pid = launches[launches.length - 1]?.pid;
  return pid !== undefined && processAlive(pid);
}

/** True once the journal records the reader closing a session it held. */
export function sessionClosed(logPath: string): boolean {
  return recordsOf(logPath).some(record => record.method === "session/close");
}
