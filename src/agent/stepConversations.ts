import { capturedProvenance } from "../core/codeProvenance";
import {
  StepChatAgentUnavailableError,
  type AgentSession,
  type AcpModelValue,
  type StepChatAgentIdentity,
  type StepChatContext,
  type StepChatReference,
  type StepChatHistoryEntry,
  type StepChatToolUse,
  messageOf
} from "codetour-agent-management";

/**
 * The Tour Step Conversation engine shared by every playback surface (ADR 0027,
 * ADR 0042).
 *
 * It owns the conversation lifecycle of one reader: a question is blocked
 * while its conversation's previous answer is in progress, the answer streams
 * into the pending exchange, only completed exchanges feed the Step Context,
 * a stop interrupts the in-flight answer and ignores its late completion, a
 * failure lands in the conversation without disturbing the reading, and a
 * change of step, Tour, agent, model, stop, error or crash releases the ACP
 * session and its child process.
 *
 * One ACP session answers a reader at a time, bound to the active Tour Step
 * and opened lazily at the first question. Its first message carries the Step
 * Context — description, code or diff, the step's completed exchanges in order
 * — and the question; every later message on the same session carries only
 * the question, because the ACP session is the conversation (ADR 0042).
 *
 * The agent stack is injected: the engine opens sessions through
 * {@link StepConversationAgents} and never knows a controller, a process or a
 * host. Each surface keeps only the way it paints the exchanges.
 */

/** One exchange of a conversation, as stored by the engine: raw, unpainted. */
export interface StepConversationExchange {
  question: string;
  // The raw answer: the streamed chunks while pending, the complete answer
  // once settled, the failure message once failed.
  answer: string;
  // The latest raw activity of the session, whatever its kind: an agent
  // activity message, the accumulated reasoning while thoughts stream, or
  // the line of an allowed tool call. The latest event wins.
  activity?: string;
  // The tool calls the agent reported while answering, forbidden ones
  // included, keyed by call and updated in place.
  toolUses: StepChatToolUse[];
  // The agent that produced this answer: the identity the session handshake
  // confirmed, or the preselection when no session could be opened.
  agent?: StepChatAgentIdentity;
  // What degraded while this question's Step Context was built — an anchor
  // that matched nothing, a line out of bounds. The reader displays it next
  // to the question it grounded, exactly as the prompt reports it to the
  // agent (ADR 0043).
  contextDiagnostic?: string;
  // True while the session is still answering this question.
  pending: boolean;
  // True when the reader stopped this answer, or left its step while it
  // streamed: its late completion must never overwrite the interrupted state.
  interrupted: boolean;
  failed: boolean;
}

/** A conversation with its response-in-progress state, unpainted. */
export interface StepConversationView {
  exchanges: StepConversationExchange[];
  // True while the conversation's latest question is still being answered:
  // new questions are blocked until it turns false.
  responding: boolean;
  capturedProvenance?: string;
}

interface StoredExchange {
  question: string;
  answer: string;
  activity?: string;
  // The accumulated reasoning, kept so a later activity message never
  // truncates the thoughts a subsequent delta restores.
  thought: string;
  tools: Map<string, StepChatToolUse>;
  agent?: StepChatAgentIdentity;
  contextDiagnostic?: string;
  pending: boolean;
  interrupted: boolean;
  failed: boolean;
}

export interface CapturedStepContext {
  context: StepChatContext;
  reference: StepChatReference;
}

/** What a question is grounded in: the displayed target and the workspace. */
export interface StepConversationGrounding {
  // Captures the step context faithful to the reader's display; the engine
  // awaits it, so a stop during the capture is honored. It is called only
  // for the message that opens a session (ADR 0042).
  context: () => StepChatContext | CapturedStepContext | Promise<StepChatContext | CapturedStepContext>;
  workspaceRoot: string;
}

/**
 * The agent stack of one reader, as the engine drives it: the one ACP session
 * it opens at a first question, and the reader's live model request. Nothing
 * here knows a Tour or a Step; nothing here survives the reader.
 */
export interface StepConversationAgents {
  /**
   * Opens one ACP conversation with the agent that answers. No process starts
   * before the session's first message, and the engine closes it on every
   * boundary it owns.
   */
  openSession(): AgentSession;
  /**
   * Requests one live model change on the open session (the Agent Controller's
   * `chooseModel`). A value the agent refuses releases the session, so the
   * next question opens a fresh one that replays the choice (ADR 0042).
   */
  selectModel?(value: string): Promise<void> | void;
}

