/**
 * The ACP agent a Host drives: CodeTour as an external agent.
 *
 * The agent-side shape is the one the repository's ACP test double already
 * proved — typed request handlers on `acp.agent({ name })`, connected to a
 * stream — promoted to product code. It announces what the reader can choose and
 * nothing that would make it look like a model provider: the Tours, the Steps,
 * and — when a conversation answers its questions — the Agent Profile that
 * answers them. No model, no effort and no mode list is ever offered, because
 * those belong to the agent on the other side of the bridge (ADR 0042, ADR 0051).
 *
 * Everything the panel shows is either chosen by the reader or already in the
 * Tour: a change of Step writes that Step's block, and the follow location that
 * walks the Host's editor to the Step's file, with no prompt in flight; and a
 * question is handed to the conversation engine plugged in below rather than
 * answered here. Walking a whole Tour therefore costs no model call, no ACP
 * Session and no process — the one Agent Probe a panel pays for at its opening
 * is what lets it name the agent that answers.
 *
 * The façade also owns the two notifications that keep the conversations apart:
 * a change of Step tells the port which Step the reading moved to, and a Host's
 * `session/cancel` tells it which Step's answer to stop. Neither is answered
 * with an error — a notification cannot be — and neither touches the selection
 * the reader made.
 */
import { randomUUID } from "crypto";
import * as path from "path";
import * as acp from "@agentclientprotocol/sdk";
import { messageOf, type AgentProfileState } from "codetour-agent-management";
import type { CodeTour } from "../../store";
import type { InternalOpenStepDiffDeps } from "../internalOpenStepDiff";
import { purgeStepDiffSnapshots } from "../stepDiffSnapshots";
import { discoverWorkspaceTours, repositoryRoot } from "../workspaceTours";
import {
  emitBlock,
  emptyWorkspaceBlock,
  noTourNavigationBlock,
  stepBlockWithComparison,
  tourBoundaryBlock
} from "./block";
import {
  emitAvailableCommands,
  localCommandOf,
  localCommands,
  runDiffCommand,
  type NavigationCommand
} from "./commands";
import { emitFollowLocation, followLocationOf } from "./follow";
import {
  AGENT_CONFIG_ID,
  STEP_CONFIG_ID,
  TOUR_CONFIG_ID,
  agentChoices,
  emitConfigOptionsUpdate,
  markStepVisited,
  sessionConfigOptions,
  tourSession,
  type TourSelection,
  type TourSession
} from "./session";

// Replaced by the CLI bundle with the package version (webpack.config.js); a
// compiled test or an embedder runs without it.
declare const CODETOUR_VERSION: string;

/** The version this agent reports to the Host, as the CLI reports its own. */
function cliVersion(): string {
  return typeof CODETOUR_VERSION === "string" ? CODETOUR_VERSION : "development";
}

/**
 * The workspace a Host opened.
 *
 * It is the `cwd` the Host named on `session/new` — never this process's own
 * directory, which belongs to the editor and to the caller, not to the reader.
 * A Host may open a directory inside a repository, so the workspace is the Git
 * worktree that directory belongs to; a directory that is no worktree at all is
 * a workspace with no Tour rather than a failure, and discovery says so.
 */
function workspaceRootOf(cwd: string): string {
  try {
    return repositoryRoot(cwd);
  } catch {
    return path.resolve(cwd);
  }
}

/**
 * What one reading is: the Host Session that opened it, and the workspace it
 * opened there. A member of the conversation port that answers a question about
 * the reading as a whole — which agent may answer it — is told this and nothing
 * of the Step, which is the pair a Step selection extends.
 */
export interface ReadingScope {
  /**
   * The Host Session the reading belongs to: the ACP session the Host opened,
   * which survives every change of Step. Two panels open on one project are two
   * of these, and they keep their conversations apart.
   */
  readonly hostSession: acp.SessionId;
  /** The workspace root the Host opened. */
  readonly workspace: string;
}

/**
 * The Step a Host Session is reading: the workspace it opened, the Tour, and
 * the position of the Step in that Tour. It is what every member of the
 * conversation port that works on a Step is told, so an implementation never has
 * to look one up.
 */
export interface StepSelection extends ReadingScope {
  /** The Tour the reader is walking. */
  readonly tour: CodeTour;
  /** The Step the session is reading, by position. */
  readonly stepIndex: number;
}

