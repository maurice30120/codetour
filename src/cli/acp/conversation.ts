/**
 * Where a Host Session's questions are answered.
 *
 * A Host Session is the editor's own session: it survives every change of
 * Tour Step and holds no model conversation of its own. The exchanges belong to
 * the Step they were asked on, so this composition keeps one conversation per
 * Tour Step — via the engine every other reader already shares — and hands each
 * question the Step Context the other Hosts send (ADR 0027, ADR 0042, ADR 0043).
 *
 * The answering agent is chosen by the Agent Catalogue's rules through the same
 * Agent Controller the terminal and web readers compose: no agent, no model and
 * no effort is exposed to the Host, and the Effective Agent and Effective Model
 * are the ones the agent's own handshake confirmed. Nothing here is written
 * twice: the Step Context is `stepContext`'s resolution plus the Step Chat
 * composition in `stepChatSupport`, and the per-Step lifecycle is the shared
 * `StepConversations` engine.
 */
import type * as acp from "@agentclientprotocol/sdk";
import type { AgentController, AgentProfile } from "codetour-agent-management";
import { StepConversations } from "../../agent/stepConversations";
import type { CodeTour } from "../../store";
import type { FrozenTourRefs } from "../../core/codeProvenance";
import { freezeReadonlyTourRefs } from "../stepContext";
import { buildStepQuestionGrounding, createReaderAgentController } from "../stepChatSupport";
import type { StepConversation, StepQuestion, StepSelection } from "./agent";
import { FIRST_VISIT, type StepVisit } from "./session";

/**
 * One workspace's reading: the Agent Controller that chooses and launches the
 * answering agent, the engine that owns the conversation lifecycle, and the
 * probe the controller started behind the first question.
 */
interface Reader {
  readonly hostSession: string;
  readonly workspace: string;
  readonly controller: AgentController;
  readonly conversations: StepConversations;
}

/** How a Host's questions are answered; the CLI's own catalogue when omitted. */
export interface AcpStepConversationOptions {
  /** The Agent Profiles the catalogue's rules choose among. */
  readonly profiles?: readonly AgentProfile[];
  /** Carries the `CODETOUR_ACP_*` escape hatches, exactly as the terminal reader's. */
  readonly env?: NodeJS.ProcessEnv;
}

/** The conversation a Host Session is served by. */
export interface AcpStepConversation extends StepConversation {
  /** Releases every agent this reading started: nothing outlives the Host's channel. */
  dispose(): Promise<void>;
}

/**
 * The conversation of one ACP agent, across every Host Session it serves.
 *
 * Readers are kept per Host Session and workspace: the Host Session is the
 * reading surface, so two panels open on one project keep their exchanges
 * apart, and the workspace is what the Agent Controller launches its agents in
 * and what the Tours are discovered in. Nothing starts before the first
 * question — no probe, no agent, no process — so walking a Tour stays free
 * whatever this composition holds.
 */
