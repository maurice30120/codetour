import { App } from "@modelcontextprotocol/ext-apps";
import { enhanceDiagrams } from "./diagramView";
import {
  hostCanOpenLinks,
  limitText,
  openTarget as openTargetAction,
  type OpenTargetKind
} from "./openTarget";
import {
  reconcileReviewSelection,
  setReviewCommentChecked,
  type ReviewSelectionState
} from "./reviewSelection";

type StepLabel = { index: number; title: string };
type TourLabel = { id: string; title: string; steps: StepLabel[] };
type CodeSection = {
  kind: "code" | "diff" | "unavailable";
  label?: string;
  text?: string;
  diagnostic?: string;
  anchorLine?: number;
};
type DiffLink = {
  kind: "unavailable" | "ready";
  label: string;
  targetUrl?: string;
  baseUrl?: string;
  arrivalUrl?: string;
  baseAbsent?: boolean;
  arrivalAbsent?: boolean;
  command?: string;
};
type Step = {
  title: string;
  target: string;
  line: number | null;
  description: string;
  descriptionHtml?: string;
  provenance?: string;
  note?: string;
  code?: CodeSection;
  diffLink?: DiffLink;
  targetUrl?: string;
};
/** One exchange of the Step's Tour Step Conversation, as the engine stores it. */
type ConversationExchange = {
  question: string;
  answer: string;
  activity?: string;
  pending?: boolean;
  interrupted?: boolean;
  failed?: boolean;
  contextDiagnostic?: string;
};
/** The selected Step's Tour Step Conversation (ticket #465). */
type Conversation = {
  exchanges: ConversationExchange[];
  responding: boolean;
  capturedProvenance?: string;
};
/** One review comment retained by the Core (ticket #469). */
type ReviewComment = {
  id: string;
  body: string;
  target: {
    tourId: string;
    stepIndex: number;
    file?: string;
    line?: number;
    endLine?: number;
  };
};
/** One Agent Profile as the picker's tool result carries it (spec #457 follow-up). */
type AgentProfileState = {
  name: string;
  state: string;
  detail?: string;
  selected: boolean;
  selectable: boolean;
  signIn: boolean;
};
/** The catalogue state the agent picker paints, from the Agent Controller. */
type AgentCatalogue = {
  agents: AgentProfileState[];
  settled: boolean;
  unavailable: boolean;
};
type Reading = {
  /** The reading-session identity the server issued (ticket #464). */
  sessionId: string;
  /** The selection revision of this reading (ticket #464). */
  revision: number;
  /** Whether this Host declared a server-side Editor Adapter. */
  editorOpen?: boolean;
  tours: TourLabel[];
  selectedTourId: string | null;
  selectedIndex: number;
  step: Step | null;
  /** The selected Step's conversation, when the reader has asked anything. */
  conversation?: Conversation;
  message?: string;
};

const element = <T extends HTMLElement>(id: string): T => {
  const found = document.getElementById(id);
  if (!found) throw new Error("Missing UI element: " + id);
  return found as T;
};
const tourSelect = element<HTMLSelectElement>("tour");
const stepSelect = element<HTMLSelectElement>("step");
const previous = element<HTMLButtonElement>("previous");
const next = element<HTMLButtonElement>("next");
const position = element<HTMLSpanElement>("position");
const title = element<HTMLHeadingElement>("title");
const provenance = element<HTMLDivElement>("provenance");
const target = element<HTMLDivElement>("target");
const openTarget = element<HTMLButtonElement>("openTarget");
const note = element<HTMLParagraphElement>("note");
const openLimit = element<HTMLParagraphElement>("openLimit");
const description = element<HTMLDivElement>("description");
const codeSection = element<HTMLDivElement>("codeSection");
const codeLabel = element<HTMLHeadingElement>("codeLabel");
const code = element<HTMLPreElement>("code");
const diffLinkSection = element<HTMLDivElement>("diffLinkSection");
const diffLinkLabel = element<HTMLParagraphElement>("diffLinkLabel");
const openArrival = element<HTMLButtonElement>("openArrival");
const openBase = element<HTMLButtonElement>("openBase");
const diffLinkCommand = element<HTMLParagraphElement>("diffLinkCommand");
const diffLinkLimit = element<HTMLParagraphElement>("diffLinkLimit");
const conversationSection = element<HTMLDivElement>("conversationSection");
const conversationList = element<HTMLDivElement>("conversation");
const conversationEmpty = element<HTMLParagraphElement>("conversationEmpty");
const agentOpen = element<HTMLButtonElement>("agentOpen");
const agentCurrent = element<HTMLSpanElement>("agentCurrent");
const agentPicker = element<HTMLDivElement>("agentPicker");
const agentSelect = element<HTMLSelectElement>("agentSelect");
const agentNotice = element<HTMLParagraphElement>("agentNotice");
const questionInput = element<HTMLInputElement>("question");
const askButton = element<HTMLButtonElement>("ask");
const stopButton = element<HTMLButtonElement>("stop");
const reviewSection = element<HTMLDivElement>("reviewSection");
const reviewList = element<HTMLDivElement>("reviewList");
const reviewEmpty = element<HTMLParagraphElement>("reviewEmpty");
const reviewBody = element<HTMLInputElement>("reviewBody");
const reviewAdd = element<HTMLButtonElement>("reviewAdd");
const reviewQuestion = element<HTMLInputElement>("reviewQuestion");
const reviewAsk = element<HTMLButtonElement>("reviewAsk");
const error = element<HTMLParagraphElement>("error");

