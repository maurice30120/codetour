/**
 * What one ACP session holds, and what it offers the Host to select.
 *
 * A Host Session is the editor's own session: it survives a change of Tour Step
 * and names no model, because the façade orchestrates the reading surfaces and
 * never converses itself (ADR 0042). What it announces is exactly two
 * selectors — the workspace's Tours, and the current Tour's Steps labelled by
 * position and title — and nothing else: no agent, no model, no effort.
 */
import type * as acp from "@agentclientprotocol/sdk";
import type { CodeTour, CodeTourStep } from "../../store";
import { stepTitle } from "../displayedStep";

/** The Tour selector. */
export const TOUR_CONFIG_ID = "tour";
/** The Step selector inside the selected Tour. */
export const STEP_CONFIG_ID = "step";

/** The Tour a session is reading, and the Step it is on. */
export interface TourSelection {
  tour: CodeTour;
  stepIndex: number;
}

/**
 * What a return to a Step would find, as the panel states it before the reader
 * asks anything.
 *
 * The Host Session is one thread, so a Step the reader goes back to keeps its
 * exchanges somewhere the thread no longer shows: the block of the return is
 * the one place the panel can say the conversation is still there, without
 * reprinting it and without reopening it (ADR 0053). Both facts come from the
 * conversation engine, never from the façade's own bookkeeping.
 */
export interface StepVisit {
  /** Whether a question was ever asked on this Step, in this reading. */
  visited: boolean;
  /**
   * The exchanges a reopened Step would replay: not pending, not failed and not
   * interrupted — the same ones the Step Context is rebuilt from (ADR 0042, ADR 0049).
   */
  completed: number;
}

/** The visit a Step nobody asked about yet has: the one a first block states. */
export const FIRST_VISIT: StepVisit = { visited: false, completed: 0 };

/** One Host Session: the workspace it opened, and the Tour it reads there. */
export interface TourSession {
  readonly id: acp.SessionId;
  /** The workspace root: the Host's `cwd`, resolved through Git. */
  readonly workspace: string;
  /** Every Tour the workspace holds, as discovery lists them. */
  readonly tours: CodeTour[];
  /**
   * The MCP server configurations the Host relayed on `session/new`, with the
   * graphical CodeTour reader server already excluded (ticket #461, spec #457
   * decision 3). Every other server is preserved; these are what a question
   * relays to the answering agent. Empty when the Host relayed none.
   */
  readonly mcpServers: readonly acp.McpServer[];
  selection: TourSelection | undefined;
  /**
   * The identity of the current selection, bumped by every change of Tour or
   * Step. A prompt captures it when it starts: a result that settles after a
   * bump belongs to a selection the reader has left, so the façade ignores it
   * and the prompt answers `cancelled` (spec #446).
   */
  selectionVersion: number;
}

/** A session on `workspace`, open on the first Tour's first Step. */
export function tourSession(
  id: acp.SessionId,
  workspace: string,
  tours: CodeTour[],
  mcpServers: readonly acp.McpServer[] = []
): TourSession {
  return {
    id,
    workspace,
    tours,
    mcpServers,
    selection: tours.length > 0 ? { tour: tours[0], stepIndex: 0 } : undefined,
    selectionVersion: 0
  };
}

/** How the Host labels a Step: its position in the Tour, then its title. */
export function stepLabel(step: CodeTourStep, index: number, count: number): string {
  return index + 1 + "/" + count + " — " + stepTitle(step, index);
}

/**
 * The options this session announces, or `undefined` when the workspace holds
 * no Tour.
 *
 * A `select` option cannot be announced without a `currentValue`, so a
 * workspace with nothing to choose announces no option at all rather than two
 * a Host cannot honour; the session says where Tours live in a block instead.
 */
export function sessionConfigOptions(
  session: TourSession
): acp.SessionConfigOption[] | undefined {
  const selection = session.selection;
  if (!selection) return undefined;
  const steps = selection.tour.steps;
  return [
    {
      id: TOUR_CONFIG_ID,
      name: "Tour",
      type: "select",
      // The Tour's identity, not its title: two Tours may share a title, and a
      // title may be renamed between two sessions.
      currentValue: selection.tour.id,
      options: session.tours.map(tour => ({ value: tour.id, name: tour.title }))
    },
    {
      id: STEP_CONFIG_ID,
      name: "Step",
      type: "select",
      // The position is the Step's identity inside its Tour, which is what the
      // reader navigates by; the label carries the position and the title.
      currentValue: String(selection.stepIndex),
      options: steps.map((step, index) => ({
        value: String(index),
        name: stepLabel(step, index, steps.length)
      }))
    }
  ];
}