export function createAcpStepConversation(
  options: AcpStepConversationOptions = {}
): AcpStepConversation {
  const readers = new Map<string, Reader>();
  /** The Tour refs each workspace's Tour was frozen at, by Tour identity. */
  const frozen = new Map<string, FrozenTourRefs>();

  /** The conversation key of one reading surface: which Host Session, which workspace. */
  const readerKey = (hostSession: string, workspace: string): string =>
    JSON.stringify([ hostSession, workspace ]);

  /** The reading a question is about to need. */
  const readerFor = (
    hostSession: string,
    workspace: string,
    mcpServers: readonly acp.McpServer[] = []
  ): Reader => {
    const key = readerKey(hostSession, workspace);
    const existing = readers.get(key);
    if (existing) return existing;
    const controller = createReaderAgentController(workspace, {
      profiles: options.profiles,
      env: options.env,
      // Ticket #461: the session's relayed MCP configuration (graphical reader
      // already excluded by the façade) reaches the answering agent.
      mcpServers
    });
    const reader: Reader = {
      hostSession,
      workspace,
      controller,
      // The engine opens the one ACP Session of a Step at its first question
      // and closes it on every boundary it owns (ADR 0042).
      conversations: new StepConversations({ openSession: () => controller.openSession() })
    };
    // The Agent Probe runs behind the first question, and a question asked
    // while it runs waits for it: no question is handed to a profile this
    // reader has not verified (ADR 0033).
    void controller.open().catch(() => undefined);
    readers.set(key, reader);
    return reader;
  };

  /**
   * The conversation of one Step: the Tour's identity and the position, never
   * the title. A reader who returns to a visited Step finds the exchanges of
   * that conversation, and a change of Tour opens on a Step of its own.
   */
  const keyOf = (tour: CodeTour, stepIndex: number): string =>
    JSON.stringify([ tour.id, stepIndex ]);

  /**
   * The refs a Tour's code is read at, frozen once: a branch or a tag is
   * resolved to a SHA the first time a question grounds in that Tour, so every
   * later question of the reading sends the same version (ADR 0043).
   */
  const refsFor = (workspace: string, tour: CodeTour): FrozenTourRefs => {
    const key = JSON.stringify([ workspace, tour.id ]);
    const existing = frozen.get(key);
    if (existing) return existing;
    const refs = freezeReadonlyTourRefs(workspace, tour);
    frozen.set(key, refs);
    return refs;
  };

  /** The reading that already exists, if the reader asked anything there. */
  const existingReader = (hostSession: string, workspace: string): Reader | undefined =>
    readers.get(readerKey(hostSession, workspace));

  return {
    async ask(question: StepQuestion): Promise<string> {
      const { hostSession, workspace, tour, stepIndex, text } = question;
      const step = tour.steps[stepIndex];
      if (!step) {
        return "";
      }
      const reader = readerFor(hostSession, workspace, question.mcpServers);
      const refs = refsFor(workspace, tour);
      const key = keyOf(tour, stepIndex);
      const view = await reader.conversations.ask(
        key,
        text,
        // The Step Context is built once, for the message that opens the
        // Step's session, through the one grounding composition every reader
        // shares (ADR 0043).
        buildStepQuestionGrounding({ workspaceRoot: workspace, tour, step, refs })
      );
      const asked = text.trim();
      const exchange = view.exchanges[view.exchanges.length - 1];
      // A question blocked by one still in flight, or an empty one, never
      // reached the agent: it owes the panel no answer.
      return exchange && exchange.question === asked ? exchange.answer : "";
    },

    select(selection: StepSelection): void {
      // Only a reading that already exists can be moved: a Step change must
      // start no probe and no process, and a workspace nobody asked about has
      // nothing to release. Another Step releases the session and its child,
      // and the exchanges of every Step stay (ADR 0042).
      existingReader(selection.hostSession, selection.workspace)?.conversations.activate(
        keyOf(selection.tour, selection.stepIndex)
      );
    },

    status(selection: StepSelection): StepVisit {
      // The engine already holds every exchange, so the answer is read and
      // never counted twice: no session opens, no agent is probed, and a reader
      // that asked nothing anywhere answers with the first visit. What counts
      // as completed is the engine's own rule for what it replays when a Step
      // reopens — not pending, not failed and not interrupted — so the line a
      // return shows never promises an exchange the next question would not carry.
      const reader = existingReader(selection.hostSession, selection.workspace);
      if (!reader) return FIRST_VISIT;
      const view = reader.conversations.view(keyOf(selection.tour, selection.stepIndex));
      return {
        visited: view.exchanges.length > 0,
        completed: view.exchanges.filter(
          exchange => !exchange.pending && !exchange.failed && !exchange.interrupted
        ).length
      };
    },

    cancel(selection: StepSelection): void {
      existingReader(selection.hostSession, selection.workspace)?.conversations.stop(
        keyOf(selection.tour, selection.stepIndex)
      );
    },

    async close(hostSession: acp.SessionId): Promise<void> {
      // The Host Session ended: every reader it held — one per workspace it
      // asked in — is released with its agent processes, and the exchanges it
      // held go with it (ticket #465, ADR 0042). A Host Session that never
      // asked anything holds no reader and is not an error.
      const open = [...readers.entries()].filter(([, reader]) => reader.hostSession === hostSession);
      for (const [key] of open) {
        readers.delete(key);
      }
      for (const [, reader] of open) {
        await reader.conversations.dispose();
        await reader.controller.dispose();
      }
    },

    async dispose(): Promise<void> {
      const open = [ ...readers.values() ];
      readers.clear();
      frozen.clear();
      for (const reader of open) {
        await reader.conversations.dispose();
        await reader.controller.dispose();
      }
    }
  };
}