/**
 * One question a reader asked about the Step they are reading.
 *
 * It carries what the façade already holds — the workspace, the Tour and the
 * position of the Step — so the conversation engine builds the same Step
 * Context it builds for every other Host and answers in that passage's terms.
 */
export interface StepQuestion extends StepSelection {
  /** The reader's words, as the Host sent them. */
  readonly text: string;
}

/**
 * The conversation that answers a question about a Step (#434).
 *
 * The façade orchestrates, it never converses (ADR 0042): the engine that
 * already answers Step questions for the other Hosts is plugged in here, and
 * the rules that pick the answering agent stay its own. Nothing the façade does
 * by itself — announcing a workspace's Tours, selecting a Step, writing the
 * block a change produces — reaches this port, which is why a reader walks a
 * whole Tour without a model call.
 *
 * The two notifications exist so that each Step's conversation stays apart
 * inside one Host Session: a reader who moves on must not keep the agent of the
 * Step they left, and a reader who stops an answer must reach that Step's
 * session and nothing else (ADR 0042). Neither is ever sent for a change the
 * façade makes by itself.
 */
export interface StepConversation {
  /** Answers one question about the Step the session is reading. */
  ask(question: StepQuestion): Promise<string>;
  /**
   * The session moved to this Step: another Step's conversation is over, and
   * the exchanges of this one — if it was visited before — are what a new
   * question continues.
   */
  select?(selection: StepSelection): void;
  /**
   * The Host stopped the answer in flight. It reaches this Step's ACP Session
   * alone: the Tour and the Step stay selected, and the next question opens a
   * fresh session.
   */
  cancel?(selection: StepSelection): void;
  /**
   * The Agent Profiles this reading can be answered by, and which one answers
   * now. Asked when the Host opens a session, so the panel's agent selector can
   * name them; the profiles are the ones the Agent Probe vouched for (ADR 0033,
   * ADR 0051).
   */
  agents?(scope: ReadingScope): Promise<readonly AgentProfileState[]>;
  /**
   * The reader chose the Agent Profile that answers this reading from now on.
   * The confirmed state is the return value: a name the controller refuses
   * leaves the profile it already had, and that unchanged state is what the Host
   * displays. It writes no block and opens no session — choosing an agent is not
   * reading another Step.
   */
  chooseAgent?(scope: ReadingScope & { name: string }): readonly AgentProfileState[];
}

/** What a Host needs served on the other side of the wire. */
export interface CodeTourAcpAgentOptions {
  /**
   * Where a question about a Step is answered. Absent, this agent reads Tours
   * and answers nothing: a CodeTour that converses is ticket #434's.
   */
  readonly conversation?: StepConversation;
  /**
   * The launcher that opens a Step's native diff for the `/diff` command: the
   * editor probe and the execution seam, mirroring the terminal command's
   * (ADR 0048). Absent, the real probe and executor run; a Host or a test
   * injects them and reads the argv a real launch would run, so only the
   * executor ever touches a process.
   */
  readonly stepDiffLauncher?: InternalOpenStepDiffDeps;
}

/**
 * The agent, with one session per `session/new`.
 *
 * A session is created once and then keeps its Tour and Step across the whole
 * conversation: the Host changes them through `session/set_config_option`, not
 * by opening another session.
 */
