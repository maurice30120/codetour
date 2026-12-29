/**
 * The blocks the ACP façade writes into the Host's agent panel.
 *
 * A block is content the Host displays without a prompt, a slash command or a
 * model call: the façade knows the Tour it is serving, so it states what the
 * reader is looking at rather than asking an agent to describe it. The block
 * is one `session/update` agent message — the only variant a Host renders as
 * prose — and this module owns both its text and the single way it leaves, so
 * every later block reaches a Host by the same route.
 */
import { randomUUID } from "crypto";
import * as acp from "@agentclientprotocol/sdk";
import { MAIN_TOUR_FILES, SUB_TOUR_DIRECTORIES } from "../../core/tourDiscovery";
import type { CodeTour } from "../../store";
import { stepTitle } from "../displayedStep";
import { stepComparisonSection } from "../stepDiffLink";
import { renderStepDescriptionMarkdown } from "../stepDescription";
import { resolveWorkspaceCodeLinks } from "./codeLinks";
import { FIRST_VISIT, type StepVisit } from "./session";
import type { NavigationCommand } from "./commands";
import { stepLabel } from "./session";

/**
 * The block of a workspace that holds no Tour.
 *
 * A Host that is given no configuration option has nothing to select, so the
 * session says what the reader can act on: every place a Tour is discovered,
 * and the one documented way of generating one. It points at ADR 0038 and the
 * `codetour-generate` skill instead of restating the method, so the block
 * cannot disagree with them.
 *
 * The paths are the discovery constants and never a re-typed list, and nothing
 * of the machine — no absolute path, no clock, no reader — enters the text: the
 * same workspace always reads the same block.
 */
export function emptyWorkspaceBlock(): string {
  const directories = SUB_TOUR_DIRECTORIES.map(directory => "`" + directory + "/`").join(", ");
  const files = MAIN_TOUR_FILES.map(file => "`" + file + "`").join(", ");
  return [
    "## No Tours in this workspace",
    "",
    "CodeTour looked for a Tour in this workspace and found none, so there is nothing to select yet.",
    "",
    "Tours are discovered in " + directories + " and in the files " + files + ".",
    "",
    "To generate one, install the integration for the agent you use " +
      "(`codetour --install copilot`, or `codetour --install pi`) and follow its " +
      "`codetour-generate` skill: the skill explores the workspace and hands one JSON " +
      "proposal to `codetour create-project-tour` or `codetour create-changes-tour`, " +
      "which writes and validates the Tour. ADR 0038 records why generation is a " +
      "command invocation rather than a session transport."
  ].join("\n");
}

/**
 * The block of the Step at `stepIndex` in `tour`.
 *
 * Selecting a Step is the whole request: the reader sees where they are and
 * what the Step says without typing anything and without a model, so the block
 * states both. It is one heading carrying the Step's position in the Tour and
 * its title — the one the reader's other surfaces head it with, never a second
 * spelling of it — then the description.
 *
 * The position joins the title with the em dash the Tour's own captions use,
 * because a number alone on its own line reads as a stray fact rather than as
 * where the reader is. The rule that ends the block is what makes a transcript
 * of many Steps read as many blocks instead of one run-on column; it closes the
 * block whatever the Step describes.
 *
 * The heading leads the block (spec #439): the numbered title comes before the
 * file and the line a comparison names. The comparison section — the Step Diff
 * Link and the « Native diff — /diff » action — follows the heading and precedes
 * the description (ADR 0058, evolving the diff-link-first order ADR 0047
 * recorded); a Step that compares nothing contributes no section, and its block
 * is byte for byte what it was.
 *
 * The description is the author's Markdown through the one renderer every
 * surface shares, in the mode that leaves a `mermaid` fence for a Host that
 * draws diagrams itself: the panel shows the diagram the author wrote, while a
 * local image is still resolved against the Tour workspace, since no Host can
 * read that workspace for itself. This module is the ACP Playback Surface, so
 * the description's workspace-relative code links are resolved here, before
 * emission, into the Host file URLs a click can open — the one conversion the
 * Step Diff Link also uses (ticket #451, ADR 0045 as amended for this
 * surface). External links, anchors, missing targets and the fenced source
 * stay exactly as the author wrote them.
 *
 * The sections are ordered rather than concatenated, so a block that gains a
 * comparison section under the visit line inserts it and changes nothing else.
 * The one section that is not the Step's own is the visit line under the
 * heading: a Host holds one thread, so a Step the reader comes back to has no
 * other way of saying that its exchanges are still there (ADR 0053). Every
 * other line is the author's or the Step's, and the only machine paths are the
 * Host file URLs of this workspace's own files — the Step Diff Link's snapshots
 * and the resolved code links — so apart from that visit line, the same Step in
 * the same workspace always reads the same block.
 */