let reading: Reading | null = null;
/** Navigation/refresh responses have their own arrival ordering. */
let navigationSequence = 0;
/** Conversation actions share one engine, so their requests order separately. */
let conversationSequence = 0;
type ConversationOperationKind = "ask" | "review" | "stop";
/** The newest local conversation operation, and the engine state last painted. */
let activeConversationOperation: { id: number; kind: ConversationOperationKind } | null = null;
let conversationResponding = false;
/** The review list's own guard, so a list fetch never invalidates a question. */
let reviewSequence = 0;
/** The agent picker's own guard, so opening it never invalidates a question in flight. */
let agentSequence = 0;
/** The session this view is associated with, and the newest revision painted. */
let sessionId: string | null = null;
let lastRevision = -1;
/** The session the agent picker was painted for, so a new session never inherits stale catalogue state. */
let agentSessionId: string | null = null;
/** The review comments the reader checked for the explicit analysis action. */
let reviewSelection: ReviewSelectionState = { known: new Set(), checked: new Set() };
const app = new App({ name: "CodeTour MCP App", version: "0.1.0" });

function fillSelect(select: HTMLSelectElement, items: { value: string; label: string }[], selected: string) {
  select.replaceChildren(...items.map(item => {
    const option = document.createElement("option");
    option.value = item.value;
    option.textContent = item.label;
    return option;
  }));
  select.value = selected;
}

/** Opens through the declared Editor Adapter or the preserved Host link port. */
async function openAndReport(
  value: Reading,
  target: OpenTargetKind,
  url: string,
  limit: HTMLElement
): Promise<void> {
  limit.textContent = await openTargetAction(app, { reading: value, target, url });
}

/** Renders action availability from current work, never from a stale finally. */
function renderActionState() {
  const hasStep = reading?.step != null;
  const operation = activeConversationOperation;
  const busy = conversationResponding || operation !== null;
  askButton.disabled = !hasStep || busy;
  reviewAsk.disabled = !hasStep || busy;
  const answerMayBeInFlight = conversationResponding || operation?.kind === "ask" || operation?.kind === "review";
  stopButton.disabled = operation?.kind === "stop" || !answerMayBeInFlight;
}

/**
 * Paints the selected Step's Tour Step Conversation (ticket #465). Exchanges
 * render as text, never interpolated HTML — the agent's answer is untrusted
 * too. Action buttons follow both the engine's response-in-progress flag and
 * the newest local operation, so Stop cannot leave Analyze disabled behind it.
 */
