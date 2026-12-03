import { StepConversations } from "../../agent/stepConversations";
import { createTerminalAgentController, buildStepChatContext } from "../stepChatSupport";
import type { AgentController, AgentTerminalConnection } from "codetour-agent-management";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { CodeTour } from "../../store";
import type { FrozenTourRefs } from "../../core/codeProvenance";
import { renderMarkdownToHtml } from "../../player/markdown";
import { renderStepDescriptionMarkdown } from "../stepDescription";
import { renderStepContextHtml } from "../stepContextHtml";
import {
  freezeReadonlyTourRefs, resolveReadonlyStepContext, tourCodeProvenance
} from "../stepContext";
import { createWebReaderPage } from "./page";

/**
 * The read-only local web reader (ADR 0044): a `node:http` server bound to
 * `127.0.0.1` on a random port that owns exactly one reading state. Tabs send
 * commands as HTTP JSON and receive the whole state on one SSE stream each, so
 * every tab of the process shows the same Tour, the same Step and the same
 * Code Provenance, and a refresh lands on the Step the reader had reached.
 *
 * It is a thin adapter: the Step Context, the description pipeline, the
 * provenance label and the code/diff HTML all come from the shared modules
 * the terminal reader and the static HTML export already use. It renders
 * nothing about the conversation (ticket #393 owns that pane).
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
}

export interface WebReaderOptions {
  /** The workspace the Step Contexts resolve against, fixed at launch. */
  root: string;
  controller?: AgentController;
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
 * - `POST /api/tour {"id"}`, `POST /api/step {"index"}`, `POST /api/quit {}`:
 *   the three state-changing commands, answered with the new state (quit with
 *   `{"stopping":true}`).
 *
 * Every route checks `Host`; every command also checks the cookie and the
 * Origin of the page. A command names a Tour by identity and a Step by index,
 * so no request can choose a path.
 */
