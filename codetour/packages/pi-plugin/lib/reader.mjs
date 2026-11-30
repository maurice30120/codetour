// The reader of the Pi plugin.
//
// `/codetour-read` and `/codetour read` resolve one Tour through the shipped
// CLI's discovery surface (`--internal-resolve-tour`, `--internal-list-tours`),
// then play it with the CLI's real interactive reader on the reader view-model
// seam (tickets #240, #241), in the agent's own terminal.
//
// The reader is spawned with inherited stdin/stdout — the SAME terminal, never
// a PTY and never an independent window — and the call returns only when the
// reading ends, handing the terminal back to the session. The extension never
// builds a URI, never runs a shell and never opens VS Code: a created Tour is
// announced, never opened.
//
// Pure decisions plus one injected spawn; no I/O beyond that, so the reader can
// be exercised without a Pi session, exactly like `journal.mjs`.

import { spawn as nodeSpawn } from "node:child_process";

/** Quote one word for the shell command shown to the reader. */
function shellQuote(value) {
  return `"${value.replace(/[\\"$\x60]/g, "\\$&")}"`;
}

export function readerInvocation(launcher, args, cwd) {
  const base = Array.isArray(launcher?.args) ? [...launcher.args] : [];
  const command = typeof launcher?.command === "string" && launcher.command !== ""
    ? launcher.command
    : "codetour";
  return { command, args: [...base, ...args], cwd };
}

/**
 * Whether this process owns an interactive terminal for the reader.
 *
 * This handoff deliberately duplicates the Copilot adapter's
 * `readerTerminal`/`runReader` (`.github/extensions/codetour/adapter.mjs`):
 * the two surfaces ship separately — this package is installed from its own
 * directory, the Copilot adapter is embedded as a string in the CLI bundle —
 * so neither can import the other. The TTY predicate, the inherited stdio and
 * the wording of the hand-over are kept identical by hand; a change belongs in
 * both copies.
 */
export function interactiveSession() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/**
 * The resolved Tour read by its identity: the CLI's terminal renderer on the
 * Tour id `--internal-list-tours` / `--internal-resolve-tour` returned, so two
 * Tours of the same title stay distinguishable. `command` is the same
 * invocation spelled for the reader, printed when this session has no terminal
 * to lend.
 */
export function existingTourReader(tourId, launcher, cwd) {
  const args = ["--internal-tour-id", tourId, "--renderer", "terminal"];
  return {
    plan: readerInvocation(launcher, args, cwd),
    command: `codetour --internal-tour-id ${shellQuote(tourId)} --renderer terminal`,
  };
}

/**
 * Play one Tour: spawn the resolved launcher reader with inherited
 * stdin/stdout — the SAME terminal, never a PTY and never an independent
 * window — wait for the reading to end, then return the terminal to the calling
 * Pi session. A non-interactive session or a failed spawn degrades to the
 * documented hand-over command, never a crash and never a textual summary in
 * the Tour's place.
 *
 * `deps` are the test seams: `spawn` (default `node:child_process`.spawn),
 * `isInteractive` (default the process's own TTY state).
 */
export async function runTerminalReader(plan, command, deps = {}) {
  const isInteractive = deps.isInteractive ?? interactiveSession;
  const spawn = deps.spawn ?? nodeSpawn;
  if (!isInteractive()) {
    return { played: false, degraded: true, command,
      reason: "This session terminal is not interactive (no TTY): the reader " +
        "cannot take control. Run the command below from an interactive terminal instead." };
  }
  const ended = await new Promise((resolve) => {
    const child = spawn(plan.command, plan.args, {
      cwd: plan.cwd,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", (error) => resolve({ error }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  if (ended.error !== undefined) {
    const message = ended.error instanceof Error ? ended.error.message : String(ended.error);
    return { played: false, degraded: true, command, reason: message };
  }
  return { played: true, exitCode: ended.code, signal: ended.signal };
}