function renderConversation(conversation: Conversation | undefined, hasStep: boolean) {
  conversationSection.hidden = !hasStep;
  conversationResponding = conversation?.responding === true;
  const exchanges = conversation?.exchanges ?? [];
  conversationEmpty.hidden = exchanges.length > 0;
  conversationList.replaceChildren(...exchanges.map(exchange => {
    const row = document.createElement("div");
    row.className = "exchange";
    const question = document.createElement("p");
    question.className = "exchange-question";
    question.textContent = "Q: " + exchange.question;
    const answer = document.createElement("p");
    answer.className = "exchange-answer";
    answer.textContent = "A: " + (exchange.answer || exchange.activity || "…");
    row.append(question, answer);
    const state = exchange.pending
      ? "Answer in progress…"
      : exchange.interrupted
        ? "Interrupted — excluded from the history a later question replays."
        : exchange.failed
          ? "Failed — excluded from the history a later question replays."
          : "";
    if (state) {
      const stateLine = document.createElement("p");
      stateLine.className = "exchange-state";
      stateLine.textContent = state;
      row.append(stateLine);
    }
    if (exchange.contextDiagnostic) {
      const diagnostic = document.createElement("p");
      diagnostic.className = "exchange-diagnostic";
      diagnostic.textContent = exchange.contextDiagnostic;
      row.append(diagnostic);
    }
    return row;
  }));
  renderActionState();
}

function render(value: Reading) {
  reading = value;
  // A new reading session never inherits the picker state of the one it
  // replaces: the catalogue is fetched again on the next explicit opening.
  if (agentSessionId !== null && agentSessionId !== value.sessionId) {
    agentSessionId = null;
    agentPicker.hidden = true;
    agentOpen.setAttribute("aria-expanded", "false");
    agentSelect.replaceChildren();
    agentCurrent.textContent = "";
    agentNotice.textContent = "";
  }
  const tour = value.tours.find(item => item.id === value.selectedTourId);
  fillSelect(tourSelect, value.tours.map(item => ({ value: item.id, label: item.title })), tour?.id ?? "");
  fillSelect(stepSelect, (tour?.steps ?? []).map(item => ({ value: String(item.index), label: item.title })), String(value.selectedIndex));
  const count = tour?.steps.length ?? 0;
  position.textContent = count ? (value.selectedIndex + 1) + " / " + count : "No steps";
  previous.disabled = !tour || value.selectedIndex <= 0;
  next.disabled = !tour || value.selectedIndex >= count - 1;
  tourSelect.disabled = value.tours.length === 0;
  stepSelect.disabled = count === 0;
  const step = value.step;
  title.textContent = step?.title ?? (value.message ?? "No Tour available");
  // The Code Provenance of the displayed version, beside the title.
  provenance.textContent = step?.provenance ?? "";
  // The target is spelled by the shared display decision, anchor line included.
  target.textContent = step?.target ?? "";
  // The anchor diagnostic or the note of an action only VS Code can run; the
  // description below stays visible whatever it says.
  note.textContent = step?.note ?? "";
  // The server converts the prepared Markdown through the one shared ADR 0007
  // pipeline (renderMarkdownToHtml) and the bundle renders that sanitized
  // HTML; it never instantiates its own Markdown engine or sanitizer, and the
  // bundle's CSP denies any external load. The prepared Markdown remains the
  // text-only fallback when no sanitized HTML was provided (ticket #466).
  if (step?.descriptionHtml !== undefined) {
    description.innerHTML = step.descriptionHtml;
  } else {
    description.textContent = step?.description ?? "";
  }

  // A declared Editor Adapter opens file targets through the app-only server
  // action. Other surfaces and supported http(s) links keep ui/open-link.
  const targetUrl = step?.targetUrl;
  openTarget.hidden = !targetUrl;
  openTarget.onclick = targetUrl ? () => void openAndReport(value, "target", targetUrl, openLimit) : null;
  openLimit.textContent = targetUrl && !value.editorOpen && !hostCanOpenLinks(app)
    ? limitText(targetUrl)
    : "";

  // The code section: the shared Step Context resolution's display text —
  // the numbered preview around the Tour Anchor or the complete unified
  // diff — or the diagnostic of a target that cannot be shown. Rendered as
  // text, never interpolated HTML: the code is untrusted too.
  const section = step?.code;
  codeSection.hidden = !section;
  if (section) {
    codeLabel.textContent = section.label ?? "";
    code.textContent = section.kind === "unavailable"
      ? section.diagnostic ?? "Target unavailable"
      : section.text ?? "";
  }

  // The Step Diff Link: the label naming the file and both commits, the two
  // materialised sides the Host adapter can open, and the native-diff command.
  const diffLink = step?.diffLink;
  diffLinkSection.hidden = !diffLink;
  diffLinkLimit.textContent = "";
  if (diffLink) {
    diffLinkLabel.textContent = diffLink.label;
    const ready = diffLink.kind === "ready";
    const arrivalUrl = ready ? diffLink.arrivalUrl : undefined;
    const baseUrl = ready ? diffLink.baseUrl : undefined;
    openArrival.hidden = !arrivalUrl;
    openBase.hidden = !baseUrl;
    openArrival.onclick = arrivalUrl
      ? () => void openAndReport(value, "arrival", arrivalUrl, diffLinkLimit)
      : null;
    openBase.onclick = baseUrl ? () => void openAndReport(value, "base", baseUrl, diffLinkLimit) : null;
    diffLinkCommand.textContent = ready ? diffLink.command ?? "" : "";
    const anyUrl = diffLink.targetUrl ?? arrivalUrl ?? baseUrl;
    if (ready && anyUrl && !value.editorOpen && !hostCanOpenLinks(app)) {
      diffLinkLimit.textContent = limitText(anyUrl);
    }
  }
  // Ticket #467: drawn Mermaid diagrams (sanitized SVG data URIs from the
  // shared renderer) gain zoom, pan and reset controls. A no-op when the
  // description carries no diagram.
  enhanceDiagrams(description);
  // Ticket #465: the selected Step's conversation travels with the reading,
  // so a return to a visited Step finds its exchanges.
  renderConversation(value.conversation, value.step !== null);
  // Ticket #469: the Step's review comments are fetched through their own
  // app-only tool — reading them starts no agent.
  void loadReview();
  error.textContent = "";
}

