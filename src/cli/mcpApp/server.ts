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
 * discovery, titles, step selection, descriptions, code and diffs. Generation
 * stays with the skill and the local creation commands, and no write
 * capability is exposed here.
 */
import { statSync } from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { discoverWorkspaceTours, repositoryRoot } from "../workspaceTours";
import { describeDisplayedStep, stepTitle } from "../displayedStep";
import { renderStepDescriptionMarkdown } from "../stepDescription";
import {
  freezeReadonlyTourRefs,
  resolveReadonlyStepContext,
  stepCodeProvenance,
  type ReadonlyStepContext
} from "../stepContext";
import { stepDiffLinkData } from "../stepDiffLink";
import { hostFileUrl } from "../hostFileUrl";
import { renderMarkdownToHtml } from "../../player/markdown";
import type { FrozenTourRefs } from "../../core/codeProvenance";
import type { CodeTour, CodeTourStep } from "../../store";

// Replaced by the CLI bundle with the package version (webpack.config.js); a
// compiled test, the experiment or another embedder runs without it.
declare const CODETOUR_VERSION: string;

/** The version this server reports to a Host, as the CLI reports its own. */
function cliVersion(): string {
  return typeof CODETOUR_VERSION === "string" ? CODETOUR_VERSION : "development";
}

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

/**
 * The refs a Tour's code is read at, frozen once per workspace and Tour — the
 * same rule the ACP façade applies (ADR 0043): a branch or tag resolves to the
 * commit it pointed at when the reading first touched the Tour, so a later
 * move of the branch never substitutes another version of the code.
 */
const frozenRefs = new Map<string, FrozenTourRefs>();

function refsFor(workspace: string, tour: CodeTour): FrozenTourRefs {
  const key = JSON.stringify([workspace, tour.id]);
  const existing = frozenRefs.get(key);
  if (existing) return existing;
  const refs = freezeReadonlyTourRefs(workspace, tour);
  frozenRefs.set(key, refs);
  return refs;
}

/**
 * The code section of a Step reading, decided by the one shared resolution
 * every reader uses (ADR 0043): the numbered preview around the Tour Anchor,
 * the complete unified diff of a comparison, or the diagnostic of a target
 * that cannot be shown — never a substituted version, never a truncation. A
 * Step that displays no code section (no target, a directory, a VS Code-only
 * action) contributes none; its note travels beside the target instead.
 */
function codeSection(context: ReadonlyStepContext) {
  if (context.kind !== "code" && context.kind !== "diff" && context.kind !== "unavailable") {
    return {};
  }
  return {
    code: {
      kind: context.kind,
      ...(context.label ? { label: context.label } : {}),
      ...(context.text !== undefined ? { text: context.text } : {}),
      // The anchor diagnostic of a readable target travels as the Step's note
      // (describeDisplayedStep decides that once for every surface); only an
      // unavailable target carries its reason here.
      ...(context.kind === "unavailable" && context.diagnostic
        ? { diagnostic: context.diagnostic }
        : {}),
      ...(context.anchorLine !== undefined ? { anchorLine: context.anchorLine } : {}),
      ...(context.comparison ? { comparison: context.comparison } : {})
    }
  };
}

/**
 * The Host file URL of a Step's file target, its anchor line travelling as
 * the `#L<line>` fragment the Host's file handler parses — the target the
 * host adapter can open (ticket #468). Absent for a target that is not an
 * existing file inside the workspace: a non-file URI, a directory, a view, a
 * missing file or a path escaping the workspace is a limit the UI states,
 * never a substituted target (ADR 0043). The URL names the workspace file,
 * as the follow location of ADR 0050 does; the Code Provenance beside it
 * states which version this reader displays.
 */
function targetUrlFor(
  workspace: string,
  step: CodeTourStep,
  context: ReadonlyStepContext
): string | undefined {
  let absolute: string | undefined;
  if (step.file) {
    absolute = path.resolve(workspace, step.file);
  } else if (step.uri) {
    try {
      const uri = new URL(step.uri);
      if (uri.protocol === "file:") absolute = fileURLToPath(uri);
    } catch {
      return undefined;
    }
  }
  if (!absolute) return undefined;
  const relative = path.relative(workspace, absolute);
  if (!relative || relative === ".." ||
      relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    return undefined;
  }
  try {
    if (!statSync(absolute).isFile()) return undefined;
  } catch {
    return undefined;
  }
  const line = context.anchorLine ?? step.line;
  return hostFileUrl(absolute) + (line ? "#L" + line : "");
}

/**
 * One Step as this reading surface displays it: the target, title and note
 * spelled by the shared display decision, the code the shared Step Context
 * resolution settled on, and the Code Provenance of the displayed version.
 * The description is always rendered, whatever the code resolution found.
 */
