import { StepConversations } from "../../agent/stepConversations";
import { createTerminalAgentController, buildStepChatContext } from "../stepChatSupport";
import { messageOf, type AgentController } from "codetour-agent-management";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { CodeTour } from "../../store";
import type { FrozenTourRefs } from "../../core/codeProvenance";
import { renderMarkdownToHtml } from "../../player/markdown";
import { renderStepDescriptionMarkdown } from "../stepDescription";
import { renderStepContextHtml } from "../stepContextHtml";
import { describeDisplayedStep } from "../displayedStep";
import { formatConnectionPlan } from "../connectionPlan";
import {
  freezeReadonlyTourRefs, resolveReadonlyStepContext, tourCodeProvenance
} from "../stepContext";
import { createWebReaderPage } from "./page";

/**
 * The read-only local web reader (ADR 0044): a `node:http` server bound to
 * `127.0.0.1` on a random port that owns exactly one reading state. Tabs send
 * commands as HTTP JSON and receive the whole state on one SSE stream each, so
 * every tab of the process shows the same Tour, the same Step, the same Code
 * Provenance and the same Tour Step Conversations, and a refresh lands on the
 * Step the reader had reached.
 *
 * It is a thin adapter on both sides of that state. The Step Context, the
 * description pipeline, the provenance label and the code/diff HTML come from
 * the shared modules the terminal reader and the static HTML export already
 * use; the conversation lifecycle, its flow guard, the sign-in plans and the
 * Agent Probe belong to `StepConversations` and the Agent Controller. Serving
 * `/api/ask`, `/api/stop`, `/api/clear`, `/api/agent`, `/api/model`,
 * `/api/connect` and `/api/retry` makes this module the surface where a
 * conversation that cannot answer is reported: its failure lands in the
 * exchange and its notice in the state every tab receives, and no other module
 * is left to explain it.
 *
 * What this module owns is the reading state itself — its serialization, the
 * render-then-adopt order, the routes, the loopback checks and the publication
 * of one complete state to every tab. `web-reader-contract.md` states that
 * contract, the commands it serves and what it does not rebuild.
 */

/** One Step of the displayed Tour, ready to place in the page. */
export interface WebReaderStep {
  index: number;
  count: number;
  title: string;
  /** The Tour Anchor with its line, as the terminal reader spells it. */
  anchor: string;
  /** The sanitized description HTML the shared renderer produced. */
  descriptionHtml: string;
  /** The sanitized code/diff HTML the shared renderer produced. */
  sourceHtml: string;
  /** A Tour Anchor diagnostic, or the note of an action only VS Code can run. */
  note?: string;
}

/** One instant of the reading session, as pushed to every tab. */
export interface WebReaderState {
  /** The discovered Tours, the active one marked. */
  tours: { id: string; title: string; active: boolean }[];
  tour: { id: string; title: string };
  /** The displayed Tour's Steps, the active one marked. */
  steps: { index: number; title: string; active: boolean }[];
  /** The Code Provenance of what the reader displays (ADR 0043, #390). */
  provenance: string;
  conversation: {
    exchanges: ReturnType<StepConversations["view"]>["exchanges"];
    responding: boolean;
    capturedProvenance?: string;
    agents: ReturnType<AgentController["state"]>;
    models?: ReturnType<StepConversations["models"]>;
    notice?: string;
  };
  step?: WebReaderStep;
  /** The article text of a Tour without Steps. */
  emptyMessage?: string;
  /**
   * The article text of a Tour that HAS Steps but could display none: a Tour
   * still matching nothing and a Tour genuinely without Steps never say the
   * same thing (stories 75 and 84, ticket #411).
   */
  unavailableMessage?: string;
}

/** One Step rendered off the reader's state, ready to be adopted whole. */
interface RenderedStep {
  step: WebReaderStep;
  context: ReturnType<typeof resolveReadonlyStepContext>;
  provenance: string;
}

