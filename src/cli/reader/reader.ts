import type { OpenInVsCodeInvoker } from "../openInVscode";
import {
  messageOf,
  type AcpModelValue,
  type StepChatAgentIdentity
} from "codetour-agent-management";
import type { FrozenTourRefs } from "../../core/codeProvenance";
import {
  freezeReadonlyTourRefs, resolveReadonlyStepContext, tourCodeProvenance,
  type ReadonlyStepContext
} from "../stepContext";
import { describeDisplayedStep } from "../displayedStep";
import { renderTerminalDescription } from "../terminalContent";
import { railWindow, terminalLayout, type TerminalLayout } from "../terminalLayout";
import type { CodeTour, CodeTourStep } from "../../store";
import type { NarrationController } from "../narration/NarrationController";
import type {
  ConversationResponder,
  DescriptionRenderer,
  StepContextResolver
} from "./collaborators";
import { TourStepConversation } from "./conversation";
import { NarrationPolicy, type NarrationStep } from "./narrationPolicy";
import { translateKey, type ReaderKeyEvent } from "./readerInput";
import { exchangesLabel, statusLine } from "./statusLine";
import type {
  ConversationState,
  ReaderComposer,
  ReaderExtents,
  ReaderFatal,
  ReaderPicker,
  ReaderRailItem,
  ReaderRailWindow,
  ReaderSourceSection,
  ReaderViewModel
} from "./viewModel";

/**
 * The reading interface of the terminal Tour reader (spec #93). Every call
 * yields the updated view model: logical, structured reading state with no
 * DOM and no terminal cells. The rendering adapter paints the view model,
 * translates its key events into {@link ReaderKeyEvent}s and reports the
 * measured Step-box extents back through {@link TourReader.onExtentsMeasured}.
 */
export interface TourReader {
  getState(): ReaderViewModel;
  /** The initial render, or the empty-Tour presentation when there is no Step. */
  open(): Promise<void>;
  /** Move to a Step; the render is versioned and commits asynchronously. */
  navigateTo(step: number): ReaderViewModel;
  /** Handle one key input: ask-mode capture included. */
  pressKey(event: ReaderKeyEvent): ReaderViewModel;
  /**
   * Whether the reader consumes `event`: the adapter asks before its
   * preventDefault and forwards only consumed keys to {@link pressKey}.
   * Both run the same reader-side translation, once (spec #93).
   */
  wouldConsume(event: ReaderKeyEvent): boolean;
  /** A geometry change: re-render and restore the clamped scroll offset. */
  resize(columns: number, rows: number): ReaderViewModel;
  /** The unmodified-`v` voice toggle (ADR 0026). */
  toggleVoice(): ReaderViewModel;
  /** Ask the active Step's question; one answer in flight at a time. */
  ask(question: string): Promise<void>;
  /** The adapter's measured Step-box extents, after each paint. */
  onExtentsMeasured(extents: ReaderExtents): void;
  /** The session is over: ignore every further input and release the collaborators. */
  close(): Promise<void>;
}

export interface ReaderOptions {
  tour: CodeTour;
  root: string;
  /** Initial terminal width in columns; the adapter reports the real geometry. */
  columns?: number;
  /** Initial terminal height in rows. */
  rows?: number;
  /**
   * The narration controller — the speech engine seam (ADR 0026), composed
   * over the system speech by the entry point and handed to the reader. The
   * reader keeps only the policy; the controller owns the engine's enabled
   * state, its race protection and its disposal.
   */
  speech: NarrationController;
  /** The agent answering Tour Step Conversation questions; none by default. */
  responder?: ConversationResponder;
  /** The description renderer; the pure terminal content module by default. */
  descriptionRenderer?: DescriptionRenderer;
  /** The Step context resolver; the pure step context module by default. */
  resolveStepContext?: StepContextResolver;
  /**
   * The Open-in-VS Code collaborator (ticket #244): composed by the entry
   * point over the decision module (`src/cli/openInVsCode.ts`), it receives
   * the view model's facts — the Tour identity, the workspace root and the
   * active Step — and never blocks the reading; its failure lands on the
   * status line as an `openWarning`.
   */
  openInVsCode?: OpenInVsCodeInvoker;
  /**
   * Notified after every view-model change the adapter must paint — render
   * commits, key inputs, streaming exchange updates, narration warnings.
   * A navigation keypress notifies nothing until its render commits, exactly
   * as the reader's screen always behaved.
   */
  onViewChange?: () => void;
}

