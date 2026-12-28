import { App } from "@modelcontextprotocol/ext-apps";
import { enhanceDiagrams } from "./diagramView";

type StepLabel = { index: number; title: string };
type TourLabel = { id: string; title: string; steps: StepLabel[] };
type Step = { title: string; target: string; line: number | null; description: string; descriptionHtml?: string };
type Reading = {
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
const target = element<HTMLDivElement>("target");
const description = element<HTMLDivElement>("description");
const error = element<HTMLParagraphElement>("error");

let reading: Reading | null = null;
let sequence = 0;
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
  title.textContent = value.step?.title ?? (value.message ?? "No Tour available");
  target.textContent = value.step?.target
    ? value.step.target + (value.step.line ? ":" + value.step.line : "")
    : "";
  // The server converts the prepared Markdown through the one shared ADR 0007
  // pipeline (renderMarkdownToHtml) and the bundle renders that sanitized
  // HTML; it never instantiates its own Markdown engine or sanitizer, and the
  // bundle's CSP denies any external load. The prepared Markdown remains the
  // text-only fallback when no sanitized HTML was provided.
  if (value.step?.descriptionHtml !== undefined) {
    description.innerHTML = value.step.descriptionHtml;
  } else {
    description.textContent = value.step?.description ?? "";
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

async function change(tourId: string, stepIndex: number) {
  const current = ++sequence;
  error.textContent = "";
  try {
    const result = await app.callServerTool({
      name: "codetour_step",
      arguments: { tourId, stepIndex }
    });
    if (current === sequence) render(readResult(result));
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
    if (!reading) render(readResult(result));
  } catch (cause) {
    error.textContent = cause instanceof Error ? cause.message : String(cause);
  }
};
app.onerror = cause => { error.textContent = String(cause); };
app.onteardown = async () => ({});
void app.connect().catch(cause => {
  error.textContent = cause instanceof Error ? cause.message : String(cause);
});
