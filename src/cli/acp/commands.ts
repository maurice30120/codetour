/**
 * The slash commands the ACP façade announces and handles locally.
 *
 * A Host shows the commands a session announces in its own command palette, so
 * a reader never has to remember one: `/diff` opens the native diff of the Step
 * the session is reading (spec #439, ticket #443). The commands are the
 * façade's own work — no prompt turn, no conversation, no model call reaches
 * them — and each is handled against the selection confirmed when it was
 * typed, never against a selection made afterwards.
 *
 * The announcement travels as one `available_commands_update` in the session,
 * through the same queued write as the blocks, so it can never overtake the
 * reply that opened the session. A workspace that holds no Tour announces no
 * command: there is nothing to compare.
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
import type { TourSelection } from "./session";

/** The command that opens the current Step's native diff, as the reader types it. */
export const DIFF_COMMAND = "/diff";

/** The commands a session that holds a Tour announces. */
export function availableCommands(): acp.AvailableCommand[] {
  return [
    {
      name: DIFF_COMMAND,
      description: "Open the native diff of the current Step's comparison — base left, arrival right."
    }
  ];
}

/**
 * How the announcement reaches the Host: one `available_commands_update` in
 * this session, carrying the full set of commands (the protocol's atomic way of
 * refreshing the list).
 */
export async function emitAvailableCommands(
  client: acp.AgentContext,
  sessionId: acp.SessionId
): Promise<void> {
  await client.notify(acp.methods.client.session.update, {
    sessionId,
    update: {
      sessionUpdate: "available_commands_update",
      availableCommands: availableCommands()
    }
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
  readonly selection: TourSelection | undefined;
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
