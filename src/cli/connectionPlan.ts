import type { AgentTerminalConnection } from "codetour-agent-management";

/**
 * The exact command a terminal authentication method declared, ready to copy,
 * with what it connects: the one spelling of a connection plan the reader may
 * hand to the user (ADR 0033).
 *
 * The terminal reader paints it as the picker's notice and the web reader
 * sends it as the conversation's connection notice, so a plan the same agent
 * declares reads identically on both surfaces, and a quoting rule — the
 * POSIX single quote, PowerShell's doubled quote — is corrected once.
 *
 * No surface ever runs the command: the reader copies it into a terminal of
 * their own, which is why the text carries the instruction as well as the
 * command. The platform is a parameter so both spellings are testable on any
 * machine.
 */
export function formatConnectionPlan(
  plan: AgentTerminalConnection,
  platform: NodeJS.Platform = process.platform
): string {
  const words = [plan.command, ...plan.args];
  const environment = Object.entries(plan.env);
  if (platform === "win32") {
    const quote = (word: string) => `'${word.replace(/'/g, "''")}'`;
    const setup = environment.map(([name, value]) =>
      `[Environment]::SetEnvironmentVariable(${quote(name)}, ${quote(value)})`
    );
    const command = [...setup, `& ${words.map(quote).join(" ")}`].join("; ");
    return `To connect ${plan.label}, run in PowerShell: ${command}`;
  }
  const quote = (word: string) => /^[\w./:@%+=,-]+$/.test(word)
    ? word
    : `'${word.replace(/'/g, "'\\''")}'`;
  const assignments = environment.map(([name, value]) => quote(`${name}=${value}`));
  const command = [...(assignments.length ? ["env", ...assignments] : []), ...words.map(quote)];
  return `To connect ${plan.label}, run: ${command.join(" ")}`;
}