/** The model control of the reader, as the engine reports it. */
export interface StepConversationModels {
  options: readonly AcpModelValue[];
  model?: string;
}

export class StepConversations {
  private agents?: StepConversationAgents;
  private lastIdentity?: StepChatAgentIdentity;
  private lastModels?: StepConversationModels;
  private readonly conversations = new Map<string, StoredExchange[]>();
  private readonly provenance = new Map<string, string>();
  /** The Tour Step the reader displays: the conversation a session is bound to. */
  private active?: string;
  /** The one ACP session of the reader, and the conversation it was opened for. */
  private session?: AgentSession;
  private sessionConversation?: string;
  /**
   * Bumped by every release of the session: the events and the settle of an
   * exchange the engine has left behind are ignored.
   */
  private epoch = 0;

  constructor(agents?: StepConversationAgents) {
    this.agents = agents;
  }

  /** Injects (or removes) the agent stack answering the questions. */
  setAgents(next?: StepConversationAgents): void {
    this.release();
    this.agents = next;
  }

  /** The conversation, with its response-in-progress state. */
  view(conversation: string): StepConversationView {
    const stored = this.conversations.get(conversation) ?? [];
    return {
      exchanges: stored.map(exchange => ({
        question: exchange.question,
        answer: exchange.answer,
        activity: exchange.activity,
        toolUses: [...exchange.tools.values()],
        agent: exchange.agent,
        contextDiagnostic: exchange.contextDiagnostic,
        pending: exchange.pending,
        interrupted: exchange.interrupted,
        failed: exchange.failed
      })),
      responding: stored.some(exchange => exchange.pending),
      ...(this.provenance.has(conversation) ? { capturedProvenance: this.provenance.get(conversation) } : {})
    };
  }

  /**
   * True while any conversation's answer is still streaming: the engine's one
   * flow guard, which every surface consults through {@link agentChanged} and
   * {@link selectModel} instead of reimplementing it.
   */
  hasAnswerInFlight(): boolean {
    for (const stored of this.conversations.values()) {
      if (stored.some(exchange => exchange.pending)) return true;
    }
    return false;
  }

  /**
   * True once any conversation of the reader holds an exchange: what a surface
   * offers to clear, and the only thing clearing removes.
   */
  hasConversations(): boolean {
    for (const stored of this.conversations.values()) {
      if (stored.length > 0) return true;
    }
    return false;
  }

  /**
   * Binds the engine to the Tour Step the reader displays. Navigating to the
   * step that is already active creates nothing; another step or Tour
   * interrupts the answer in flight and releases the session and its child
   * process (ADR 0042). No session is opened here: the next question does.
   */
  activate(conversation: string): void {
    if (this.active === conversation) return;
    this.active = conversation;
    if (this.session !== undefined && this.sessionConversation !== conversation) {
      this.release();
    }
  }

  /**
   * Binds the engine to no Tour Step: the selected Tour disappeared or the
   * workspace has no Tours left. This is a reading boundary too, so any answer
   * in flight is interrupted and the open session and its child are released;
   * the stored Step Conversations stay available if a Tour returns (ADR 0042).
   * No session is opened here.
   */
  deactivate(): void {
    if (this.active === undefined && this.session === undefined) return;
    this.active = undefined;
    this.release();
  }

  /**
   * The agent the reader's open session proved effective, or the preselection
   * before any session: what a painter names as the answering agent. Undefined
   * before the reader asked anything.
   */
  identity(): StepChatAgentIdentity | undefined {
    return this.session?.identity() ?? this.lastIdentity;
  }

  /** The model control's values and selection of the open session, if any. */
  models(): StepConversationModels | undefined {
    return this.session?.models() ?? this.lastModels;
  }

  /** Whether the reader's agent stack accepts a model change at all. */
  get canSelectModel(): boolean {
    return this.agents?.selectModel !== undefined;
  }

  /**
   * Requests one model change from the agent that answers: the agent applies
   * it live and keeps the session. A value it refuses releases the session, so
   * the next question opens a fresh one that replays the choice (ADR 0042).
   *
   * A change asked while an answer streams is ignored: the engine owns this
   * guard, so no surface can interrupt a response by changing the model.
   */
  async selectModel(value: string): Promise<void> {
    if (this.hasAnswerInFlight()) {
      return;
    }
    await this.agents?.selectModel?.(value);
    const session = this.session;
    if (session && session.models()?.model !== value) {
      const identity = session.identity();
      const models = session.models();
      this.release();
      this.lastIdentity = identity;
      this.lastModels = models;
    }
  }

