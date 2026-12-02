import { Uri, window, workspace } from "vscode";
import { ActiveTour, CodeTour, CodeTourStep } from "../store";
import { FS_SCHEME, FS_SCHEME_CONTENT } from "../constants";
import { getStepFileUri } from "../utils";
import {
  type AcpModelValue,
  type AgentController,
  type AgentSession,
  type AgentTerminalConnection
} from "codetour-agent-management";
import {
  StepConversations,
  type StepConversationView
} from "../agent/stepConversations";
import {
  comparisonUnavailable,
  stepContextUnifiedDiff,
  type StepContextComparison,
  type StepContextDiffSide
} from "../core/stepContextDiff";
import { sourceLineCount, stepContextWindow } from "../core/stepContextWindow";
import { classifyStepContextTarget } from "../core/stepContextTarget";
import { getStepDiff, getStepDiffPath } from "./diff";
import {
  renderMarkdownToHtml,
  type TourAgentAvailability
} from "./markdown";

/**
 * The Tour Step Conversation painter of the Expanded Description View
 * (webview chat).
 *
 * Message protocol between the webview and the extension:
 *
 * - webview → extension: `{ type: "askQuestion", question, token,
 *   targetTourId, step }` submits the reader's question for the rendered
 *   step, with the same identity as every other webview message.
 * - webview → extension: `{ type: "stopQuestion", token, targetTourId,
 *   step }` interrupts the step's answer in flight: the responder's
 *   exchange is cancelled, the interrupted state is displayed in the
 *   chat and a new question is accepted immediately.
 * - webview → extension: `{ type: "retryQuestion", question, token,
 *   targetTourId, step }` asks the failed exchange's question again, to the
 *   same agent: the reader's choice is never replaced by a failure.
 * - webview → extension: `{ type: "chooseAgent", agent, token,
 *   targetTourId, step }` makes the chosen Agent Profile answer, and
 *   `{ type: "refreshAgents", ... }` / `{ type: "probeUnverified", ... }`
 *   re-probe the catalogue or the profiles still unverified, once.
 * - webview → extension: `{ type: "signIn", agent, token, targetTourId,
 *   step }` is the reader's own request to connect that Agent Profile. It is
 *   never sent by CodeTour on its own: no probe and no switch authenticates
 *   anything.
 * - webview → extension: `{ type: "chooseModel", model, token,
 *   targetTourId, step }` remembers the reader's model for the answering
 *   Agent Profile and applies it live when its session is open.
 * - extension → webview: `{ type: "stepChat", exchanges, responding,
 *   agent, modelOptions, model }` replaces the rendered conversation of the
 *   step. Each exchange
 *   is a question with the answer HTML produced by the shared renderer and
 *   sanitizer, captioned with the agent that produced it; a failed exchange
 *   carries the error message instead of a responder answer. `agent` is the
 *   agent answering right now — the effective Agent Profile once a session
 *   handshake confirmed it, the preselected one before that. The answer streams chunk by chunk: one update per
 *   received chunk, `responding` true and the latest exchange `pending`
 *   while the answer is in progress, `responding` false once it is
 *   complete. A question is blocked while the step's previous answer is
 *   still in progress.
 *
 * The conversation lifecycle — store, blocking, history, interruption and
 * failures — lives in the shared StepConversations module above the responder
 * seam, common to every playback surface, and the agent orchestration itself —
 * selection, probe, fallback, models, connection plan and sessions — lives in
 * the Agent Controller of `codetour-agent-management`. This file paints the
 * stored exchanges as sanitized HTML, holds the panel's one controller,
 * presents the terminal command an agent declares and captures the step
 * context of the displayed buffers: the only VS Code-specific parts.
 */

import {
  StepChatAgentUnavailableError,
  type StepChatAgentIdentity,
  type StepChatAnswerEvents,
  type StepChatComparisonIdentity,
  type StepChatContext,
  type StepChatHistoryEntry,
  type StepChatRequest,
  type StepChatResponder,
  type StepChatToolUse
} from "codetour-agent-management";

