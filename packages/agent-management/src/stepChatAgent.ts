import type * as acp from "@agentclientprotocol/sdk";
import type { AcpAgentProcess } from "./acpAgentProcess";
import { spawnAcpAgent } from "./acpAgentProcess";
import type { AskSession, TourStepContext } from "./acpSession";
import { openAskSession } from "./acpSession";
import type { AcpAgentProfile } from "./agentCatalogue";
import type { AcpModelSelector, AcpModelValue } from "./acpModelOptions";
import { messageOf } from "./messageOf";
import {
  StepChatAgentUnavailableError,
  StepChatAnswerIncompleteError,
  type StepChatAgentIdentity,
  type StepChatAnswerEvents,
  type StepChatContext,
  type StepChatResponder
} from "./stepChatContract";

/**
 * The Tour Step Conversation agent: the webview chat's responder built on
 * the ACP session layer. The agent is launched lazily by its installed ACP
 * entry on the first question — a configured Agent Profile or the deterministic fake
 * agent at the same process boundary in tests — kept for the whole reading
 * session, and its Ask mode is selected and verified by the session layer
 * before the first prompt.
 */

export interface AcpStepChatResponderHooks {
  /**
   * Observes every spawned ACP agent process. The deterministic tests use it
   * to watch the transport; production passes no hooks.
   */
  onProcess?(agent: AcpAgentProcess): void;
  startupTimeoutMs?: number;
  /**
   * The MCP server configurations relayed to the answering agent on
   * `session/new`. The graphical CodeTour reader server is always excluded
   * (ticket #461) and every other server is preserved; absent, none relayed.
   */
  mcpServers?: readonly acp.McpServer[];
  /**
   * The reader's model choice for this Agent Profile, as the panel remembers
   * it: read when a session opens and written back with what the agent
   * confirms.
   */
  model?: AcpStepChatModelMemory;
}

/**
 * The reader's model choice for one Agent Profile (ADR 0033): model
 * identifiers belong to one agent, so the choice is remembered per profile
 * and replayed on every session it opens.
 */
export interface AcpStepChatModelMemory {
  /** The value the reader chose for this profile, or undefined. */
  modelFor(): string | undefined;
  /**
   * Remembers the reader's choice — made before any session exists — for the
   * next sessions of this profile; undefined forgets it.
   */
  remember(value: string | undefined): void;
  /**
   * Records the model an open session confirms, with the values it currently
   * announces: a choice the agent no longer offers is forgotten, so the
   * reader is never shown a model the agent does not have.
   */
  recordEffective(value: string | undefined, offered: readonly AcpModelValue[]): void;
}

export interface AcpStepChatResponder extends StepChatResponder {
  /**
   * The Agent Profile this responder was launched as, with the model its
   * session confirmed: effective while its session is open, preselected
   * before the handshake and after a release.
   */
  identity(): StepChatAgentIdentity;
  /**
   * The model selector the open session announces, or undefined before any
   * session and for an agent that announces no model.
   */
  model(): AcpModelSelector | undefined;
  /**
   * The reader's model for this Agent Profile: remembered for the sessions
   * still to open, requested live on an open one. Nothing is displayed as
   * effective before the agent confirms it.
   */
  selectModel(value: string): Promise<void>;
  /** Cancels any in-flight turn and releases the ACP agent resources. */
  dispose(): Promise<void>;
}

/**
 * @param profile the Agent Profile this responder answers as — the name the
 * reader is told, so it is never a hard-coded label.
 */
