/**
 * #457: a portable MCP Apps reading surface, not a second CodeTour engine.
 * All workspace discovery and step descriptions come from the production code.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { discoverWorkspaceTours, repositoryRoot } from "../../src/cli/workspaceTours";
import { stepTitle } from "../../src/cli/displayedStep";
import { renderStepDescriptionMarkdown } from "../../src/cli/stepDescription";
import { renderMarkdownToHtml } from "../../src/player/markdown";

const RESOURCE_URI = "ui://codetour/reader";
const HTML_FILE = fileURLToPath(new URL("./dist/mcp-app.html", import.meta.url));

function workspaceRoot(): string {
  const configured = path.resolve(process.env.CODETOUR_WORKSPACE ?? process.cwd());
  try {
    return repositoryRoot(configured);
  } catch {
    return configured;
  }
}

interface ReadingSelection {
  tourId: string;
  stepIndex: number;
}

/**
 * One current reading selection per workspace, held above the server instance:
 * the HTTP transport builds a fresh McpServer per request, so per-instance
 * state would not survive between calls. Only a fully validated selection is
 * ever written — a refused Tour or Step throws before touching this store, so
 * an invalid step leaves the selection intact (ticket #459).
 */
const readingSelections = new Map<string, ReadingSelection>();

function stepIndexValid(tour: { steps: unknown[] }, index: number): boolean {
  return tour.steps.length === 0
    ? index === 0
    : Number.isSafeInteger(index) && index >= 0 && index < tour.steps.length;
}

async function currentReading(tourId?: string, requestedIndex = 0) {
  const workspace = workspaceRoot();
  const tours = await discoverWorkspaceTours(workspace);
  let selected: (typeof tours)[number] | undefined;
  let index: number;
  if (tourId === undefined) {
    // Opening the reader restores the workspace's current selection when it
    // is still valid; otherwise reading starts at the first Tour's first step.
    const remembered = readingSelections.get(workspace);
    const rememberedTour = remembered
      ? tours.find(tour => tour.id === remembered.tourId)
      : undefined;
    if (remembered && rememberedTour && stepIndexValid(rememberedTour, remembered.stepIndex)) {
      selected = rememberedTour;
      index = remembered.stepIndex;
    } else {
      selected = tours[0];
      index = 0;
    }
    if (selected) {
      readingSelections.set(workspace, { tourId: selected.id, stepIndex: index });
    }
  } else {
    selected = tours.find(tour => tour.id === tourId);
    if (!selected) {
      throw new Error("Requested Tour is no longer available in this workspace.");
    }
    if (!Number.isSafeInteger(requestedIndex) || requestedIndex < 0) {
      throw new Error("Step index must be a non-negative integer.");
    }
    if (selected.steps.length && requestedIndex >= selected.steps.length) {
      throw new Error("Requested Step is no longer available in this Tour.");
    }
    index = selected.steps.length ? requestedIndex : 0;
    readingSelections.set(workspace, { tourId: selected.id, stepIndex: index });
  }
  const step = selected?.steps[index];
  // One shared pipeline (ADR 0007): the prepared Markdown of
  // renderStepDescriptionMarkdown, converted to sanitized HTML by the same
  // renderMarkdownToHtml every extension-owned HTML surface uses. The bundle
  // never instantiates its own Markdown engine or sanitizer; the sanitized
  // HTML travels beside the prepared Markdown, which stays the text fallback.
  const description = step
    ? await renderStepDescriptionMarkdown(workspace, step.description, { diagramMode: "source" })
    : null;
  return {
    tours: tours.map(tour => ({
      id: tour.id,
      title: tour.title,
      steps: tour.steps.map((item, i) => ({ index: i, title: stepTitle(item, i) }))
    })),
    selectedTourId: selected?.id ?? null,
    selectedIndex: index,
    step: step && description !== null ? {
      title: stepTitle(step, index),
      target: step.file || step.uri || step.directory || step.view || "",
      line: step.line ?? null,
      description,
      descriptionHtml: renderMarkdownToHtml(description)
    } : null,
    message: selected ? "This Tour has no steps." : "No Tours in this workspace."
  };
}