export async function stepBlock(
  workspace: string,
  tour: CodeTour,
  stepIndex: number,
  /** The prepared comparison section, already materialised by its own module. */
  comparisonSection?: string,
  /** What a return to this Step would find; a first visit when omitted. */
  visit: StepVisit = FIRST_VISIT
): Promise<string> {
  const step = tour.steps[stepIndex];
  const sections = [
    // The numbered title heads the block (spec #439): position and title in one
    // heading, before the file and the line a comparison names.
    "## " + (stepIndex + 1) + " / " + tour.steps.length + " — " + stepTitle(step, stepIndex),
    // Where the reader is: the block's heading says which Step, this says
    // whether they have been here, because the thread they read it in is one
    // thread and never changes (ADR 0053).
    visitLine(visit),
    comparisonSection ?? "",
    // The description, rendered in the source diagram mode and then resolved
    // for this surface: workspace-relative code links become Host file URLs
    // before the block is emitted (ticket #451).
    resolveWorkspaceCodeLinks(
      workspace,
      await renderStepDescriptionMarkdown(workspace, step.description, { diagramMode: "source" })
    ),
    // The rule that ends the block. It is a section of its own so a Step the
    // author left without a description still reads as a heading and a rule,
    // never as an empty line.
    "---"
  ];
  return sections.filter(section => section.length > 0).join("\n\n");
}

/**
 * Whether the reader has been here, and what is waiting for them if they have.
 *
 * A first visit says so in two words: there is no conversation to speak of, and
 * anything longer would be noise on every Step of a first walk. A return names
 * the exchanges the reader will find when they ask again — the ones a reopened
 * Step replays, so the line never promises more than the panel can deliver
 * (ADR 0042, ADR 0053). It never reprints them: the thread already holds them.
 */
function visitLine(visit: StepVisit): string {
  if (!visit.visited) return "First visit.";
  if (visit.completed === 0) return "Back on this Step — no completed exchange.";
  const exchanges =
    visit.completed === 1 ? "1 completed exchange" : visit.completed + " completed exchanges";
  return "Back on this Step — " + exchanges + ".";
}

/**
 * The block a Host reads for a Step, Step Diff Link included.
 *
 * The section is prepared before the text is built, because materialising the
 * two sides of a comparison reads the Tour's commits and writes files — an
 * effect `stepBlock` itself never has. A Step that compares nothing
 * contributes no section, so the plain block is exactly what it was (ADR 0047).
 */
export async function stepBlockWithComparison(
  workspace: string,
  tour: CodeTour,
  stepIndex: number,
  visit: StepVisit = FIRST_VISIT
): Promise<string> {
  const comparisonSection = await stepComparisonSection(workspace, tour, stepIndex);
  return stepBlock(workspace, tour, stepIndex, comparisonSection, visit);
}

/**
 * The block a navigation command writes at a Tour's boundary (#442): the
 * situation explained in English, and nothing moved.
 *
 * The command never loops — /prev on the first Step and /next on the last say
 * where the reader is and what does move, instead of wrapping to the other
 * end — and never duplicates: this is one explanation, not a second writing of
 * the Step's own block. The Step is named with the selector's own label
 * spelling, mark included — a boundary is always the Step being read, so its
 * mark is ▶ (#441) — so the panel never shows two names for one Step, and the
 * text carries nothing of the machine: the same boundary always reads the same.
 */
/**
 * The two wordings a Tour boundary alternates between, chosen once by the
 * command rather than repeated as a first/last cascade at every use.
 */
const TOUR_BOUNDARY_WORDING = {
  prev: {
    heading: "## First Step of the Tour",
    position: "first",
    missing: "previous",
    moves: "/next moves forward"
  },
  next: {
    heading: "## Last Step of the Tour",
    position: "last",
    missing: "next",
    moves: "/prev moves back"
  }
} as const;

export function tourBoundaryBlock(
  command: NavigationCommand,
  tour: CodeTour,
  stepIndex: number
): string {
  const wording = TOUR_BOUNDARY_WORDING[command];
  return [
    wording.heading,
    "",
    "Already at the " + wording.position + " Step (" +
      stepLabel(tour.steps[stepIndex], stepIndex, tour.steps.length, "▶") + "): there is no " +
      wording.missing + " Step, and the selection has not moved. " +
      wording.moves +
      "; the Step selector jumps to any Step."
  ].join("\n");
}

/**
 * The block a navigation command writes in a workspace that holds no Tour
 * (#442): the situation explained in English, and the session preserved.
 *
 * The commands are announced on every session, so a reader can type one before
 * any Tour exists; the answer is where Tours come from — pointed at, not
 * repeated, because the note the session opened with already says it — rather
 * than an error that would read as the panel breaking.
 */
export function noTourNavigationBlock(): string {
  return [
    "## No Tour to navigate",
    "",
    "This workspace holds no Tour, so /next and /prev have no Step to move to. " +
      "Nothing has moved: generate a Tour first — the note this session opened with " +
      "says where Tours are discovered and how to create one."
  ].join("\n");
}

/**
 * How a block reaches the Host: one agent message in this session.
 *
 * It is the one route content takes into the panel — a block the façade writes
 * on its own, with no prompt in flight, and the answer an asked question was
 * given — so a Host never has two ways of showing the same thing. Each block
 * gets its own message identity, so consecutive blocks read as separate
 * messages instead of one growing chunk.
 */
export async function emitBlock(
  client: acp.AgentContext,
  sessionId: acp.SessionId,
  block: string
): Promise<void> {
  await client.notify(acp.methods.client.session.update, {
    sessionId,
    update: {
      sessionUpdate: "agent_message_chunk",
      messageId: randomUUID(),
      content: { type: "text", text: block }
    }
  });
}

/** Previous public name retained for callers of the shared block renderer. */
export const stepBlockWithDiffLink = stepBlockWithComparison;