async function readStep(workspace: string, tour: CodeTour, step: CodeTourStep, index: number) {
  const refs = refsFor(workspace, tour);
  const context = resolveReadonlyStepContext(workspace, tour, step, refs);
  const described = describeDisplayedStep(step, index, context);
  // The Step Diff Link facts of a Step that declares a comparison, from the
  // one decision the ACP block renders too (ADR 0048); a Step that compares
  // nothing contributes no section.
  const diffLink = stepDiffLinkData(workspace, tour, index, refs);
  const targetUrl = targetUrlFor(workspace, step, context);
  // One shared pipeline (ADR 0007): the prepared Markdown of
  // renderStepDescriptionMarkdown, converted to sanitized HTML by the same
  // renderMarkdownToHtml every extension-owned HTML surface uses (ticket
  // #466). The bundle never instantiates its own Markdown engine or
  // sanitizer; the sanitized HTML travels beside the prepared Markdown,
  // which stays the text fallback.
  // Diagrams use the renderer's default rasterized mode (ADR 0045, amended
  // for this surface by ticket #467): the single-file bundle has no Mermaid
  // runtime of its own and its CSP forbids fetching one, so — like the web
  // reader and the static export — it receives the author's fence drawn by
  // the shared renderer as a sanitized SVG data URI. Zoom, pan and reset are
  // client-side presentation over that image, not a second rendering engine.
  const description = await renderStepDescriptionMarkdown(workspace, step.description, { diagramMode: "rasterized" });
  return {
    title: described.title,
    target: described.target,
    line: context.anchorLine ?? step.line ?? null,
    description,
    descriptionHtml: renderMarkdownToHtml(description),
    provenance: stepCodeProvenance(workspace, tour, refs, context),
    ...(described.note ? { note: described.note } : {}),
    ...codeSection(context),
    ...(diffLink.kind === "none" ? {} : { diffLink }),
    ...(targetUrl ? { targetUrl } : {})
  };
}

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
  return {
    tours: tours.map(tour => ({
      id: tour.id,
      title: tour.title,
      steps: tour.steps.map((item, i) => ({ index: i, title: stepTitle(item, i) }))
    })),
    selectedTourId: selected?.id ?? null,
    selectedIndex: index,
    step: step && selected ? await readStep(workspace, selected, step, index) : null,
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

export function createCodeTourAppServer(options: CodeTourAppServerOptions) {
  const server = new McpServer({ name: "codetour", version: cliVersion() });

  // Ticket #463, spec #457 decision 4: experimental, DEFAULT-OFF fallback for
  // Hosts that offer no direct (Entrypoint) opening — VS Code documents no
  // Entrypoints support as of 2026-12-28 (see VSCODE.md). The explicit opt-in
  // CODETOUR_EXPERIMENTAL_MODEL_OPENING=1 exposes ONLY show_codetour to the
  // model; codetour_step stays app-only, so step navigation remains
  // model-free. Any value other than exactly "1" keeps the default. Cost,
  // documented in VSCODE.md: the model sees the tool in every session's tool
  // list and may call it (LLM tokens, latency, model-mediated opening); this
  // fallback does NOT validate model-free opening.
  const modelOpening = process.env.CODETOUR_EXPERIMENTAL_MODEL_OPENING === "1";

  registerAppTool(server, "show_codetour", {
    title: "Show CodeTour",
    description: "Open the guided CodeTour reader for this workspace.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
    _meta: {
      ui: {
        resourceUri: READER_RESOURCE_URI,
        // App-only by default (ticket #460, spec #457 decision 2): the model
        // neither sees nor calls the opening tool. The reader opens on an
        // explicit user action from the Host's own UI — globally (app list)
        // or inside a thread — with no arguments; ACP never forces an
        // opening. Only the explicit experimental opt-in above (ticket #463)
        // adds "model" to this visibility.
        visibility: modelOpening ? ["model", "app"] : ["app"],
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
    // included. This matters most under the #463 opt-in above, where the model
    // may call show_codetour: even then the result leaks no reading data.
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
    _meta: { ui: { resourceUri: READER_RESOURCE_URI, visibility: ["app"] } }
  }, async () => answer(await currentReading()));

  registerAppTool(server, "codetour_step", {
    title: "Read a CodeTour step",
    description: "Read a selected step in the interactive reader without an LLM call.",
    inputSchema: z.object({ tourId: z.string(), stepIndex: z.number().int().nonnegative() }),
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: READER_RESOURCE_URI, visibility: ["app"] } }
  }, async ({ tourId, stepIndex }) => answer(await currentReading(tourId, stepIndex)));

  registerAppResource(server, READER_RESOURCE_URI, READER_RESOURCE_URI, { mimeType: RESOURCE_MIME_TYPE },
    async () => {
      // One fresh nonce per resource read (ticket #466): the CSP meta and the
      // inlined module script carry the same nonce, so script-src needs no
      // 'unsafe-inline' and inline event-handler attributes stay blocked by
      // the policy itself. vite does not preserve extra attributes when it
      // inlines the script, so the nonce is stamped on the built tag here.
      const nonce = randomBytes(16).toString("base64url");
      // The placeholder is replaced with split/join rather than replaceAll
      // because the root compile targets ES2019, whose lib has no replaceAll.
      const html = (await options.loadReaderHtml()).split("__CSP_NONCE__").join(nonce);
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
          uri: READER_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: stamped
          // No network access or external origin is required by this bundled UI.
        }]
      };
    }
  );

  return server;
}