function answer(reading: Awaited<ReturnType<typeof currentReading>>) {
  // Always include text for clients that do not support MCP Apps. The full
  // description stays in structuredContent for the interactive UI.
  const selected = reading.tours.find(tour => tour.id === reading.selectedTourId);
  const summary = selected && reading.step
    ? selected.title + " — Step " + (reading.selectedIndex + 1) + "/" + selected.steps.length +
      ": " + reading.step.title + " (" + (reading.step.target || "no file") + ")"
    : reading.message;
  return { content: [{ type: "text" as const, text: summary || "No Tour available." }], structuredContent: reading };
}

export function createCodeTourAppServer() {
  const server = new McpServer({ name: "CodeTour MCP App Spike", version: "0.1.0" });

  registerAppTool(server, "show_codetour", {
    title: "Show CodeTour",
    description: "Open the guided CodeTour reader for this workspace.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
    _meta: {
      ui: {
        resourceUri: RESOURCE_URI,
        // App-only (ticket #460, spec #457 decision 2): the model neither sees
        // nor calls the opening tool. The reader opens on an explicit user
        // action from the Host's own UI — globally (app list) or inside a
        // thread — with no arguments; ACP never forces an opening.
        visibility: ["app"],
        entrypoints: [{ type: "global" }, { type: "thread" }]
      }
    }
  }, async () => {
    // Minimal opening acknowledgement (ticket #461, spec #457 decision 2): the
    // opening still establishes or restores the workspace's reading selection,
    // but its result carries no reading data — only a text fallback for
    // clients without MCP Apps support. The View fetches the reading itself
    // through the app-only codetour_reading tool, so a Host has nothing
    // graphical to re-inject into a later model message, structuredContent
    // included — even where a Host exposes the opening tool to the model.
    await currentReading();
    return {
      content: [{
        type: "text" as const,
        text: "CodeTour reader opened. The reading data stays in the app view and is not added to the model context."
      }]
    };
  });

  // The View's own data fetch (ticket #461, spec #457 decision 2): the opening
  // result carries no reading data, so the View retrieves the current reading
  // itself through this app-only tool. No arguments — the server restores the
  // workspace's current selection, exactly like an opening did before #461.
  registerAppTool(server, "codetour_reading", {
    title: "Read the current CodeTour reading",
    description: "Fetch the current reading for the interactive reader without an LLM call.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: RESOURCE_URI, visibility: ["app"] } }
  }, async () => answer(await currentReading()));

  registerAppTool(server, "codetour_step", {
    title: "Read a CodeTour step",
    description: "Read a selected step in the interactive reader without an LLM call.",
    inputSchema: z.object({ tourId: z.string(), stepIndex: z.number().int().nonnegative() }),
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: RESOURCE_URI, visibility: ["app"] } }
  }, async ({ tourId, stepIndex }) => answer(await currentReading(tourId, stepIndex)));

  registerAppResource(server, RESOURCE_URI, RESOURCE_URI, { mimeType: RESOURCE_MIME_TYPE },
    async () => {
      // One fresh nonce per resource read (ticket #466): the CSP meta and the
      // inlined module script carry the same nonce, so script-src needs no
      // 'unsafe-inline' and inline event-handler attributes stay blocked by
      // the policy itself. vite does not preserve extra attributes when it
      // inlines the script, so the nonce is stamped on the built tag here.
      const nonce = randomBytes(16).toString("base64url");
      const html = (await fs.readFile(HTML_FILE, "utf8")).replaceAll("__CSP_NONCE__", nonce);
      const stamped = html.replace(
        '<script type="module" crossorigin>',
        `<script type="module" crossorigin nonce="${nonce}">`
      );
      if (stamped === html) {
        // Fail closed: without the nonce on its only script the bundle cannot
        // run under its own policy, and the contract test guards the shape.
        throw new Error("The built bundle's module script tag changed shape; cannot stamp the CSP nonce.");
      }
      return {
        contents: [{
          uri: RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: stamped
          // No network access or external origin is required by this bundled UI.
        }]
      };
    }
  );

  return server;
}