export function createCodeTourAcpAgent(
  options: CodeTourAcpAgentOptions = {}
): acp.AgentApp {
  const sessions = new Map<acp.SessionId, TourSession>();
  const queueBlock = blockQueue();
  /** The sessions whose answer the Host has asked to stop, and not yet seen stopped. */
  const stopping = new Set<acp.SessionId>();

  return acp
    .agent({ name: "codetour" })
    .onRequest(acp.methods.agent.initialize, () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      // A reader that opens files and answers questions asks its Host for
      // nothing yet: no terminal, no file writing, no permission prompt. It
      // does handle `session/close`, because the snapshots of a Step's
      // comparison are purged when the Tour closes (ADR 0048).
      agentCapabilities: { sessionCapabilities: { close: {} } },
      agentInfo: { name: "codetour", title: "CodeTour", version: cliVersion() }
    }))
    .onRequest(acp.methods.agent.session.new, async context => {
      const cwd = context.params.cwd;
      if (!path.isAbsolute(cwd)) {
        throw acp.RequestError.invalidParams(
          undefined,
          "The session working directory must be an absolute path."
        );
      }
      const workspace = workspaceRootOf(cwd);
      // A reading starts by removing what a process that ended without closing
      // left under this workspace's Git directory (ADR 0048).
      purgeSnapshotsQuietly(workspace);
      const session = tourSession(randomUUID(), workspace, await discoverWorkspaceTours(workspace));
      sessions.set(session.id, session);
      // The panel's own local commands are announced as soon as the session
      // exists, ahead of any content, in one list: /next and /prev walk the
      // Tour without reopening the Step selector (#442), /diff opens the
      // current Step's native diff (#443). The push replaces the list the Host
      // holds, so it is announced once per session, on every session — a
      // workspace with no Tour still answers each command with an explanation.
      const commands = localCommands();
      void queueBlock(session.id, () =>
        emitAvailableCommands(context.client, session.id, commands)
      );
      if (!session.selection) {
        // Nothing to select is nothing to announce: a select without a
        // `currentValue` is not an option a Host can honour. The session says
        // where Tours live and how to generate one instead of leaving the panel
        // empty — and probes no agent, since it has nothing to answer.
        void queueBlock(session.id, () =>
          emitBlock(context.client, session.id, emptyWorkspaceBlock())
        );
        return { sessionId: session.id };
      }
      // Which Agent Profile answers is a choice the panel shows, so the one
      // bounded Agent Probe ADR 0033 runs at panel opening runs here, before the
      // session answers: a selector cannot be announced without the profile that
      // answers it, and no ranked guess is displayed in its place (ADR 0051).
      if (options.conversation?.agents) {
        session.agents = agentChoices(
          await options.conversation.agents({ hostSession: session.id, workspace: session.workspace })
        );
      }
      const configOptions = sessionConfigOptions(session);
      if (!configOptions) {
        // The session holds a Tour, so it always announces an option set: this
        // is the type's one undefined case and it cannot be reached.
        throw acp.RequestError.internalError();
      }
      // The panel opens on the Step the session selected, with its block: the
      // reader sees the title, the position and the description of the Step
      // they are on without moving, typing or asking anything (spec #428, user
      // story 3). It leaves through the same queue and the same write as a
      // change, Step Diff Link included — and it writes no follow location,
      // because opening a session moves no editor (ticket #437). The local
      // commands were announced above, ahead of any content, in the same queue.
      const opening = session.selection;
      if (opening && opening.tour.steps[opening.stepIndex]) {
        void queueBlock(session.id, () => emitStepBlock(context.client, session, opening));
      }
      return { sessionId: session.id, configOptions };
    })
    .onRequest(acp.methods.agent.session.setConfigOption, context => {
      const session = sessions.get(context.params.sessionId);
      if (!session) {
        throw acp.RequestError.invalidParams(
          undefined,
          "The session is no longer open: start a new one."
        );
      }
      if (context.params.configId === AGENT_CONFIG_ID) {
        // The agent the questions are answered by: the choice belongs to the
        // Agent Controller, and what it confirms is what the Host displays. No
        // block is written and no session opens — choosing an agent is not
        // reading another Step (ADR 0051).
        return {
          configOptions: applyAgentChoice(session, context.params.value, options.conversation)
        };
      }
      const before = session.selection;
      const configOptions = applySelection(session, context.params.configId, context.params.value);
      const after = session.selection;
      // A change of Step is content the panel shows without asking for it: no
      // prompt, no slash command and no model, so the block is written as soon
      // as the change is confirmed. The selection answered here is the one the
      // block describes, even if the reader moves again before it is written.
      if (after && isStepChange(before, after)) {
        // The Step the reader left keeps its exchanges but not its agent: the
        // conversation is told where the reading moved before its block is
        // written, so a Step already answered is released at once (ADR 0042).
        options.conversation?.select?.({
          hostSession: session.id,
          workspace: session.workspace,
          tour: after.tour,
          stepIndex: after.stepIndex
        });
        void queueBlock(session.id, () => emitStepChange(context.client, session, after));
      }
      return { configOptions };
    })
    .onRequest(acp.methods.agent.session.close, context => {
      const session = sessions.get(context.params.sessionId);
      // The Tour is closed: the two sides of every comparison it materialised
      // are its residue, and they go with it (ADR 0048). A Session the Host
      // closes twice, or never opened here, is not an error.
      if (session) {
        purgeSnapshotsQuietly(session.workspace);
        sessions.delete(session.id);
      }
      return {};
    })
    .onRequest(acp.methods.agent.session.prompt, async context => {
      const session = sessions.get(context.params.sessionId);
      if (!session) {
        throw acp.RequestError.invalidParams(
          undefined,
          "The session is no longer open: start a new one."
        );
      }
      const text = questionOf(context.params.prompt);
      // A stop the Host asked for before this turn began has already been
      // served: this turn is a new one, whatever kind of turn it is.
      stopping.delete(session.id);
      // A local command is the façade's own work and is answered before any
      // conversation is consulted: walking the Tour this way costs no model
      // call, exactly like a walk driven by the Step selector (ADR 0047,
      // tickets #442 and #443). Anything that is not the exact command text
      // below is an ordinary question and keeps flowing to the agent the
      // reader chose.
      const command = localCommandOf(text);
      if (command === "diff") {
        // The selection confirmed at request time, captured before any await:
        // the diff opens what the reader was reading when they typed the
        // command, even if the selection moves while the launch runs (spec
        // #439, ticket #443). Handled through the same queue as every block:
        // no conversation, no model call, and the session stays open whatever
        // the outcome — the command writes its confirmation or its explanation.
        const selection = session.selection;
        void queueBlock(session.id, () =>
          runDiffCommand({
            client: context.client,
            sessionId: session.id,
            workspace: session.workspace,
            selection,
            launcher: options.stepDiffLauncher
          })
        );
        return { stopReason: "end_turn" } as acp.PromptResponse;
      }
      if (command) {
        // /next and /prev: the same move the Step selector takes (#442).
        await runLocalCommand(context.client, session, command, options.conversation, queueBlock);
        return { stopReason: "end_turn" } as acp.PromptResponse;
      }
      const selection = session.selection;
      const conversation = options.conversation;
      if (!selection || !conversation) {
        throw acp.RequestError.invalidParams(
          undefined,
          "This agent reads Tours: it has no agent to answer a question with."
        );
      }
      // The question goes to the engine that answers it for the other Hosts,
      // and its answer is shown through the one route a block takes. Grounding
      // the question, keeping a Step's exchanges and cancelling one of them are
      // the conversation's own work (#434): the façade hands over and reports.
      const answer = await conversation.ask({
        hostSession: session.id,
        workspace: session.workspace,
        tour: selection.tour,
        stepIndex: selection.stepIndex,
        text
      });
      if (stopping.delete(session.id)) {
        // The reader stopped this answer: it is over, and what had streamed is
        // not shown as if it were the answer to the question.
        return { stopReason: "cancelled" } as acp.PromptResponse;
      }
      if (answer.length > 0) {
        await queueBlock(session.id, () => emitBlock(context.client, session.id, answer));
      }
      return { stopReason: "end_turn" } as acp.PromptResponse;
    })
    .onNotification(acp.methods.agent.session.cancel, context => {
      // `session/cancel` is a notification, so it cannot be refused: it is
      // forwarded to the Conversation of the Step the session is reading and to
      // nothing else. The Tour and the Step keep their selection, and the Host
      // Session stays open (ADR 0042).
      const session = sessions.get(context.params.sessionId);
      const selection = session?.selection;
      if (!session || !selection) {
        return;
      }
      stopping.add(session.id);
      options.conversation?.cancel?.({
        hostSession: session.id,
        workspace: session.workspace,
        tour: selection.tour,
        stepIndex: selection.stepIndex
      });
    });
}