  /**
   * The reader chose another Agent Profile: the session it proved is released
   * and its history stays (ADR 0042). The next question opens a session of the
   * newly chosen agent, with the Step Context and the completed exchanges.
   *
   * A change asked while an answer streams is ignored: the engine owns this
   * guard, so a reader's choice never interrupts a response (spec #383).
   */
  agentChanged(): void {
    if (this.hasAnswerInFlight()) {
      return;
    }
    this.release();
  }

  /**
   * Asks the conversation's question and records the exchange, resolving once
   * the answer settles.
   *
   * The first question of a step opens the reader's ACP session; its message
   * carries the Step Context and the step's completed exchanges, then the
   * question. Any later question on that step sends only the question: the
   * session already holds the conversation (ADR 0042). The answer streams
   * through `onUpdate` while the exchange is pending, and a question asked
   * while the conversation's previous answer is still in progress is blocked:
   * it never reaches the session and never enters the conversation.
   */
  async ask(
    conversation: string,
    question: string,
    grounding: StepConversationGrounding,
    onUpdate?: () => void
  ): Promise<StepConversationView> {
    this.activate(conversation);
    const stored = this.conversations.get(conversation) ?? [];
    const text = question.trim();
    // A new question cannot be sent while the previous answer is in
    // progress: it never reaches the session.
    if (stored.some(exchange => exchange.pending) || !text) {
      return this.view(conversation);
    }

    // Only the exchanges that completed feed the Step Context: a failed or
    // interrupted one never did.
    const history: StepChatHistoryEntry[] = stored
      .filter(exchange => !exchange.failed && !exchange.pending && !exchange.interrupted)
      .map(exchange => ({ question: exchange.question, answer: exchange.answer }));

    // The question appears immediately with the response-in-progress
    // state, before any answer text arrives.
    const exchange: StoredExchange = {
      question: text,
      answer: "",
      thought: "",
      activity: undefined,
      tools: new Map(),
      pending: true,
      interrupted: false,
      failed: false
    };
    stored.push(exchange);
    this.conversations.set(conversation, stored);
    onUpdate?.();

    // The late completion of a stopped exchange is ignored: it never
    // overwrites the interrupted state the reader already sees.
    let identity: StepChatAgentIdentity | undefined;
    const settle = (answer: string, failed: boolean): void => {
      if (exchange.interrupted) {
        return;
      }
      exchange.answer = answer;
      exchange.failed = failed;
      exchange.pending = false;
      // A failed launch never announced an identity: the agent it tried is
      // recorded as preselected, never as the one that answered.
      exchange.agent ??= identity ?? this.session?.identity();
    };

    if (!this.agents) {
      settle("This step's responder is not available. Tour reading stays usable.", true);
      return this.view(conversation);
    }

    // The session opens at the first question of a step, and only then: the
    // message that opens it is the one that carries the Step Context.
    let opening = false;
    if (this.session === undefined || this.sessionConversation !== conversation) {
      this.release(conversation);
      this.session = this.agents.openSession();
      this.sessionConversation = conversation;
      opening = true;
    }
    const session = this.session;
    const attempt = this.epoch;
    // A released exchange — a stop, another step — receives nothing more.
    const live = (): boolean =>
      this.epoch === attempt && exchange.pending && !exchange.interrupted;
    const reportIdentity = (): void => {
      identity = session.identity() ?? identity;
      exchange.agent = identity ?? exchange.agent;
    };

    try {
      // The Step Context is captured once, for the message that opens the
      // session; a stop during the capture is honored and never prompts.
      let context: StepChatContext | undefined;
      let reference: StepChatReference | undefined;
      if (opening) {
        const captured = await grounding.context();
        context = "reference" in captured ? captured.context : captured;
        reference = "reference" in captured ? captured.reference : undefined;
        if (!live()) {
          return this.view(conversation);
        }
        if (reference) {
          this.provenance.set(conversation, capturedProvenance(reference.provenance));
        }
        // A resolution that had to degrade, or a target that cannot be shown
        // at all — an unavailable comparison included — is part of what the
        // question was grounded in: it stays with the exchange, displayed
        // like the agent was told (ADR 0043). A displayed comparison is
        // complete by construction, so it carries no diagnostic.
        exchange.contextDiagnostic =
          "diff" in context ? undefined : context.diagnostic;
      }

      const answer = await session.prompt(
        opening
          ? {
              text,
              context,
              ...(reference ? { reference } : {}),
              history,
              workspaceRoot: grounding.workspaceRoot
            }
          : { text },
        {
          onTextChunk: chunk => {
            if (!live()) return;
            exchange.answer += chunk;
            reportIdentity();
            onUpdate?.();
          },
          onThoughtChunk: chunk => {
            if (!live()) return;
            exchange.thought += chunk;
            exchange.activity = exchange.thought;
            reportIdentity();
            onUpdate?.();
          },
          onActivity: message => {
            if (!live()) return;
            exchange.activity = message;
            reportIdentity();
            onUpdate?.();
          },
          onToolUse: tool => {
            if (!live()) return;
            exchange.tools.set(tool.toolCallId, tool);
            // An allowed tool call is a plain line of model activity,
            // reported live; a forbidden one is reported by the painters.
            if (!tool.forbidden) {
              exchange.activity = `${tool.title ?? tool.kind ?? "Tool"} (${tool.status ?? "in progress"})`;
            }
            reportIdentity();
            onUpdate?.();
          }
        }
      );
      if (!live()) {
        return this.view(conversation);
      }
      settle(answer, false);
    } catch (error) {
      if (!live()) {
        return this.view(conversation);
      }
      // Any error releases the session and its child: the next question
      // opens a fresh one and the Step Context and history are restored
      // (ADR 0042).
      identity = session.identity() ?? identity;
      // The failing exchange is settled below as a failure, not abandoned:
      // the release must not mark it interrupted.
      this.release(conversation);
      const reason = messageOf(error);
      if (error instanceof StepChatAgentUnavailableError) {
        settle(
          `${reason} A new question will restart the agent; tour reading stays usable.`,
          true
        );
      } else {
        settle(
          `The answer to this question failed (${reason}). Tour reading stays usable.`,
          true
        );
      }
    }

    return this.view(conversation);
  }

