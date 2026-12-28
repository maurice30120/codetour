import { App } from "@modelcontextprotocol/ext-apps";
import { enhanceDiagrams } from "./diagramView";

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
type Reading = {
  /** The reading-session identity the server issued (ticket #464). */
  sessionId: string;
  /** The selection revision of this reading (ticket #464). */
  revision: number;
  tours: TourLabel[];
  selectedTourId: string | null;
  selectedIndex: number;
  step: Step | null;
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
const error = element<HTMLParagraphElement>("error");

let reading: Reading | null = null;
let sequence = 0;
/** The session this view is associated with, and the newest revision painted. */
let sessionId: string | null = null;
let lastRevision = -1;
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

/** Whether the Host advertised the link-opening capability this UI can use. */
function hostCanOpenLinks(): boolean {
  return app.getHostCapabilities()?.openLinks !== undefined;
}

/** The limit stated when no Host adapter can open a target (ticket #468). */
function limitText(url: string): string {
  return "This host cannot open links; open " + url + " manually.";
}

/**
 * Ask the Host adapter to open a Host file URL, stating the limit when the
 * Host cannot or refuses. The outcome is reported as text; nothing is
 * pretended about an opening the Host did not perform.
 */
async function openViaHost(url: string, limit: HTMLElement): Promise<void> {
  if (!hostCanOpenLinks()) {
    limit.textContent = limitText(url);
    return;
  }
  try {
    const result = await app.openLink({ url });
    limit.textContent = result.isError ? "The host refused to open " + url + "." : "";
  } catch (cause) {
    limit.textContent = "The host could not open the link: " +
      (cause instanceof Error ? cause.message : String(cause));
  }
}

function render(value: Reading) {
  reading = value;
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

  // Open the target through the Host adapter when it offers one; state the
  // limit otherwise (ticket #468).
  const targetUrl = step?.targetUrl;
  openTarget.hidden = !targetUrl;
  openTarget.onclick = targetUrl ? () => void openViaHost(targetUrl, openLimit) : null;
  openLimit.textContent = targetUrl && !hostCanOpenLinks() ? limitText(targetUrl) : "";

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
    openArrival.onclick = arrivalUrl ? () => void openViaHost(arrivalUrl, diffLinkLimit) : null;
    openBase.onclick = baseUrl ? () => void openViaHost(baseUrl, diffLinkLimit) : null;
    diffLinkCommand.textContent = ready ? diffLink.command ?? "" : "";
    const anyUrl = diffLink.targetUrl ?? arrivalUrl ?? baseUrl;
    if (ready && anyUrl && !hostCanOpenLinks()) {
      diffLinkLimit.textContent = limitText(anyUrl);
    }
  }
  // Ticket #467: drawn Mermaid diagrams (sanitized SVG data URIs from the
  // shared renderer) gain zoom, pan and reset controls. A no-op when the
  // description carries no diagram.
  enhanceDiagrams(description);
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
 * Whether a result may repaint this view (ticket #464): a response that
 * settled against an older selection revision belongs to a selection the
 * reader has left, so it is ignored; a different session identity is a new
 * association and repaints whatever it carries.
 */
function adopt(value: Reading): boolean {
  if (value.sessionId !== sessionId) {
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
  const current = ++sequence;
  error.textContent = "";
  try {
    const result = await app.callServerTool({
      name: "codetour_step",
      // The association is explicit (ticket #464): every call presents the
      // session identity the opening result issued, never a thread identity.
      arguments: { sessionId: sessionId ?? undefined, tourId, stepIndex }
    });
    if (current !== sequence) return;
    const value = readResult(result);
    if (adopt(value)) render(value);
  } catch (cause) {
    if (current === sequence) error.textContent = cause instanceof Error ? cause.message : String(cause);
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

// Register initial tool result handler before connect to avoid losing the opening data.
app.ontoolresult = result => {
  try {
    const value = readResult(result);
    if (adopt(value)) render(value);
  } catch (cause) {
    error.textContent = cause instanceof Error ? cause.message : String(cause);
  }
};
app.onerror = cause => { error.textContent = String(cause); };
app.onteardown = async () => ({});
void app.connect().catch(cause => {
  error.textContent = cause instanceof Error ? cause.message : String(cause);
});
