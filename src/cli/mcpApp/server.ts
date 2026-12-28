/**
 * #457: a portable MCP Apps reading surface, not a second CodeTour engine.
 * All workspace discovery and step descriptions come from the production code.
 *
 * This module is the one server that both the shipped CLI entry
 * (`codetour mcp-app serve`, ticket #471) and the development harness in
 * `experiments/mcp-apps/` serve. Each entry injects how the single-file UI
 * bundle is loaded: an installed archive ships it next to the CLI bundle,
 * while the experiment builds its own copy under experiments/mcp-apps/dist.
 *
 * The server is reading-only (ADR 0038 reading-only exception): Tour
 * discovery, titles, step selection and descriptions. Generation stays with
 * the skill and the local creation commands, and no write capability is
 * exposed here.
 */
import { randomBytes } from "node:crypto";
import * as path from "node:path";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { discoverWorkspaceTours, repositoryRoot } from "../workspaceTours";
import { stepTitle } from "../displayedStep";
import { renderStepDescriptionMarkdown } from "../stepDescription";
import { renderMarkdownToHtml } from "../../player/markdown";

// Replaced by the CLI bundle with the package version (webpack.config.js); a
// compiled test, the experiment or another embedder runs without it.
declare const CODETOUR_VERSION: string;

/** The version this server reports to a Host, as the CLI reports its own. */
function cliVersion(): string {
  return typeof CODETOUR_VERSION === "string" ? CODETOUR_VERSION : "development";
}

/** The one MCP Apps resource every Host renders: the CodeTour reader. */
export const READER_RESOURCE_URI = "ui://codetour/reader";

export interface CodeTourAppServerOptions {
  /** Loads the bundled single-file UI the reader resource serves. */
  loadReaderHtml(): Promise<string>;
}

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
  // Diagrams use the renderer's default rasterized mode (ADR 0045, amended
  // for this surface by ticket #467): the single-file bundle has no Mermaid
  // runtime of its own and its CSP forbids fetching one, so — like the web
  // reader and the static export — it receives the author's fence drawn by
  // the shared renderer as a sanitized SVG data URI. Zoom, pan and reset are
  // client-side presentation over that image, not a second rendering engine.
  const description = step
    ? await renderStepDescriptionMarkdown(workspace, step.description, { diagramMode: "rasterized" })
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

/**
 * Stamps a fresh per-read CSP nonce on the built bundle (ticket #466): the
 * CSP meta and the inlined module script carry the same nonce, so script-src
 * needs no 'unsafe-inline' and inline event-handler attributes stay blocked
 * by the policy itself. vite does not preserve extra attributes when it
 * inlines the script, so the nonce is stamped on the built tag here. Fails
 * closed: without the nonce on its only script the bundle cannot run under
 * its own policy.
 *
 * The placeholder is replaced with split/join rather than replaceAll because
 * the root compile targets ES2019, whose lib has no replaceAll.
 */
function stampCspNonce(html: string): string {
  const nonce = randomBytes(16).toString("base64url");
  const substituted = html.split("__CSP_NONCE__").join(nonce);
  const stamped = substituted.replace(
    '<script type="module" crossorigin>',
    `<script type="module" crossorigin nonce="${nonce}">`
  );
  if (stamped === substituted) {
    throw new Error("The built bundle's module script tag changed shape; cannot stamp the CSP nonce.");
  }
  return stamped;
}

export function createCodeTourAppServer(options: CodeTourAppServerOptions) {
  const server = new McpServer({ name: "codetour", version: cliVersion() });

  registerAppTool(server, "show_codetour", {
    title: "Show CodeTour",
    description: "Open the guided CodeTour reader for this workspace.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
    _meta: {
      ui: {
        resourceUri: READER_RESOURCE_URI,
        // App-only (ticket #460, spec #457 decision 2): the model neither sees
        // nor calls the opening tool. The reader opens on an explicit user
        // action from the Host's own UI — globally (app list) or inside a
        // thread — with no arguments; ACP never forces an opening.
        visibility: ["app"],
        entrypoints: [{ type: "global" }, { type: "thread" }]
      }
    }
  }, async () => answer(await currentReading()));

  registerAppTool(server, "codetour_step", {
    title: "Read a CodeTour step",
    description: "Read a selected step in the interactive reader without an LLM call.",
    inputSchema: z.object({ tourId: z.string(), stepIndex: z.number().int().nonnegative() }),
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: READER_RESOURCE_URI, visibility: ["app"] } }
  }, async ({ tourId, stepIndex }) => answer(await currentReading(tourId, stepIndex)));

  registerAppResource(server, READER_RESOURCE_URI, READER_RESOURCE_URI, { mimeType: RESOURCE_MIME_TYPE },
    async () => ({
      contents: [{
        uri: READER_RESOURCE_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: stampCspNonce(await options.loadReaderHtml())
        // No network access or external origin is required by this bundled UI.
      }]
    })
  );

  return server;
}