function readResult(result: { structuredContent?: unknown; isError?: boolean }) {
  if (result.isError) {
    throw new Error("The CodeTour MCP tool returned an error.");
  }
  const value = result.structuredContent;
  if (!value || typeof value !== "object" || !("tours" in value)) {
    throw new Error("The host did not provide CodeTour structuredContent");
  }
  return value as Reading;
}

/**
 * The session identity a minimal opening acknowledgement carries (ticket
 * #461): the opening result holds no reading data, only the opaque handle the
 * View presents back on every app-only call (ticket #464). `null` when the
 * result carries no identity.
 */
function openingSessionId(result: { structuredContent?: unknown }): string | null {
  const value = result.structuredContent;
  if (value && typeof value === "object" && typeof (value as { sessionId?: unknown }).sessionId === "string") {
    return (value as { sessionId: string }).sessionId;
  }
  return null;
}

/**
 * Whether a result may repaint this view (ticket #464): a response that
 * settled against an older selection revision belongs to a selection the
 * reader has left, so it is ignored; a different session identity is a new
 * association and repaints whatever it carries.
 */
function adopt(value: Reading): boolean {
  if (value.sessionId !== sessionId) {
    invalidateConversationOperation();
    sessionId = value.sessionId;
    lastRevision = value.revision;
    return true;
  }
  if (value.revision < lastRevision) {
    return false;
  }
  lastRevision = value.revision;
  return true;
}

async function change(tourId: string, stepIndex: number) {
  const current = ++navigationSequence;
  error.textContent = "";
  try {
    const result = await app.callServerTool({
      name: "codetour_step",
      // The association is explicit (ticket #464): every call presents the
      // session identity the opening result issued, never a thread identity.
      arguments: { sessionId: sessionId ?? undefined, tourId, stepIndex }
    });
    if (current !== navigationSequence) return;
    const value = readResult(result);
    if (adopt(value)) render(value);
  } catch (cause) {
    if (current === navigationSequence) error.textContent = cause instanceof Error ? cause.message : String(cause);
  }
}

