/**
 * The local commands the façade answers itself: /next, /prev (#442) and /diff
 * (#443).
 *
 * A reader walks a Tour without reopening the Step selector by typing one of
 * these in the panel, and the façade answers it itself — the same navigation
 * the selector takes for /next and /prev, the native diff of the current Step
 * for /diff — with no prompt to a model (ADR 0047). The commands are announced
 * to the Host as one `available_commands_update` push carrying the whole list:
 * the SDK this repository pins carries no command field on the session/new
 * reply, and a push is the one route a Host cannot miss — it replaces the list
 * the Host holds, so announcing is idempotent.
 *
 * The names carry no slash: the protocol spells a command `create_plan` and
 * the Host renders the `/` the reader types, so the façade matches the exact
 * text `/next`, `/prev` and `/diff` when a prompt arrives.
 */
import * as acp from "@agentclientprotocol/sdk";
import { messageOf } from "codetour-agent-management";
import { stepTitle } from "../displayedStep";
import {
  openSelectedStepDiff,
  type InternalOpenStepDiffDeps,
  type SelectedStepDiff
} from "../internalOpenStepDiff";
import { comparisonLine } from "../stepDiffLink";
import { emitBlock } from "./block";
import type { ReadingSelection } from "../readingSession";

/** A local navigation command the façade answers itself, by the name the Host announces. */
export type NavigationCommand = "next" | "prev";

/** Any local command the façade answers itself, navigation and diff alike. */
export type LocalCommand = NavigationCommand | "diff";

/**
 * The local command a prompt carries, or `undefined` when the text is an
 * ordinary question.
 *
 * The match is exact — `/next`, `/prev`, `/diff`, nothing else — so a question
 * that merely mentions a command (`/next please`, `/diff please`, `next`) still
 * reaches the agent the reader chose, and only the command itself is answered
 * locally.
 */
export function localCommandOf(text: string): LocalCommand | undefined {
  if (text === "/next") return "next";
  if (text === "/prev") return "prev";
  if (text === "/diff") return "diff";
  return undefined;
}

/**
 * The commands a Host Session announces, in one list, in the order the panel
 * lists them.
 *
 * Named without the slash the reader types (the Host renders it), and
 * described in English like every other string this façade shows (ADR 0013).
 * One list for every local command, so the Host never holds two announcements
 * that could disagree about what the façade answers.
 */
export function localCommands(): acp.AvailableCommand[] {
  return [
    { name: "next", description: "Move to the next Step of the current Tour." },
    { name: "prev", description: "Move to the previous Step of the current Tour." },
    {
      name: "diff",
      description: "Open the native diff of the current Step's comparison — base left, arrival right."
    }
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

/**
 * Handles the exact `/diff` command against the selection confirmed when it was
 * typed — captured by the caller before any await, so a selection made while
 * the command runs never moves the diff it opens (spec #439, ticket #443).
 *
 * The launch reuses the one composition the terminal command uses
 * (`openSelectedStepDiff`): the Tour's persisted commits, base left and arrival
 * right, through the injected launcher — no model call, no conversation. Every
 * outcome leaves a sentence in the panel through the one route a block takes:
 * the confirmation of what opened, or the English explanation of why nothing
 * did — no Tour, a Step that compares nothing, an unreadable commit, an editor
 * that is not reachable, a launch that failed. The session is never closed and
 * never answers with a request error: a command that cannot open a diff is not
 * a session that cannot go on.
 */
export async function runDiffCommand(input: {
  readonly client: acp.AgentContext;
  readonly sessionId: acp.SessionId;
  readonly workspace: string;
  /** The selection confirmed at request time, before any await. */
  readonly selection: ReadingSelection | undefined;
  readonly launcher?: InternalOpenStepDiffDeps;
}): Promise<void> {
  const { client, sessionId, workspace, selection } = input;
  if (!selection) {
    await emitBlock(
      client,
      sessionId,
      "No Tour is selected in this workspace, so there is no diff to open."
    );
    return;
  }
  const step = selection.tour.steps[selection.stepIndex];
  let result: SelectedStepDiff;
  try {
    result = await openSelectedStepDiff(
      workspace,
      selection.tour,
      selection.stepIndex,
      input.launcher
    );
  } catch (error) {
    // An unexpected failure is still explained in the panel, and the session
    // lives on: the queue that carries this write reports and never takes the
    // session down either.
    await emitBlock(client, sessionId, "The diff opening failed: " + messageOf(error));
    return;
  }
  if (result.kind === "unavailable") {
    await emitBlock(client, sessionId, result.message);
    return;
  }
  await emitBlock(
    client,
    sessionId,
    "Native diff opened for Step " + (selection.stepIndex + 1) + " / " +
      selection.tour.steps.length + " — " + stepTitle(step, selection.stepIndex) + ": " +
      comparisonLine(result.comparison, step.line, result.baseAbsent, result.arrivalAbsent) + "."
  );
}