export type {
  StepChatAgentIdentity,
  StepChatAnswerEvents,
  StepChatComparisonIdentity,
  StepChatContext,
  StepChatHistoryEntry,
  StepChatRequest,
  StepChatResponder,
  StepChatToolUse
};
export { StepChatAgentUnavailableError };

/** The shared conversation store: every surface keeps only its painter. */
const conversations = new StepConversations();

/**
 * The reading panel's Agent Controller and the conversation it opened. Both
 * live as long as the panel: nothing probed survives the webview (ADR 0033),
 * and a second reading surface would own a second instance (ADR 0044).
 */
let controller: AgentController | undefined;
let session: AgentSession | undefined;
/** The workspace root the panel was opened for: the connection terminal's cwd. */
let workspaceRoot = "";
/**
 * The responder injected in place of the catalogue's one, when there is one:
 * the deterministic transport of the tests, kept across the panel's close so a
 * reopened panel asks the same agent stack again (ADR 0042).
 */
let injectedResponder: StepChatResponder | undefined;

/**
 * Composes the Agent Controller the panel opens. The extension registers the
 * package's own composition at activation; without one — the deterministic
 * tests — the panel starts no Agent Controller at all.
 */
let createController: ((workspaceRoot: string) => AgentController) | undefined;

/** Composes (or removes) the Agent Controller the reading panel opens. */
export function setStepChatAgentController(
  create?: (workspaceRoot: string) => AgentController
): void {
  createController = create;
}

/**
 * Injects (or removes) the responder answering step chat questions. While one
 * is injected the panel opens no Agent Controller of its own.
 */
export function setStepChatResponder(next?: StepChatResponder): void {
  injectedResponder = next;
  closeStepChatAgents();
  conversations.setAgents(
    next ? { openSession: () => responderSession(next) } : undefined
  );
}

/**
 * Adapts one injected responder onto the session seam the conversation engine
 * consumes: the engine owns the session lifecycle, the responder stays the
 * deterministic transport of the tests (ADR 0042).
 */
function responderSession(responder: StepChatResponder): AgentSession {
  // The session's workspace: the one its opening message declared. A later
  // message of the same session omits it, exactly as the Agent Controller's
  // sessions fall back to their controller's root (ADR 0042).
  let root = "";
  return {
    identity: () => responder.identity?.(),
    models: () => {
      const model = responder.model?.();
      return model ? { options: model.values, model: model.value } : undefined;
    },
    prompt: async (message, events) => {
      root = message.workspaceRoot ?? root;
      return responder.answer(
        {
          question: message.text,
          context: message.context,
          history: [...(message.history ?? [])],
          workspaceRoot: root
        },
        {
          onAnswerDelta: chunk => events?.onTextChunk?.(chunk),
          onThoughtDelta: chunk => events?.onThoughtChunk?.(chunk),
          onActivity: line => events?.onActivity?.(line),
          onToolUse: tool => events?.onToolUse?.(tool)
        }
      );
    },
    cancel: () => responder.cancel?.(),
    close: async () => {
      await responder.dispose?.();
    }
  };
}

/**
 * Opens the reading panel's Agent Controller: its catalogue, the availability
 * the initial Agent Probe establishes and the session the panel talks to.
 *
 * The probe runs sequentially in rank order and stops at the first available
 * profile; `onSettled` reports every change of the controller's state, so the
 * reader sees the probed states and the preselected agent instead of
 * provisional ones, and every later change of the panel's agents repaints it.
 */
export function openStepChatAgents(
  root: string,
  onSettled?: () => void
): void {
  // An injected responder is the tests' transport: opening the panel keeps
  // the injected agent stack instead of replacing it with a controller.
  if (injectedResponder !== undefined) return;
  closeStepChatAgents();
  if (!createController) return;
  const created = createController(root);
  // The session held here only paints the agent and model state; the
  // conversation engine opens the session its questions go to, at the first
  // question of a step, and closes it on every boundary it owns (ADR 0042).
  const view = created.openSession();
  controller = created;
  session = view;
  workspaceRoot = root;
  created.onStateChanged(() => onSettled?.());
  conversations.setAgents({
    openSession: () => created.openSession(),
    selectModel: value => created.chooseModel(value)
  });
  void created.open();
}