  /**
   * Interrupts the conversation's answer in flight: the stopped exchange
   * keeps whatever already streamed, marked as interrupted, and the late
   * completion of the cancelled answer is ignored. The session is closed and
   * its child released, so the agent and the reader's history stay identical
   * (ADR 0042). A new question opens a fresh session without the interrupted
   * exchange. Stopping with no answer in flight changes nothing.
   */
  stop(conversation: string): StepConversationView {
    const stored = this.conversations.get(conversation) ?? [];
    const exchange = [...stored].reverse().find(candidate => candidate.pending);
    if (!exchange) {
      return this.view(conversation);
    }

    const session = this.session;
    // The session cancels its in-flight turn before its child is released.
    try {
      session?.cancel();
    } catch {
      // Stopping must never disturb the reader.
    }
    // The release marks the stopped answer interrupted, once: it keeps its
    // streamed part and the late completion of the cancelled answer is
    // ignored.
    this.release();

    return this.view(conversation);
  }

  /** Forgets every conversation and releases the session's child process. */
  clear(): void {
    this.conversations.clear();
    this.provenance.clear();
    // The agent stack stays registered: a future question opens a session
    // lazily.
    this.release();
  }

  /**
   * The reading session is over: the session is released, and the returned
   * promise settles once its child process is, so the caller can rely on no
   * agent process outliving the reader.
   */
  async dispose(): Promise<void> {
    this.agents = undefined;
    const session = this.session;
    this.session = undefined;
    this.sessionConversation = undefined;
    this.epoch++;
    await session?.close().catch(() => undefined);
  }

  /**
   * Releases the session and its child process: nothing of it answers the
   * reader afterwards, and its late events are ignored.
   */
  private release(opening?: string): void {
    this.lastIdentity = undefined;
    this.lastModels = undefined;
    const session = this.session;
    this.session = undefined;
    this.sessionConversation = undefined;
    this.epoch++;
    // An answer still in flight belongs to the session being released: it is
    // over as far as the reader is concerned, and keeps only what streamed.
    // Leaving it pending would show a response in progress that nothing can
    // ever complete.
    for (const [conversation, exchanges] of this.conversations) {
      // The question that causes the release is about to open the new
      // session: it is not the answer being abandoned.
      if (conversation === opening) continue;
      for (const exchange of exchanges) {
        if (exchange.pending) {
          exchange.pending = false;
          exchange.interrupted = true;
        }
      }
    }
    if (session) {
      void session.close().catch(() => undefined);
    }
  }
}
