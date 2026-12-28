import * as acp from "@agentclientprotocol/sdk";
import { readFile as readFileFromDisk } from "node:fs/promises";
import * as path from "node:path";

import type { AcpAgentTransport } from "./acpAgentProcess";
import { clientCapabilities } from "./agentAuth";
import { findModelSelector, type AcpModelSelector } from "./acpModelOptions";
import { excludeGraphicalMcpServers } from "./mcpServerGuard";
import type { StepChatAgentIdentity } from "./stepChatContract";

/**
 * A session layer for Tour Step Conversations over ACP. The extension side is
 * a read-only client: it never announces file writing or terminals, refuses
 * the corresponding agent requests, and checks the tools the agent actually
 * executes rather than trusting the Ask mode name alone.
 *
 * The one authentication capability it does announce — the reader's own
 * terminal sign in, ADR 0033 — grants the agent nothing: it lets the reader
 * connect an agent that asks for it, and CodeTour runs that command itself.
 */

/** Kinds of tools an agent can execute during a session. */
export type AcpToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";

/**
 * Tool kinds the reader never accepts from the agent, whatever the current
 * mode claims. A Tour Step Conversation may only read and explain code.
 */
export const FORBIDDEN_TOOL_KINDS: readonly AcpToolKind[] = [
  "edit",
  "delete",
  "move",
  "execute"
];

/** Tool kinds a read-only client may grant without user escalation. */
const ALLOWED_TOOL_KINDS: readonly AcpToolKind[] = [
  "read",
  "search",
  "fetch",
  "think"
];

const ASK_MODE_ID = "ask";
const ASK_MODE_NAME = "ask";
const CLIENT_NAME = "codetour";

/** The bound on an optional `session/close` request before the child is released anyway. */
const CLOSE_REQUEST_TIMEOUT_MS = 2_000;

/** A previous question of the step's conversation, with its answer. */
export interface TourStepExchange {
  question: string;
  answer: string;
}

/** The code, path and explanation of the Tour Step a question is about. */
export interface TourStepContext {
  /** Display path of the step's code, as shown to the reader. */
  filePath: string;
  /** The step's explanation. */
  description: string;
  /** The code sent for this step: its Step Context Window. */
  code: string;
  /**
   * What degraded while the Step Context was built — an anchor that matched
   * nothing, a line that was clamped — or why a target cannot be displayed
   * at all: binary, over the size limit, missing, an inaccessible commit or
   * an invalid diff reference. The agent is told before the code, or
   * instead of it, so it knows why it receives the whole file, another
   * range, or no code (ADR 0043).
   */
  codeNotice?: string;
  provenance?: string;
  readFile?(absolutePath: string): Promise<string>;
  /**
   * True when the step's code target is not currently displayed: the agent
   * is told so and must not guess or read another file as a stand-in.
   */
  codeUnavailable?: boolean;
}

/** A tool the agent executed during a prompt turn. */
export interface ExecutedToolUse {
  toolCallId: string;
  kind?: AcpToolKind;
  status?: string;
  title?: string;
  /** True when the agent ran a forbidden tool kind despite Ask mode. */
  forbidden: boolean;
}

export type PromptStopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled";

/** What a prompt turn produced. */
export interface PromptOutcome {
  stopReason: PromptStopReason;
  /** The assistant's full answer, assembled from the streamed chunks. */
  message: string;
  /** Tools the agent actually executed during the turn. */
  tools: ExecutedToolUse[];
  /** True when at least one forbidden tool kind ran during the turn. */
  usedForbiddenTools: boolean;
}

/** Streaming callbacks for a single prompt turn. */
export interface AskSessionEvents {
  /** Called for each assistant text chunk as it arrives. */
  onAssistantText?(delta: string): void;
  onThoughtText?(delta: string): void;
  /** Called each time the agent starts or updates a tool call. */
  onToolUse?(tool: ExecutedToolUse): void;
}

