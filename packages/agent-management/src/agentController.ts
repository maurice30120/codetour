import type * as acp from "@agentclientprotocol/sdk";
import { signInPlan, type AgentSignInPlan } from "./agentAuth";
import { messageOf } from "./messageOf";
import {
  AgentSelection,
  isSelectable,
  type AgentAvailability,
  type AgentProbe,
  type AgentProfile
} from "./agentCatalogue";
import { authenticateAgentProfile, probeAgentProfile } from "./agentProbe";
import type { AcpModelValue } from "./acpModelOptions";
import { createFallbackStepChatResponder } from "./fallbackStepChatAgent";
import type {
  StepChatAgentIdentity,
  StepChatContext,
  StepChatReference,
  StepChatHistoryEntry,
  StepChatResponder,
  StepChatToolUse
} from "./stepChatContract";

/**
 * The instantiable Agent Controller: the one object a reading surface owns to
 * choose, probe, launch and release the Agent Profiles that answer its Tour
 * Step Conversations.
 *
 * It carries the orchestration that used to live inside the VS Code
 * conversation controller — automatic and manual selection, the availability
 * probe and its refresh, the fallback the initial selection alone may take,
 * the confirmed Effective Agent and Effective Model, the per-profile model
 * memory of the reader, the connection plan, lazy launch, cancellation and
 * close — so the extension, the terminal reader and the local web reader of
 * ADR 0044 drive the same copy of the policy, each with its own instance.
 *
 * `AgentSelection` stays the owner of the selection rules and
 * `createFallbackStepChatResponder` of the ordered fallback: this module
 * composes them, merges their hooks into one state and opens generic sessions
 * over the result. It holds no `vscode`, no HTTP and no Tour model, and it
 * never runs a terminal connection command: it hands that plan to the host,
 * which presents it.
 */

/** One Agent Profile as the reader's surface displays it. */
export interface AgentProfileState {
  name: string;
  state: AgentAvailability["state"];
  /** The extra fact the state carries: the authentication methods' names, or the failure's reason. */
  detail?: string;
  /** True for the Agent Profile that answers right now. */
  selected: boolean;
  /** False for a profile the reader may not pick by hand: not installed here. */
  selectable: boolean;
  /** True when the reader's own connection request can connect this profile. */
  signIn: boolean;
}

/** Everything a surface paints about the reader's Agent Profiles. */
export interface AgentControllerState {
  /** The catalogue in rank order, with the availability the probes established. */
  agents: readonly AgentProfileState[];
  /** True once the initial Agent Probe settled: before that, no state is final. */
  settled: boolean;
  /** True when the probe settled and no Agent Profile can answer. */
  unavailable: boolean;
}

/** The terminal command one Agent Profile's authentication method declares. */
export type AgentTerminalConnection = Extract<AgentSignInPlan, { kind: "terminal" }>;

/** What the reader's connection request did. */
export type AgentConnectionResult =
  /** The profile is connected with a terminal command the host must present. */
  | { kind: "terminal"; plan: AgentTerminalConnection }
  /** The agent handled the authentication itself. */
  | { kind: "authenticated" }
  | { kind: "failed"; message: string }
  /** Nothing to connect: an unknown profile, no usable method, or an answer in flight. */
  | { kind: "ignored" };

/** The neutral streaming events of one message. */
export interface AgentSessionEvents {
  /** One chunk of the answer as it streams. */
  onTextChunk?(chunk: string): void;
  /** One chunk of the agent's reasoning as it streams. */
  onThoughtChunk?(chunk: string): void;
  /** A progress line of the conversation: connecting, failing over, waiting. */
  onActivity?(message: string): void;
  /** A tool call the agent starts or updates while answering. */
  onToolUse?(tool: StepChatToolUse): void;
  /** The settled answer of the message. */
  onDone?(answer: string): void;
  /** The message failed; its reason is also the rejection of the prompt. */
  onError?(message: string): void;
}

/** One message a surface sends to its session. */
export interface AgentSessionMessage {
  /** The text the agent receives. */
  text: string;
  /**
   * What the reader is looking at, transmitted with the message that opens a
   * session. A later message of the same session omits it: the ACP session is
   * the conversation (ADR 0042).
   */
  context?: StepChatContext;
  reference?: StepChatReference;
  /** The exchanges before this message, re-injected with it. */
  history?: readonly StepChatHistoryEntry[];
  /** The workspace this message runs in; the controller's workspace root when omitted. */
  workspaceRoot?: string;
}

/** The Model control's values and selection. */
export interface AgentSessionModels {
  /** The values the answering Agent Profile announces, groups flattened. */
  options: readonly AcpModelValue[];
  /** The model displayed: the agent's confirmed one, else the reader's choice, else the announced one. */
  model?: string;
}

