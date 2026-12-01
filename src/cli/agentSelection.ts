import { createInterface } from "readline";
import {
  AgentBatchReport, AgentIntegration, AgentReport, agentIds, agentIntegrations, disabledAgents, installAgents, reportAgents
} from "./agentIntegrations";

// Interactive Host selection (spec #320, decision §8). The picker offers every
// Host this CLI can install — GitHub Copilot CLI, Pi and VS Code — minus the
// ones `CODETOUR_DISABLE_AGENTS` keeps out of a batch. VS Code is preselected
// when its `code` command is detected and can receive the extension. The
// decisions live behind the session seam below, so the terminal is the only
// part that needs a real terminal.

export function pickerHosts(): AgentIntegration[] {
  const disabled = disabledAgents();
  return agentIntegrations.filter(integration => !disabled.has(integration.id));
}

/** The Hosts an empty answer installs: VS Code, when it can take the extension. */
export function preselectedHosts(reports: AgentReport[]): string[] {
  return reports
    .filter(report => report.id === "vscode" && report.state !== "absent" && report.state !== "incompatible")
    .map(report => report.id);
}

/**
 * The picker's terminal. `interactive` is false when the CLI has no terminal
 * to ask on: the caller must then name an agent instead of choosing for the
 * user.
 */
export interface SelectionSession {
  interactive: boolean;
  print(line: string): void;
  /** The typed line, or `undefined` when input ended (Ctrl-D, a closed pipe). */
  ask(prompt: string): Promise<string | undefined>;
}

export function terminalSelectionSession(): SelectionSession {
  return {
    // The answer comes from standard input, so that is the stream that must be
    // a terminal; a redirected stdin cannot answer a numbered list.
    interactive: Boolean(process.stdin.isTTY),
    print: line => console.log(line),
    ask: prompt => new Promise<string | undefined>(resolve => {
      const readline = createInterface({ input: process.stdin });
      let answered = false;
      process.stdout.write(prompt);
      readline.once("line", (answer: string) => {
        answered = true;
        resolve(answer);
        readline.close();
      });
      // End of input (Ctrl-D, a closed pipe) cancels instead of hanging; it
      // never accepts the preselection.
      readline.once("close", () => {
        if (!answered) resolve(undefined);
      });
    })
  };
}

/**
 * Read one picker answer: numbers from the offered list, Host ids, or both.
 * An empty answer selects the preselected Hosts — nothing when none is
 * preselected, never "everything"; `none` and the end of input select nothing.
 */
export function parseAgentSelection(
  answer: string | undefined, agents: AgentReport[], preselected: string[] = []
): string[] {
  if (answer === undefined) return [];
  const tokens = answer.split(/[,\s]+/).filter(Boolean);
  if (!tokens.length) return [...preselected];
  if (tokens.length === 1 && tokens[0].toLowerCase() === "none") return [];
  const selected: string[] = [];
  for (const token of tokens) {
    const chosen = /^\d+$/.test(token)
      ? agents[Number(token) - 1]
      : agents.find(agent => agent.id.toLowerCase() === token.toLowerCase());
    if (!chosen) {
      throw new Error(
        `Unknown agent selection: ${token}. Enter numbers from the list or agent ids ` +
        `(${agents.map(agent => agent.id).join(", ")}).`
      );
    }
    if (!selected.includes(chosen.id)) selected.push(chosen.id);
  }
  return selected;
}

/**
 * Install the Hosts chosen in an interactive terminal. Without a terminal the
 * command fails with one instruction: installing every Host instead would
 * decide for the caller, and the ticket forbids it.
 */
export async function installChosenAgents(session: SelectionSession): Promise<AgentBatchReport> {
  if (!session.interactive) {
    throw new Error(
      "Choosing the agents to install needs an interactive terminal. " +
      `Run 'codetour --install <agent>' with one of: ${agentIds()}, ` +
      "or install every compatible agent with 'codetour --install all'."
    );
  }
  const agents = await reportAgents(pickerHosts());
  const preselected = preselectedHosts(agents);
  session.print("Select the CodeTour Hosts to install:");
  agents.forEach((agent, index) => {
    const mark = preselected.includes(agent.id) ? "[x]" : "[ ]";
    session.print(`  ${index + 1}. ${mark} ${agent.displayName} (${agent.state})`);
  });
  const accept = preselected.length ? `Enter for the preselected [x], 'none' to cancel` : "empty to cancel";
  const ids = parseAgentSelection(await session.ask(`Host numbers or ids (${accept}): `), agents, preselected);
  if (!ids.length) {
    session.print("No agent selected; nothing was installed.");
    return { outcomes: [], failed: false };
  }
  return installAgents(ids);
}
