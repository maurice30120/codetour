/**
 * What one ACP session holds, and what it offers the Host to select.
 *
 * A Host Session is the editor's own session: it survives a change of Tour Step
 * and names no model, because a model belongs to the Agent Profile that answers
 * and to it alone (ADR 0033). What it announces is the workspace's Tours, the
 * current Tour's Steps labelled by position and title and marked with the
 * reading's progress, and — when a conversation answers its questions — the
 * Agent Profile that answers them, so the reader chooses the agent behind the
 * bridge from the panel itself (ADR 0046, ADR 0051). Nothing else: no model, no
 * effort, no mode list.
 */
import * as acp from "@agentclientprotocol/sdk";
import type { AgentProfileState } from "codetour-agent-management";
import type { CodeTour, CodeTourStep } from "../../store";
import { stepTitle } from "../displayedStep";

/** The Tour selector. */
export const TOUR_CONFIG_ID = "tour";
/** The Step selector inside the selected Tour. */
export const STEP_CONFIG_ID = "step";
/** The Agent Profile that answers this session's questions. */
export const AGENT_CONFIG_ID = "agent";

/** The Tour a session is reading, and the Step it is on. */
export interface TourSelection {
  tour: CodeTour;
  stepIndex: number;
}

/**
 * The mark a Step selector label carries (spec #439, ticket #441): ▶ the
 * selection, ✓ a Step whose Step Block was emitted, ○ a Step not yet read.
 */
export type StepMarker = "▶" | "✓" | "○";

/**
 * The Agent Profile that answers a session, and the profiles a Host may move it
 * to.
 *
 * A projection of the Agent Controller's own state (ADR 0033): a profile that is
 * not on the machine is not a value, because the controller would refuse it, and
 * the profile named as current is the one the controller reports — never a
 * catalogue rank.
 */
export interface AgentChoices {
  /** The Agent Profile that answers right now. */
  readonly current: string;
  /** The profiles a Host may choose, in the catalogue's rank order. */
  readonly options: { value: string; name: string; description: string }[];
}

/** One Host Session: the workspace it opened, and the Tour it reads there. */
export interface TourSession {
  readonly id: acp.SessionId;
  /** The workspace root: the Host's `cwd`, resolved through Git. */
  readonly workspace: string;
  /** Every Tour the workspace holds, as discovery lists them. */
  readonly tours: CodeTour[];
  selection: TourSelection | undefined;
  /**
   * The Steps this session has read, as the positions whose Step Block was
   * emitted successfully, keyed by the Tour's identity — never its title, which
   * two Tours may share (ADR 0046). The marks live in this session and nowhere
   * else: they die with it and are never written to the Tour or the workspace.
   */
  readonly visited: Map<string, Set<number>>;
  /**
   * What may answer this session's questions. Absent when the façade has no
   * conversation to plug in, or when the Agent Probe found nothing that can
   * answer: a session with nothing to offer announces no agent option.
   */
  agents?: AgentChoices;
}

/** A session on `workspace`, open on the first Tour's first Step. */
export function tourSession(
  id: acp.SessionId,
  workspace: string,
  tours: CodeTour[]
): TourSession {
  return {
    id,
    workspace,
    tours,
    selection: tours.length > 0 ? { tour: tours[0], stepIndex: 0 } : undefined,
    visited: new Map()
  };
}

/**
 * Records a Step as read: its Step Block left this session successfully.
 *
 * The mark is keyed by the Tour's identity and the Step's position, so two
 * Tours sharing a title keep their progress apart and a renamed title changes
 * nothing. Setting it twice changes nothing — a Step read twice is still one
 * read Step. This is called from inside the queued write that emits the Block,
 * after the emission resolved: a Block that failed to leave marks nothing.
 */
export function markStepVisited(session: TourSession, tourId: string, stepIndex: number): void {
  let steps = session.visited.get(tourId);
  if (!steps) {
    steps = new Set();
    session.visited.set(tourId, steps);
  }
  steps.add(stepIndex);
}

/**
 * The mark one Step's label carries: the selection first — it primes visually
 * over a visit — then a Step whose Block was emitted, then nothing yet.
 */
function stepMarker(session: TourSession, selection: TourSelection, index: number): StepMarker {
  if (index === selection.stepIndex) return "▶";
  return session.visited.get(selection.tour.id)?.has(index) ? "✓" : "○";
}

/** How the Host labels a Step: its mark, its position in the Tour, then its title. */
export function stepLabel(
  step: CodeTourStep,
  index: number,
  count: number,
  marker: StepMarker
): string {
  return marker + " " + (index + 1) + "/" + count + " — " + stepTitle(step, index);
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
 * What one Agent Profile's availability is called in a Host's selector.
 *
 * A Host shows one label per value, so the state the Agent Probe established is
 * the value's own description: whether choosing this profile can work is the one
 * fact a reader needs before picking it (ADR 0033).
 */
function availabilityLabel(profile: AgentProfileState): string {
  switch (profile.state) {
    case "available":
      return "available";
    case "unverified":
      return "installed but unverified";
    case "auth-required":
      return "authentication required";
    case "connection-error":
      return profile.detail ? "connection error: " + profile.detail : "connection error";
    case "not-installed":
      return "not installed";
    default:
      return "not probed yet";
  }
}

/**
 * The agent selector's values, or `undefined` when no Agent Profile answers.
 *
 * The profiles offered are the ones the Agent Controller would accept, which is
 * what `selectable` reports: a profile the Agent Probe did not find on this
 * machine is not a value a Host can honour. With nothing selected there is no
 * `currentValue` to announce, so the session offers no agent at all rather than a
 * preselection nobody confirmed.
 */
export function agentChoices(
  profiles: readonly AgentProfileState[]
): AgentChoices | undefined {
  const current = profiles.find(profile => profile.selected && profile.selectable);
  if (!current) return undefined;
  return {
    current: current.name,
    options: profiles
      .filter(profile => profile.selectable)
      .map(profile => ({
        value: profile.name,
        name: profile.name,
        description: availabilityLabel(profile)
      }))
  };
}

/**
 * The options this session announces, or `undefined` when the workspace holds
 * no Tour.
 *
 * The Tours and the Steps always — the Steps marked with the reading's
 * progress, ▶ the selection, ✓ a Step whose Block was emitted, ○ the rest —
 * and the Agent Profile that answers when the session is served by a
 * conversation and the Agent Probe found one that can answer it (ADR 0051).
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
  const agents = session.agents
    ? [
        {
          id: AGENT_CONFIG_ID,
          name: "Agent",
          type: "select" as const,
          // The profile that answers, as the Agent Controller reports it: the
          // agent is the only source of truth for what a session displays.
          currentValue: session.agents.current,
          options: session.agents.options
        }
      ]
    : [];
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
        name: stepLabel(step, index, steps.length, stepMarker(session, selection, index))
      }))
    },
    ...agents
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