/**
 * One conversation with the Agent Profile that answers: what the reading
 * surfaces prompt, cancel and close. The session owns no history and no step
 * isolation — its surface decides what each message carries — and no agent is
 * launched before its first message.
 */
export interface AgentSession {
  /**
   * The agent answering this conversation: the effective one once its session
   * handshake confirmed it, the preselected one before that, and undefined
   * when no profile can answer at all.
   */
  identity(): StepChatAgentIdentity | undefined;
  /** The Model control's values and selection, or undefined when no profile answers. */
  models(): AgentSessionModels | undefined;
  /** Sends one message and streams its neutral events; resolves with the settled answer. */
  prompt(message: AgentSessionMessage, events?: AgentSessionEvents): Promise<string>;
  /** Interrupts the message in flight: the next message opens a fresh agent process. */
  cancel(): void;
  /** Ends the conversation and releases its agent; a closed session prompts nothing. */
  close(): Promise<void>;
}

export interface AgentControllerOptions {
  /** The workspace the agents run in: every session's cwd, and the probe's. */
  workspaceRoot?: string;
  /** The Agent Selection to drive — the deterministic tests' scripted catalogue and probe. */
  selection?: AgentSelection;
  /** The Agent Catalogue to compose the selection from; the versioned one when omitted. */
  profiles?: readonly AgentProfile[];
  /** The Agent Probe; the bounded package probe (`probeAgentProfile`) when omitted. */
  probe?: AgentProbe;
  /**
   * The MCP server configurations relayed to every answering agent this
   * controller opens. The graphical CodeTour reader server is always excluded
   * (ticket #461) and every other server is preserved; absent, none relayed.
   */
  mcpServers?: readonly acp.McpServer[];
}

/**
 * The Agent Controller of one reading surface. Nothing it holds is shared with
 * another instance, and nothing outlives {@link AgentController.dispose}.
 */
export interface AgentController {
  /** The catalogue, its probed availability and whether anything can answer. */
  state(): AgentControllerState;
  /**
   * The Model control's values and selection, read from what the probe
   * established and what the reader chose — never from a session. A surface
   * that paints its state must be able to announce the models without opening
   * a conversation, so a plain read mutates nothing.
   */
  models(): AgentSessionModels | undefined;
  /**
   * Observes every change of the controller's state — a probe that settled, the
   * reader's selection, a degraded profile, a confirmed model. Returns the
   * unsubscribe.
   */
  onStateChanged(listener: (state: AgentControllerState) => void): () => void;
  /**
   * Probes the catalogue: sequentially in rank order, stopping at the first
   * available profile. Until it settles no state is final.
   */
  open(): Promise<void>;
  /** Re-probes the whole catalogue on the reader's request. */
  refresh(): Promise<void>;
  /** Probes the profiles still unverified, once — what opening the selector asks. */
  probeUnverified(): Promise<void>;
  /**
   * Connects one Agent Profile on the reader's own request. The package never
   * runs a terminal command: a terminal plan is handed to `present`, which the
   * host uses to show it in its own terminal, and only an agent-handled method
   * is called here. The profile alone is probed again afterwards.
   */
  connect(
    name: string,
    present: (plan: AgentTerminalConnection) => void
  ): Promise<AgentConnectionResult>;
  /**
   * Makes the reader's chosen Agent Profile answer from now on: the open
   * sessions release their agents and the next message opens a new one. A
   * choice that changes nothing, or one made while an answer streams, is
   * ignored.
   */
  chooseAgent(name: string): void;
  /**
   * Remembers the reader's model for the Agent Profile that answers and
   * applies it live to the open session, where only the agent's confirmation
   * makes it effective. Ignored while an answer streams.
   */
  chooseModel(value: string): Promise<void>;
  /** Opens a conversation with the agent that answers; no process starts before its first message. */
  openSession(): AgentSession;
  /** Releases every session and the probe state: nothing outlives the reading surface. */
  dispose(): Promise<void>;
}

/** The agent and model state of one session, as the controller computes it. */
function modelsOf(
  selection: AgentSelection,
  identity: StepChatAgentIdentity | undefined
): AgentSessionModels | undefined {
  const name = identity?.agent ?? selection.selectedProfile()?.profile.name;
  if (name === undefined) {
    return undefined;
  }
  return {
    options: [...selection.modelOptions(name)],
    model: identity?.model ?? selection.modelFor(name) ?? selection.announcedModel(name)
  };
}

/** The extra fact a profile's state carries, when it carries one. */
function availabilityDetail(availability: AgentAvailability): string | undefined {
  if (availability.state === "auth-required") {
    const names = availability.authMethods.map(method => method.name);
    return names.length ? names.join(", ") : undefined;
  }
  return availability.state === "connection-error" ? availability.reason : undefined;
}