/** Closes the reading panel's Agent Controller: nothing it probed outlives it. */
export function closeStepChatAgents(): void {
  const current = controller;
  controller = undefined;
  session = undefined;
  workspaceRoot = "";
  // An injected responder is the tests' transport, never the panel's
  // controller: closing the panel releases the controller and keeps it, so a
  // reopened panel asks the same agent stack (ADR 0042).
  if (injectedResponder === undefined) {
    conversations.setAgents(undefined);
  }
  void current?.dispose();
}

/**
 * Re-probes the whole catalogue on the reader's request: the manual way to
 * retry after installing or connecting something.
 */
export async function refreshStepChatAgents(): Promise<void> {
  await controller?.refresh();
}

/**
 * Probes the profiles still `unverified`, once: what opening the agent
 * selector asks for. Nothing already established is probed again.
 */
export async function probeStepChatUnverifiedAgents(): Promise<void> {
  await controller?.probeUnverified();
}

/**
 * Connects the Agent Profile the reader asked to sign in to, and re-probes it
 * alone.
 *
 * The controller decides the plan: an agent that handles authentication itself
 * is connected by the package, while the terminal command an agent declares is
 * only reported here — the reader sees it in a VS Code terminal of their own,
 * and CodeTour types nothing into it. Nothing is authenticated that the reader
 * did not ask for, and only the profile the reader connected is probed again.
 */
export async function signInStepChatAgent(name: string): Promise<void> {
  const current = controller;
  if (!current) return;
  const result = await current.connect(name, plan => openAuthTerminal(plan, workspaceRoot));
  if (result.kind === "failed") {
    // The reader's action failed: say so instead of pretending anything was
    // connected, and let the re-probe keep showing the real state.
    void window.showWarningMessage(result.message);
  }
}

/**
 * Opens the terminal the agent's terminal authentication method declares: the
 * reader sees the command the agent asked for, in a shell of their own, and
 * CodeTour types nothing into it.
 */
function openAuthTerminal(
  plan: AgentTerminalConnection,
  root: string
): void {
  window
    .createTerminal({
      name: plan.label,
      shellPath: plan.command,
      shellArgs: plan.args,
      env: plan.env,
      cwd: root || undefined
    })
    .show();
}

/**
 * Makes the reader's chosen Agent Profile answer this panel: the conversation
 * releases the current agent and the next question opens a new session, so the
 * step history stays. A profile the reader cannot pick and a choice made while
 * an answer streams are both ignored.
 */
export function chooseStepChatAgent(name: string): void {
  controller?.chooseAgent(name);
  // The reader's choice replaces the session that answers, and the step
  // history stays (ADR 0042).
  conversations.agentChanged();
}

/**
 * Remembers the reader's model for the Agent Profile that answers: replayed on
 * every new session of that profile and applied live on an open one, where
 * only the agent's confirmation makes it effective. A change asked while an
 * answer streams is ignored, exactly like a change of agent.
 */
export async function chooseStepChatModel(value: string): Promise<void> {
  // A value the agent refuses releases the session: the next question opens
  // a fresh one that replays the reader's choice (ADR 0042).
  await conversations.selectModel(value);
}

function conversationKey(tourId: string, step: number): string {
  return `${tourId}::${step}`;
}

/** One question with its answer, as the webview renders it. */
export interface StepChatExchangeView {
  question: string;
  answerHtml: string;
  activityHtml?: string;
  // The forbidden tools the agent executed during this answer: reported
  // live while the answer streams and kept after it completes or stops.
  forbiddenTools?: StepChatToolUse[];
  failed?: boolean;
  // True while this question's answer is still streaming.
  pending?: boolean;
  // True when the reader stopped this answer: the partial answer stays
  // readable, marked as interrupted.
  interrupted?: boolean;
  // The agent that produced this answer, when the responder named one.
  agent?: StepChatAgentIdentity;
  // What degraded while this exchange's Step Context was built (ADR 0043):
  // shown next to the question, exactly as the agent was told.
  contextDiagnostic?: string;
}