// Ticket #461: the opening result carries no reading data, so the View fetches
// the current reading itself through the app-only codetour_reading tool — on
// connect and whenever the Host delivers the opening acknowledgement. The
// session identity is presented explicitly on every call (ticket #464); when
// the View holds none yet it opens a session to obtain one.
async function refresh() {
  const current = ++navigationSequence;
  // The identity this request may adopt or read. A Host delivery that changes
  // the association while an await is pending takes ownership away from it.
  let ownedSessionId = sessionId;
  error.textContent = "";
  try {
    await connected;
    if (current !== navigationSequence || sessionId !== ownedSessionId) return;
    if (!sessionId) {
      const opened = await app.callServerTool({ name: "show_codetour", arguments: {} });
      // A late opening must not overwrite an identity delivered meanwhile,
      // even when that delivery did not start another navigation sequence.
      if (current !== navigationSequence || sessionId !== ownedSessionId) return;
      const id = openingSessionId(opened);
      if (!id) throw new Error("The opening result carried no session identity.");
      sessionId = id;
      ownedSessionId = id;
      lastRevision = -1;
    }
    const readingSessionId = sessionId;
    if (!readingSessionId) throw new Error("The opening result carried no session identity.");
    const result = await app.callServerTool({
      name: "codetour_reading",
      arguments: { sessionId: readingSessionId }
    });
    if (current !== navigationSequence || sessionId !== ownedSessionId) return;
    const value = readResult(result);
    if (value.sessionId !== readingSessionId) return;
    if (adopt(value)) render(value);
  } catch (cause) {
    if (current === navigationSequence && sessionId === ownedSessionId) {
      error.textContent = cause instanceof Error ? cause.message : String(cause);
    }
  }
}

/**
 * The conversation a question or stop tool result carries (ticket #465):
 * the session identity, the selection revision the answer was captured at,
 * and the Step's conversation.
 */
function conversationResult(result: { structuredContent?: unknown; isError?: boolean }): {
  sessionId?: string;
  revision?: number;
  conversation?: Conversation;
} {
  if (result.isError) {
    throw new Error("The CodeTour MCP tool returned an error.");
  }
  const value = result.structuredContent;
  if (!value || typeof value !== "object") {
    throw new Error("The host did not provide CodeTour structuredContent");
  }
  return value as { sessionId?: string; revision?: number; conversation?: Conversation };
}

/**
 * Whether a conversation result may repaint this view (ticket #465): it must
 * belong to the session this view holds and to the selection revision last
 * painted. A late answer of a Step the reader left carries an older revision
 * and is ignored, exactly like a stale reading (ticket #464).
 */
function adoptConversation(value: { sessionId?: string; revision?: number; conversation?: Conversation }): boolean {
  return value.sessionId === sessionId && value.revision === lastRevision && value.conversation !== undefined;
}

/** The identity and revision of the Step actually painted when an action starts. */
function displayedIdentity(): { sessionId: string; revision: number } | undefined {
  if (!reading || !sessionId || reading.sessionId !== sessionId) return undefined;
  return { sessionId: reading.sessionId, revision: reading.revision };
}

/** Whether an action's captured display is still the one painted now. */
function isDisplayed(identity: { sessionId: string; revision: number }): boolean {
  const current = displayedIdentity();
  return current !== undefined && current.sessionId === identity.sessionId && current.revision === identity.revision;
}

/** Marks one local conversation operation and paints its busy state. */
function beginConversationOperation(kind: ConversationOperationKind): number {
  const current = ++conversationSequence;
  activeConversationOperation = { id: current, kind };
  renderActionState();
  return current;
}

/** Clears only the operation that settled; an older finally cannot clear a newer one. */
function endConversationOperation(current: number): void {
  if (activeConversationOperation?.id !== current) return;
  activeConversationOperation = null;
  renderActionState();
}

/** A different reading identity invalidates every operation of the old one. */
function invalidateConversationOperation(): void {
  conversationSequence += 1;
  activeConversationOperation = null;
  conversationResponding = false;
}

/**
 * Asks an explicit question about the displayed Step (ticket #465). Nothing
 * is sent until the reader asks: navigation never attaches context, and the
 * first question of a Step is what opens the reader's technical session.
 */
async function ask() {
  const question = questionInput.value.trim();
  const displayed = displayedIdentity();
  if (!question || !displayed) return;
  const current = beginConversationOperation("ask");
  error.textContent = "";
  try {
    const result = await app.callServerTool({
      name: "codetour_ask",
      arguments: { sessionId: displayed.sessionId, revision: displayed.revision, question }
    });
    if (current !== conversationSequence || !isDisplayed(displayed)) return;
    const value = conversationResult(result);
    if (adoptConversation(value)) renderConversation(value.conversation, true);
    questionInput.value = "";
  } catch (cause) {
    if (current === conversationSequence && isDisplayed(displayed)) {
      error.textContent = cause instanceof Error ? cause.message : String(cause);
    }
  } finally {
    endConversationOperation(current);
  }
}