class ControllerSession implements AgentSession {
  private responder: StepChatResponder;
  private closed = false;
  /** The one close promise, shared with a controller disposing concurrently. */
  private closing: Promise<void> | undefined;
  /** True while the message in flight was stopped by the reader. */
  private interrupted = false;

  constructor(private readonly controller: LivingAgentController) {
    this.responder = controller.composeResponder();
  }

  identity(): StepChatAgentIdentity | undefined {
    return this.responder.identity?.();
  }

  models(): AgentSessionModels | undefined {
    return this.controller.modelsOf(this.identity());
  }

  async prompt(
    message: AgentSessionMessage,
    events: AgentSessionEvents = {}
  ): Promise<string> {
    if (this.closed) {
      throw new Error("This conversation is closed.");
    }
    const responder = this.responder;
    this.interrupted = false;
    this.controller.beginMessage();
    try {
      const answer = await responder.answer(
        {
          question: message.text,
          context: message.context,
          reference: message.reference,
          history: [...(message.history ?? [])],
          workspaceRoot: message.workspaceRoot ?? this.controller.workspaceRoot
        },
        {
          onAnswerDelta: chunk => events.onTextChunk?.(chunk),
          onThoughtDelta: chunk => events.onThoughtChunk?.(chunk),
          onActivity: line => events.onActivity?.(line),
          onToolUse: tool => events.onToolUse?.(tool)
        }
      );
      events.onDone?.(answer);
      return answer;
    } catch (error) {
      // A message the reader stopped is reported as interrupted, whatever its
      // released transport said afterwards.
      const failure = this.interrupted ? new Error(INTERRUPTED_MESSAGE) : error;
      events.onError?.(messageOf(failure));
      throw failure;
    } finally {
      this.interrupted = false;
      this.controller.endMessage();
    }
  }

  cancel(): void {
    this.interrupted = true;
    this.responder.cancel?.();
  }

  close(): Promise<void> {
    if (this.closing) {
      return this.closing;
    }
    this.closed = true;
    this.closing = (async () => {
      try {
        await this.responder.dispose?.();
      } finally {
        // Keep the session visible to controller.dispose() until its actual
        // disposal settles; forgetting it earlier strands an in-flight close.
        this.controller.forget(this);
      }
    })();
    return this.closing;
  }

  /** The Agent Profile this conversation currently addresses, if any. */
  agent(): string | undefined {
    return this.identity()?.agent;
  }

  /** Requests a model change from the agent answering this conversation. */
  selectModel(value: string): Promise<void> {
    return Promise.resolve(this.responder.selectModel?.(value)).then(() => undefined);
  }

  /**
   * Releases the agent of this conversation on a change of agent: the next
   * message opens a session of the newly chosen profile.
   */
  reset(): void {
    const previous = this.responder;
    this.responder = this.controller.composeResponder();
    void previous.dispose?.();
  }
}

class LivingAgentController implements AgentController {
  readonly workspaceRoot: string;
  /** The MCP server configurations relayed to answering agents (guarded). */
  readonly mcpServers: readonly acp.McpServer[] | undefined;
  private readonly selection: AgentSelection;
  private readonly listeners = new Set<(state: AgentControllerState) => void>();
  private readonly sessions = new Set<ControllerSession>();
  /** The Agent Profile whose session last answered a message, while it still owns the conversation. */
  private answered: string | undefined;
  /** The number of messages in flight, across every session of this reader. */
  private messages = 0;
  private disposed = false;

  constructor(options: AgentControllerOptions) {
    this.workspaceRoot = options.workspaceRoot ?? "";
    this.mcpServers = options.mcpServers;
    this.selection =
      options.selection ??
      new AgentSelection({
        profiles: options.profiles,
        probe: options.probe ?? ((profile, cwd) => probeAgentProfile(profile, cwd))
      });
  }

  state(): AgentControllerState {
    return {
      agents: this.selection.profiles().map(view => ({
        name: view.profile.name,
        state: view.availability.state,
        detail: availabilityDetail(view.availability),
        selected: view.selected,
        selectable: isSelectable(view.availability),
        signIn:
          view.availability.state === "auth-required" &&
          signInPlan(view.availability.authMethods) !== undefined
      })),
      settled: this.selection.initialProbeSettled(),
      unavailable:
        this.selection.initialProbeSettled() &&
        this.selection.selectedProfile() === undefined
    };
  }

  models(): AgentSessionModels | undefined {
    return modelsOf(this.selection, undefined);
  }

