import type { CodeTour } from "../../store";
import { StepConversations, type StepConversationExchange } from "../../agent/stepConversations";
import type {
  AcpModelSelector,
  StepChatAgentIdentity
} from "codetour-agent-management";
import { buildStepChatContext } from "../stepChatSupport";
import type { ConversationResponder, StepContextResolver } from "./collaborators";

export interface TourStepConversationOptions {
  tour: CodeTour;
  root: string;
  responder: ConversationResponder | undefined;
  resolveStepContext: StepContextResolver;
  /** Notified after every exchange update, so the adapter repaints the panel. */
  onChange?: () => void;
}

/**
 * The reader's Tour Step Conversation (ADR 0023): per-Step exchanges kept in
 * memory until the Tour ends. The lifecycle itself — the store, the blocking
 * of a question while its conversation's previous answer is in progress, the
 * follow-up history of completed exchanges, the interruption of an answer in
 * flight with its late completion ignored, the failure messages and the
 * release of the responder's agent resources — lives in the shared
 * `StepConversations` store above the responder seam, exactly as in the
 * extension's conversation view (ADR 0027). This module keeps only what grounds a
 * question in the Step the reader displays.
 */
export class TourStepConversation {
  private readonly store = new StepConversations();

  constructor(private readonly options: TourStepConversationOptions) {
    const responder = options.responder;
    if (responder) {
      // The reader's port provides the agent stack; the engine owns the one
      // ACP session, opened at the first question of a Step (ADR 0042).
      this.store.setAgents({
        openSession: () => responder.openSession(),
        selectModel: value => responder.selectModel?.(value)
      });
    }
  }

  /**
   * Whether an Agent Profile can answer questions. A wired responder whose
   * probe settled with nothing installed leaves the reader without one: the
   * panel then explains itself instead of offering a conversation nobody
   * serves (spec #93).
   */
  get hasResponder(): boolean {
    return this.options.responder !== undefined && !this.options.responder.unavailable?.();
  }

  /**
   * The connection the reader must run itself, with the exact command to
   * copy: the plan a terminal method declared, or the failure of the reader's
   * own request. Undefined when there is nothing to do.
   */
  get connectionNotice(): string | undefined {
    return this.options.responder?.notice?.();
  }

  /**
   * The agent answering right now, for the status line and the role line:
   * the effective Agent Profile and model once a handshake confirmed them,
   * the preselection before that.
   */
  get agentIdentity(): StepChatAgentIdentity | undefined {
    // The open conversation's session names the agent its handshake proved
    // effective; before any question, the reader's agent stack names the
    // preselection.
    return this.store.identity() ?? this.options.responder?.identity?.();
  }

  /**
   * The model selector the answering agent announces right now, with the model
   * it confirms: undefined until the answering Agent Profile announces one, so
   * the model picker never lists values no agent offered (ADR 0033, ticket
   * #266). It travels through the store, the conversation's owner, exactly
   * like the identity.
   */
  get announcedModel(): AcpModelSelector | undefined {
    // The open conversation's session announces the models the answering
    // agent holds; before any question, the agent stack's own view answers.
    const models = this.store.models();
    if (!models?.model && !models?.options.length) {
      return this.options.responder?.model?.();
    }
    const port = this.options.responder?.model?.();
    return {
      optionId: port?.optionId ?? "model",
      value: models.model ?? "",
      values: [...models.options]
    };
  }

  /** Whether the responder accepts a model change at all (ticket #266). */
  get canSelectModel(): boolean {
    return this.options.responder?.selectModel !== undefined;
  }

  get agentNames(): readonly string[] {
    return this.options.responder?.agentNames ?? [];
  }

  get canRefreshAgents(): boolean {
    return this.options.responder?.refreshAgents !== undefined;
  }

  refreshAgents(): Promise<void> | undefined {
    return this.options.responder?.refreshAgents?.();
  }

  /** True once any conversation of the reader holds an exchange. */
  get hasConversations(): boolean {
    return this.store.hasConversations();
  }

  /**
   * Clears every conversation of the reader through the engine, which also
   * releases the active ACP session and its child process (spec #383, ADR 0042).
   * The next question opens a session with a complete Step Context and no
   * history.
   */
  clear(): void {
    this.store.clear();
    this.options.onChange?.();
  }

  selectAgent(name: string): Promise<void> | undefined {
    const selected = this.options.responder?.selectAgent?.(name);
    // The reader's choice replaces the agent that answers: the conversation's
    // session is released and its history stays (ADR 0042).
    this.store.agentChanged();
    return selected;
  }

  /**
   * Settles the agent state the pickers list: the profiles' availability and
   * the models the answering one announces. Undefined when the responder has
   * nothing to settle (an injected fake).
   */
  settle(): Promise<void> | undefined {
    return this.options.responder?.settle?.();
  }

  /**
   * Requests one model change from the answering agent: the request counts
   * only once the agent confirms it, which `announcedModel` then reports.
   */
  selectModel(value: string): Promise<void> | void {
    return this.store.selectModel(value);
  }

  /** The Step's exchanges, raw and unpainted, straight from the shared store. */
  exchangesFor(step: number): readonly StepConversationExchange[] {
    return this.store.view(String(step)).exchanges;
  }

  capturedProvenance(step: number): string | undefined {
    return this.store.view(String(step)).capturedProvenance;
  }

  /** True while the Step's previous answer is still streaming. */
  isResponding(step: number): boolean {
    return this.store.view(String(step)).responding;
  }

  /**
   * Binds the conversation to the Step the reader displays: navigating to the
   * Step that is already active creates nothing, another Step releases the
   * session and its child (ADR 0042).
   */
  activate(step: number): void {
    this.store.activate(String(step));
  }

  /**
   * Ask one Step's question. The store owns the lifecycle: the question
   * appears immediately as a pending exchange, a question asked while the
   * Step's previous answer is still in progress never reaches the responder,
   * and the answer streams into the exchange through `onChange`. Nothing
   * happens for a missing Step.
   */
  ask(step: number, question: string): Promise<void> {
    const { tour, root, resolveStepContext, onChange } = this.options;
    const stepData = tour.steps[step];
    if (!stepData) return Promise.resolve();
    // The grounding context is built once, at question time, from the Step
    // the reader sees — captured faithfully to the display (ADR 0019).
    return this.store.ask(
      String(step),
      question,
      {
        context: () => {
          const displayed = resolveStepContext(root, tour, stepData);
          const context = buildStepChatContext(stepData, displayed);
          return displayed.provenance && displayed.readFile
            ? { context, reference: { provenance: displayed.provenance, readFile: displayed.readFile } }
            : context;
        },
        workspaceRoot: root
      },
      onChange
    ).then(() => undefined);
  }

  /**
   * Interrupt the Step's answer in flight: the stopped exchange keeps
   * whatever already streamed, marked interrupted, and its late completion
   * is ignored. A new question is accepted immediately. Stopping with no
   * answer in flight changes nothing (ADR 0027).
   */
  stop(step: number): void {
    this.store.stop(String(step));
    this.options.onChange?.();
  }

  /**
   * Release the responder's agent resources through the store; the session
   * is over, and the promise settles once those resources are released.
   */
  async dispose(): Promise<void> {
    // The engine closes the conversation's session and waits for its child to
    // be released; the port then releases the agent stack itself.
    await this.store.dispose();
    await this.options.responder?.dispose?.();
  }
}