/** Rows the reader's own chrome takes before the rail can paint an item. */
const RAIL_CHROME_ROWS = 6;

export function createReader(options: ReaderOptions): TourReader {
  return new TerminalReader(options);
}

/**
 * The reading state machine: navigation targets are synchronous, displays
 * are versioned commits, and the view model is assembled from live state on
 * every call. Nothing here touches the DOM, the terminal or a process.
 */
class TerminalReader implements TourReader {
  private readonly tour: CodeTour;
  private readonly root: string;
  private readonly descriptionRenderer: DescriptionRenderer;
  private readonly resolveStepContext: StepContextResolver;
  private readonly tourRefs: FrozenTourRefs | undefined;
  private readonly narration: NarrationPolicy;
  private readonly conversation: TourStepConversation;
  private readonly openInVsCode: OpenInVsCodeInvoker | undefined;
  /** The latest nonblocking Open-in-VS Code failure, cleared by a later success. */
  private openWarning: string | undefined;
  /**
   * The latest model change the agent did not adopt, with the model it
   * confirmed when the request failed: a later confirmation clears it, whether
   * the reader asked for it or the agent reported its own change (ADR 0036).
   */
  private modelWarning: { message: string; confirmed: string | undefined } | undefined;
  /** The latest model request; a question waits for its confirmation. */
  private modelSelection: Promise<void> | undefined;

  private layout: TerminalLayout;
  private terminalRows: number;

  private current = 0;
  private displayedStep = -1;
  private version = 0;
  private inFlight = 0;
  private finished = false;
  private fatalValue: ReaderFatal | undefined;

  /** The content of the last committed render; a failed or superseded render changes nothing. */
  private painted = {
    tourTitle: "",
    context: undefined as ReadonlyStepContext | undefined,
    /** The committed Code Provenance: the displayed Step's, or the Tour's own. */
    provenance: undefined as string | undefined,
    stepCount: { index: 0, count: 0 },
    emptyMessage: undefined as string | undefined,
    anchor: { target: "", diff: false },
    stepTitle: "",
    descriptionHtml: "",
    source: undefined as ReaderSourceSection | undefined,
    note: undefined as string | undefined
  };

  private asking = false;
  private draft = "";
  /**
   * The open model picker and its highlighted row (ticket #266); undefined
   * while it is closed. It owns the keyboard until it closes.
   */
  private picker:
    | { kind: "agent"; selected: number; notice?: string }
    | { kind: "model"; selected: number | undefined; notice?: string }
    | undefined;

  private stepScrollTop = 0;
  private stepViewportRows = 0;
  private stepContentRows = 0;
  /** The offset a resize render must restore, stamped with its render request. */
  private pendingScrollRestore: { request: number; scrollTop: number } | undefined;

  private conversationScrollTop = 0;
  private conversationViewportRows = 0;
  private conversationContentRows = 0;
  /** The single disposal promise, returned to every caller of close(). */
  private closing: Promise<void> | undefined;
  private readonly onViewChange: (() => void) | undefined;

  constructor(options: ReaderOptions) {
    this.tour = options.tour;
    this.root = options.root;
    this.layout = terminalLayout(options.columns ?? 80);
    this.terminalRows = options.rows ?? 24;
    this.descriptionRenderer = options.descriptionRenderer ??
      ((tour, index, width) => renderTerminalDescription(tour, index, this.root, { width }));
    const refs = options.resolveStepContext ? undefined : freezeReadonlyTourRefs(this.root, this.tour);
    this.tourRefs = refs;
    this.resolveStepContext = options.resolveStepContext ??
      ((root, tour, step) => resolveReadonlyStepContext(root, tour, step, refs));
    this.openInVsCode = options.openInVsCode;
    this.onViewChange = options.onViewChange;
    this.narration = new NarrationPolicy(
      options.speech,
      () => this.notify()
    );
    this.conversation = new TourStepConversation({
      tour: options.tour,
      root: options.root,
      responder: options.responder,
      resolveStepContext: (root, tour, step) =>
        this.displayedStep === this.current && this.painted.context
          ? this.painted.context
          : this.resolveStepContext(root, tour, step),
      onChange: () => this.notify()
    });
  }