export function createAcpStepChatResponder(
  profile: AcpAgentProfile,
  hooks: AcpStepChatResponderHooks = {}
): AcpStepChatResponder {
  let session: AskSession | undefined;
  let agent: AcpAgentProcess | undefined;
  let opening: Promise<AskSession> | undefined;
  // The events of the answer in flight, if any: the one whose exchange
  // follows a model the agent changes by itself.
  let answerEvents: StepChatAnswerEvents | undefined;
  // The answer currently in flight, if any.
  let answering: Promise<unknown> | undefined;
  // Bumped by dispose so a launch racing the close of the reading webview
  // can never install a leaked session on a fresh conversation.
  let epoch = 0;
  // Bumped when the reader stops an answer whose agent session is still
  // starting: the stopped question is never prompted once it opens.
  let stopEpoch = 0;

  // An agent that honors the ACP cancellation ends its turn promptly; one
  // that ignores it must not block the reader's next question forever.
  const STOP_SETTLE_TIMEOUT_MS = 10_000;

  async function openSession(
    events?: StepChatAnswerEvents
  ): Promise<AskSession> {
    if (session) {
      return session;
    }
    if (!opening) {
      const myEpoch = epoch;
      const entry = profile.entry;
      const spawned = spawnAcpAgent(entry);
      agent = spawned;
      hooks.onProcess?.(spawned);
      opening = openAskSession({
        agentProfileName: profile.name,
        transport: spawned,
        cwd: entry.cwd,
        modeId: entry.modeId,
        useDefaultMode: entry.useDefaultMode,
        startupTimeoutMs: hooks.startupTimeoutMs,
        mcpServers: hooks.mcpServers,
        requestedModel: hooks.model?.modelFor(),
        // The agent is the only source of truth for the model displayed: a
        // change it reports is followed, whoever asked for it.
        onModelChange: model => {
          recordConfirmedModel(model);
          answerEvents?.onAgentIdentity?.(identityOf(model));
        }
      }).then(
        opened => {
          if (myEpoch !== epoch) {
            opened.close().catch(() => undefined);
            throw new Error(
              "The tour step conversation closed while the agent was starting."
            );
          }
          session = opened;
          recordConfirmedModel(opened.model);
          // The handshake confirmed which agent answers: the chat stops
          // naming the preselection.
          events?.onAgentIdentity?.(opened.identity);
          return opened;
        },
        error => {
          if (myEpoch === epoch) {
            opening = undefined;
            spawned.dispose().catch(() => undefined);
          }
          throw new StepChatAgentUnavailableError(
            `Impossible de lancer l'agent de conversation : ${messageOf(error)}`
          );
        }
      );
      // Teardown can reject the launch before the caller attaches its own
      // handler; keep that window free of unhandled rejections.
      opening.catch(() => undefined);
    }
    return opening;
  }

  /** True when the agent process behind the session is already gone. */
  async function transportGone(): Promise<boolean> {
    const currentAgent = agent;
    if (!currentAgent) {
      return false;
    }
    return Promise.race([
      currentAgent.exited.then(
        () => true,
        () => true
      ),
      new Promise<boolean>(resolve => setImmediate(() => resolve(false)))
    ]);
  }

  /** Records the model an open session confirms, with the values it announces. */
  function recordConfirmedModel(model: AcpModelSelector | undefined): void {
    hooks.model?.recordEffective(model?.value, model?.values ?? []);
  }

  /** The identity of this profile's session with the model it confirms. */
  function identityOf(model: AcpModelSelector | undefined): StepChatAgentIdentity {
    return {
      agent: profile.name,
      ...(model !== undefined ? { model: model.value } : {}),
      effective: true
    };
  }

  /** Drops a dead session so the next question relaunches the agent. */
  function releaseBrokenSession(): void {
    const currentSession = session;
    const currentAgent = agent;
    session = undefined;
    agent = undefined;
    opening = undefined;
    if (currentAgent) {
      currentAgent.dispose().catch(() => undefined);
    } else if (currentSession) {
      currentSession.close().catch(() => undefined);
    }
  }

  return {
    async answer(request, events) {
      const settling = answering;
      const turn = (async () => {
        // An answer the reader stopped may still be settling on the ACP
        // session: its cancelled turn ends before the next question is
        // prompted, so a new question after a stop is never rejected as
        // already in flight.
        if (settling) {
          await Promise.race([
            settling.then(
              () => undefined,
              () => undefined
            ),
            new Promise(resolve =>
              setTimeout(resolve, STOP_SETTLE_TIMEOUT_MS)
            )
          ]);
        }
        const myStopEpoch = stopEpoch;
        answerEvents = events;
        events?.onActivity?.("Connecting to the agent…");
        const current = await openSession(events);
        events?.onActivity?.("Question sent, waiting for the model…");
        // A stop that arrived while the agent was still starting targets
        // this very question: it is never prompted to the agent.
        if (myStopEpoch !== stopEpoch) {
          throw new Error(
            "The tour step conversation was stopped before the question was sent."
          );
        }
        let outcome;
        try {
          // A crashed agent must never leave the reader waiting on a
          // prompt that can no longer be answered.
          const crashed = agent!.exited.then(
            () => {
              throw new Error("The ACP agent exited during the answer.");
            },
            () => {
              throw new Error(
                "The ACP agent connection broke during the answer."
              );
            }
          );
          outcome = await Promise.race([
            current.prompt(
              request.question,
              request.context ? { ...toTourStepContext(request.context), provenance: request.reference?.provenance, readFile: request.reference?.readFile } : undefined,
              // Every streamed chunk of the agent's answer is handed to the
              // chat as it arrives, so the reader never waits for the whole
              // generation to finish.
              {
                onAssistantText: delta => events?.onAnswerDelta?.(delta),
                onThoughtText: delta => events?.onThoughtDelta?.(delta),
                // Each executed tool call is forwarded as it arrives: the
                // chat owns the display policy for allowed and forbidden
                // calls alike.
                onToolUse: tool => events?.onToolUse?.(tool)
              },
              request.history
            ),
            crashed
          ]);
        } catch (error) {
          // The SDK sees EOF before the OS necessarily emits process exit
          // (notably on Windows). A closed ACP stream is already unusable.
          if (messageOf(error) === "ACP connection closed" || await transportGone()) {
            releaseBrokenSession();
            throw new StepChatAgentUnavailableError(
              `The conversation agent connection was lost: ${messageOf(error)}`
            );
          }
          throw error;
        }
        // The ACP stop reason classifies the turn (spec #457, ticket #465
        // AC3): only `end_turn` produced a complete answer. Anything else —
        // `refusal`, `max_tokens`, `max_turn_requests`, `cancelled` — left
        // the answer incomplete, so it throws and the conversation engine's
        // existing error path settles the exchange failed, releases the
        // session and its child process, and keeps the exchange out of the
        // history a later session replays. A `max_tokens` answer is
        // truncated, therefore incomplete by construction: #465 excludes
        // incomplete exchanges, so it settles failed like a refusal, with
        // its partial text kept visible. The classification reads the stop
        // reason only — never the streamed text — and the diagnostic travels
        // in the error message, never hidden. A reader's own stop already
        // marked the exchange interrupted above this layer, so a `cancelled`
        // turn thrown here arrives as a late completion and is ignored,
        // never painted as an answer.
        if (outcome.stopReason !== "end_turn") {
          throw new StepChatAnswerIncompleteError(
            outcome.stopReason,
            `The agent ended its answer without completing it (stop reason: ${outcome.stopReason}).` +
              (outcome.message.length > 0 ? ` Last output: ${outcome.message}` : "")
          );
        }
        return outcome.message;
      })();
      answering = turn;
      try {
        return await turn;
      } finally {
        if (answering === turn) {
          answering = undefined;
          // A model the agent changes between answers belongs to the
          // conversation's agent line, not to the answer already written.
          answerEvents = undefined;
        }
      }
    },
    identity() {
      // Only an open session confirms the Agent Profile and its model: before
      // the handshake and after any release the reader has the preselection
      // only.
      return session?.identity ?? { agent: profile.name, effective: false };
    },
    model() {
      // Only an open session announces a model: the values the reader may pick
      // are the agent's own, never a catalogue.
      return session?.model;
    },
    async prepareModels() {
      await openSession();
    },
    async selectModel(value) {
      // The choice is remembered for this Agent Profile's sessions, before
      // and after any open one: it is replayed on every new session.
      hooks.model?.remember(value);
      const current = session;
      if (!current) {
        return;
      }
      // A live change counts only when the agent confirms it; a refusal
      // leaves the agent's own value displayed.
      recordConfirmedModel(await current.setModel(value));
    },
    cancel() {
      if (!session) {
        // The agent is still starting: the stopped question must never be
        // prompted once its session opens.
        stopEpoch++;
        return;
      }
      session.cancel();
    },
    async dispose() {
      epoch++;
      const currentSession = session;
      const currentAgent = agent;
      session = undefined;
      agent = undefined;
      opening = undefined;
      if (currentSession) {
        await currentSession.close().catch(() => undefined);
      } else if (currentAgent) {
        await currentAgent.dispose().catch(() => undefined);
      }
    }
  };
}


/**
 * Maps the resolver-captured step context onto the prompt context. An
 * unavailable target is reported as such; no other file's code is ever
 * substituted for the missing display.
 */
function toTourStepContext(context: StepChatContext): TourStepContext {
  if (context.available) {
    // A diff step displays a comparison: its complete unified diff travels,
    // under the commits and paths it compares, so the agent discusses the
    // comparison the reader actually sees (ADR 0043).
    if ("diff" in context) {
      const { text, baseFile, baseRef, file, ref } = context.diff;
      return {
        filePath: context.path,
        description: context.description,
        code: [
          `Comparison of ${baseFile} (${baseRef}) with ${file} (${ref}):`,
          "```diff",
          text,
          "```"
        ].join("\n")
      };
    }
    return {
      filePath: context.path ?? "",
      description: context.description,
      code: context.code,
      codeNotice: context.diagnostic
    };
  }
  return {
    filePath: context.path ?? "",
    description: context.description,
    code: "",
    codeUnavailable: true,
    // A target that cannot be displayed still says why — a missing
    // comparison and its commits included: the agent reads the same
    // diagnostic the reader shows instead of guessing.
    codeNotice: context.diagnostic
  };
}