/** Stops the answer in flight on the displayed Step (ticket #465). */
async function stop() {
  const displayed = displayedIdentity();
  if (!displayed) return;
  const current = beginConversationOperation("stop");
  error.textContent = "";
  try {
    const result = await app.callServerTool({
      name: "codetour_stop",
      arguments: { sessionId: displayed.sessionId, revision: displayed.revision }
    });
    if (current !== conversationSequence || !isDisplayed(displayed)) return;
    const value = conversationResult(result);
    if (value.sessionId === sessionId && value.revision === lastRevision) {
      // Stop can honestly report that no reader/conversation exists. That is
      // still a settled, non-responding state and must release the busy buttons.
      renderConversation(value.conversation, true);
    }
  } catch (cause) {
    if (current === conversationSequence && isDisplayed(displayed)) {
      error.textContent = cause instanceof Error ? cause.message : String(cause);
    }
  } finally {
    endConversationOperation(current);
  }
}

/** The agent picker's tool result, as the View reads it (spec #457 follow-up). */
function agentResult(result: { structuredContent?: unknown; isError?: boolean }): {
  sessionId?: string;
  revision?: number;
  agents?: AgentCatalogue;
  requested?: string;
  changed?: boolean;
  conversation?: Conversation;
} {
  if (result.isError) {
    throw new Error("The CodeTour MCP tool returned an error.");
  }
  const value = result.structuredContent;
  if (!value || typeof value !== "object") {
    throw new Error("The host did not provide CodeTour structuredContent");
  }
  return value as {
    sessionId?: string;
    revision?: number;
    agents?: AgentCatalogue;
    requested?: string;
    changed?: boolean;
    conversation?: Conversation;
  };
}

/** The text fallback of a tool result, for the picker's honest notice. */
function resultText(result: { content?: unknown }): string {
  const blocks = (result.content ?? []) as Array<{ type?: string; text?: string }>;
  return blocks.find(block => block.type === "text")?.text ?? "";
}

/**
 * Paints the catalogue the Agent Controller reported (spec #457 follow-up).
 * Every profile is listed in rank order with its availability and detail — a
 * failing profile stays visible instead of being hidden — and the selected
 * one is marked. A profile that is not installed cannot be picked.
 */
function paintAgents(catalogue: AgentCatalogue, notice: string) {
  const selected = catalogue.agents.find(agent => agent.selected);
  const options = catalogue.agents.map(agent => {
    const option = document.createElement("option");
    option.value = agent.name;
    option.textContent = `${agent.name} — ${agent.state}${agent.detail ? ": " + agent.detail : ""}`;
    option.disabled = !agent.selectable;
    return option;
  });
  if (!selected) {
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "No agent selected";
    placeholder.disabled = true;
    placeholder.selected = true;
    options.unshift(placeholder);
  }
  agentSelect.replaceChildren(...options);
  if (selected) agentSelect.value = selected.name;
  agentCurrent.textContent = selected
    ? `Answering: ${selected.name}${selected.detail ? " — " + selected.detail : ""}`
    : catalogue.unavailable
      ? "No agent profile can answer here."
      : catalogue.settled
        ? "No agent profile is selected."
        : "Probing the agent profiles…";
  agentNotice.textContent = notice;
}

/**
 * Opens the agent picker on the reader's explicit action (spec #457
 * follow-up). This call is what settles the catalogue — reading and
 * navigation never make it, so they start no probe and no agent.
 */
async function openAgentPicker() {
  if (!sessionId) return;
  const current = ++agentSequence;
  error.textContent = "";
  try {
    const result = await app.callServerTool({
      name: "codetour_agent",
      arguments: { sessionId }
    });
    if (current !== agentSequence) return;
    const value = agentResult(result);
    if (value.sessionId !== sessionId || !value.agents) return;
    agentSessionId = sessionId;
    agentPicker.hidden = false;
    agentOpen.setAttribute("aria-expanded", "true");
    paintAgents(value.agents, "");
  } catch (cause) {
    if (current === agentSequence) error.textContent = cause instanceof Error ? cause.message : String(cause);
  }
}