  /**
   * The nonblocking Open-in-VS Code invocation (ticket #244): the request
   * carries the view model's facts; the reading continues while the
   * opening runs, and its outcome replaces any previous one on the status
   * line.
   */
  private requestOpenInVsCode(): void {
    if (!this.openInVsCode) return;
    const invoker = this.openInVsCode;
    invoker({
      tourId: this.tour.id,
      workspaceRoot: this.root,
      step: this.current
    }).then(
      () => {
        this.openWarning = undefined;
        this.notify();
      },
      (error: unknown) => {
        this.openWarning = "vscode: " + messageOf(error);
        this.notify();
      }
    );
  }

  /** The adapter's paint trigger: called after every mutation it must paint. */
  private notify(): void {
    this.onViewChange?.();
  }

  getState(): ReaderViewModel {
    this.reconcileModelWarning();
    const suggestions = this.tour.steps[this.current]?.questions ?? [];
    const exchanges = this.conversation.exchangesFor(this.current);
    const responding = this.conversation.isResponding(this.current);
    const hasResponder = this.conversation.hasResponder;
    // The agent answering right now, painted by the panel's role line and
    // by the status line alike.
    const agent = this.conversation.agentIdentity;
    // The conversation state every status and composer decision shares.
    const conversation: ConversationState = {
      asking: this.asking,
      responding,
      hasResponder
    };
    const narrationState = this.narration.state;
    return {
      currentStep: this.current,
      displayedStep: this.displayedStep,
      rendering: this.inFlight > 0,
      finished: this.finished,
      tourTitle: this.painted.tourTitle,
      codeProvenance: this.painted.provenance,
      stepCount: this.painted.stepCount,
      emptyMessage: this.painted.emptyMessage,
      anchor: this.painted.anchor,
      stepTitle: this.painted.stepTitle,
      descriptionHtml: this.painted.descriptionHtml,
      rail: this.railWindow(),
      railVisible: this.layout.railWidth > 0,
      source: this.painted.source,
      note: this.painted.note,
      conversation: {
        title: "conversation",
        capturedProvenance: this.conversation.capturedProvenance(this.current),
        meta: !hasResponder
          ? "no agent"
          : exchanges.length
            ? exchangesLabel(exchanges.length)
            : "ready",
        hasResponder,
        agent,
        suggestions,
        exchanges,
        responding,
        connectionNotice: this.conversation.connectionNotice,
        hasInstalledAgent: this.conversation.agentNames.length > 0
      },
      composer: this.composer(conversation, suggestions),
      picker: this.pickerView(agent),
      status: statusLine({
        conversation,
        compactHints: this.layout.compactHints,
        narrationEnabled: narrationState.enabled,
        speechWarning: narrationState.warning,
        canOpenInVsCode: this.openInVsCode !== undefined,
        canSelectModel: this.conversation.canSelectModel,
        canSelectAgent: this.canOpenAgentPicker,
        canClearConversations: this.conversation.hasConversations,
        openWarning: this.openWarning,
        modelWarning: this.modelWarning?.message,
        agent,
        exchangeCount: exchanges.length
      }),
      narration: narrationState,
      scroll: {
        stepScrollTop: this.stepScrollTop,
        stepViewportRows: this.stepViewportRows,
        stepContentRows: this.stepContentRows,
        conversationScrollTop: this.conversationScrollTop,
        conversationViewportRows: this.conversationViewportRows,
        conversationContentRows: this.conversationContentRows
      },
      layout: this.layout,
      rows: this.terminalRows,
      fatal: this.fatalValue
    };
  }

  async open(): Promise<void> {
    if (!this.tour.steps.length) {
      // The empty Tour stays fully interactive: the reader shows its title,
      // its "step 0/0" counter and the no-steps message, and every remaining
      // key keeps working.
      this.painted.tourTitle = this.tour.title;
      this.painted.stepCount = { index: 0, count: 0 };
      this.painted.emptyMessage = "Tour has no steps. Press q to quit.";
      this.notify();
      return;
    }
    await this.render();
  }