class WebReader {
  private readonly server: Server;
  private closing = false;
  private readonly operations = new Set<Promise<unknown>>();
  private async track<T>(operation: Promise<T>): Promise<T> {
    this.operations.add(operation);
    try { return await operation; } finally { this.operations.delete(operation); }
  }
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
  private readonly clients = new Set<ServerResponse>();
  private pending: Promise<void> = Promise.resolve();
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
    await this.enqueue(() => this.renderStep());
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
    let models = this.conversations.models();
    if (!models && this.controller.state().agents.some(agent => agent.selected)) {
      // A lazy handle exposes the probe's model list without starting a process.
      const handle = this.controller.openSession();
      models = handle.models();
      void handle.close();
    }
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
    return { ...state, emptyMessage: "Tour has no steps." };
  }

  /** Serializes state changes so two tabs never interleave two renders. */
  private enqueue(action: () => Promise<void>): Promise<void> {
    const next = this.pending.then(() => {
      if (this.closing) throw new WebRequestError(503, "Reader is stopping.");
      return action();
    });
    this.pending = next.catch(() => undefined);
    return next;
  }

  private async chooseTour(id: unknown): Promise<void> {
    const tour = typeof id === "string" ? this.options.tours.find(candidate => candidate.id === id) : undefined;
    if (!tour) throw new WebRequestError(400, "Unknown Tour.");
    if (tour.id !== this.tour.id) {
      this.tour = tour;
      this.refs = freezeReadonlyTourRefs(this.options.root, tour);
      this.tourProvenance = tourCodeProvenance(this.options.root, tour, this.refs);
      this.stepIndex = 0;
      this.step = undefined;
      this.displayedContext = undefined;
      this.stepProvenance = undefined;
    }
    this.conversations.activate(this.key());
    await this.renderStep();
    this.broadcast();
  }

  private async chooseStep(index: unknown): Promise<void> {
    if (typeof index !== "number" || !Number.isInteger(index) ||
        index < 0 || index >= this.tour.steps.length) {
      throw new WebRequestError(400, "Step out of range.");
    }
    this.stepIndex = index;
    this.conversations.activate(this.key());
    await this.renderStep();
    this.broadcast();
  }

  /**
   * The displayed Step, resolved and rendered by the shared modules: the
   * Step Context of the terminal reader, the description pipeline of the
   * static export, and the provenance label every reader shows.
   */
  private async renderStep(): Promise<void> {
    const step = this.tour.steps[this.stepIndex];
    this.stepProvenance = undefined;
    if (!step) {
      this.step = undefined;
      this.displayedContext = undefined;
      return;
    }
    const descriptionHtml = renderMarkdownToHtml(
      await renderStepDescriptionMarkdown(this.options.root, step.description || "")
    );
    const context = resolveReadonlyStepContext(this.options.root, this.tour, step, this.refs);
    const target = step.file || step.uri || step.directory || step.view || "";
    const line = context.anchorLine ?? step.line;
    const note = context.kind === "code" ? context.diagnostic : context.note;
    this.displayedContext = context;
    // The label is the shared derivation's, never rebuilt here: a Step that
    // displays no code belongs to its Tour's frozen version, read from the
    // state of the Tour Workspace as the render sees it.
    this.stepProvenance = context.provenance ??
      tourCodeProvenance(this.options.root, this.tour, this.refs);
    this.step = {
      index: this.stepIndex,
      count: this.tour.steps.length,
      title: step.title || "Step " + (this.stepIndex + 1),
      anchor: target ? target + (line ? ":" + line : "") : "",
      descriptionHtml,
      sourceHtml: renderStepContextHtml(context),
      ...(note ? { note } : {})
    };
  }

  private broadcast(): void {
    for (const client of this.clients) this.sendState(client);
  }

  private sendState(client: ServerResponse): void {
    client.write("event: state\ndata: " + JSON.stringify(this.state()) + "\n\n");
  }

  private async shutdown(): Promise<void> {
    await this.probing;
    await Promise.allSettled([...this.operations]);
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
        this.conversations.stop(this.key()); this.broadcast();
        this.sendJson(response, 200, this.state()); return;
      }
      if (url.pathname === "/api/clear") {
        this.conversations.clear(); this.broadcast();
        this.sendJson(response, 200, this.state()); return;
      }
      if (url.pathname === "/api/agents") {
        await this.track(this.probing.then(() => this.controller.probeUnverified()));
        this.broadcast(); this.sendJson(response, 200, this.state()); return;
      }
      if (url.pathname === "/api/agent") {
        if (typeof body.name !== "string") throw new WebRequestError(400, "Agent required.");
        if (!this.conversations.hasAnswerInFlight()) {
          const before = this.controller.state().agents.find(agent => agent.selected)?.name;
          this.controller.chooseAgent(body.name);
          const after = this.controller.state().agents.find(agent => agent.selected)?.name;
          if (before !== after) this.conversations.agentChanged();
        }
        this.broadcast(); this.sendJson(response, 200, this.state()); return;
      }
      if (url.pathname === "/api/model") {
        if (typeof body.value !== "string") throw new WebRequestError(400, "Model required.");
        if (!this.conversations.hasAnswerInFlight()) await this.track(this.conversations.selectModel(body.value));
        this.broadcast(); this.sendJson(response, 200, this.state()); return;
      }
      if (url.pathname === "/api/connect") {
        if (typeof body.name !== "string") throw new WebRequestError(400, "Agent required.");
        const name = body.name;
        this.notice = undefined;
        const result = await this.track(this.probing.then(() =>
          this.controller.connect(name, plan => { this.notice = terminalCommand(plan); })) );
        if (result.kind === "failed") this.notice = result.message;
        this.broadcast(); this.sendJson(response, 200, this.state()); return;
      }
      if (url.pathname === "/api/retry") {
        await this.track(this.controller.refresh()); this.notice = undefined;
        this.broadcast(); this.sendJson(response, 200, this.state()); return;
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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

function terminalCommand(plan: AgentTerminalConnection): string {
  const words = [plan.command, ...plan.args];
  const environment = Object.entries(plan.env);
  if (process.platform === "win32") {
    const quote = (word: string) => `'${word.replace(/'/g, "''")}'`;
    const setup = environment.map(([name, value]) =>
      `[Environment]::SetEnvironmentVariable(${quote(name)}, ${quote(value)})`
    );
    const command = [...setup, `& ${words.map(quote).join(" ")}`].join("; ");
    return `To connect ${plan.label}, run in PowerShell: ${command}`;
  }
  const quote = (word: string) => /^[\w./:@%+=,-]+$/.test(word)
    ? word
    : `'${word.replace(/'/g, "'\\''")}'`;
  const assignments = environment.map(([name, value]) => quote(`${name}=${value}`));
  const command = [...(assignments.length ? ["env", ...assignments] : []), ...words.map(quote)];
  return `To connect ${plan.label}, run: ${command.join(" ")}`;
}
