import type {
  AcpModelSelector,
  StepChatAgentIdentity,
  StepChatAnswerEvents,
  StepChatRequest
} from "codetour-agent-management";
import type { CodeTour, CodeTourStep } from "../../store";
import type { ReadonlyStepContext } from "../stepContext";

/**
 * The collaborators the reading module depends on, injected from the
 * composition root (spec #93). The reader only ever sees these interfaces —
 * never a process, a DOM or a terminal — so its tests replace each one with
 * a fake at the module boundary and stay in-process.
 */

/**
 * The agent answering Tour Step Conversation questions (ADR 0023, ADR 0027):
 * the Agent Controller of `codetour-agent-management` in production — its
 * probe, its selection and its fallback over the catalogue — adapted by the
 * composition root. The reader only sees this port; the conversation
 * lifecycle lives in the shared `StepConversations` store above the seam.
 */
export interface ConversationResponder {
  /**
   * The agent answering right now: the effective Agent Profile once a
   * session handshake confirmed it, the preselected one after the Agent
   * Probe settled, nothing before that. The reader's role line and status
   * line paint this, so a preselection is never presented as the agent that
   * answered.
   */
  identity?(): StepChatAgentIdentity | undefined;
  /**
   * The Agent Profiles the reader may pick by hand, in rank order: the
   * catalogue's profiles installed on this machine. Read live, so a probe
   * that settles after the reader opened retracts a profile it did not find.
   * A profile that is present but still unverified is listed: a slow start
   * does not prove an agent broken (ADR 0033).
   */
  agentNames?: readonly string[];
  /**
   * Makes the picked Agent Profile answer, and connects it when it announces
   * a connection method of its own: the reader's own request, never an
   * automatic switch. The terminal presents a terminal method's command, it
   * never runs it.
   */
  selectAgent?(name: string): Promise<void>;
  /**
   * True once the probe settled and no Agent Profile can answer: the reader
   * then paints the no-agent guidance instead of an idle conversation. False
   * while the probe runs, since no state is final before it settles.
   */
  unavailable?(): boolean;
  /**
   * The connection the reader must run itself, with the exact command to
   * copy, or the failure of its own connection request. Undefined when the
   * reader has nothing to do.
   */
  notice?(): string | undefined;
  /**
   * The agent selector's work: probes the profiles still unverified, once —
   * exactly what opening the VS Code selector asks, so both hosts fall
   * through the same candidates (ADR 0033).
   */
  prepareAgents?(): Promise<void>;
  /**
   * The model picker's work: makes the answering Agent Profile's models known
   * — its probe's announcement, or a session handshake — without prompting
   * the agent for an answer.
   */
  prepareModels?(): Promise<void>;
  /**
   * The model selector the answering agent announces right now, with the
   * model it confirms: undefined when it announces no model at all, which is
   * what the picker's explicit `agent-managed model` notice reports.
   */
  model?(): AcpModelSelector | undefined;
  /**
   * Requests a model change for the agent that answers: remembered for the
   * sessions still to open and applied live on an open one. The change only
   * counts once the agent confirms it, which {@link model} then reports.
   */
  selectModel?(value: string): void | Promise<void>;
  answer(request: StepChatRequest, events?: StepChatAnswerEvents): Promise<string> | string;
  /**
   * Interrupts the in-flight answer, if any; the store's stop calls it and
   * the cancelled answer's late completion is ignored (ADR 0027).
   */
  cancel?(): void;
  /** Release the responder's agent resources; the session is over. */
  dispose?(): Promise<void> | void;
}

/**
 * Renders one Step's description to sanitized HTML. Async by nature
 * (diagram rasterization, image reading) — the await that makes the render
 * pipeline versioned. Injected so tests control latency and failures.
 */
export type DescriptionRenderer = (
  tour: CodeTour,
  index: number,
  /** The text width the description may occupy, diagram art included. */
  width: number
) => Promise<string>;

/**
 * Resolves the readonly context of one Step: the code, the diff or the
 * diagnostic the reader displays. Injected so tests never run Git.
 */
export type StepContextResolver = (
  root: string,
  tour: CodeTour,
  step: CodeTourStep
) => ReadonlyStepContext;

/** Reads one file as it exists at a commit, for grounding diff questions. */
export type CommitFileReader = (ref: string, file: string) => string | undefined;
