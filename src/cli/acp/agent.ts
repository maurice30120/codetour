/**
 * The ACP agent a Host drives: CodeTour as an external agent.
 *
 * The agent-side shape is the one the repository's ACP test double already
 * proved — typed request handlers on `acp.agent({ name })`, connected to a
 * stream — promoted to product code. It announces what the reader can choose
 * and nothing that would make it look like a model provider: the façade
 * orchestrates the reading surfaces, so no agent, no model and no mode list is
 * ever offered (ADR 0042).
 *
 * Everything the panel shows is either chosen by the reader or already in the
 * Tour: a change of Step names the thread the reading lives in, writes that
 * Step's block, and states the follow location that walks the Host's editor to
 * the Step's file, with no prompt in flight; and a question is handed to the
 * conversation engine plugged in below rather than answered here. Walking a
 * whole Tour therefore costs no model call, no ACP Session and no process.
 *
 * The thread is one thread for the whole reading, because a Host opens it and no
 * agent may open another: the name it carries is how a reader who walked twelve
 * Steps knows which one they are looking at (ADR 0053).
 *
 * The façade also owns the two notifications that keep the conversations apart:
 * a change of Step tells the port which Step the reading moved to, and a Host's
 * `session/cancel` tells it which Step's answer to stop. Neither is answered
 * with an error — a notification cannot be — and neither touches the selection
 * the reader made.
 *
 * Each prompt captures the session's selection identity, and a change of Tour
 * or Step bumps it before the Step left behind is released: a result, fragment
 * or error that settles afterwards is ignored, and the prompt in flight answers
 * `cancelled` rather than presenting an old answer as finished (spec #446).
 */
import { randomUUID } from "crypto";
import * as path from "path";
import * as acp from "@agentclientprotocol/sdk";
import { excludeGraphicalMcpServers, messageOf } from "codetour-agent-management";
import type { CodeTour } from "../../store";
import {
  ReadingSessionManager,
  UnknownStepError,
  UnknownTourError,
  type ReadingSelection,
  type ReadingSession
} from "../readingSession";
import { purgeStepDiffSnapshots } from "../stepDiffSnapshots";
import { repositoryRoot } from "../workspaceTours";
import type { InternalOpenStepDiffDeps } from "../internalOpenStepDiff";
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
  FIRST_VISIT,
  STEP_CONFIG_ID,
  TOUR_CONFIG_ID,
  emitConfigOptionsUpdate,
  markStepVisited,
  type StepProgress,
  sessionConfigOptions,
  type StepVisit
} from "./session";
import { emitReadingTitle, readingTitle } from "./title";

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
 * The Step a Host Session is reading: the workspace it opened, the Tour, and
 * the position of the Step in that Tour. It is what every member of the
 * conversation port is told, so an implementation never has to look one up.
 */
export interface StepSelection {
  /**
   * The Host Session the selection belongs to: the ACP session the Host
   * opened, which survives every change of Step. Two panels open on one
   * project are two of these, and they keep their conversations apart.
   */
  readonly hostSession: acp.SessionId;
  /** The workspace root the Host opened. */
  readonly workspace: string;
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
  /**
   * The MCP server configurations the Host relayed on `session/new`, with the
   * graphical CodeTour reader server already excluded (ticket #461, spec #457
   * decision 3). Every other server is preserved; these are what the answering
   * agent's catalogue relays. Empty when the Host relayed none.
   */
  readonly mcpServers: readonly acp.McpServer[];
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
   * What a return to this Step would find, before the reader asks anything.
   *
   * It exists because the Host holds one thread (ADR 0053): the block of a
   * return is the only place the panel can say that the exchanges of a Step
   * visited earlier are still there, and it must say it without reopening a
   * session, starting a process or reprinting the conversation. So this answers
   * from what the engine already holds, and creating a reading is not its job:
   * a Step nobody asked about — and a Host Session that never asked anything —
   * answers with the first visit.
   */
  status?(selection: StepSelection): StepVisit;
  /**
   * The Host Session closed: its reader and every agent process it started
   * are released, with the exchanges it held (ticket #465, ADR 0042). A Host
   * Session that never asked anything is not an error.
   */
  close?(hostSession: acp.SessionId): Promise<void> | void;
}