/**
 * Removes a workspace's materialised comparisons, and never fails on it.
 *
 * Purging is housekeeping on scratch space inside the workspace's Git
 * directory: a directory that is not a repository, or a file that cannot be
 * removed, must not stop a reader from reading, and the next start purges what
 * a failed one left.
 */
function purgeSnapshotsQuietly(workspace: string): void {
  try {
    purgeStepDiffSnapshots(workspace);
  } catch {
    // Nothing a reader can act on: the mirror is not the Tour.
  }
}

/** The words of a message, with the block kinds this agent does not read left out. */
function questionOf(prompt: acp.ContentBlock[]): string {
  return prompt
    .flatMap(block => (block.type === "text" ? [ block.text ] : []))
    .join("\n")
    .trim();
}

/**
 * Whether an answered selection moved the reader to another Step.
 *
 * Another Tour opens on its first Step, so a change that resets the position is
 * a change of Step even when the position itself is unchanged. Selecting what
 * is already selected moves nobody, and writes nothing.
 */
function isStepChange(before: TourSelection | undefined, after: TourSelection): boolean {
  return !before || before.tour.id !== after.tour.id || before.stepIndex !== after.stepIndex;
}

/**
 * Writes the block of the Step a session moved to, and marks the Step read.
 *
 * The title, the position and the description all come from the Step itself, so
 * writing a block reads the Tour and the workspace and consults nothing else:
 * no agent is asked, no session is opened, and no process starts.
 *
 * The mark is set here — inside the queued write, after the emission resolved —
 * and not after `queueBlock` returns: the queue reports a failed write to
 * stderr and moves on, so only a Block that actually left counts as read
 * (spec #439, ticket #441). The answer to an asked question leaves through
 * `emitBlock` alone and never reaches this mark: only a Step Block reads a Step.
 */