export interface WebReaderOptions {
  /** The workspace the Step Contexts resolve against, fixed at launch. */
  root: string;
  controller?: AgentController;
  /**
   * The shared description pipeline, as the static export injects it too
   * (`StandaloneHtmlOptions.renderStepDescription`): a Step's raw Markdown in,
   * the Markdown whose diagrams and images are resolved out. A test holds a
   * render open with it, so the atomicity of the published state is observed
   * rather than waited for.
   */
  renderStepDescription?: (description: string) => Promise<string>;
  /** Every discovered Tour; the page lists them and switches between them. */
  tours: CodeTour[];
  /** The Tour the page opens on. */
  tour: CodeTour;
}

export interface WebReaderServer {
  /** The URL the browser opens: loopback, random port, session token. */
  url: string;
  /** The loopback address the socket is bound to. */
  host: string;
  port: number;
  /** Resolves once the reader stopped: the Quit button, a signal, or `close()`. */
  stopped: Promise<void>;
  /** Stops the reader; idempotent. */
  close(): Promise<void>;
}

const LOOPBACK = "127.0.0.1";
const SESSION_COOKIE = "codetour-web";
const MAX_REQUEST_BYTES = 64 * 1024;

class WebRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "WebRequestError";
  }
}

function sameSecret(given: string, expected: string): boolean {
  const left = Buffer.from(given, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator > 0 && part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return undefined;
}

function securityHeaders(): Record<string, string> {
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'"
  };
}

function pageContentSecurityPolicy(nonce: string): string {
  // No remote origin, no inline handler, no framing: the page's own nonce'd
  // style and script are the only code it may run (ADR 0007).
  return "default-src 'none'; script-src 'nonce-" + nonce + "'; " +
    "style-src 'nonce-" + nonce + "'; img-src data:; connect-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
}

/**
 * Routes, all on the loopback origin:
 *
 * - `GET /?token=<t>`: exchanges the token for the `HttpOnly`, `SameSite=Strict`
 *   session cookie, then redirects to `/` without the token;
 * - `GET /`: the page, under a nonce'd CSP;
 * - `GET /events`: one SSE stream of `event: state` frames, each carrying the
 *   whole `WebReaderState` as JSON;
 * - `GET /api/tours`: the Tour list, read-only;
 * - `POST /api/tour {"id"}`, `POST /api/step {"index"}`: navigation, answered
 *   with the new state;
 * - `POST /api/ask`, `/api/stop`, `/api/clear`, `/api/agent`, `/api/model`,
 *   `/api/connect`, `/api/retry`: the Tour Step Conversation's commands;
 * - `POST /api/quit {}`: stops the reader, answered with `{"stopping":true}`.
 *
 * Every route checks `Host`; every command also checks the cookie and the
 * Origin of the page. A command names a Tour by identity and a Step by index,
 * so no request can choose a path.
 *
 * The Agent Probe runs once when the reader starts, and again only on the
 * explicit `Retry` command: focusing or opening the Agent selector starts no
 * agent process (ticket #411, story 114).
 */
class WebReader {
  private readonly server: Server;
  private closing = false;
  private readonly controller: AgentController;
  private readonly probing: Promise<void>;
  private readonly conversations: StepConversations;
  private notice?: string;
  private key(): string { return JSON.stringify([this.tour.id, this.stepIndex]); }
  private readonly token = randomBytes(32).toString("hex");
  private port = 0;
  private tour: CodeTour;
  private refs: FrozenTourRefs;
  private stepIndex = 0;
  private step: WebReaderStep | undefined;
  private displayedContext?: ReturnType<typeof resolveReadonlyStepContext>;
  /** The shared label of the displayed Step, fixed when the Step is rendered. */
  private stepProvenance: string | undefined;
  /** The shared label of the Tour's own version, for a Tour without a Step. */
  private tourProvenance: string;
  /** Why the adopted Step could not be displayed, when none could. */
  private renderFailure?: string;
  private readonly clients = new Set<ServerResponse>();
  /** The serialization queue: one state mutation at a time, in arrival order. */
  private pending: Promise<void> = Promise.resolve();
  /** The renders in flight; a publication never happens inside one. */
  private rendering = 0;
  private closed: Promise<void> | undefined;
  private finish!: () => void;
  readonly stopped: Promise<void>;