  navigateTo(step: number): ReaderViewModel {
    if (this.finished) return this.getState();
    if (step < 0 || step >= this.tour.steps.length) return this.getState();
    this.current = step;
    // The conversation's session is bound to the displayed Step: leaving one
    // releases it and its child, so the next question restores the Step
    // Context and history (ADR 0042).
    this.conversation.activate(step);
    // ADR 0026: the previous speech is cut at the keypress and the new
    // narration is committed only for the Step this navigation actually
    // displays — the render commit settles the pending want.
    this.narration.onNavigate();
    void this.render();
    return this.getState();
  }

  pressKey(event: ReaderKeyEvent): ReaderViewModel {
    const action = this.dispatch(event);
    this.applyAction(action);
    // A navigation paints nothing at the keypress: the screen keeps the
    // previous Step until the navigation's render commits (ADR 0022).
    if (action.type !== "navigate") this.notify();
    return this.getState();
  }

  wouldConsume(event: ReaderKeyEvent): boolean {
    return this.dispatch(event).type !== "unhandled";
  }

  /**
   * The session's single key translation (spec #93): pressKey and the
   * adapter's consume query both run through it, so the clump of facts a
   * key depends on is assembled exactly once, reader-side — the adapter
   * never rebuilds it from the view model.
   */
  private dispatch(event: ReaderKeyEvent): ReturnType<typeof translateKey> {
    return translateKey({
      conversation: {
        asking: this.asking,
        responding: this.conversation.isResponding(this.current),
        hasResponder: this.conversation.hasResponder
      },
      suggestions: this.tour.steps[this.current]?.questions ?? [],
      currentStep: this.current,
      stepCount: this.tour.steps.length,
      pageRows: Math.max(1, this.stepViewportRows),
      canOpenInVsCode: this.openInVsCode !== undefined,
      canSelectModel: this.conversation.canSelectModel,
      canSelectAgent: this.canOpenAgentPicker,
      canClearConversations: this.conversation.hasConversations,
      pickerOpen: this.picker !== undefined,
      canRefreshAgents: this.picker?.kind === "agent" && this.conversation.canRefreshAgents
    }, event);
  }

  private get canOpenAgentPicker(): boolean {
    return this.conversation.agentNames.length > 0 || this.conversation.canRefreshAgents;
  }

  resize(columns: number, rows: number): ReaderViewModel {
    if (this.finished) return this.getState();
    const nextLayout = terminalLayout(Math.floor(columns));
    const nextRows = Math.floor(rows);
    // The adapter debounces resize events; an unchanged geometry would only
    // churn repaints and lose the scroll offset.
    if (nextLayout.columns === this.layout.columns && nextRows === this.terminalRows) {
      return this.getState();
    }
    const scrollTop = this.stepScrollTop;
    this.layout = nextLayout;
    this.terminalRows = nextRows;
    // The re-render stamps the next version; its commit restores the saved
    // offset, clamped against the extents the adapter reports after painting
    // the new geometry.
    this.pendingScrollRestore = { request: this.version + 1, scrollTop };
    void this.render();
    this.notify();
    return this.getState();
  }

  toggleVoice(): ReaderViewModel {
    // The policy owns the voice decision; the reader supplies the Step facts
    // it keeps: the displayed Step, the navigation target and the
    // displayed Step's description (ADR 0026).
    this.narration.toggleVoice(this.narrationStep());
    return this.getState();
  }

  async ask(question: string): Promise<void> {
    if (this.finished) return;
    const text = question.trim();
    if (!text) return;
    const step = this.current;
    if (this.modelSelection) {
      await this.modelSelection;
      // Confirmation yields to navigation: a question for a Step that is no
      // longer current and displayed is stale, never a prompt for the old Step.
      if (this.finished || this.current !== step || this.displayedStep !== step) return;
    }
    if (this.finished) return;
    await this.conversation.ask(step, text);
    // The store reports every streaming update through its own callback;
    // the settled exchange (completed, failed or interrupted) is painted
    // here, exactly as the pre-#104 reader's settle path did.
    this.notify();
  }

  onExtentsMeasured(extents: ReaderExtents): void {
    this.stepViewportRows = extents.stepViewportRows;
    this.stepContentRows = extents.stepContentRows;
    this.clampScroll();
    if (extents.conversationViewportRows !== undefined) {
      this.conversationViewportRows = extents.conversationViewportRows;
    }
    if (extents.conversationContentRows !== undefined) {
      this.conversationContentRows = extents.conversationContentRows;
    }
    // The pinning policy (spec #93) is unconditional, exactly as the reader
    // always has: the freshly painted panel settles at its bottom against
    // its new extents, after every conversation paint and streaming delta.
    this.conversationScrollTop = Math.max(0, this.conversationContentRows - this.conversationViewportRows);
  }

