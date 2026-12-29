/**
 * What one ACP session holds, and what it offers the Host to select.
 *
 * A Host Session is the editor's own session: it survives a change of Tour Step
 * and names no model, because the façade orchestrates the reading surfaces and
 * never converses itself (ADR 0042). What it announces is exactly two
 * selectors — the workspace's Tours, and the current Tour's Steps labelled by
 * position and title — and nothing else: no agent, no model, no effort.
 *
 * What the session holds — the canonical Tour Workspace, the Tours, the
 * selected Tour and Tour Step and the selection revision — is the shared
 * reading-session manager's state (ticket #464): this module only shapes what
 * the Host is offered, it keeps no selection of its own.
 */
import * as acp from "@agentclientprotocol/sdk";
import type { CodeTour, CodeTourStep } from "../../store";
import type { ReadingSession } from "../readingSession";
import { stepTitle } from "../displayedStep";

/** The Tour selector. */
export const TOUR_CONFIG_ID = "tour";
/** The Step selector inside the selected Tour. */
export const STEP_CONFIG_ID = "step";

/** The current, read and unread marks in a Host's Step selector. */
export type StepMarker = "▶" | "✓" | "○";
/** Emitted Steps per Tour, scoped to one Host Session rather than selection state. */
export type StepProgress = Map<string, Set<number>>;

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

/**
 * Records a Step as read: its Step Block left this session successfully.
 *
 * The mark is keyed by the Tour's identity and the Step's position, so two
 * Tours sharing a title keep their progress apart and a renamed title changes
 * nothing. Setting it twice changes nothing — a Step read twice is still one
 * read Step. This is called from inside the queued write that emits the Block,
 * after the emission resolved: a Block that failed to leave marks nothing.
 */
export function markStepVisited(progress: StepProgress, tourId: string, stepIndex: number): void {
  let steps = progress.get(tourId);
  if (!steps) {
    steps = new Set();
    progress.set(tourId, steps);
  }
  steps.add(stepIndex);
}

/**
 * The mark one Step's label carries: the selection first — it primes visually
 * over a visit — then a Step whose Block was emitted, then nothing yet.
 */
function stepMarker(progress: StepProgress, selection: NonNullable<ReadingSession["selection"]>, index: number): StepMarker {
  if (index === selection.stepIndex) return "▶";
  return progress.get(selection.tour.id)?.has(index) ? "✓" : "○";
}

/** How the Host labels a Step: its mark, its position in the Tour, then its title. */
export function stepLabel(
  step: CodeTourStep,
  index: number,
  count: number,
  marker?: StepMarker
): string {
  return (marker ? marker + " " : "") + (index + 1) + "/" + count + " — " + stepTitle(step, index);
}

/**
 * The segments of a Tour's identity that a label can name: the path of its
 * file URL, decoded, so a workspace path with spaces reads as itself.
 */
function identitySegments(id: string): string[] {
  return id
    .replace(/^file:\/\//, "")
    .split("/")
    .filter(segment => segment.length > 0)
    .map(segment => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
}

/**
 * The label the Tour selector shows for one Tour (spec #439, user story 12).
 *
 * A title only one Tour carries is the label alone, as ADR 0046 recorded. Two
 * Tours may share a title, and a selector that showed both as the same word
 * would give the reader no way to choose between them, so a colliding title
 * carries the shortest trailing run of its identity's path segments that no
 * other Tour sharing the title has: the file name when the names differ, more
 * of the path when they do not. The addition is derived from the identity
 * alone, so it is stable across sessions, and a unique title's label never
 * changes. The value stays the identity itself, so choosing a Tour and keying
 * its reading's marks are untouched.
 */
export function tourLabel(tours: readonly CodeTour[], tour: CodeTour): string {
  const sharing = tours.filter(candidate => candidate.title === tour.title);
  if (sharing.length < 2) return tour.title;
  const mine = identitySegments(tour.id);
  let length = 1;
  while (
    length < mine.length &&
    sharing.some(
      candidate =>
        candidate.id !== tour.id &&
        identitySegments(candidate.id).slice(-length).join("/") === mine.slice(-length).join("/")
    )
  ) {
    length += 1;
  }
  return tour.title + " — " + mine.slice(-length).join("/");
}

/**
 * The options this session announces, or `undefined` when the workspace holds
 * no Tour.
 *
 * The Tours and the Steps always — the Steps marked with the reading's
 * progress, ▶ the selection, ✓ a Step whose Block was emitted, ○ the rest.
 *
 * A `select` option cannot be announced without a `currentValue`, so a
 * workspace with nothing to choose announces no option at all rather than two
 * a Host cannot honour; the session says where Tours live in a block instead.
 */
export function sessionConfigOptions(
  session: ReadingSession,
  progress: StepProgress = new Map()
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
      // The label is the title, told apart from a same-title Tour by the
      // shortest part of the identity that distinguishes it (spec #439, user
      // story 12); a unique title stays the label alone.
      options: session.tours.map(tour => ({ value: tour.id, name: tourLabel(session.tours, tour) }))
    },
    {
      id: STEP_CONFIG_ID,
      name: "Step",
      type: "select",
      // The position is the Step's identity inside its Tour, which is what the
      // reader navigates by; the label carries the position and the title, and
      // the mark of the reading's progress: ▶ the selection, ✓ a Step whose
      // Block was emitted, ○ one not yet read (spec #439, ticket #441).
      currentValue: String(selection.stepIndex),
      options: steps.map((step, index) => ({
        value: String(index),
        name: stepLabel(step, index, steps.length, stepMarker(progress, selection, index))
      }))
    }
  ];
}

/**
 * How a rebuilt option set reaches the Host when the façade moved the
 * selection itself: one `config_option_update` push carrying the full set and
 * its confirmed values.
 *
 * A selection the reader makes travels in the `session/set_config_option`
 * reply, which already answers with the full set (ADR 0046). A selection the
 * façade makes — a /next or /prev command (#442) — has no reply of its own to
 * ride on, so the same full set is pushed instead: the Host refreshes its
 * selectors to what the façade confirmed, and a Host that ignores the push
 * simply keeps showing the selection it last confirmed.
 */
export async function emitConfigOptionsUpdate(
  client: acp.AgentContext,
  sessionId: acp.SessionId,
  configOptions: acp.SessionConfigOption[]
): Promise<void> {
  await client.notify(acp.methods.client.session.update, {
    sessionId,
    update: { sessionUpdate: "config_option_update", configOptions }
  });
}
