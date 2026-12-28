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
 * capability over the workspace's Tours is exposed here. The one writing
 * surface is the reader's own review comments (ticket #469), retained by the
 * Core under the workspace's Git directory — never in the Tours — and sent to
 * an agent only on the reader's explicit action. ADR 0056 adds one bounded
 * explicit action: when trusted Host configuration declares an Editor Adapter,
 * `codetour_open` opens the current validated target or diff side through that
 * adapter, inside the canonical Tour Workspace and without a shell. It starts
 * no agent and sends no prompt; without a declaration the tool is absent.
 *
 * The reading selection is not held here either: the shared reading-session
 * manager (src/cli/readingSession.ts, ticket #464) is the authority for the
 * session, the canonical Tour Workspace, the Tour, the Tour Step and the
 * selection revision — the same authority the ACP façade reads. Association
 * is explicit: a view presents the session identity the server issued, an
 * identity the server does not hold is refused, and nothing is ever inferred
 * from the thread an Entrypoint opened in.
 */
import { statSync } from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { repositoryRoot } from "../workspaceTours";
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
import { ReadingSessionManager, type ReadingSession } from "../readingSession";
import type { FrozenTourRefs } from "../../core/codeProvenance";
import type { CodeTour, CodeTourStep } from "../../store";
import { createMcpAppConversation, type McpAppConversation } from "./conversation";
import { createMcpAppReviewComments, type McpAppReviewComments } from "./reviewComments";
import { declaredEditorAdapter, openWithEditorAdapter } from "./editorAdapter";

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
  /**
   * The shared reading-session authority (ticket #464); the module-level
   * default when absent. A Host that shares one manager across interfaces —
   * the ACP façade and this server — injects it here.
   */
  readonly readingSessions?: ReadingSessionManager;
  /**
   * The Tour Step conversation composition (ticket #465); the module-level
   * default when absent, sharing this module's frozen-refs resolution so the
   * code a question sends is the code the reading displays (ADR 0043).
   */
  readonly conversation?: McpAppConversation;
  /**
   * The review-comment composition (ticket #469); the default when absent is
   * derived from the conversation composition in use, sharing this module's
   * frozen-refs resolution so a comment attaches to the target the reading
   * displays and an explicit analysis is grounded in the code it shows.
   */
  readonly reviewComments?: McpAppReviewComments;
}

function workspaceRoot(): string {
  const configured = path.resolve(process.env.CODETOUR_WORKSPACE ?? process.cwd());
  try {
    return repositoryRoot(configured);
  } catch {
    return configured;
  }
}

/**
 * The default reading-session authority, held above the server instance:
 * the HTTP transport builds a fresh McpServer per request, so per-instance
 * state would not survive between calls (ticket #464).
 */