  close(): Promise<void> {
    // One disposal promise for every caller: the adapter may await the close
    // a quit keypress already started.
    if (this.closing) return this.closing;
    this.finished = true;
    // Any in-flight render drops itself against the bumped version.
    ++this.version;
    this.narration.dispose();
    this.closing = this.conversation.dispose();
    return this.closing;
  }

  private applyAction(action: ReturnType<typeof translateKey>): void {
    if (this.finished) return;
    switch (action.type) {
      case "quit":
        void this.close();
        break;
      case "stop-answer":
        // `q`/Escape during a streaming answer interrupt it; only a second
        // press quits the reader (ADR 0027).
        this.conversation.stop(this.current);
        break;
      case "navigate":
        this.navigateTo(action.step);
        break;
      case "scroll":
        this.scrollBy(action.delta);
        break;
      case "toggle-voice":
        this.toggleVoice();
        break;
      case "open-in-vscode":
        // Ticket #244: the opening runs beside the reading, never blocking
        // the state machine; its outcome lands on the status line.
        this.requestOpenInVsCode();
        break;
      case "open-model-picker":
        this.openModelPicker();
        break;
      case "clear-conversations":
        // Same command as the web reader's Clear button: every conversation
        // of the reader is dropped and the active ACP session released.
        this.conversation.clear();
        break;
      case "open-agent-picker":
        this.picker = {
          kind: "agent",
          selected: Math.max(0, this.conversation.agentNames.indexOf(this.conversation.agentIdentity?.agent ?? ""))
        };
        // Opening the selector verifies the profiles the initial probe left
        // unverified, once: the choice is made among the same candidates as
        // in VS Code (ADR 0033).
        void this.conversation.settle()?.then(
          () => this.notify(),
          () => this.notify()
        );
        break;
      case "picker-move":
        this.movePicker(action.delta);
        break;
      case "refresh-agents":
        void this.conversation.refreshAgents()?.then(() => this.notify(), () => this.notify());
        break;
      case "picker-accept":
        this.acceptPicker();
        break;
      case "picker-cancel":
        this.picker = undefined;
        break;
      case "picker-ignored":
        // The picker owns the keyboard: a key it does not map changes nothing.
        break;
      case "enter-ask-mode":
        this.asking = true;
        this.draft = "";
        break;
      case "draft-append":
        this.draft += action.text;
        break;
      case "draft-backspace":
        this.draft = this.draft.slice(0, -1);
        break;
      case "cancel-draft":
        this.asking = false;
        this.draft = "";
        break;
      case "submit-draft": {
        const question = this.draft.trim();
        this.asking = false;
        this.draft = "";
        if (question) void this.ask(question);
        break;
      }
      case "ask-suggestion":
        void this.ask(action.question);
        break;
      default:
        break;
    }
  }

  /** The Step-box scroller moves by rows, one page being one screenful (ADR 0022). */
  private scrollBy(delta: number): void {
    this.stepScrollTop += delta;
    this.clampScroll();
  }

  private clampScroll(): void {
    const max = Math.max(0, this.stepContentRows - this.stepViewportRows);
    this.stepScrollTop = Math.min(Math.max(0, this.stepScrollTop), max);
  }

  /**
   * The versioned render (spec #93): navigation targets are synchronous,
   * displays are commits. A render superseded by a newer navigation paints
   * nothing and narrates nothing; a failed render keeps the previous
   * screen state in the view model so the adapter can repaint it and print
   * the diagnostic after the restore (ADR 0022).
   */
  private render(): Promise<void> {
    if (this.finished) return Promise.resolve();
    const step = this.tour.steps[this.current];
    if (!step) {
      // The defensive empty path: a Tour without a Step for the current
      // index shows the frozen no-steps message — the exact text of the
      // open path, the reader's visual contract (ADR 0022) — and changes
      // nothing else. It is fully synchronous — nothing is ever in flight.
      const request = ++this.version;
      this.painted.emptyMessage = "Tour has no steps. Press q to quit.";
      // A resize render still restores its scroll offset on this path.
      this.settleScroll(request, false);
      return Promise.resolve();
    }
    const request = ++this.version;
    this.inFlight++;
    return this.renderBody(request, step).finally(() => {
      this.inFlight--;
    });
  }