/** The conversation of a step, with its response-in-progress state. */
export interface StepChatConversationView {
  exchanges: StepChatExchangeView[];
  // True while the step's latest question is still being answered: new
  // questions are blocked until it turns false.
  responding: boolean;
  // The agent answering the step right now: effective after the session
  // handshake, preselected before it.
  agent?: StepChatAgentIdentity;
  // The Agent Catalogue with each profile's probed availability; absent when
  // no Agent Controller owns the panel (an injected responder).
  agents?: TourAgentAvailability[];
  // True when the initial probe settled and no profile can answer: the
  // composer is disabled and the panel explains it.
  unavailable?: boolean;
  // The model values the selected Agent Profile announces, and the one the
  // Model control shows: the model the agent confirmed, else the reader's
  // remembered choice, else the value the probe's session announced. Absent
  // when no Agent Controller owns the panel, empty when the agent announces no
  // model.
  modelOptions?: AcpModelValue[];
  model?: string;
}

/** The conversation of a step with its response-in-progress state. */
export function getStepChatConversationView(
  tourId: string,
  step: number
): StepChatConversationView {
  return paint(
    conversations.view(conversationKey(tourId, step)),
    conversationAgent()
  );
}

/**
 * Binds the conversation to the step the panel renders: navigating to the
 * step that is already active creates nothing, another step or Tour releases
 * the session and its child (ADR 0042).
 */
export function activateStepChatStep(tourId: string, step: number): void {
  conversations.activate(conversationKey(tourId, step));
}

/**
 * The agent answering the open conversation, else the panel's preselection:
 * the controller's session, or the injected responder that stands in for it.
 */
function conversationAgent(): StepChatAgentIdentity | undefined {
  return conversations.identity() ?? session?.identity() ?? injectedResponder?.identity?.();
}

/**
 * The catalogue as the webview paints it, and whether any profile can answer
 * at all. Before the initial probe settles no state is final, so nothing is
 * announced as unusable yet.
 */
function paintAgents(): {
  agents?: TourAgentAvailability[];
  unavailable?: boolean;
} {
  if (!controller) {
    return {};
  }
  const state = controller.state();
  return {
    agents: state.agents.map(agent => ({
      name: agent.name,
      state: agent.state,
      detail: agent.detail,
      selected: agent.selected,
      selectable: agent.selectable,
      signIn: agent.signIn
    })),
    unavailable: state.unavailable
  };
}

/** Forgets every step conversation; called when the reading webview closes. */
export function clearStepChatConversations(): void {
  conversations.clear();
}

/** Paints the shared store's raw conversation as the webview renders it. */
function paint(
  view: StepConversationView,
  agent: StepChatAgentIdentity | undefined
): StepChatConversationView {
  return {
    exchanges: view.exchanges.map(exchange => ({
      question: exchange.question,
      // Every displayed answer crosses the shared sanitizer: the
      // streamed chunks and the settled answer alike.
      answerHtml: exchange.interrupted
        ? interruptedAnswerHtml(renderMarkdownToHtml(exchange.answer))
        : renderMarkdownToHtml(exchange.answer),
      activityHtml: exchange.activity
        ? renderMarkdownToHtml(exchange.activity)
        : undefined,
      forbiddenTools: exchange.toolUses.filter(tool => tool.forbidden),
      failed: exchange.failed || undefined,
      pending: exchange.pending || undefined,
      interrupted: exchange.interrupted || undefined,
      agent: exchange.agent,
      contextDiagnostic: exchange.contextDiagnostic
    })),
    responding: view.responding,
    agent,
    ...paintAgents(),
    ...paintModel()
  };
}

/**
 * The Model control's values and selection: only the values the answering
 * Agent Profile announces, and the model the agent confirmed — or, before a
 * session confirmed one, the reader's remembered choice — or, before the
 * reader chose anything, the value the probe's session announced.
 *
 * The session computes it over the effective agent, so an initial
 * fall-through lists the values of the profile that really answered.
 */