const readingSessions = new ReadingSessionManager();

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
 * The default conversation composition, held above the server instance like
 * the reading-session authority: the HTTP transport builds a fresh McpServer
 * per request, so the readers and the agent processes they start must not be
 * per-instance (ticket #465). It shares this module's frozen-refs resolution,
 * so the code a question sends is the code the reading displays (ADR 0043).
 * No reader exists until a question is asked: importing this module starts no
 * probe, no agent and no process.
 */
const stepConversations = createMcpAppConversation({ refsFor });

/** The module-level default conversation composition (ticket #465). */
export function defaultAppConversation(): McpAppConversation {
  return stepConversations;
}

/**
 * The default review-comment compositions, one per conversation composition in
 * use and held above the server instance like the conversation composition
 * itself (ticket #469): the HTTP transport builds a fresh McpServer per
 * request, so the wiring must not be per-instance. A Host that injects its own
 * conversation composition gets a review composition wired to that same
 * composition — the only path from a comment to an agent is the reader's
 * explicit analysis action through the conversation in use — and every default
 * shares this module's frozen-refs resolution, so a comment attaches to the
 * target the reading displays (ADR 0043). Importing this module starts no
 * probe, no agent and no process.
 */
const defaultReviews = new WeakMap<McpAppConversation, McpAppReviewComments>();

function defaultReviewFor(conversation: McpAppConversation): McpAppReviewComments {
  let review = defaultReviews.get(conversation);
  if (!review) {
    review = createMcpAppReviewComments({ conversation, refsFor });
    defaultReviews.set(conversation, review);
  }
  return review;
}

/**
 * The refusal an app-only call without the session identity earns (ticket
 * #464): with reading sessions open the association is ambiguous, so the
 * server asks for it explicitly rather than guessing which reader the call
 * belongs to.
 */
const EXPLICIT_SESSION_REQUIRED =
  "An explicit reading session is required: open the reader with show_codetour and pass " +
  "the sessionId it returned. The server never infers a reader from the thread.";

/** Refuses an action captured on a selection the reader has already left. */
function assertDisplayedRevision(session: ReadingSession, revision: number): void {
  if (session.revision !== revision) {
    throw new Error(
      "The reading moved before the request; the displayed revision is stale. " +
      "Fetch the current reading and try again."
    );
  }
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

/**
 * Renders one held session as the reading the view paints. The selection, the
 * Tour Workspace and the revision come from the manager's snapshot (ticket
 * #464); the Step itself is rendered by the shared pipelines above. The
 * selected Step's Tour Step Conversation travels beside it (ticket #465) when
 * the reader has asked anything there — so a return to a visited Step finds
 * its exchanges — and starts nothing when it has not.
 */
async function renderReading(
  session: ReadingSession,
  conversation: McpAppConversation,
  editorOpen = false
) {
  const selected = session.selection;
  const step = selected?.tour.steps[selected.stepIndex];
  const stepConversation = selected ? conversation.view(session) : undefined;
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
    ...(editorOpen ? { editorOpen: true } : {}),
    step: step && selected ? await readStep(session.workspace, selected.tour, step, selected.stepIndex) : null,
    ...(stepConversation ? { conversation: stepConversation } : {}),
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

export function createCodeTourAppServer(options: CodeTourAppServerOptions) {
  const sessions = options.readingSessions ?? readingSessions;
  const conversation = options.conversation ?? stepConversations;
  const review = options.reviewComments ?? defaultReviewFor(conversation);
  const editorAdapter = declaredEditorAdapter();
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
    inputSchema: z.object({ sessionId: z.string().optional() }),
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
  }, async ({ sessionId }) => {
    const workspace = workspaceRoot();
    // Association is explicit (ticket #464): no identity opens a new, isolated
    // session; a presented identity restores only that same session, and an
    // identity the server does not hold is refused — never inferred from the
    // thread the Entrypoint opened in.
    const session = sessionId === undefined
      ? await sessions.open({ workspace })
      : await sessions.restore({ workspace, sessionId });
    // Minimal opening acknowledgement (ticket #461, spec #457 decision 2): the
    // opening establishes or restores the reading session, but its result
    // carries no reading data — only a text fallback for clients without MCP
    // Apps support and the opaque session identity the View presents back on
    // every app-only call (ticket #464). The View fetches the reading itself
    // through the app-only codetour_reading tool, so a Host has nothing
    // graphical to re-inject into a later model message, structuredContent
    // included. This matters most under the #463 opt-in above, where the model
    // may call show_codetour: even then the result leaks no reading data — the
    // session identity is an opaque handle, not reading content.
    return {
      content: [{
        type: "text" as const,
        text: "CodeTour reader opened. The reading data stays in the app view and is not added to the model context."
      }],
      structuredContent: { sessionId: session.id }
    };
  });

  // The View's own data fetch (ticket #461, spec #457 decision 2): the opening
  // result carries no reading data, so the View retrieves the current reading
  // itself through this app-only tool, presenting the session identity the
  // opening issued (ticket #464) — association is explicit, never inferred.
  registerAppTool(server, "codetour_reading", {
    title: "Read the current CodeTour reading",
    description: "Fetch the current reading for the interactive reader without an LLM call.",
    inputSchema: z.object({ sessionId: z.string().optional() }),
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: READER_RESOURCE_URI, visibility: ["app"] } }
  }, async ({ sessionId }) => {
    if (sessionId === undefined) {
      // With reading sessions open the association is ambiguous: the server
      // asks for it explicitly rather than guessing which reader this call
      // belongs to (ticket #464).
      throw new Error(EXPLICIT_SESSION_REQUIRED);
    }
    const session = await sessions.restore({ workspace: workspaceRoot(), sessionId });
    // Bind the engine to the Step the reading displays (ticket #465): a
    // selection another adapter moved releases the Step left behind, and a
    // reader that never asked anything starts nothing.
    conversation.select(session);
    return answer(await renderReading(session, conversation, editorAdapter !== undefined));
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
    _meta: { ui: { resourceUri: READER_RESOURCE_URI, visibility: ["app"] } }
  }, async ({ sessionId, tourId, stepIndex }) => {
    if (sessionId === undefined) {
      // With reading sessions open the association is ambiguous: the server
      // asks for it explicitly rather than guessing which reader this call
      // belongs to (ticket #464).
      throw new Error(EXPLICIT_SESSION_REQUIRED);
    }
    // The manager validates the selection against the Tours discovered now in
    // the session's own canonical workspace; a refused selection changes
    // nothing, and an identity held for another workspace is refused.
    const session = await sessions.select({ sessionId, workspace: workspaceRoot(), tourId, stepIndex });
    // The reading moved: the engine binds to the new Step and releases the
    // one left behind, with its technical session and child process
    // (ADR 0042). A reader that never asked anything starts nothing —
    // navigation stays model-free (ticket #465).
    conversation.select(session);
    return answer(await renderReading(session, conversation, editorAdapter !== undefined));
  });

  // A declared per-surface Editor Adapter adds the one common opening port.
  // The View names only the reading and target kind; paths, commands and
  // arguments are derived or held here, never accepted from the model or UI.
  if (editorAdapter) {
    registerAppTool(server, "codetour_open", {
      title: "Open the current CodeTour target in the declared editor",
      description: "Open a validated target of the current reading through the Host-declared editor adapter.",
      inputSchema: z.object({
        sessionId: z.string(),
        revision: z.number().int().nonnegative(),
        target: z.enum(["target", "base", "arrival"])
      }).strict(),
      _meta: { ui: { resourceUri: READER_RESOURCE_URI, visibility: ["app"] } }
    }, async ({ sessionId, revision, target }) => {
      const session = await sessions.restore({ workspace: workspaceRoot(), sessionId });
      if (session.revision !== revision) {
        throw new Error("The reading moved before the editor request; fetch the current reading and try again.");
      }
      conversation.select(session);
      const selected = session.selection;
      const step = selected?.tour.steps[selected.stepIndex];
      if (!selected || !step) {
        throw new Error("This reading session has no Tour Step selected to open.");
      }
      const refs = refsFor(session.workspace, selected.tour);
      let url: string | undefined;
      let line: number | undefined;
      if (target === "target") {
        const context = resolveReadonlyStepContext(session.workspace, selected.tour, step, refs);
        url = targetUrlFor(session.workspace, step, context);
        line = context.anchorLine ?? step.line;
        if (!url) {
          throw new Error("The current Tour Step has no existing file target inside the canonical Tour Workspace.");
        }
      } else {
        const diffLink = stepDiffLinkData(session.workspace, selected.tour, selected.stepIndex, refs);
        if (diffLink.kind !== "ready") {
          throw new Error("The current Tour Step has no validated diff side to open.");
        }
        url = target === "base" ? diffLink.baseUrl : diffLink.arrivalUrl;
      }
      await openWithEditorAdapter(editorAdapter, session.workspace, url, line);
      return {
        content: [{ type: "text" as const, text: "The declared editor CLI accepted the target." }],
        structuredContent: { sessionId: session.id, revision: session.revision, target, opened: true }
      };
    });
  }

  // The reader's explicit question about the Step it is reading (ticket #465,
  // spec #457 decision 6). App-only like every reading tool: the model neither
  // sees nor calls it, and nothing is sent until the reader asks. The first
  // question of a Step opens the reader's one technical session with the Step
  // Context — description, code or diff, Code Provenance and the Step's
  // completed exchanges in order (ADR 0042, ADR 0043); every later question on
  // that Step sends only the question.
  registerAppTool(server, "codetour_ask", {
    title: "Ask about the current CodeTour step",
    description: "Ask an explicit question about the selected step in the interactive reader.",
    inputSchema: z.object({
      sessionId: z.string().optional(),
      revision: z.number().int().nonnegative(),
      question: z.string()
    }),
    _meta: { ui: { resourceUri: READER_RESOURCE_URI, visibility: ["app"] } }
  }, async ({ sessionId, revision, question }) => {
    if (sessionId === undefined) {
      throw new Error(EXPLICIT_SESSION_REQUIRED);
    }
    const session = await sessions.restore({ workspace: workspaceRoot(), sessionId });
    // Observe a selection applied through another adapter before validating or
    // asking. In particular, losing every Tour releases the old Step even when
    // this question is refused because no Step remains selected. The boundary
    // cleanup also precedes a stale-revision refusal.
    conversation.select(session);
    assertDisplayedRevision(session, revision);
    const selection = session.selection;
    if (!selection || !selection.tour.steps[selection.stepIndex]) {
      throw new Error("This reading session has no Tour Step selected to ask about.");
    }
    // The displayed revision this answer was captured at travels back with
    // the result. A change of Tour or Step while it streams bumps the manager's
    // revision, so the View ignores a late answer instead of painting it over
    // the Step the reader moved to (ADR 0049).
    const view = await conversation.ask(session, question);
    const latest = view.exchanges[view.exchanges.length - 1];
    return {
      content: [{
        type: "text" as const,
        text: latest?.answer ||
          (view.responding ? "The answer is still in progress." : "The question was recorded.")
      }],
      structuredContent: { sessionId: session.id, revision, conversation: view }
    };
  });

  // The reader's stop of the answer in flight (ticket #465): it reaches the
  // selected Step's conversation alone — the Tour and the Step stay selected —
  // and the interrupted exchange never enters the history a later question
  // replays (ADR 0042).
  registerAppTool(server, "codetour_stop", {
    title: "Stop the current CodeTour answer",
    description: "Stop the answer in flight on the selected step in the interactive reader.",
    inputSchema: z.object({
      sessionId: z.string().optional(),
      revision: z.number().int().nonnegative()
    }),
    _meta: { ui: { resourceUri: READER_RESOURCE_URI, visibility: ["app"] } }
  }, async ({ sessionId, revision }) => {
    if (sessionId === undefined) {
      throw new Error(EXPLICIT_SESSION_REQUIRED);
    }
    const session = await sessions.restore({ workspace: workspaceRoot(), sessionId });
    // Restore can apply a selection another adapter made through the shared
    // manager. Observe that boundary before stopping the newly selected Step,
    // so the Step left behind cannot keep its technical session alive. A stop
    // captured on an older display is then refused before it can stop B.
    conversation.select(session);
    assertDisplayedRevision(session, revision);
    const view = conversation.stop(session);
    return {
      content: [{
        type: "text" as const,
        text: view?.responding ? "The answer is still in progress." : "No answer in flight."
      }],
      structuredContent: {
        sessionId: session.id,
        revision: session.revision,
        ...(view ? { conversation: view } : {})
      }
    };
  });

  // The View's teardown releases only the technical conversation. The shared
  // ReadingSession and its selection remain held so presenting the same
  // identity can restore the reading (US7/#464); a later question creates a
  // fresh technical reader and agent. This is deliberately distinct from the
  // explicit codetour_close disposal below.
  registerAppTool(server, "codetour_release", {
    title: "Release the CodeTour view's conversation agents",
    description: "Release technical conversation agents while retaining the reading session and its selection for restoration.",
    inputSchema: z.object({ sessionId: z.string().optional() }),
    _meta: { ui: { resourceUri: READER_RESOURCE_URI, visibility: ["app"] } }
  }, async ({ sessionId }) => {
    if (sessionId === undefined) {
      throw new Error(EXPLICIT_SESSION_REQUIRED);
    }
    const session = await sessions.restore({ workspace: workspaceRoot(), sessionId });
    // Observe a selection applied through another adapter before releasing the
    // reader. No reader exists yet: this starts no probe, agent or process.
    conversation.select(session);
    await conversation.close(sessionId);
    return {
      content: [{
        type: "text" as const,
        text: "CodeTour view conversation agents were released. The reading session and its selection were retained."
      }],
      structuredContent: { sessionId, released: true }
    };
  });

  // The reader's explicit close (ticket #465): the reading session ends, its
  // conversation reader and every agent process it started are released, and
  // the manager drops the session. Idempotent, like the ACP façade's
  // session/close: an identity the server does not hold is not an error.
  registerAppTool(server, "codetour_close", {
    title: "Close the CodeTour reader",
    description: "Close the reading session and release its conversation agents.",
    inputSchema: z.object({ sessionId: z.string().optional() }),
    _meta: { ui: { resourceUri: READER_RESOURCE_URI, visibility: ["app"] } }
  }, async ({ sessionId }) => {
    if (sessionId === undefined) {
      throw new Error(EXPLICIT_SESSION_REQUIRED);
    }
    const closed = sessions.close(sessionId);
    await conversation.close(sessionId);
    return {
      content: [{
        type: "text" as const,
        text: closed
          ? "CodeTour reader closed. Its conversation agents were released."
          : "No open reading session under that identity."
      }],
      structuredContent: { sessionId, closed }
    };
  });

  // The reader's agent picker (spec #457 follow-up to #465): the catalogue of
  // Agent Profiles the reader can answer with, painted from the Agent
  // Controller's own state — no profile name is hardcoded here or anywhere in
  // this path, and a failing profile stays visible through its detail. App-only
  // like every reading tool: the model neither sees nor calls it. It opens only
  // on the reader's explicit action — reading and navigation never fetch it, so
  // they start no probe and no agent. With a name, the reader's choice: both
  // the controller and the engine release the old agent (ADR 0042), and the
  // response says honestly when a choice was refused rather than pretending.
  registerAppTool(server, "codetour_agent", {
    title: "List or choose the answering agent",
    description: "List the agent profiles the interactive reader can answer with, or choose the one that answers from now on, on an explicit reader action.",
    inputSchema: z.object({ sessionId: z.string().optional(), name: z.string().optional() }),
    _meta: { ui: { resourceUri: READER_RESOURCE_URI, visibility: ["app"] } }
  }, async ({ sessionId, name }) => {
    if (sessionId === undefined) {
      throw new Error(EXPLICIT_SESSION_REQUIRED);
    }
    const session = await sessions.restore({ workspace: workspaceRoot(), sessionId });
    // Observe a selection applied through another adapter before acting, like
    // every app-only tool.
    conversation.select(session);
    const choice = await conversation.agent(session, name);
    const state = choice.state;
    // The text fallback says exactly what happened: a refused choice is never
    // reported as a success.
    let text: string;
    if (name === undefined) {
      text = state.agents.length === 0
        ? "No agent profile is declared in this reader's catalogue."
        : "Agent profiles: " + state.agents.map(agent =>
            `${agent.name} (${agent.state}${agent.detail ? ": " + agent.detail : ""}${agent.selected ? ", selected" : ""})`
          ).join("; ") + ".";
    } else if (choice.changed) {
      text = `${name} answers from now on. The next question opens a fresh session with the step context and the completed history.`;
    } else {
      const profile = state.agents.find(agent => agent.name === name);
      text = !profile
        ? `No agent profile named ${name} exists in this reader's catalogue; nothing changed.`
        : !profile.selectable
          ? `${name} is not installed here; nothing changed.`
          : profile.selected
            ? `${name} already answers; nothing changed.`
            : `An answer is in progress; the choice of ${name} was not applied.`;
    }
    return {
      content: [{ type: "text" as const, text }],
      structuredContent: {
        sessionId: session.id,
        revision: session.revision,
        agents: state,
        ...(name !== undefined ? { requested: name, changed: choice.changed } : {}),
        ...(choice.conversation ? { conversation: choice.conversation } : {})
      }
    };
  });

  // The reader's review comments (ticket #469): annotate the code or the diff
  // a Step displays, and ask explicitly for an analysis of the chosen
  // comments. All three tools are app-only like every reading tool: the model
  // neither sees nor calls them, and reading or writing a comment starts no
  // probe, agent or model call — only the explicit analysis action sends
  // anything, through the shared conversation composition (ADR 0042, ADR 0043).
  registerAppTool(server, "codetour_review_comments", {
    title: "List the review comments of the current CodeTour step",
    description: "Read the review comments attached to the selected step in the interactive reader without an LLM call.",
    inputSchema: z.object({ sessionId: z.string().optional() }),
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: READER_RESOURCE_URI, visibility: ["app"] } }
  }, async ({ sessionId }) => {
    if (sessionId === undefined) {
      throw new Error(EXPLICIT_SESSION_REQUIRED);
    }
    const session = await sessions.restore({ workspace: workspaceRoot(), sessionId });
    // Observe a selection applied through another adapter before listing, so
    // the Step left behind cannot keep its technical session alive.
    conversation.select(session);
    const comments = review.list(session);
    return {
      content: [{
        type: "text" as const,
        text: comments.length === 0
          ? "No review comments on this step."
          : comments.length === 1
            ? "1 review comment on this step."
            : `${comments.length} review comments on this step.`
      }],
      structuredContent: { sessionId: session.id, revision: session.revision, comments }
    };
  });

  registerAppTool(server, "codetour_review_comment", {
    title: "Annotate the current CodeTour step",
    description: "Attach a review comment to the target the selected step displays, without an LLM call.",
    inputSchema: z.object({
      sessionId: z.string().optional(),
      revision: z.number().int().nonnegative(),
      body: z.string(),
      line: z.number().int().positive().optional(),
      endLine: z.number().int().positive().optional()
    }),
    _meta: { ui: { resourceUri: READER_RESOURCE_URI, visibility: ["app"] } }
  }, async ({ sessionId, revision, body, line, endLine }) => {
    if (sessionId === undefined) {
      throw new Error(EXPLICIT_SESSION_REQUIRED);
    }
    const session = await sessions.restore({ workspace: workspaceRoot(), sessionId });
    conversation.select(session);
    assertDisplayedRevision(session, revision);
    // The comment attaches to the target the reading displays — the Step's
    // file, the reader's line or the resolved Tour Anchor line, and the
    // comparison a diff Step shows — retained by the Core under this
    // workspace's own Git directory (ticket #469).
    const comment = review.add(session, {
      body,
      ...(line !== undefined ? { line } : {}),
      ...(endLine !== undefined ? { endLine } : {})
    });
    return {
      content: [{ type: "text" as const, text: "Review comment recorded on this step." }],
      structuredContent: { sessionId: session.id, revision: session.revision, comment }
    };
  });

  registerAppTool(server, "codetour_review_ask", {
    title: "Analyze the selected review comments",
    description: "Send the selected review comments of the current step, with the context the reading displays, to the answering agent — only on this explicit action.",
    inputSchema: z.object({
      sessionId: z.string().optional(),
      revision: z.number().int().nonnegative(),
      commentIds: z.array(z.string()),
      question: z.string().optional()
    }),
    _meta: { ui: { resourceUri: READER_RESOURCE_URI, visibility: ["app"] } }
  }, async ({ sessionId, revision, commentIds, question }) => {
    if (sessionId === undefined) {
      throw new Error(EXPLICIT_SESSION_REQUIRED);
    }
    const session = await sessions.restore({ workspace: workspaceRoot(), sessionId });
    conversation.select(session);
    assertDisplayedRevision(session, revision);
    // The displayed revision this analysis was captured at travels back with
    // the result, as it does for a question (ADR 0049).
    // The one action that sends anything to an agent: the selected comments,
    // each validated against the displayed Step, plus the Step Context the
    // shared conversation composition grounds them in (ADR 0043).
    const view = await review.ask(session, {
      commentIds,
      ...(question !== undefined ? { question } : {})
    });
    const latest = view.exchanges[view.exchanges.length - 1];
    return {
      content: [{
        type: "text" as const,
        text: latest?.answer ||
          (view.responding ? "The answer is still in progress." : "The analysis was recorded.")
      }],
      structuredContent: { sessionId: session.id, revision, conversation: view }
    };
  });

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