/**
 * Chooses the answering agent on the reader's explicit action (spec #457
 * follow-up). The response carries the honest state: a refused choice —
 * unknown, not installed, already selected, or made while an answer streams —
 * repaints the real selection and says so in the notice, never pretending.
 */
async function chooseAgent() {
  const name = agentSelect.value;
  if (!name || !sessionId) return;
  const current = ++agentSequence;
  error.textContent = "";
  try {
    const result = await app.callServerTool({
      name: "codetour_agent",
      arguments: { sessionId, name }
    });
    if (current !== agentSequence) return;
    const value = agentResult(result);
    if (value.sessionId !== sessionId || !value.agents) return;
    agentSessionId = sessionId;
    // The tool's own text says exactly what happened; the select repaints
    // from the honest state, so a refused choice snaps back visibly.
    paintAgents(value.agents, resultText(result));
    if (value.conversation && adoptConversation(value)) {
      renderConversation(value.conversation, true);
    }
  } catch (cause) {
    if (current === agentSequence) error.textContent = cause instanceof Error ? cause.message : String(cause);
  }
}

/** The target of a review comment, spelled as the reading displays it. */
function spellReviewTarget(comment: ReviewComment): string {
  let spelled = comment.target.file ?? "this step";
  if (comment.target.line !== undefined) {
    spelled += ":" + comment.target.line;
    if (comment.target.endLine !== undefined) spelled += "-" + comment.target.endLine;
  }
  return spelled;
}

/**
 * Paints the displayed Step's review comments (ticket #469). Bodies render as
 * text, never interpolated HTML. New comments start checked; refreshing the
 * same list preserves what the reader unchecked for the explicit action.
 */
function renderReview(comments: ReviewComment[], hasStep: boolean) {
  reviewSection.hidden = !hasStep;
  reviewAdd.disabled = !hasStep;
  reviewSelection = reconcileReviewSelection(reviewSelection, comments.map(comment => comment.id));
  reviewEmpty.hidden = comments.length > 0;
  reviewList.replaceChildren(...comments.map(comment => {
    const row = document.createElement("label");
    row.className = "review-comment";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = reviewSelection.checked.has(comment.id);
    checkbox.addEventListener("change", () => {
      reviewSelection = setReviewCommentChecked(reviewSelection, comment.id, checkbox.checked);
    });
    const body = document.createElement("span");
    body.textContent = comment.body;
    const target = document.createElement("span");
    target.className = "review-target";
    target.textContent = spellReviewTarget(comment);
    row.append(checkbox, body, target);
    return row;
  }));
  renderActionState();
}

/**
 * Fetches the displayed Step's review comments (ticket #469). Model-free: the
 * app-only list tool starts no agent. A list that settled against a session or
 * selection the reader left is ignored; the guard is the review list's own, so
 * a fetch never invalidates a question in flight.
 */
async function loadReview() {
  if (!sessionId) return;
  const current = ++reviewSequence;
  try {
    const result = await app.callServerTool({
      name: "codetour_review_comments",
      arguments: { sessionId }
    });
    if (current !== reviewSequence) return;
    if (result.isError) throw new Error("The CodeTour MCP tool returned an error.");
    const value = result.structuredContent as
      | { sessionId?: string; revision?: number; comments?: ReviewComment[] }
      | undefined;
    if (value?.sessionId !== sessionId || value.revision !== lastRevision) return;
    renderReview(value.comments ?? [], reading?.step != null);
  } catch (cause) {
    if (current === reviewSequence) error.textContent = cause instanceof Error ? cause.message : String(cause);
  }
}

/**
 * Annotates the displayed target (ticket #469). Model-free: the app-only
 * create tool writes the Core retention and starts no agent.
 */
async function addReview() {
  const body = reviewBody.value.trim();
  const displayed = displayedIdentity();
  if (!body || !displayed) return;
  const current = ++reviewSequence;
  error.textContent = "";
  reviewAdd.disabled = true;
  try {
    const result = await app.callServerTool({
      name: "codetour_review_comment",
      arguments: { sessionId: displayed.sessionId, revision: displayed.revision, body }
    });
    if (current !== reviewSequence) return;
    if (result.isError) throw new Error("The CodeTour MCP tool returned an error.");
    reviewBody.value = "";
    await loadReview();
  } catch (cause) {
    if (current === reviewSequence) error.textContent = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (current === reviewSequence) reviewAdd.disabled = false;
  }
}