function paintModel(): {
  modelOptions?: AcpModelValue[];
  model?: string;
} {
  // The open conversation's session announces the models the answering agent
  // holds; before any question, the panel's agent stack answers.
  const conversation = conversations.models();
  if (conversation) {
    return { modelOptions: [...conversation.options], model: conversation.model };
  }
  const models = session?.models();
  if (!models) {
    return {};
  }
  return {
    modelOptions: [...models.options],
    model: models.model
  };
}

/** The displayed answer of a stopped exchange, with its interruption. */
function interruptedAnswerHtml(streamedAnswer: string): string {
  return `${streamedAnswer}<p class="step-chat-interrupted" role="status">Answer interrupted.</p>`;
}

/**
 * Captures the step context faithful to what the reader is shown, reusing
 * the reader's own target resolution across every step target kind.
 *
 * - A diff step captures the persisted comparison as one complete unified
 *   diff, the commits and paths it compares carried with it, built by the
 *   same shared construction the terminal reader uses (ADR 0043).
 * - Any other code step captures the buffer of the exact target the render
 *   resolved — the Git snapshot of a Changes Tour step, never the current
 *   workspace file, the virtual document of an embedded-content step, or
 *   the open buffer of a file or URI step, unsaved edits included.
 * - A step without code (a directory, a view or a plain explanation)
 *   passes the declared target, if any, without any substitute code.
 * - A comparison or target that is not currently displayed is reported
 *   unavailable, with the reason and the commits it was missing, never
 *   silently replaced by another file or another snapshot.
 */
export async function resolveStepContext(
  active: ActiveTour
): Promise<StepChatContext> {
  const tour = active.tour;
  const step = tour.steps[active.step];
  const description = step?.description ?? "";
  if (!step) {
    return { available: false, description };
  }

  if (step.display === "diff" && step.file) {
    const comparison = comparisonOf(step, tour);
    const resolution = await getStepDiff(step, tour, active.workspaceRoot);
    if (resolution.kind === "unavailable") {
      // The comparison cannot be resolved: the agent learns which commits
      // and paths are missing, and no other version of the code is sent.
      return {
        available: false,
        path: getStepDiffPath(step),
        description,
        diagnostic: comparisonUnavailable(comparison, resolution.reason),
        comparison
      };
    }
    if (resolution.kind === "diff") {
      try {
        // The same snapshots the native diff editor displays, formatted by
        // the one shared construction: display and context cannot drift.
        const [base, head] = await Promise.all([
          displayedSide(resolution.diff.original),
          displayedSide(resolution.diff.modified)
        ]);
        return {
          available: true,
          path: getStepDiffPath(step),
          diff: {
            ...comparison,
            text: stepContextUnifiedDiff(comparison, base, head)
          },
          description
        };
      } catch (error) {
        return {
          available: false,
          path: getStepDiffPath(step),
          description,
          diagnostic: comparisonUnavailable(comparison, messageOf(error)),
          comparison
        };
      }
    }
    // No comparison of its own (embedded content, a URI target): the
    // ordinary resolution below captures what the reader displays.
  }

  // The virtual document of an embedded-content step, as the reader's own
  // resolution opens it.
  if (step.contents !== undefined) {
    const target = Uri.parse(`${FS_SCHEME}://current/${step.file}`);
    const editor = window.visibleTextEditors.find(
      editor => editor.document.uri.toString() === target.toString()
    );
    if (!editor) {
      return { available: false, path: step.file, description };
    }
    return displayedStepContext(step, description, editor.document.getText());
  }

  const file = step.file || step.uri;
  if (file) {
    // The same resolution the render performs: the Git snapshot of a Changes
    // Tour step, the current buffer of an ordinary step.
    const uri = await getStepFileUri(
      step,
      active.workspaceRoot,
      step.display === "diff" ? undefined : tour.ref
    );
    const editor = window.visibleTextEditors.find(
      editor => editor.document.uri.toString() === uri.toString()
    );
    // No displayed buffer for the target: the shared classification reports
    // it as absent, with the diagnostic the reader shows — never another
    // editor's code as a stand-in.
    return displayedStepContext(
      step,
      description,
      editor?.document.getText()
    );
  }

  // A directory-anchored step presents no code: the declared directory is
  // the target the agent receives, never a substitute buffer.
  if (step.directory) {
    return { available: false, path: step.directory, description };
  }

  // No code target at all: a view or plain explanation step.
  return { available: false, description };
}