  private async renderBody(request: number, step: CodeTourStep): Promise<void> {
    try {
      const descriptionHtml = await this.descriptionRenderer(
        this.tour, this.current, this.layout.textWidth
      );
      if (this.finished || request !== this.version) return;
      // A comparison that cannot be resolved is displayed as unavailable,
      // with the reason it carries: the Step's description and conversation
      // stay readable, no other version of the code is substituted, and the
      // session never stops on the Step the reader reached (ADR 0043).
      const context = this.resolveStepContext(this.root, this.tour, step);
      // The target, the fallback title and the note are decided once for
      // every reading surface, never re-derived by this adapter.
      const described = describeDisplayedStep(step, this.current, context);
      this.painted = {
        tourTitle: this.tour.title,
        context,
        // The core derives the label once, from the displayed Step and the
        // state of the Tour Workspace: a Step without code belongs to its
        // Tour's frozen version, and never to the wording of its description.
        provenance: context.provenance ??
          tourCodeProvenance(this.root, this.tour, this.tourRefs),
        stepCount: { index: this.current, count: this.tour.steps.length },
        emptyMessage: undefined,
        // The anchor travels structured: the target the adapter paints and
        // the diff flag whose " · diff" suffix the adapter derives when
        // painting — the view model never carries painted text (spec #93).
        anchor: { target: described.target, diff: context.kind === "diff" },
        stepTitle: described.title,
        descriptionHtml,
        source: this.sourceSection(context),
        note: described.note
      };
      // The scroller is the Step box: every Step paints from the top, unless
      // this is the resize render that owns a scroll restoration (ADR 0022).
      this.settleScroll(request, true);
      // Only now is the Step displayed — the commit point the narration
      // policy and every displayed-Step query key off (ADR 0026). The render
      // path itself never starts the voice: only a pending navigation want
      // settles here, so a re-render never restarts narration.
      this.displayedStep = this.current;
      this.narration.onRenderCommitted(this.narrationStep());
    } catch (error) {
      await this.fatal(error);
    }
    this.notify();
  }

  /**
   * The scroll policy of one committed render: a resize render restores the
   * offset its request saved, any other render paints from the top, and a
   * superseded render leaves the offset alone (it never settles here).
   */
  private settleScroll(request: number, resetToTop: boolean): void {
    const restore = this.pendingScrollRestore;
    this.pendingScrollRestore = undefined;
    if (restore && restore.request === request) {
      this.stepScrollTop = restore.scrollTop;
    } else if (resetToTop) {
      this.stepScrollTop = 0;
    }
    this.clampScroll();
  }

  /**
   * A failed render ends the session: the view model keeps the previous
   * screen state — nothing the failed render computed is painted — and the
   * adapter restores the screen, repaints it, then prints the diagnostic.
   */
  private async fatal(error: unknown): Promise<void> {
    this.fatalValue = {
      message: messageOf(error),
      // The typed error's identity crosses the DOM-free boundary as its
      // name; the message stays verbatim for display (spec #93).
      name: error instanceof Error ? error.name : "Error"
    };
    await this.close();
  }

