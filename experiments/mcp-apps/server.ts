/**
 * #457: a portable MCP Apps reading surface, not a second CodeTour engine.
 * All workspace discovery and step descriptions come from the production code.
 *
 * The reading selection is not held here: the shared reading-session manager
 * (src/cli/readingSession.ts, ticket #464) is the authority for the session,
 * the canonical Tour Workspace, the Tour, the Tour Step and the selection
 * revision — the same authority the ACP façade reads. Association is explicit:
 * a view presents the session identity the server issued, an identity the
 * server does not hold is refused, and nothing is ever inferred from the
 * thread an Entrypoint opened in.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { repositoryRoot } from "../../src/cli/workspaceTours";
import { stepTitle } from "../../src/cli/displayedStep";
import { renderStepDescriptionMarkdown } from "../../src/cli/stepDescription";
import { renderMarkdownToHtml } from "../../src/player/markdown";
import {
  ReadingSessionManager,
  type ReadingSession
} from "../../src/cli/readingSession";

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

/**
 * The default reading-session authority, held above the server instance: the
 * HTTP transport builds a fresh McpServer per request, so per-instance state
 * would not survive between calls. A Host that shares one manager across
 * interfaces injects its own through `createCodeTourAppServer`.
 */
const readingSessions = new ReadingSessionManager();

/**
 * Renders one held session as the reading the view paints. The selection, the
 * Tour Workspace and the revision come from the manager's snapshot; only the
 * description rendering happens here, through the shared pipelines.
 */
async function renderReading(session: ReadingSession) {
  const selected = session.selection;
  const step = selected?.tour.steps[selected.stepIndex];
  // One shared pipeline (ADR 0007): the prepared Markdown of
  // renderStepDescriptionMarkdown, converted to sanitized HTML by the same
  // renderMarkdownToHtml every extension-owned HTML surface uses. The bundle
  // never instantiates its own Markdown engine or sanitizer; the sanitized
  // HTML travels beside the prepared Markdown, which stays the text fallback.
  const description = step
    ? await renderStepDescriptionMarkdown(session.workspace, step.description, { diagramMode: "source" })
    : null;
  return {
    sessionId: session.id,
    revision: session.revision,
    workspace: session.workspace,
    tours: session.tours.map(tour => ({
      id: tour.id,
      title: tour.title,
      steps: tour.steps.map((item, i) => ({ index: i, title: stepTitle(item, i) }))
    })),
    selectedTourId: selected?.tour.id ?? null,
    selectedIndex: selected?.stepIndex ?? 0,
    step: step && description !== null && selected ? {
      title: stepTitle(step, selected.stepIndex),
      target: step.file || step.uri || step.directory || step.view || "",
      line: step.line ?? null,
      description,
      descriptionHtml: renderMarkdownToHtml(description)
    } : null,
    message: selected ? "This Tour has no steps." : "No Tours in this workspace."
  };
}

function answer(reading: Awaited<ReturnType<typeof renderReading>>) {
  // Always include text for clients that do not support MCP Apps. The full
  // description stays in structuredContent for the interactive UI.
  const selected = reading.tours.find(tour => tour.id === reading.selectedTourId);
  const summary = selected && reading.step
    ? selected.title + " — Step " + (reading.selectedIndex + 1) + "/" + selected.steps.length +
      ": " + reading.step.title + " (" + (reading.step.target || "no file") + ")"
    : reading.message;
  return { content: [{ type: "text" as const, text: summary || "No Tour available." }], structuredContent: reading };
}

export interface CodeTourAppServerOptions {
  /** The shared reading-session authority; the module-level default when absent. */
  readonly readingSessions?: ReadingSessionManager;
}

export function createCodeTourAppServer(options: CodeTourAppServerOptions = {}) {
  const sessions = options.readingSessions ?? readingSessions;
  const server = new McpServer({ name: "CodeTour MCP App Spike", version: "0.1.0" });

  registerAppTool(server, "show_codetour", {
    title: "Show CodeTour",
    description: "Open the guided CodeTour reader for this workspace.",
    inputSchema: z.object({ sessionId: z.string().optional() }),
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
  }, async ({ sessionId }) => {
    const workspace = workspaceRoot();
    // Association is explicit (ticket #464): no identity opens a new, isolated
    // session; a presented identity restores only that same session, and an
    // identity the server does not hold is refused — never inferred from the
    // thread the Entrypoint opened in.
    const session = sessionId === undefined
      ? await sessions.open({ workspace })
      : await sessions.restore({ workspace, sessionId });
    return answer(await renderReading(session));
  });

  registerAppTool(server, "codetour_step", {
    title: "Read a CodeTour step",
    description: "Read a selected step in the interactive reader without an LLM call.",
    inputSchema: z.object({
      sessionId: z.string().optional(),
      tourId: z.string(),
      stepIndex: z.number().int().nonnegative()
    }),
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: RESOURCE_URI, visibility: ["app"] } }
  }, async ({ sessionId, tourId, stepIndex }) => {
    if (sessionId === undefined) {
      // With reading sessions open the association is ambiguous: the server
      // asks for it explicitly rather than guessing which reader this call
      // belongs to (ticket #464).
      throw new Error(
        "An explicit reading session is required: open the reader with show_codetour and pass " +
        "the sessionId it returned. The server never infers a reader from the thread."
      );
    }
    // The manager validates the selection against the Tours discovered now in
    // the session's own canonical workspace; a refused selection changes
    // nothing, and an identity held for another workspace is refused.
    const session = await sessions.select({ sessionId, workspace: workspaceRoot(), tourId, stepIndex });
    return answer(await renderReading(session));
  });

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