/** What a Host needs served on the other side of the wire. */
export interface CodeTourAcpAgentOptions {
  /**
   * Where a question about a Step is answered. Absent, this agent reads Tours
   * and answers nothing: a CodeTour that converses is ticket #434's.
   */
  readonly conversation?: StepConversation;
  /**
   * The authoritative reading-session manager (ticket #464): the façade holds
   * no selection state of its own. Absent, the agent composes its own manager
   * over the shared discovery; a Host that shares one manager across
   * interfaces injects it here.
   */
  readonly readingSessions?: ReadingSessionManager;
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
 * by opening another session. Every session is held by the reading-session
 * manager under the ACP session identity, so the selection a Host drives on
 * the wire is the one selection the shared authority holds (ticket #464).
 */
export function createCodeTourAcpAgent(
  options: CodeTourAcpAgentOptions = {}
): acp.AgentApp {
  const readingSessions = options.readingSessions ?? new ReadingSessionManager();
  const queueBlock = blockQueue();
  // Progress describes emitted ACP blocks, not the manager's selection state.
  const progressBySession = new Map<string, StepProgress>();
  const progressOf = (id: string): StepProgress => {
    let progress = progressBySession.get(id);
    if (!progress) {
      progress = new Map();
      progressBySession.set(id, progress);
    }
    return progress;
  };
  /** The sessions whose answer the Host has asked to stop, and not yet seen stopped. */
  const stopping = new Set<acp.SessionId>();
  /**
   * The MCP server configurations each Host Session relayed on `session/new`,
   * with the graphical CodeTour reader server already excluded (ticket #461,
   * spec #457 decision 3). Held beside the reading-session manager, which keeps
   * no MCP state of its own; every other server is preserved for the questions
   * of the session to relay.
   */
  const sessionMcpServers = new Map<acp.SessionId, readonly acp.McpServer[]>();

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
      // The Host Session is held by the shared reading-session manager under
      // the ACP session identity (ticket #464): the façade keeps no selection
      // state of its own, and the identity is associated explicitly — never
      // inferred from the thread the Host opened.
      const session = await readingSessions.associate({ workspace, sessionId: randomUUID() });
      // Ticket #461 (spec #457 decision 3): the Host may relay its MCP server
      // configurations on `session/new`. The graphical CodeTour reader server
      // is excluded before the session holds them — it is app-only and must
      // never reach an answering agent's catalogue — and every other server is
      // preserved for the questions of this session to relay.
      sessionMcpServers.set(session.id, excludeGraphicalMcpServers(context.params.mcpServers));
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
      const configOptions = sessionConfigOptions(session, progressOf(session.id));
      if (!configOptions) {
        // Nothing to select is nothing to announce: a select without a
        // `currentValue` is not an option a Host can honour. The session says
        // where Tours live and how to generate one instead of leaving the panel
        // empty.
        void queueBlock(session.id, () =>
          emitBlock(context.client, session.id, emptyWorkspaceBlock())
        );
        return { sessionId: session.id };
      }
      // The panel opens on the Step the session selected, with its block: the
      // reader sees the title, the position and the description of the Step
      // they are on without moving, typing or asking anything (spec #428, user
      // story 3). It leaves through the same queue and the same write as a
      // change, Step Diff Link included, and names the thread it lands in — and
      // it writes no follow location, because opening a session moves no editor
      // (ticket #437).
      const opening = session.selection;
      if (opening && opening.tour.steps[opening.stepIndex]) {
        // What the panel opened on, read before the write is queued: a queued
        // block must describe the moment the Host was answered, never a moment
        // a question arrived in between (ADR 0047).
        const visit = visitOf(options.conversation, session, opening);
        void queueBlock(session.id, () =>
          emitStepBlock(context.client, session.id, session.workspace, opening, visit, progressOf(session.id))
        );
      }
      return { sessionId: session.id, configOptions };
    })
    .onRequest(acp.methods.agent.session.setConfigOption, async context => {
      const before = readingSessions.current(context.params.sessionId);
      if (!before) {
        throw acp.RequestError.invalidParams(
          undefined,
          "The session is no longer open: start a new one."
        );
      }
      const after = await applySelection(
        readingSessions,
        before,
        context.params.configId,
        context.params.value
      );
      // A change of Step is content the panel shows without asking for it: no
      // prompt, no slash command and no model, so the block is written as soon
      // as the change is confirmed. The selection answered here is the one the
      // block describes, even if the reader moves again before it is written.
      // The manager's revision is the change's identity: a bump means the
      // selection actually moved, and re-selecting the same Step bumps nothing
      // (ADR 0049).
      if (after.selection && after.revision !== before.revision) {
        const selection = after.selection;
        // The Step the reader left keeps its exchanges but not its agent: the
        // conversation is told where the reading moved before its block is
        // written, so a Step already answered is released at once (ADR 0042).
        options.conversation?.select?.({
          hostSession: after.id,
          workspace: after.workspace,
          tour: selection.tour,
          stepIndex: selection.stepIndex
        });
        // What the return finds, read here and not when the write runs: a block
        // queued behind the previous one must describe the selection that
        // confirmed it, even if the reader asks something before it arrives.
        const visit = visitOf(options.conversation, after, selection);
        void queueBlock(after.id, () =>
          emitStepChange(context.client, after.id, after.workspace, selection, visit, progressOf(after.id))
        );
      }
      const configOptions = sessionConfigOptions(after, progressOf(after.id));
      if (!configOptions) {
        throw acp.RequestError.invalidParams(undefined, "This session has no Tour to select.");
      }
      return { configOptions };
    })
    .onRequest(acp.methods.agent.session.close, async context => {
      const session = readingSessions.current(context.params.sessionId);
      // The Tour is closed: the two sides of every comparison it materialised
      // are its residue, and they go with it (ADR 0048). A Session the Host
      // closes twice, or never opened here, is not an error.
      if (session) {
        purgeSnapshotsQuietly(session.workspace);
        readingSessions.close(session.id);
        sessionMcpServers.delete(session.id);
        progressBySession.delete(session.id);
      }
      // The Host Session ended: its conversation reader and every agent
      // process it started are released (ticket #465). Idempotent when the
      // session never asked anything.
      await options.conversation?.close?.(context.params.sessionId);
      return {};
    })
    .onRequest(acp.methods.agent.session.prompt, async context => {
      const session = readingSessions.current(context.params.sessionId);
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
        await runLocalCommand(context.client, readingSessions, session, command, options.conversation, queueBlock, progressOf(session.id));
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
      // The selection identity this prompt captures: a change of Tour or Step
      // bumps the manager's revision before the Step left behind is released,
      // so whatever settles afterwards is ignored and this turn answers
      // cancelled (spec #446, ADR 0049).
      const identity = session.revision;
      // The question goes to the engine that answers it for the other Hosts,
      // and its answer is shown through the one route a block takes. Grounding
      // the question, keeping a Step's exchanges and cancelling one of them are
      // the conversation's own work (#434): the façade hands over and reports.
      let answer: string;
      try {
        answer = await conversation.ask({
          hostSession: session.id,
          workspace: session.workspace,
          tour: selection.tour,
          stepIndex: selection.stepIndex,
          text: questionOf(context.params.prompt),
          // Ticket #461: the answering agent's catalogue relays every Host MCP
          // server except the graphical CodeTour reader, which is app-only.
          mcpServers: sessionMcpServers.get(session.id) ?? []
        });
      } catch (error) {
        // A late failure of the Step left behind is ignored like its result.
        if (readingSessions.current(session.id)?.revision !== identity) {
          return { stopReason: "cancelled" } as acp.PromptResponse;
        }
        throw error;
      }
      if (stopping.delete(session.id)) {
        // The reader stopped this answer: it is over, and what had streamed is
        // not shown as if it were the answer to the question.
        return { stopReason: "cancelled" } as acp.PromptResponse;
      }
      if (readingSessions.current(session.id)?.revision !== identity) {
        // The reader moved to another Tour or Step while this prompt was in
        // flight: the answer belongs to the selection they left, so it is
        // neither written behind the new Step's block nor reported as a
        // finished turn.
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
      const session = readingSessions.current(context.params.sessionId);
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
 * What a return to the Step the session just moved to would find.
 *
 * The conversation engine owns the exchanges, so it owns this answer too: the
 * façade asks and never counts, and a conversation that keeps no record of a
 * Step answers with the first visit. Nothing is opened, started or asked of the
 * Host to know it — a Step change still costs no model call and no process.
 */
function visitOf(
  conversation: StepConversation | undefined,
  session: ReadingSession,
  selection: ReadingSelection
): StepVisit {
  return (
    conversation?.status?.({
      hostSession: session.id,
      workspace: session.workspace,
      tour: selection.tour,
      stepIndex: selection.stepIndex
    }) ?? FIRST_VISIT
  );
}

/**
 * Writes the block of the Step a session moved to, under the name of the thread
 * it lands in.
 *
 * The title, the position and the description all come from the Step itself, so
 * writing a block reads the Tour and the workspace and consults nothing else:
 * no agent is asked, no session is opened, and no process starts. The thread is
 * named first, because a Host holds one thread for the whole reading and the
 * name is how a reader who scrolled away knows which Step the next block is
 * about (ADR 0053); a name the Host refuses is reported and costs no block.
 */
async function emitStepBlock(
  client: acp.AgentContext,
  sessionId: acp.SessionId,
  workspace: string,
  selection: ReadingSelection,
  visit: StepVisit,
  progress: StepProgress
): Promise<void> {
  try {
    await emitReadingTitle(
      client,
      sessionId,
      readingTitle(selection.tour, selection.stepIndex)
    );
  } catch (error) {
    console.error("CodeTour: " + messageOf(error));
  }
  await emitBlock(
    client,
    sessionId,
    await stepBlockWithComparison(workspace, selection.tour, selection.stepIndex, visit)
  );
  // Only a successfully emitted Step Block counts as read (#441).
  markStepVisited(progress, selection.tour.id, selection.stepIndex);
}

/**
 * What a Host receives when the reading moves to a Step: the thread's new name,
 * the Step's block, then the follow location that walks the Host's editor to the
 * Step's file.
 *
 * All three belong to the one change and leave in the order the reader reads
 * them, written by one queued write so the location can never overtake the block
 * it belongs to and the name can never arrive after the content it names. A Step
 * that names no file adds no location: its block is written and no row is
 * invented for it. What the Host does with the location — open the file, scroll
 * to it, or nothing, if its reader follows no agent — is the Host's own business
 * (ticket #437); this façade only says where the reading went.
 */
async function emitStepChange(
  client: acp.AgentContext,
  sessionId: acp.SessionId,
  workspace: string,
  selection: ReadingSelection,
  visit: StepVisit,
  progress: StepProgress
): Promise<void> {
  await emitStepBlock(client, sessionId, workspace, selection, visit, progress);
  const location = followLocationOf(workspace, selection.tour, selection.stepIndex);
  if (location) {
    await emitFollowLocation(client, sessionId, location);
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
  readingSessions: ReadingSessionManager,
  session: ReadingSession,
  command: NavigationCommand,
  conversation: StepConversation | undefined,
  queueBlock: ReturnType<typeof blockQueue>,
  progress: StepProgress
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
  const moved = await applySelection(readingSessions, session, STEP_CONFIG_ID, String(target));
  const configOptions = sessionConfigOptions(moved, progress);
  const after = moved.selection;
  if (!after || !configOptions) {
    throw acp.RequestError.internalError();
  }
  conversation?.select?.({
    hostSession: session.id,
    workspace: session.workspace,
    tour: after.tour,
    stepIndex: after.stepIndex
  });
  const visit = visitOf(conversation, moved, after);
  await queueBlock(session.id, async () => {
    await emitConfigOptionsUpdate(client, session.id, configOptions);
    await emitStepChange(client, session.id, session.workspace, after, visit, progress);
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
 * Applies one selected value through the shared reading-session manager and
 * answers with the complete option set the Host must now show — the
 * protocol's one atomic way of refreshing a dependent list. The manager
 * validates the selection against the Tours discovery lists now; a refused
 * selection changes nothing.
 */
async function applySelection(
  readingSessions: ReadingSessionManager,
  before: ReadingSession,
  configId: acp.SessionConfigId,
  value: acp.SessionConfigValueId | boolean
): Promise<ReadingSession> {
  if (typeof value !== "string") {
    throw acp.RequestError.invalidParams(
      undefined,
      "This option is a select: it takes the name of one of its choices."
    );
  }
  let tourId: string;
  let stepIndex: number;
  if (configId === TOUR_CONFIG_ID) {
    tourId = value;
    // Another Tour is another tour of the code: it opens on its first Step,
    // never on a position carried over from the previous one.
    stepIndex = 0;
  } else if (configId === STEP_CONFIG_ID) {
    const selection = before.selection;
    const index = Number(value);
    if (!selection || !Number.isInteger(index) || index < 0) {
      throw acp.RequestError.invalidParams(undefined, "That Step is not in this Tour.");
    }
    tourId = selection.tour.id;
    stepIndex = index;
  } else {
    throw acp.RequestError.invalidParams(
      undefined,
      "Unknown configuration option: " + configId + "."
    );
  }
  try {
    return await readingSessions.select({
      sessionId: before.id,
      workspace: before.workspace,
      tourId,
      stepIndex
    });
  } catch (error) {
    if (error instanceof UnknownTourError) {
      throw acp.RequestError.invalidParams(undefined, "That Tour is not in this workspace.");
    }
    if (error instanceof UnknownStepError) {
      throw acp.RequestError.invalidParams(undefined, "That Step is not in this Tour.");
    }
    throw error;
  }
}