  private sourceSection(context: ReadonlyStepContext): ReaderSourceSection | undefined {
    if (context.kind !== "code" && context.kind !== "diff" && context.kind !== "unavailable") {
      return undefined;
    }
    const content = context.kind === "unavailable"
      ? context.diagnostic || "Target unavailable"
      : context.text || "";
    return {
      kind: context.kind,
      // A diff label carries the base/head parenthetical; the head names
      // the file and the refs are already the diff's first rows.
      label: (context.label || "Source context").replace(/ \([^)]*\)$/, ""),
      tag: context.kind === "unavailable" ? "n/a" : context.kind,
      lines: content.split("\n")
    };
  }

  /**
   * The Step facts the narration policy decides on (ADR 0026): the displayed
   * Step, the navigation target and the displayed Step's description.
   */
  private narrationStep(): NarrationStep {
    return {
      displayedStep: this.displayedStep,
      currentStep: this.current,
      description: this.tour.steps[this.displayedStep]?.description ?? ""
    };
  }

  private composer(conversation: ConversationState, suggestions: string[]): ReaderComposer {
    // The prompt and hint orders mirror the composer the reader paints today.
    const { asking, responding, hasResponder } = conversation;
    const mode = asking
      ? "asking"
      : !hasResponder
        ? "unavailable"
        : responding
          ? "responding"
          : "idle";
    // The asking mode paints the draft with its caret; the caret and its
    // truncation are the adapter's, so the view model carries the notices
    // of every other mode and no painted prompt text (spec #93).
    const prompt = asking
      ? ""
      : !hasResponder
        ? "no ACP agent"
        : responding
          ? "answering…"
          : "ask about this step…";
    const hint = asking
      ? "question for this step"
      : responding
        ? "answer streaming · q stop"
        : !hasResponder
          ? this.conversation.agentNames.length ? "no agent ready · h agents" : "no agent on PATH"
          : suggestions.length
            ? "a ask · 1-" + Math.min(4, suggestions.length) + " suggestion"
            : "a ask";
    return { mode, draft: this.draft, hint, prompt };
  }

  /** The values the answering agent announces right now; empty when it announces none. */
  private announcedModels(): AcpModelValue[] {
    return this.conversation.announcedModel?.values ?? [];
  }

  /**
   * The picker's highlighted row inside the models announced right now, or -1
   * when there is nothing to choose (ticket #266). One clamp serves the view
   * model the adapter paints and the row `Enter` accepts: a list that shrinks
   * while the picker is open can never make the two disagree.
   */
  private pickerIndex(length: number): number {
    const picker = this.picker;
    if (!length || !picker) return -1;
    if (picker.kind === "model" && picker.selected === undefined) {
      // A probe can publish configOptions before its awaited continuation
      // runs. Initialize from the state now visible at the public seam, not
      // from the row zero placeholder used while the picker was empty.
      const announced = this.conversation.announcedModel;
      const effective = announced?.values.findIndex(value => value.value === announced.value) ?? -1;
      picker.selected = Math.max(0, effective);
    }
    return Math.min(Math.max(picker.selected ?? 0, 0), length - 1);
  }

  /**
   * The model picker overlay while it is open (ticket #266): the models the
   * agent announces right now, the highlighted row, and the explicit notice
   * an agent that announces none gets. The list is read live, so a model the
   * agent stops offering never stays on screen.
   */
  private pickerView(agent: StepChatAgentIdentity | undefined): ReaderPicker | undefined {
    if (!this.picker) return undefined;
    if (this.picker.kind === "agent") {
      const names = this.conversation.agentNames;
      return {
        title: "agent",
        items: names.map(name => ({ label: name, effective: Boolean(agent?.effective && name === agent.agent) })),
        selected: this.pickerIndex(names.length),
        notice: undefined,
        hint: this.conversation.canRefreshAgents
          ? " ↑/↓ move · enter choose · r refresh · esc cancel"
          : " ↑/↓ move · enter choose · esc cancel"
      };
    }
    const announced = this.conversation.announcedModel;
    const values = announced?.values ?? [];
    return {
      title: "model",
      items: values.map(value => ({
        label: value.name,
        effective: value.value === announced?.value
      })),
      selected: this.pickerIndex(values.length),
      notice: values.length
        ? undefined
        : this.picker.notice ?? (agent?.effective
          ? "agent-managed model"
          : "the agent has not announced its models yet"),
      hint: values.length ? " enter choose · esc cancel" : " esc close"
    };
  }

  /**
   * Opens the model picker on the model the agent confirms (ticket #266).
   * Nothing is started here: the list is what the answering Agent Profile
   * announced, and while nothing is announced the overlay waits for the probe
   * to settle and says so rather than inventing values.
   */
  private openModelPicker(): void {
    const announced = this.conversation.announcedModel;
    const effective = announced
      ? announced.values.findIndex(value => value.value === announced.value)
      : -1;
    const picker: { kind: "model"; selected: number | undefined; notice?: string } = {
      kind: "model",
      selected: effective >= 0 ? effective : undefined,
      notice: undefined
    };
    this.picker = picker;
    if (announced || this.conversation.agentIdentity?.effective) return;
    const preparation = this.conversation.settle();
    if (!preparation) return;
    picker.notice = "connecting to the agent…";
    void preparation.then(
      () => {
        if (this.picker === picker) {
          picker.notice = undefined;
          // Do not overwrite a highlight the reader already initialized or
          // moved while the probe was settling.
          if (picker.selected === undefined) {
            const current = this.conversation.announcedModel;
            const currentEffective = current?.values.findIndex(value => value.value === current.value) ?? -1;
            picker.selected = current?.values.length ? Math.max(0, currentEffective) : undefined;
          }
        }
        this.notify();
      },
      (error: unknown) => {
        if (this.picker !== picker) return;
        picker.notice = messageOf(error);
        this.notify();
      }
    );
  }

  /** Moves the highlighted row by one, clamped inside the announced models. */
  private movePicker(delta: number): void {
    const picker = this.picker;
    if (!picker) return;
    const count = picker.kind === "agent"
      ? this.conversation.agentNames.length
      : this.announcedModels().length;
    const selected = this.pickerIndex(count);
    if (selected < 0) return;
    picker.selected = Math.min(Math.max(selected + delta, 0), count - 1);
  }

  /**
   * Accepts the highlighted model: the picker closes and the request reaches
   * the responder, which applies it to the open session. The accepted row is
   * the row the view model painted, never a stale index; a picker with nothing
   * to choose has nothing to accept.
   */
  private acceptPicker(): void {
    if (!this.picker) return;
    if (this.picker.kind === "agent") {
      const names = this.conversation.agentNames;
      const name = names[this.pickerIndex(names.length)];
      this.picker = undefined;
      this.modelWarning = undefined;
      if (name) {
        // The request connects a profile that needs it: re-read the port once
        // it settled, so a command the reader must run is painted.
        void Promise.resolve(this.conversation.selectAgent(name)).then(
          () => this.notify(),
          (error: unknown) => {
            this.modelWarning = {
              message: "agent: " + messageOf(error),
              confirmed: this.conversation.announcedModel?.value
            };
            this.notify();
          }
        );
      }
      return;
    }
    const values = this.announcedModels();
    const index = this.pickerIndex(values.length);
    const value = index < 0 ? undefined : values[index];
    this.picker = undefined;
    if (!value) return;
    this.requestModel(value);
  }

  /**
   * Requests one model change (ticket #266): the choice is a request the agent
   * confirms, and only a confirmation is displayed (ADR 0033). A value the
   * agent did not adopt becomes a visible status-line warning, because a
   * silent no-op would leave the reader believing a model it never got.
   */
  private requestModel(value: AcpModelValue): void {
    if (!this.conversation.canSelectModel) return;
    this.modelWarning = undefined;
    this.notify();
    this.modelSelection = Promise.resolve(this.conversation.selectModel(value.value)).then(
      () => {
        const confirmed = this.conversation.announcedModel;
        if (confirmed && confirmed.value !== value.value) {
          this.modelWarning = {
            message: "model: " + value.name + " refused",
            confirmed: confirmed.value
          };
        }
        this.notify();
      },
      (error: unknown) => {
        this.modelWarning = {
          message: "model: " + messageOf(error),
          confirmed: this.conversation.announcedModel?.value
        };
        this.notify();
      }
    );
  }

  /**
   * A refusal notice describes one model state: as soon as the agent confirms
   * another model — including a `config_option_update` nobody here requested
   * (ADR 0033, ADR 0036) — the notice is stale and is dropped. Every paint
   * passes through the view model, so the notice never outlives what it is
   * about.
   */
  private reconcileModelWarning(): void {
    if (!this.modelWarning) return;
    const confirmed = this.conversation.announcedModel?.value;
    if (confirmed !== undefined && confirmed !== this.modelWarning.confirmed) {
      this.modelWarning = undefined;
    }
  }

  /** The rail window around the displayed Step; empty until one is displayed. */
  private railWindow(): ReaderRailWindow {
    if (this.displayedStep < 0 || !this.tour.steps.length) {
      return { items: [], before: false, after: false };
    }
    const capacity = Math.max(1, this.terminalRows - RAIL_CHROME_ROWS);
    const window = railWindow(this.tour.steps.length, this.displayedStep, capacity);
    const items: ReaderRailItem[] = [];
    for (let index = window.start; index < window.end; index++) {
      items.push({
        index,
        title: this.tour.steps[index].title || "Step " + (index + 1),
        active: index === this.displayedStep
      });
    }
    return { items, before: window.before, after: window.after };
  }
}