async function emitStepBlock(
  client: acp.AgentContext,
  session: TourSession,
  selection: TourSelection
): Promise<void> {
  await emitBlock(
    client,
    session.id,
    await stepBlockWithComparison(session.workspace, selection.tour, selection.stepIndex)
  );
  markStepVisited(session, selection.tour.id, selection.stepIndex);
}

/**
 * What a Host receives when the reading moves to a Step: the Step's block, then
 * the follow location that walks the Host's editor to the Step's file.
 *
 * Both belong to the one change and leave in the order the reader reads them,
 * written by one queued write so the location can never overtake the block it
 * belongs to. A Step that names no file adds no location: its block is written
 * and no row is invented for it. What the Host does with the location — open
 * the file, scroll to it, or nothing, if its reader follows no agent — is the
 * Host's own business (ticket #437); this façade only says where the reading
 * went.
 */
async function emitStepChange(
  client: acp.AgentContext,
  session: TourSession,
  selection: TourSelection
): Promise<void> {
  await emitStepBlock(client, session, selection);
  const location = followLocationOf(session.workspace, selection.tour, selection.stepIndex);
  if (location) {
    await emitFollowLocation(client, session.id, location);
  }
}

/**
 * Answers one local navigation command (#442): the same move the Step selector
 * takes, synchronized the same way.
 *
 * The move itself goes through `applySelection` — the one navigation path — so
 * a command and the selector can never disagree about where the reading went.
 * What the Host sees is the selector path's own arrival, pushed rather than
 * replied: the rebuilt option set refreshes the Host's selectors, then the
 * Step Block and its follow location leave through the one queued write
 * (ADR 0050). No diff is opened and no model is called: the conversation is
 * only told where the reading moved, exactly as on a selector change.
 */
async function runLocalCommand(
  client: acp.AgentContext,
  session: TourSession,
  command: NavigationCommand,
  conversation: StepConversation | undefined,
  queueBlock: ReturnType<typeof blockQueue>
): Promise<void> {
  const selection = session.selection;
  if (!selection) {
    // No Tour: the command is answered with an explanation in the panel, in
    // English, and the session is preserved — not with an error that would
    // read as the panel breaking (#442).
    await queueBlock(session.id, () =>
      emitBlock(client, session.id, noTourNavigationBlock())
    );
    return;
  }
  const count = selection.tour.steps.length;
  const target = command === "next" ? selection.stepIndex + 1 : selection.stepIndex - 1;
  if (target < 0 || target >= count) {
    // A boundary is explained in the panel, in English, and moves nothing: no
    // loop back to the other end, no second writing of the Step's block, and
    // no selector refresh — the selection did not change (#442).
    await queueBlock(session.id, () =>
      emitBlock(client, session.id, tourBoundaryBlock(command, selection.tour, selection.stepIndex))
    );
    return;
  }
  // The move itself goes through `applySelection` — the one navigation path —
  // so a command and the selector can never disagree about where the reading
  // went; the bounds check above has already sent boundaries to their explanation.
  const configOptions = applySelection(session, STEP_CONFIG_ID, String(target));
  const after = session.selection;
  if (!after) {
    throw acp.RequestError.internalError();
  }
  conversation?.select?.({
    hostSession: session.id,
    workspace: session.workspace,
    tour: after.tour,
    stepIndex: after.stepIndex
  });
  await queueBlock(session.id, async () => {
    await emitConfigOptionsUpdate(client, session.id, configOptions);
    await emitStepChange(client, session, after);
  });
}