  onStateChanged(listener: (state: AgentControllerState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async open(): Promise<void> {
    await this.selection.probeInitial(this.workspaceRoot);
    this.emit();
  }

  async refresh(): Promise<void> {
    await this.selection.refresh(this.workspaceRoot);
    this.emit();
  }

  async probeUnverified(): Promise<void> {
    await this.selection.probeUnverified(this.workspaceRoot);
    this.emit();
  }

  async connect(
    name: string,
    present: (plan: AgentTerminalConnection) => void
  ): Promise<AgentConnectionResult> {
    if (this.disposed || this.answering()) {
      return { kind: "ignored" };
    }
    const profile = this.selection.profile(name);
    const plan = signInPlan(this.selection.authMethods(name));
    if (!profile || !plan) {
      return { kind: "ignored" };
    }
    let result: AgentConnectionResult;
    if (plan.kind === "terminal") {
      // The package presents the plan and stops there: the command belongs to
      // the host's own terminal, and CodeTour types nothing into it.
      present(plan);
      result = { kind: "terminal", plan };
    } else {
      try {
        await authenticateAgentProfile(profile, this.workspaceRoot, plan.methodId);
        result = { kind: "authenticated" };
      } catch {
        // The reader's action failed: say so instead of pretending anything is
        // connected, and let the re-probe keep showing the real state.
        result = { kind: "failed", message: `Could not sign in to ${profile.name}.` };
      }
    }
    await this.selection.probeProfile(name, this.workspaceRoot);
    this.emit();
    return result;
  }

  chooseAgent(name: string): void {
    if (this.disposed || this.answering()) {
      return;
    }
    const before = this.selection.selectedProfile()?.profile.name;
    this.selection.select(name);
    if (this.selection.selectedProfile()?.profile.name === before) {
      return;
    }
    // The choice replaces the agent that answers: every open conversation
    // releases its session, and its history stays with the surface that owns it.
    this.answered = undefined;
    for (const session of this.sessions) {
      session.reset();
    }
    this.emit();
  }

  async chooseModel(value: string): Promise<void> {
    if (this.disposed || this.answering()) {
      return;
    }
    const name = this.answered ?? this.selection.selectedProfile()?.profile.name;
    if (name === undefined) {
      return;
    }
    const sessions = [...this.sessions].filter(session => session.agent() === name);
    if (sessions.length === 0) {
      this.selection.chooseModel(name, value);
    }
    for (const session of sessions) {
      await session.selectModel(value);
    }
    this.emit();
  }

  openSession(): AgentSession {
    const session = new ControllerSession(this);
    this.sessions.add(session);
    return session;
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.listeners.clear();
    const sessions = [...this.sessions];
    this.sessions.clear();
    await Promise.all(sessions.map(session => session.close()));
    this.selection.dispose();
  }

  /** Composes the responder of one conversation over the live Agent Selection. */
  composeResponder(): StepChatResponder {
    return createFallbackStepChatResponder(
      cwd => this.selection.candidates(cwd),
      {
        // Ticket #461: the relayed MCP configuration reaches every answering
        // agent through the guarded session seam (graphical reader excluded).
        mcpServers: this.mcpServers,
        // A message sent while the initial probe runs waits for it: it is
        // never handed to an Agent Profile this reader has not verified.
        whenReady: () => this.selection.whenInitialProbeSettled(),
        onConversationStarted: () => this.selection.hasConversationStarted(),
        // The profile whose session proved effective is the one the reader is
        // told about: an initial fall-through completes its slide here, while
        // an explicit choice stays the reader's.
        onAgentAnswered: name => {
          this.answered = name;
          this.selection.recordAnswer(name);
        },
        // A conversation failure degrades only the profile that failed: no
        // probe runs, and the other cached states stay.
        onProfileFailed: (name, reason) => {
          this.selection.degrade(name, reason);
          this.emit();
        },
        // Model identifiers belong to one agent: the reader's model choice is
        // remembered per Agent Profile and replayed on each session it opens.
        modelFor: name => ({
          modelFor: () => this.selection.modelFor(name),
          remember: value => this.selection.chooseModel(name, value),
          recordEffective: (value, offered) => {
            this.selection.recordEffective(name, value, offered);
            // The agent is the only source of truth for the model displayed: a
            // confirmed value repaints, even one the agent changed by itself.
            this.emit();
          }
        })
      }
    );
  }

  modelsOf(identity: StepChatAgentIdentity | undefined): AgentSessionModels | undefined {
    return modelsOf(this.selection, identity);
  }

  beginMessage(): void {
    this.messages++;
  }

  endMessage(): void {
    this.messages--;
  }

  forget(session: ControllerSession): void {
    this.sessions.delete(session);
  }

  /** True while any conversation of this reader streams an answer. */
  private answering(): boolean {
    return this.messages > 0;
  }

  private emit(): void {
    if (this.disposed) {
      return;
    }
    const state = this.state();
    for (const listener of [...this.listeners]) {
      listener(state);
    }
  }
}

const INTERRUPTED_MESSAGE = "The message was interrupted.";


/** One Agent Controller per reader: two instances share no state. */
export function createAgentController(
  options: AgentControllerOptions = {}
): AgentController {
  return new LivingAgentController(options);
}
