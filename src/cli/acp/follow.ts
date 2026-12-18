/**
 * The follow location a change of Step leaves in the Host's panel.
 *
 * ACP has no "reveal this file" call, and the only field a Host acts on to move
 * its editor is `locations` — the one that enables the follow-along features of
 * a client. It rides on a tool call, so a change of Step writes one: a row the
 * panel lists beside the Step's block, carrying the Step's file and its 1-based
 * line. Whether an editor actually moves is its own setting, not this agent's
 * decision (spec #428, ticket #437).
 *
 * Every change writes a row of its own, never an update to a row written
 * before: `tool_call_update` for an id a Host has not seen is dropped, here and
 * by Zed, so a location would silently go nowhere. A Step that names no file
 * writes no row at all — an open request with no target moves nobody, and a row
 * that does nothing is what the product does not show.
 */
import { randomUUID } from "crypto";
import * as path from "path";
import * as acp from "@agentclientprotocol/sdk";
import type { CodeTour } from "../../store";
import { stepTarget, stepTitle } from "../displayedStep";

/** One place a Host's editor is walked to, and how the panel names it. */
export interface FollowLocation {
  /** The row's title, as the panel lists it beside the Step's block. */
  readonly title: string;
  /** The absolute path of the Step's file, which is what the Host opens. */
  readonly path: string;
  /** The 1-based line the Step anchors, when it declares one. */
  readonly line: number | undefined;
}

/**
 * The follow location of the Step at `stepIndex`, or `undefined` when the Step
 * names no file.
 *
 * The row is titled with the Tour Anchor every other surface spells — the file
 * and its line, then the Step's own title — so the reader recognises the Step
 * the row belongs to without opening it. The path is absolute because a Host
 * resolves one against nothing: it is given the file, not the workspace this
 * façade happens to be reading.
 *
 * Only a Step that declares a file is followed. A directory, a view, a virtual
 * document or a URI is a destination no editor is asked to open at a line, and
 * the spec's follow location is the Step's file.
 */
export function followLocationOf(
  workspace: string,
  tour: CodeTour,
  stepIndex: number
): FollowLocation | undefined {
  const step = tour.steps[stepIndex];
  const file = step?.file;
  if (!file) return undefined;
  return {
    title: "Open " + stepTarget(file, step.line) + " — " + stepTitle(step, stepIndex),
    path: path.resolve(workspace, file),
    line: step.line
  };
}

/**
 * How a follow location reaches the Host: one new tool call in this session.
 *
 * Nothing was run and nothing is pending — the reader's own selection already
 * made the move — so the row is written completed, and its kind says it is
 * neither a read nor an edit of the file: the panel is being told where to
 * look, not what was done. No permission prompt, no terminal and no file read
 * is asked for on the way.
 */
export async function emitFollowLocation(
  client: acp.AgentContext,
  sessionId: acp.SessionId,
  location: FollowLocation
): Promise<void> {
  await client.notify(acp.methods.client.session.update, {
    sessionId,
    update: {
      sessionUpdate: "tool_call",
      toolCallId: randomUUID(),
      title: location.title,
      kind: "other",
      status: "completed",
      locations: [
        location.line ? { path: location.path, line: location.line } : { path: location.path }
      ]
    }
  });
}