  constructor(private readonly options: WebReaderOptions) {
    this.tour = options.tour;
    this.controller = options.controller ?? createTerminalAgentController(options.root);
    this.conversations = new StepConversations({
      openSession: () => this.controller.openSession(),
      selectModel: value => this.controller.chooseModel(value)
    });
    this.controller.onStateChanged(() => this.broadcast());
    this.probing = this.controller.open().catch(() => undefined);
    // The Tour's refs are frozen when it opens, and again when the reader
    // switches Tours: the page never shows a commit the Tour did not declare.
    this.refs = freezeReadonlyTourRefs(options.root, options.tour);
    this.tourProvenance = tourCodeProvenance(options.root, options.tour, this.refs);
    this.stopped = new Promise<void>(resolve => {
      this.finish = resolve;
    });
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch(error => {
        const status = error instanceof WebRequestError ? error.status : 500;
        if (!(error instanceof WebRequestError)) console.error("CodeTour: " + messageOf(error));
        this.refuse(response, status, error instanceof Error ? error.message : "Request failed.");
      });
    });
  }

  get origin(): string {
    return "http://" + LOOPBACK + ":" + this.port;
  }

  get url(): string {
    return this.origin + "/?token=" + this.token;
  }

  get boundPort(): number {
    return this.port;
  }

  async start(): Promise<void> {
    await this.enqueue(async () => {
      const rendered = await this.renderStep(this.tour, this.stepIndex, this.refs);
      this.adopt(this.tour, this.stepIndex, this.refs, this.tourProvenance, rendered);
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server.once("error", onError);
      this.server.listen(0, LOOPBACK, () => {
        this.server.off("error", onError);
        this.port = (this.server.address() as AddressInfo).port;
        resolve();
      });
    });
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closing = true;
      this.closed = this.shutdown();
    }
    return this.closed;
  }

  state(): WebReaderState {
    // Reading the state mutates nothing: the model list the engine announces
    // comes from the probe's state, never from a session opened and closed
    // just to answer the read (ticket #411).
    const models = this.conversations.models() ?? this.controller.models();
    const state: WebReaderState = {
      tours: this.options.tours.map(tour => ({
        id: tour.id,
        title: tour.title,
        active: tour.id === this.tour.id
      })),
      tour: { id: this.tour.id, title: this.tour.title },
      steps: this.tour.steps.map((step, index) => ({
        index,
        title: step.title || "Step " + (index + 1),
        active: index === this.stepIndex
      })),
      conversation: {
        ...this.conversations.view(this.key()),
        agents: this.controller.state(),
        models,
        notice: this.notice
      },
      provenance: this.stepProvenance ?? this.tourProvenance
    };
    if (this.step) return { ...state, step: this.step };
    // A Tour without Steps and a Tour that could display none are different
    // readings: the second says what went wrong, the first says it is empty.
    if (this.tour.steps.length > 0) {
      return {
        ...state,
        unavailableMessage: this.renderFailure === undefined
          ? "This Tour's Step is not displayed."
          : "This Tour Step could not be displayed: " + this.renderFailure
      };
    }
    return { ...state, emptyMessage: "Tour has no steps." };
  }

  /**
   * Runs one state mutation on the serialization queue. A mutation renders and
   * then adopts, so the reader's state only ever holds a complete Step of the
   * Tour it names; and each one publishes exactly one state, after it is over:
   * no tab is ever shown a state produced mid-render (ticket #411, stories 75
   * to 78).
   */
  private enqueue(action: () => Promise<void>): Promise<void> {
    const next = this.pending.then(async () => {
      if (this.closing) throw new WebRequestError(503, "Reader is stopping.");
      this.rendering++;
      try {
        await action();
      } finally {
        // Whatever the mutation did — succeed or fail — the tabs get one
        // complete state now that nothing is being rendered, and it carries
        // whatever the skipped publications had already changed.
        this.rendering--;
        this.publish();
      }
    });
    this.pending = next.catch(() => undefined);
    return next;
  }

  private async chooseTour(id: unknown): Promise<void> {
    const tour = typeof id === "string" ? this.options.tours.find(candidate => candidate.id === id) : undefined;
    if (!tour) throw new WebRequestError(400, "Unknown Tour.");
    // The Tour's refs are frozen when it opens, and its first Step is rendered
    // before anything is adopted: switching Tours never shows one without its
    // Step, not even for the instant its description takes to resolve.
    const same = tour.id === this.tour.id;
    const refs = same ? this.refs : freezeReadonlyTourRefs(this.options.root, tour);
    const tourProvenance = same
      ? this.tourProvenance
      : tourCodeProvenance(this.options.root, tour, refs);
    const index = same ? this.stepIndex : 0;
    try {
      this.adopt(tour, index, refs, tourProvenance, await this.renderStep(tour, index, refs));
    } catch (error) {
      this.adoptUnavailable(tour, index, refs, tourProvenance, messageOf(error));
    }
  }

  private async chooseStep(index: unknown): Promise<void> {
    if (typeof index !== "number" || !Number.isInteger(index) ||
        index < 0 || index >= this.tour.steps.length) {
      throw new WebRequestError(400, "Step out of range.");
    }
    try {
      this.adopt(this.tour, index, this.refs, this.tourProvenance,
        await this.renderStep(this.tour, index, this.refs));
    } catch (error) {
      this.adoptUnavailable(this.tour, index, this.refs, this.tourProvenance, messageOf(error));
    }
  }

  /**
   * One Step of one Tour, resolved and rendered by the shared modules: the
   * Step Context of the terminal reader, the description pipeline of the
   * static export, and the provenance label every reader shows. It touches no
   * field of the reader, so a caller decides when the result becomes visible.
   */
  private async renderStep(
    tour: CodeTour,
    index: number,
    refs: FrozenTourRefs
  ): Promise<RenderedStep | undefined> {
    const step = tour.steps[index];
    if (!step) return undefined;
    const descriptionHtml = renderMarkdownToHtml(
      await this.renderDescription(step.description || "")
    );
    const context = resolveReadonlyStepContext(this.options.root, tour, step, refs);
    // The target, the fallback title and the note are decided once for
    // every reading surface, never re-derived by this adapter.
    const described = describeDisplayedStep(step, index, context);
    return {
      step: {
        index,
        count: tour.steps.length,
        title: described.title,
        anchor: described.target,
        descriptionHtml,
        sourceHtml: renderStepContextHtml(context),
        ...(described.note ? { note: described.note } : {})
      },
      context,
      // The label is the shared derivation's, never rebuilt here: a Step that
      // displays no code belongs to its Tour's frozen version, read from the
      // state of the Tour Workspace as the render sees it.
      provenance: context.provenance ?? tourCodeProvenance(this.options.root, tour, refs)
    };
  }

  /** Adopts one rendered Step as the reader's state, in a single assignment. */
  private adopt(
    tour: CodeTour,
    index: number,
    refs: FrozenTourRefs,
    tourProvenance: string,
    rendered: RenderedStep | undefined
  ): void {
    this.tour = tour;
    this.refs = refs;
    this.tourProvenance = tourProvenance;
    this.stepIndex = index;
    this.step = rendered?.step;
    this.displayedContext = rendered?.context;
    this.stepProvenance = rendered?.provenance;
    this.renderFailure = undefined;
    this.conversations.activate(this.key());
  }

  /**
   * Lands the reader on a Tour whose Step could not be rendered. The Tour and
   * its Step index are adopted, no Step is displayed, and the article says why
   * — never that the Tour is empty.
   */
  private adoptUnavailable(
    tour: CodeTour,
    index: number,
    refs: FrozenTourRefs,
    tourProvenance: string,
    failure: string
  ): void {
    this.adopt(tour, index, refs, tourProvenance, undefined);
    this.renderFailure = failure;
  }

  /** The shared description pipeline, injected or the static export's own. */
  private renderDescription(description: string): Promise<string> {
    return this.options.renderStepDescription
      ? this.options.renderStepDescription(description)
      : renderStepDescriptionMarkdown(this.options.root, description);
  }

  /**
   * Publishes the reader's state to every tab, unless a render is in flight:
   * a probe that settles, a chunk of an answer or a model the agent confirmed
   * may ask at any moment, and none of them may put a half-rendered Step on
   * screen. The wait ends with the mutation that was rendering.
   */
  private broadcast(): void {
    if (this.rendering > 0) return;
    this.publish();
  }

  private publish(): void {
    for (const client of this.clients) this.sendState(client);
  }

  private sendState(client: ServerResponse): void {
    client.write("event: state\ndata: " + JSON.stringify(this.state()) + "\n\n");
  }

  private async shutdown(): Promise<void> {
    await this.probing;
    // A mutation already on the serialization queue finishes before the reader
    // releases what it holds; the ones behind it see `closing` and refuse.
    await this.pending.catch(() => undefined);
    await this.conversations.dispose();
    await this.controller.dispose();
    for (const client of this.clients) client.end();
    this.clients.clear();
    const closed = new Promise<void>(resolve => this.server.close(() => resolve()));
    // A keep-alive tab would otherwise hold the socket open until it times
    // out: stopping the reader releases every connection at once.
    this.server.closeAllConnections();
    await closed;
    this.finish();
  }

  /**
   * Every request is answered only for this server: the `Host` header must
   * name the loopback address and port it bound (DNS rebinding), and the
   * session cookie must carry the token the URL handed the browser.
   */
  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (this.closing) throw new WebRequestError(503, "Reader is stopping.");
    if (request.headers.host !== LOOPBACK + ":" + this.port) {
      throw new WebRequestError(403, "Wrong Host.");
    }
    const url = new URL(request.url ?? "/", this.origin);
    if (request.method === "GET" && url.pathname === "/") {
      this.servePage(request, response, url);
      return;
    }
    if (!this.authorized(request)) {
      throw new WebRequestError(403, "Missing or invalid session cookie.");
    }
    if (request.method === "GET" && url.pathname === "/events") {
      this.serveEvents(request, response);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/tours") {
      this.sendJson(response, 200, { tours: this.state().tours });
      return;
    }
    if (request.method === "POST") {
      // A state-changing request must come from this reader's own page.
      if (request.headers.origin !== this.origin) {
        throw new WebRequestError(403, "Wrong Origin.");
      }
      const body = await readJsonBody(request);
      if (this.closing) throw new WebRequestError(503, "Reader is stopping.");
      if (url.pathname === "/api/tour") {
        await this.enqueue(() => this.chooseTour(body.id));
        this.sendJson(response, 200, this.state());
        return;
      }
      if (url.pathname === "/api/step") {
        await this.enqueue(() => this.chooseStep(body.index));
        this.sendJson(response, 200, this.state());
        return;
      }
      if (url.pathname === "/api/ask") {
        if (typeof body.question !== "string" || !body.question.trim() || !this.tour.steps[this.stepIndex])
          throw new WebRequestError(400, "A question and active Step are required.");
        const question = body.question;
        await this.enqueue(async () => {
        if ((body.tourId !== undefined && body.tourId !== this.tour.id) ||
            (body.stepIndex !== undefined && body.stepIndex !== this.stepIndex))
          throw new WebRequestError(409, "The active Step changed. Please ask again.");
        const key = this.key();
        const step = this.tour.steps[this.stepIndex];
        const displayed = this.displayedContext;
        if (!displayed) throw new WebRequestError(409, "Step is not ready.");
        void this.conversations.ask(key, question, {
          workspaceRoot: this.options.root,
          context: () => {
            const context = buildStepChatContext(step, displayed);
            return displayed.provenance && displayed.readFile
              ? { context, reference: { provenance: displayed.provenance, readFile: displayed.readFile } }
              : context;
          }
        }, () => this.broadcast()).then(() => this.broadcast());
        });
        this.sendJson(response, 202, this.state());
        return;
      }
      if (url.pathname === "/api/stop") {
        await this.enqueue(async () => { this.conversations.stop(this.key()); });
        this.sendJson(response, 200, this.state()); return;
      }
      if (url.pathname === "/api/clear") {
        await this.enqueue(async () => { this.conversations.clear(); });
        this.sendJson(response, 200, this.state()); return;
      }
      if (url.pathname === "/api/agent") {
        if (typeof body.name !== "string") throw new WebRequestError(400, "Agent required.");
        // The engine owns the flow guard: a change asked while an answer
        // streams is ignored there, so the server never reimplements the rule.
        // Only a choice that really changed the Agent Profile releases the
        // session that answers (ADR 0042).
        const name = body.name;
        await this.enqueue(async () => {
          const before = this.controller.state().agents.find(agent => agent.selected)?.name;
          this.controller.chooseAgent(name);
          const after = this.controller.state().agents.find(agent => agent.selected)?.name;
          if (before !== after) this.conversations.agentChanged();
        });
        this.sendJson(response, 200, this.state()); return;
      }
      if (url.pathname === "/api/model") {
        if (typeof body.value !== "string") throw new WebRequestError(400, "Model required.");
        const value = body.value;
        // Same guard, held by the engine: no model change mid-answer.
        await this.enqueue(() => this.conversations.selectModel(value));
        this.sendJson(response, 200, this.state()); return;
      }
      if (url.pathname === "/api/connect") {
        if (typeof body.name !== "string") throw new WebRequestError(400, "Agent required.");
        const name = body.name;
        await this.enqueue(async () => {
          this.notice = undefined;
          const result = await this.probing.then(() =>
            this.controller.connect(name, plan => { this.notice = formatConnectionPlan(plan); }));
          if (result.kind === "failed") this.notice = result.message;
        });
        this.sendJson(response, 200, this.state()); return;
      }
      if (url.pathname === "/api/retry") {
        await this.enqueue(async () => {
          await this.controller.refresh();
          this.notice = undefined;
        });
        this.sendJson(response, 200, this.state()); return;
      }
      if (url.pathname === "/api/quit") {
        this.sendJson(response, 200, { stopping: true });
        void this.close();
        return;
      }
    }
    throw new WebRequestError(404, "Unknown route.");
  }

  private servePage(request: IncomingMessage, response: ServerResponse, url: URL): void {
    const presented = url.searchParams.get("token");
    if (presented !== null) {
      // The token in the opened URL is exchanged for the cookie once, then
      // dropped from the address bar so a later copy of the URL is harmless.
      if (!sameSecret(presented, this.token)) {
        throw new WebRequestError(403, "Invalid session token.");
      }
      response.writeHead(303, {
        Location: "/",
        "Set-Cookie": SESSION_COOKIE + "=" + this.token +
          "; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400",
        ...securityHeaders()
      });
      response.end();
      return;
    }
    if (!this.authorized(request)) {
      throw new WebRequestError(403, "Missing or invalid session cookie.");
    }
    const nonce = randomBytes(18).toString("base64");
    response.writeHead(200, {
      ...securityHeaders(),
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": pageContentSecurityPolicy(nonce)
    });
    response.end(createWebReaderPage({ nonce }));
  }

  private serveEvents(request: IncomingMessage, response: ServerResponse): void {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      Connection: "keep-alive",
      ...securityHeaders()
    });
    response.write("retry: 1000\n\n");
    this.clients.add(response);
    response.on("close", () => this.clients.delete(response));
    this.sendState(response);
  }

  private authorized(request: IncomingMessage): boolean {
    const presented = cookieValue(request.headers.cookie, SESSION_COOKIE);
    return presented !== undefined && sameSecret(presented, this.token);
  }

  private sendJson(response: ServerResponse, status: number, value: unknown): void {
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      ...securityHeaders()
    });
    response.end(JSON.stringify(value));
  }

  private refuse(response: ServerResponse, status: number, message: string): void {
    if (response.headersSent) {
      response.end();
      return;
    }
    this.sendJson(response, status, { error: message });
  }
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) {
      throw new WebRequestError(413, "Request body too large.");
    }
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return value && typeof value === "object" ? value : {};
  } catch {
    throw new WebRequestError(400, "Invalid JSON body.");
  }
}

/** Starts the reader, with its first Step already rendered. */
export async function startWebReader(options: WebReaderOptions): Promise<WebReaderServer> {
  const reader = new WebReader(options);
  await reader.start();
  return {
    url: reader.url,
    host: LOOPBACK,
    port: reader.boundPort,
    stopped: reader.stopped,
    close: () => reader.close()
  };
}