/**
 * The queue that writes a session's content one item after another.
 *
 * A Host must hold the session, and the selection it just made, before content
 * that names them arrives: an update pointing at an unknown session, or at a
 * Step the Host has not been told about yet, is exactly what a Host drops. So a
 * block waits to be written until the reply that confirmed it is answered.
 *
 * It also waits for what came before it. Reading a Step's description touches
 * the disk, and two blocks rendered at once would reach the panel in whichever
 * order the disk answered them: the transcript would then stop reading as the
 * Tour the reader walked. A failure to write one item is reported and never
 * takes the session down — the reader's selection succeeded whatever the panel
 * managed to show.
 */
function blockQueue(): (sessionId: acp.SessionId, write: () => Promise<void>) => Promise<void> {
  const written = new Map<acp.SessionId, Promise<void>>();
  return (sessionId, write) => {
    const next = (written.get(sessionId) ?? Promise.resolve())
      .then(() => new Promise<void>(resolve => setImmediate(resolve)))
      .then(write)
      .catch(error => {
        console.error("CodeTour: " + messageOf(error));
      });
    written.set(sessionId, next);
    return next;
  };
}

/**
 * Applies one selected value and answers with the complete option set the Host
 * must now show — the protocol's one atomic way of refreshing a dependent list.
 */
function applySelection(
  session: TourSession,
  configId: acp.SessionConfigId,
  value: acp.SessionConfigValueId | boolean
): acp.SessionConfigOption[] {
  if (typeof value !== "string") {
    throw acp.RequestError.invalidParams(
      undefined,
      "This option is a select: it takes the name of one of its choices."
    );
  }
  if (configId === TOUR_CONFIG_ID) {
    const tour = session.tours.find(candidate => candidate.id === value);
    if (!tour) {
      throw acp.RequestError.invalidParams(undefined, "That Tour is not in this workspace.");
    }
    // Another Tour is another tour of the code: it opens on its first Step,
    // never on a position carried over from the previous one.
    session.selection = { tour, stepIndex: 0 };
  } else if (configId === STEP_CONFIG_ID) {
    const selection = session.selection;
    const stepIndex = Number(value);
    if (
      !selection ||
      !Number.isInteger(stepIndex) ||
      stepIndex < 0 ||
      stepIndex >= selection.tour.steps.length
    ) {
      throw acp.RequestError.invalidParams(undefined, "That Step is not in this Tour.");
    }
    session.selection = { tour: selection.tour, stepIndex };
  } else {
    throw acp.RequestError.invalidParams(
      undefined,
      "Unknown configuration option: " + configId + "."
    );
  }
  const configOptions = sessionConfigOptions(session);
  if (!configOptions) {
    throw acp.RequestError.invalidParams(undefined, "This session has no Tour to select.");
  }
  return configOptions;
}

/**
 * Applies the Agent Profile a Host chose, and answers with the complete option
 * set the Host must now show.
 *
 * The Agent Controller decides: a name it does not hold, a profile this machine
 * lacks, and a choice made while an answer streams all leave the profile it
 * already had, and the reply carries that unchanged value rather than an error.
 * The Host displays what answers, so a reader is never told a choice took effect
 * when it did not (ADR 0033, ADR 0051).
 */
function applyAgentChoice(
  session: TourSession,
  value: acp.SessionConfigValueId | boolean,
  conversation: StepConversation | undefined
): acp.SessionConfigOption[] {
  if (typeof value !== "string") {
    throw acp.RequestError.invalidParams(
      undefined,
      "This option is a select: it takes the name of one of its choices."
    );
  }
  if (!session.agents || !conversation?.chooseAgent) {
    throw acp.RequestError.invalidParams(
      undefined,
      "This session announces no agent: there is none to choose."
    );
  }
  session.agents =
    agentChoices(
      conversation.chooseAgent({
        hostSession: session.id,
        workspace: session.workspace,
        name: value
      })
    ) ?? session.agents;
  const configOptions = sessionConfigOptions(session);
  if (!configOptions) {
    throw acp.RequestError.internalError();
  }
  return configOptions;
}
