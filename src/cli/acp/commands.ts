/**
 * The local commands the façade answers itself: /next and /prev (#442).
 *
 * A reader walks a Tour without reopening the Step selector by typing one of
 * these in the panel, and the façade moves the reading itself — the same
 * navigation the selector takes, with no prompt to a model (ADR 0047). The
 * commands are announced to the Host as an `available_commands_update` push:
 * the SDK this repository pins carries no command field on the session/new
 * reply, and a push is the one route a Host cannot miss — it replaces the
 * list the Host holds, so announcing is idempotent.
 *
 * The names carry no slash: the protocol spells a command `create_plan` and
 * the Host renders the `/` the reader types, so the façade matches the exact
 * text `/next` and `/prev` when a prompt arrives.
 */
import * as acp from "@agentclientprotocol/sdk";

/** A local command the façade answers itself, by the name the Host announces. */
export type LocalCommand = "next" | "prev";

/**
 * The local command a prompt carries, or `undefined` when the text is an
 * ordinary question.
 *
 * The match is exact — `/next`, `/prev`, nothing else — so a question that
 * merely mentions a command (`/next please`, `next`) still reaches the agent
 * the reader chose, and only the command itself is answered locally.
 */
export function localCommandOf(text: string): LocalCommand | undefined {
  if (text === "/next") return "next";
  if (text === "/prev") return "prev";
  return undefined;
}

/**
 * The commands a Host Session announces, in the order the panel lists them.
 *
 * Named without the slash the reader types (the Host renders it), and
 * described in English like every other string this façade shows (ADR 0013).
 */
export function navigationCommands(): acp.AvailableCommand[] {
  return [
    { name: "next", description: "Move to the next Step of the current Tour." },
    { name: "prev", description: "Move to the previous Step of the current Tour." }
  ];
}

/**
 * How the command list reaches the Host: one `available_commands_update` push
 * in this session, replacing the list the Host holds.
 */
export async function emitAvailableCommands(
  client: acp.AgentContext,
  sessionId: acp.SessionId,
  commands: acp.AvailableCommand[]
): Promise<void> {
  await client.notify(acp.methods.client.session.update, {
    sessionId,
    update: { sessionUpdate: "available_commands_update", availableCommands: commands }
  });
}
