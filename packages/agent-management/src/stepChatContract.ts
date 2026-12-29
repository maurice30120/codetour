/**
 * The Tour Step Conversation contract shared by every reading surface.
 *
 * The extension chat and the standalone terminal reader both ask the same
 * responder for an answer to a question about the displayed Step. Keeping the
 * types and the failure class here — free of `vscode` — lets the CLI reuse the
 * ACP responder without bundling the extension API.
 */

import type { AcpModelSelector } from "./acpModelOptions";
import type { ComparisonIdentity } from "./comparisonIdentity";

/** A displayed comparison: one unified diff, with what it compares. */
export interface StepChatComparison extends ComparisonIdentity {
  // The complete unified diff the reader displays, created and deleted
  // files included (ADR 0043).
  text: string;
}

/** The step context captured for a question, faithful to the display. */
export type StepChatContext =
  | {
      available: true;
      // The tour's declared path for the step target, when it has one.
      path?: string;
      // The code sent for the step target: the Context Window of the code
      // the reader actually sees (ADR 0043).
      code: string;
      // What degraded while the context was built — an anchor that matched
      // nothing, a line out of bounds: displayed by the reader and reported
      // to the agent, never silently dropped.
      diagnostic?: string;
      description: string;
    }
  | {
      available: true;
      // The tour's declared path label of the compared files.
      path: string;
      // A diff step displays a comparison: its complete unified diff
      // travels, with the commits and paths it compares.
      diff: StepChatComparison;
      description: string;
    }
  | {
      // The step target is not currently displayed: it is reported as
      // such and never silently replaced by another file.
      available: false;
      path?: string;
      // Why the target cannot be shown — a binary file, a context over the
      // size limit, a missing file, an inaccessible commit, an invalid diff
      // reference — displayed by the reader and reported to the agent,
      // exactly as the available variant reports a degraded anchor. Absent
      // when nothing needs explaining.
      diagnostic?: string;
      // The comparison a diff step could not resolve, so the agent still
      // learns which commits and paths the reader was missing.
      comparison?: ComparisonIdentity;
      description: string;
    };

/** One question of a step conversation, with the raw answer of the responder. */
export interface StepChatHistoryEntry {
  question: string;
  answer: string;
}

/** A tool the agent executed while answering, as the chat displays it. */
export interface StepChatToolUse {
  toolCallId: string;
  // The tool kind, as the agent declared it (read, edit, execute, ...).
  kind?: string;
  // The call's latest status (pending, in_progress, completed, failed).
  status?: string;
  // The agent's own title for the call, in the agent's language.
  title?: string;
  // True when the kind is forbidden in a Tour Step Conversation: the
  // chat reports the call to the reader instead of hiding it.
  forbidden: boolean;
}

/**
 * The agent answering a Tour Step Conversation, as the reader is told it.
 *
 * Before any session exists the reader only has a preselected Agent Profile:
 * `effective` stays false until the session handshake confirms the profile
 * that actually answers.
 */
export interface StepChatAgentIdentity {
  /** The Agent Profile name, as the catalogue spells it. */
  agent: string;
  /** The effective model the agent confirmed, when it announces one. */
  model?: string;
  /** True once a session handshake confirmed this agent answers. */
  effective: boolean;
}

/**
 * The conversation's agent could not be launched or its connection broke;
 * the reader may retry with a new question, which relaunches the agent.
 */
export class StepChatAgentUnavailableError extends Error {}

/**
 * The agent ended its turn without a complete answer: the ACP stop reason is
 * anything but `end_turn` — a refusal, an exhausted token or turn budget, a
 * cancellation. The exchange is incomplete, so it must never settle as a
 * clean answer, never enter the history a later session replays, and its
 * session is released (spec #457, ticket #465 AC3: exclude incomplete or
 * failed exchanges and release on error).
 *
 * This is not a profile availability failure: the agent answered, and its
 * answer is incomplete. The diagnostic the agent streamed travels in the
 * message — classification reads the stop reason, never the text, and never
 * hides what the reader was shown.
 */
export class StepChatAnswerIncompleteError extends Error {
  constructor(
    /** The ACP stop reason the turn ended with. */
    readonly stopReason: string,
    message: string
  ) {
    super(message);
    this.name = "StepChatAnswerIncompleteError";
  }
}

/** Streaming callbacks for one step question's answer. */
export interface StepChatAnswerEvents {
  /**
   * Called for each answer chunk as it arrives from the responder; the
   * chat displays it immediately, before the answer is complete.
   */
  onAnswerDelta?(delta: string): void;
  onThoughtDelta?(delta: string): void;
  onActivity?(message: string): void;
  /**
   * Called each time the agent starts or updates a tool call: the chat
   * reports the forbidden ones to the reader as they happen, and keeps
   * them visible after the answer completes or is stopped.
   */
  onToolUse?(tool: StepChatToolUse): void;
  /**
   * Called once the session handshake confirms which agent answers, and
   * again whenever the effective model changes: each exchange keeps the
   * identity that produced it.
   */
  onAgentIdentity?(identity: StepChatAgentIdentity): void;
}

/** The code version captured by the reader and its ACP file view. */
export interface StepChatReference {
  provenance: string;
  readFile(absolutePath: string): Promise<string>;
}

/** What the responder receives for a question. */
export interface StepChatRequest {
  question: string;
  /**
   * The Step Context the question is grounded in, sent with the message that
   * opens a session (ADR 0042). A later message of the same session carries
   * neither context nor history: the ACP session already holds them.
   */
  context?: StepChatContext;
  reference?: StepChatReference;
  history: StepChatHistoryEntry[];
  /** The workspace root the tour lives in; the agent session's cwd. */
  workspaceRoot: string;
}

/**
 * The responder answering step questions: the ACP session layer over the
 * installed agent entry in production, injected by the deterministic tests
 * at the same seam.
 */
export interface StepChatResponder {
  answer(
    request: StepChatRequest,
    events?: StepChatAnswerEvents
  ): Promise<string> | string;
  /**
   * Interrupts the in-flight answer, if any. The late completion of a
   * cancelled answer is ignored by the chat.
   */
  cancel?(): void;
  /**
   * The agent answering right now: the effective one once a session
   * handshake confirmed it, the preselected one before that. Undefined when
   * no agent is known at all.
   */
  identity?(): StepChatAgentIdentity | undefined;
  /**
   * The model selector the agent announces right now, with the value it
   * confirms: undefined until a session announces one. The model selector is
   * the only source of the values a reader may pick (ADR 0033).
   */
  model?(): AcpModelSelector | undefined;
  /** Opens the session to discover models without prompting the agent. */
  prepareModels?(workspaceRoot: string): Promise<void>;
  /**
   * Requests a model change for the agent that answers: remembered for the
   * sessions still to open, and applied live on an open one. The change only
   * counts once the agent confirms it, which `identity()` then reports.
   */
  selectModel?(value: string): void | Promise<void>;
  /**
   * Releases the responder's agent resources; called when the reading
   * webview closes or the responder is replaced.
   */
  dispose?(): Promise<void> | void;
}