/** A read-only Ask conversation with an ACP agent. */
export interface AskSession {
  readonly sessionId: string;
  /** The verified current mode; prompts are refused outside Ask. */
  readonly modeId: string;
  /**
   * The Agent Profile this session was opened as, with the effective model
   * when the agent announces one. An opened session is effective by
   * definition: its handshake is what confirmed the agent.
   */
  readonly identity: StepChatAgentIdentity;
  /**
   * The model selector the agent announced for this session, with the value
   * it confirms: undefined when it announces no model at all.
   */
  readonly model: AcpModelSelector | undefined;
  /**
   * Requests a model change on the open session. The request counts only once
   * the agent confirms it: the resolved selector is the agent's state after
   * the request, unchanged when it refuses the value. A value the agent does
   * not offer sends nothing at all.
   */
  setModel(value: string): Promise<AcpModelSelector | undefined>;
  /**
   * Sends the reader's question, with the context of its Tour Step and the
   * step's previous exchanges when the message opens the session. A later
   * message of the same session carries only its question: the ACP session
   * already holds the conversation (ADR 0042).
   */
  prompt(
    question: string,
    context?: TourStepContext,
    events?: AskSessionEvents,
    history?: readonly TourStepExchange[]
  ): Promise<PromptOutcome>;
  /** Interrupts the prompt turn in flight, if any. */
  cancel(): void;
  /** Cancels any in-flight turn and releases the ACP agent resources. */
  close(): Promise<void>;
}

export interface OpenAskSessionOptions {
  /** The Agent Profile this session is opened as, named as the reader sees it. */
  agentProfileName: string;
  startupTimeoutMs?: number;
  modeId?: string;
  useDefaultMode?: boolean;
  /**
   * The model to request on this new session, as the reader chose it for this
   * Agent Profile. An agent that does not offer the value is asked nothing.
   */
  requestedModel?: string;
  /**
   * Called when the agent reports a model change for this session, the
   * reader's own request included: only what the agent confirms is displayed.
   */
  onModelChange?(model: AcpModelSelector | undefined): void;
  transport: AcpAgentTransport;
  cwd: string;
  /**
   * The MCP server configurations the reader relays to the agent on
   * `session/new`. The graphical CodeTour reader server is always excluded
   * (ticket #461, spec #457 decision 3) and every other server is preserved
   * unchanged; absent, no server is relayed.
   */
  mcpServers?: readonly acp.McpServer[];
  /**
   * Serves `fs/read_text_file` requests. Defaults to reading files inside the
   * session workspace only.
   */
  readFile?(absolutePath: string): Promise<string>;
}

interface PromptTurn {
  readFile?: TourStepContext["readFile"];
  message: string;
  tools: Map<string, ExecutedToolUse>;
  events: AskSessionEvents;
  resolve: (outcome: PromptOutcome) => void;
  reject: (error: unknown) => void;
}

function refuse(capability: string): () => never {
  return () => {
    throw new acp.RequestError(
      -32601,
      `The CodeTour reader does not provide ${capability}.`
    );
  };
}

function isAllowedToolKind(
  kind: AcpToolKind | null | undefined
): boolean {
  return kind !== undefined && kind !== null && ALLOWED_TOOL_KINDS.includes(kind);
}

/**
 * Answers permission requests without user interaction: read-like tools are
 * granted once, and anything that could write, delete or execute is refused
 * with a reject option, or cancelled when the agent offers no way to refuse.
 */