/** The commits and paths of the comparison a diff step declares. */
function comparisonOf(step: CodeTourStep, tour: CodeTour): StepContextComparison {
  return {
    baseFile: step.baseFile || step.file!,
    baseRef: tour.baseRef ?? "",
    file: step.file!,
    ref: tour.ref ?? ""
  };
}

/**
 * One displayed side of the comparison: the snapshot the diff editor shows,
 * or the confirmed absence of the file at its commit — the empty document
 * the render fabricated for it, which the unified diff reports as /dev/null.
 */
async function displayedSide(uri: Uri): Promise<StepContextDiffSide> {
  if (uri.scheme === FS_SCHEME_CONTENT) return { present: false };
  return { present: true, text: (await workspace.openTextDocument(uri)).getText() };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The Step Context of a target the reader displays, classified once by the
 * shared policy (ADR 0043, #388). A binary, oversized or absent target is
 * reported with the diagnostic the reader shows and no code at all, exactly
 * like the terminal; a readable one sends the Context Window of the whole
 * displayed text — the unsaved buffer here, never the file on disk.
 */
function displayedStepContext(
  step: CodeTourStep,
  description: string,
  displayed: string | undefined
): StepChatContext {
  const target = classifyStepContextTarget(
    step,
    displayed === undefined ? undefined : { read: () => displayed }
  );
  if (target.kind === "code") {
    return {
      available: true,
      path: step.file || step.uri,
      description,
      ...stepWindowOf(step, step.file || step.uri, target.text ?? "")
    };
  }
  const declared = step.file || step.uri;
  return {
    available: false,
    ...(declared ? { path: declared } : {}),
    ...(target.diagnostic ? { diagnostic: target.diagnostic } : {}),
    description
  };
}

/**
 * The code sent for a step: the shared Context Window of the whole displayed
 * source (ADR 0043) — the unsaved buffer here, never the file on disk — with
 * the diagnostic a degraded anchor produced. VS Code no longer sends the
 * whole document: one policy builds the window for every reader.
 */
function stepWindowOf(
  step: CodeTourStep,
  path: string | undefined,
  source: string
): { code: string; diagnostic?: string } {
  const window = stepContextWindow({
    path,
    source,
    lineCount: sourceLineCount(source, step),
    anchors: step
  });
  return {
    code: window.text,
    ...(window.diagnostic ? { diagnostic: window.diagnostic } : {})
  };
}

/**
 * Asks the injected responder for the rendered step, records the exchange
 * in the step's conversation and returns the updated webview conversation.
 *
 * The answer streams: each received chunk is reported through `onProgress`
 * with the response-in-progress state visible, until the complete answer
 * turns it off. A new question is blocked while the step's previous answer
 * is still in progress: it never reaches the responder.
 */
export async function askTourStepQuestion(
  active: ActiveTour,
  question: string,
  onProgress?: (view: StepChatConversationView) => void
): Promise<StepChatConversationView> {
  const key = conversationKey(active.tour.id, active.step);
  const stored = await conversations.ask(
    key,
    question,
    {
      context: () => resolveStepContext(active),
      workspaceRoot: active.workspaceRoot?.fsPath ?? ""
    },
    () => onProgress?.(getStepChatConversationView(active.tour.id, active.step))
  );
  const view = paint(stored, conversationAgent());
  onProgress?.(view);
  return view;
}

/**
 * Interrupts the step's answer in flight and returns the updated webview
 * conversation.
 *
 * The responder's exchange is cancelled and the stopped exchange keeps
 * whatever already streamed, marked as interrupted; the late completion
 * of the cancelled answer is ignored. A new question is accepted
 * immediately, without reloading the webview. Stopping with no answer in
 * flight changes nothing.
 */
export function stopTourStepQuestion(
  active: ActiveTour,
  onProgress?: (view: StepChatConversationView) => void
): StepChatConversationView {
  const view = paint(
    conversations.stop(conversationKey(active.tour.id, active.step)),
    conversationAgent()
  );
  onProgress?.(view);
  return view;
}