/**
 * The explicit analysis action (ticket #469): the one path that sends anything
 * to an agent — the checked comments, with the Step Context the shared
 * conversation composition grounds them in. Nothing is sent until the reader
 * acts; the analysis lands in the Step's conversation, painted like a question.
 */
async function askReview() {
  const displayed = displayedIdentity();
  if (!displayed) return;
  const commentIds = [...reviewSelection.checked];
  if (commentIds.length === 0) return;
  const question = reviewQuestion.value.trim();
  const current = beginConversationOperation("review");
  error.textContent = "";
  try {
    const result = await app.callServerTool({
      name: "codetour_review_ask",
      arguments: {
        sessionId: displayed.sessionId,
        revision: displayed.revision,
        commentIds,
        ...(question ? { question } : {})
      }
    });
    if (current !== conversationSequence || !isDisplayed(displayed)) return;
    const value = conversationResult(result);
    if (adoptConversation(value)) renderConversation(value.conversation, true);
    reviewQuestion.value = "";
  } catch (cause) {
    if (current === conversationSequence && isDisplayed(displayed)) {
      error.textContent = cause instanceof Error ? cause.message : String(cause);
    }
  } finally {
    endConversationOperation(current);
  }
}

tourSelect.addEventListener("change", () => void change(tourSelect.value, 0));
stepSelect.addEventListener("change", () => void change(tourSelect.value, Number(stepSelect.value)));
previous.addEventListener("click", () => {
  if (reading?.selectedTourId) void change(reading.selectedTourId, reading.selectedIndex - 1);
});
next.addEventListener("click", () => {
  if (reading?.selectedTourId) void change(reading.selectedTourId, reading.selectedIndex + 1);
});
askButton.addEventListener("click", () => void ask());
stopButton.addEventListener("click", () => void stop());
agentOpen.addEventListener("click", () => void openAgentPicker());
agentSelect.addEventListener("change", () => void chooseAgent());
questionInput.addEventListener("keydown", event => {
  if (event.key === "Enter") void ask();
});
reviewAdd.addEventListener("click", () => void addReview());
reviewAsk.addEventListener("click", () => void askReview());
reviewBody.addEventListener("keydown", event => {
  if (event.key === "Enter") void addReview();
});

// Register the tool result handler before connect so no Host delivery is
// missed. A delivered result is either the minimal opening acknowledgement
// (#461: the session identity only, no reading data) — adopt the identity and
// fetch the reading — or a full reading the Host relayed, painted directly.
app.ontoolresult = result => {
  const value = result.structuredContent;
  const isFullReading = value !== null && typeof value === "object" && "tours" in value;
  if (isFullReading) {
    try {
      const reading = readResult(result);
      if (adopt(reading)) render(reading);
    } catch (cause) {
      error.textContent = cause instanceof Error ? cause.message : String(cause);
    }
    return;
  }
  const id = openingSessionId(result);
  if (id) {
    if (id !== sessionId) {
      invalidateConversationOperation();
      sessionId = id;
      lastRevision = -1;
    }
    void refresh();
  }
};
app.onerror = cause => { error.textContent = String(cause); };
// Ticket #465 + US7/#464: view teardown releases the technical conversation
// and every agent process, but retains the ReadingSession so the Host can
// present the same identity and restore its selection on reopen. Explicit
// codetour_close remains the separate, destructive reading-disposal action.
// Best-effort: the Host may tear the view down without waiting.
app.onteardown = async () => {
  const id = sessionId;
  invalidateConversationOperation();
  sessionId = null;
  if (id) {
    try {
      await app.callServerTool({ name: "codetour_release", arguments: { sessionId: id } });
    } catch {
      // Teardown must not fail on a release the connection already dropped.
    }
  }
  return {};
};
const connected = app.connect().catch(cause => {
  error.textContent = cause instanceof Error ? cause.message : String(cause);
});
// Fetch on connect as well: a Host that opens the View without delivering a
// tool result still leaves the View with the current reading (#461).
void connected.then(() => refresh());