function decidePermission(
  request: acp.RequestPermissionRequest
): acp.RequestPermissionResponse {
  const allowed = isAllowedToolKind(request.toolCall?.kind);
  const preference = allowed
    ? (["allow_once", "allow_always", "reject_once", "reject_always"] as const)
    : (["reject_once", "reject_always"] as const);
  const option = preference
    .map(kind => request.options.find(candidate => candidate.kind === kind))
    .find(candidate => candidate !== undefined);
  if (option) {
    return { outcome: { outcome: "selected", optionId: option.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

function buildPromptBlocks(
  question: string,
  context: TourStepContext | undefined,
  history: readonly TourStepExchange[]
): acp.ContentBlock[] {
  const blocks: acp.ContentBlock[] = [];
  if (context) {
    const contextLines = ["Tour step context the question is about:"];
    if (context.provenance) contextLines.push(`Code provenance: ${context.provenance}`);
    if (context.codeUnavailable) {
      if (context.filePath) {
        contextLines.push(`File: ${context.filePath} (target not currently displayed)`);
      }
      if (context.codeNotice) {
        contextLines.push(`Context notice: ${context.codeNotice}`);
      }
      contextLines.push(
        "No code is currently displayed for this tour step; do not guess or read another file as a stand-in."
      );
      contextLines.push(`Description: ${context.description}`);
    } else {
      contextLines.push(`File: ${context.filePath}`);
      contextLines.push(`Description: ${context.description}`);
      if (context.codeNotice) {
        contextLines.push(`Context notice: ${context.codeNotice}`);
      }
      contextLines.push("Code:", "```", context.code, "```");
    }
    blocks.push({ type: "text", text: contextLines.join("\n") });
  }
  if (history.length > 0) {
    blocks.push({
      type: "text",
      text: [
        "Previous exchanges of this tour step conversation, oldest first:",
        ...history.flatMap(exchange => [
          `Reader: ${exchange.question}`,
          `Agent: ${exchange.answer}`
        ])
      ].join("\n")
    });
  }
  // The question always comes last, as a distinct demand after the context
  // the message opens the session with (ADR 0042).
  blocks.push({ type: "text", text: question });
  return blocks;
}

/**
 * Opens a session with the ACP agent behind the given transport, selects and
 * verifies its agent mode before any prompt, and returns the conversation.
 */
export function openAskSession(
  options: OpenAskSessionOptions
): Promise<AskSession> {
  return new Promise<AskSession>((openResolve, openReject) => {
    const readTextFile = async (
      params: acp.ReadTextFileRequest
    ): Promise<acp.ReadTextFileResponse> => {
      const base = path.resolve(options.cwd);
      const target = path.resolve(params.path);
      const relative = path.relative(base, target);
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new acp.RequestError(
          -32602,
          "The tour step conversation only exposes files inside the workspace."
        );
      }
      const readFile = turn?.readFile ?? options.readFile;
      const content = readFile
        ? await readFile(target)
        : await readFileFromDisk(target, "utf8");
      return { content };
    };

    let sessionId = "";
    let askModeId = "";
    let turn: PromptTurn | null = null;
    let sessionReadFile: TourStepContext["readFile"];
    let currentModeId: string | null = null;
    let configOptions: acp.SessionConfigOption[] = [];
    let closed = false;
    // `session/close` is optional in ACP v1: it is sent only to an agent whose
    // handshake advertised it (ADR 0042).
    let closeNegotiated = false;

    const app = acp
      .client({ name: CLIENT_NAME })
      .onRequest(
        acp.methods.client.session.requestPermission,
        requestContext => decidePermission(requestContext.params)
      )
      .onRequest(acp.methods.client.fs.readTextFile, requestContext =>
        readTextFile(requestContext.params)
      )
      .onRequest(
        acp.methods.client.fs.writeTextFile,
        refuse("file writing")
      )
      .onRequest(acp.methods.client.terminal.create, refuse("terminals"))
      .onRequest(acp.methods.client.terminal.output, refuse("terminals"))
      .onRequest(acp.methods.client.terminal.release, refuse("terminals"))
      .onRequest(acp.methods.client.terminal.waitForExit, refuse("terminals"))
      .onRequest(acp.methods.client.terminal.kill, refuse("terminals"))
      .onNotification(acp.methods.client.session.update, notificationContext =>
        handleUpdate(notificationContext.params)
      );

    const connection = app.connect(options.transport.stream);

    const failFast = options.transport.exited.then(() => {
      throw new Error("The ACP agent exited before the session could start.");
    });

    let startupTimer: ReturnType<typeof setTimeout>;
    const startupDeadline = new Promise<never>((_, reject) => {
      startupTimer = setTimeout(() => reject(new Error(
        "The agent exceeded the ACP connection timeout (30 s). Check that the ACP agent is installed and configured."
      )), options.startupTimeoutMs ?? 30_000);
    });
    // The deadline spans initialize, session/new and Ask mode selection.
    const guard = <T>(operation: Promise<T>): Promise<T> =>
      Promise.race([operation, failFast, startupDeadline]);

    function handleUpdate(params: acp.SessionNotification) {
      if (params.sessionId !== sessionId) {
        return;
      }
      const update = params.update;
      switch (update.sessionUpdate) {
        case "agent_message_chunk":
          if (update.content.type === "text" && turn) {
            turn.message += update.content.text;
            turn.events.onAssistantText?.(update.content.text);
          }
          break;
        case "agent_thought_chunk":
          if (update.content.type === "text" && turn) {
            turn.events.onThoughtText?.(update.content.text);
          }
          break;
        case "tool_call":
        case "tool_call_update":
          trackTool(update);
          break;
        case "current_mode_update":
          currentModeId = update.currentModeId;
          break;
        case "config_option_update":
          // The agent reports the full set of options: the model it now
          // confirms replaces the one displayed, whoever changed it.
          configOptions = update.configOptions;
          options.onModelChange?.(modelState());
          break;
        default:
          break;
      }
    }

    function modelState(): AcpModelSelector | undefined {
      return findModelSelector(configOptions);
    }

    /**
     * Replays the reader's model choice on the session that just opened: an
     * agent that does not offer the value is asked nothing and keeps its own,
     * and a refused request never fails the session.
     */
    async function requestModel(requested: string): Promise<void> {
      const offered = modelState();
      if (
        !offered ||
        offered.value === requested ||
        !offered.values.some(value => value.value === requested)
      ) {
        return;
      }
      try {
        const confirmed = await guard(
          connection.agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId,
            configId: offered.optionId,
            value: requested
          })
        );
        configOptions = confirmed.configOptions;
      } catch {
        // The agent kept its own value: the reader sees that value, never a
        // request it refused.
      }
    }

    /** Requests a live model change and answers the agent's confirmed state. */
    function setModel(value: string): Promise<AcpModelSelector | undefined> {
      const offered = modelState();
      if (closed || !offered || offered.value === value ||
          !offered.values.some(candidate => candidate.value === value)) {
        return Promise.resolve(offered);
      }
      return connection.agent
        .request(acp.methods.agent.session.setConfigOption, {
          sessionId,
          configId: offered.optionId,
          value
        })
        .then(
          response => {
            configOptions = response.configOptions;
            return modelState();
          },
          () => modelState()
        );
    }

    function trackTool(update: acp.ToolCallUpdate) {
      if (!turn) {
        return;
      }
      const existing = turn.tools.get(update.toolCallId) ?? {
        toolCallId: update.toolCallId,
        forbidden: false
      };
      if (update.kind !== undefined && update.kind !== null) {
        existing.kind = update.kind as AcpToolKind;
      }
      if (update.status !== undefined && update.status !== null) {
        existing.status = update.status;
      }
      if (update.title !== undefined && update.title !== null) {
        existing.title = update.title;
      }
      existing.forbidden =
        existing.kind !== undefined &&
        FORBIDDEN_TOOL_KINDS.includes(existing.kind);
      turn.tools.set(update.toolCallId, existing);
      turn.events.onToolUse?.(existing);
    }

    function finishTurn(response: acp.PromptResponse) {
      if (!turn) {
        return;
      }
      const finished = turn;
      turn = null;
      const tools = [...finished.tools.values()];
      finished.resolve({
        stopReason: response.stopReason,
        message: finished.message,
        tools,
        usedForbiddenTools: tools.some(tool => tool.forbidden)
      });
    }

    function failTurn(error: unknown) {
      if (!turn) {
        return;
      }
      const failed = turn;
      turn = null;
      failed.reject(error);
    }

    const sessionObject: AskSession = {
      get sessionId() {
        return sessionId;
      },
      get modeId() {
        return currentModeId ?? "";
      },
      get identity() {
        const model = modelState()?.value;
        return {
          agent: options.agentProfileName,
          ...(model !== undefined ? { model } : {}),
          effective: true
        };
      },
      get model() {
        return modelState();
      },
      setModel,
      prompt(question, context, events, history) {
        if (closed) {
          return Promise.reject(
            new Error("The tour step conversation session is closed.")
          );
        }
        if (turn) {
          return Promise.reject(
            new Error(
              "A prompt is already in flight for this tour step conversation."
            )
          );
        }
        if (currentModeId !== askModeId) {
          return Promise.reject(
            new Error(
              `The agent is in "${currentModeId}" mode; the tour step conversation only prompts in Ask mode / selected read-only mode "${askModeId}".`
            )
          );
        }
        let resolveTurn: (outcome: PromptOutcome) => void = () => undefined;
        let rejectTurn: (error: unknown) => void = () => undefined;
        const turnPromise = new Promise<PromptOutcome>((resolve, reject) => {
          resolveTurn = resolve;
          rejectTurn = reject;
        });
        // Teardown can reject the in-flight turn before the caller attaches
        // its own handler; keep that window free of unhandled rejections.
        turnPromise.catch(() => undefined);
        if (context) sessionReadFile = context.readFile;
        turn = {
          readFile: sessionReadFile,
          message: "",
          tools: new Map(),
          events: events ?? {},
          resolve: resolveTurn,
          reject: rejectTurn
        };
        connection.agent
          .request(acp.methods.agent.session.prompt, {
            sessionId: sessionObject.sessionId,
            prompt: buildPromptBlocks(question, context, history ?? [])
          })
          .then(
            response => {
              // The agent's last session/update notifications can still be
              // in flight when the prompt response arrives. Let them drain
              // before the turn completes, so the answer is never missing
              // its final chunks.
              setImmediate(() => finishTurn(response));
            },
            error => {
              setImmediate(() => failTurn(error));
            }
          );
        return turnPromise;
      },
      cancel() {
        if (closed || !turn) {
          return;
        }
        connection.agent
          .notify(acp.methods.agent.session.cancel, {
            sessionId: sessionObject.sessionId
          })
          .catch(() => undefined);
      },
      async close() {
        if (closed) {
          return;
        }
        closed = true;
        if (turn) {
          sessionObject.cancel();
        }
        if (closeNegotiated) {
          // Closing the session frees the agent's own resources; a refusal or
          // a silent agent never blocks the release of the child process.
          await Promise.race([
            connection.agent
              .request(acp.methods.agent.session.close, { sessionId })
              .catch(() => undefined),
            new Promise<void>(resolve =>
              setTimeout(resolve, CLOSE_REQUEST_TIMEOUT_MS)
            )
          ]);
        }
        // No `session/load` and no `session/resume`: the conversation is
        // rebuilt by the CodeTour side (ADR 0042).
        connection.close();
        await options.transport.dispose();
      }
    };
    guard(
      connection.agent
        .request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          // The same capabilities the Agent Probe announces, the session
          // configuration options included: an agent that gates its terminal
          // authentication method on them must offer it to a conversation
          // session too, not only to the probe.
          clientCapabilities: clientCapabilities()
        })
        .then(response => {
          closeNegotiated =
            response.agentCapabilities?.sessionCapabilities?.close != null;
          return connection.agent.request(acp.methods.agent.session.new, {
            cwd: options.cwd,
            // Ticket #461: the graphical CodeTour reader server is excluded
            // from the relayed configuration; every other server is preserved.
            mcpServers: excludeGraphicalMcpServers(options.mcpServers)
          });
        })
    )
      .then(newSession => {
        sessionId = newSession.sessionId;
        configOptions = newSession.configOptions ?? [];
        const modes = newSession.modes;
        if (!modes) {
          throw new Error(
            "The ACP agent did not announce session modes, so the required mode cannot be selected or verified."
          );
        }
        const desiredModeId = options.modeId ?? ASK_MODE_ID;
        const askMode = options.useDefaultMode
          ? modes.availableModes.find(mode => mode.id === modes.currentModeId)
          : modes.availableModes.find(mode => mode.id === desiredModeId) ??
            (desiredModeId === ASK_MODE_ID
              ? modes.availableModes.find(mode => mode.name.toLowerCase() === ASK_MODE_NAME)
              : undefined);
        if (!askMode) {
          throw new Error(
            `The ACP agent does not offer an Ask mode${options.modeId ? ` / required mode "${options.modeId}"` : ""} (offered: ${modes.availableModes
              .map(mode => mode.id)
              .join(", ")}).`
          );
        }
        askModeId = askMode.id;
        currentModeId = modes.currentModeId;
        if (modes.currentModeId !== askMode.id) {
          return guard(
            connection.agent.request(acp.methods.agent.session.setMode, {
              sessionId: newSession.sessionId,
              modeId: askMode.id
            })
          ).then(() => {
            currentModeId = askMode.id;
          });
        }
        return undefined;
      })
      .then(async () => {
        if (options.requestedModel !== undefined) {
          await requestModel(options.requestedModel);
        }
        clearTimeout(startupTimer);
        openResolve(sessionObject);
      })
      .catch((error: unknown) => {
        clearTimeout(startupTimer);
        connection.close();
        options.transport.dispose().catch(() => undefined);
        // A vanished entry usually surfaces first as the SDK's generic
        // connection-closed rejection; give the reader a real cause.
        if (
          error instanceof Error &&
          /ACP connection closed/.test(error.message)
        ) {
          openReject(
            new Error(
              "The ACP agent exited or closed the connection before the session could start."
            )
          );
          return;
        }
        openReject(error);
      });
  });
}
