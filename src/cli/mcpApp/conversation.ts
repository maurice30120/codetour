/**
 * The MCP App reader's Tour Step Conversations (ticket #465, spec #457
 * decision 6).
 *
 * One reading session holds one reader: the Agent Controller that chooses and
 * launches the answering agent, and the shared `StepConversations` engine that
 * owns the conversation lifecycle (ADR 0027, ADR 0042). Readers are keyed by
 * the reading-session identity the shared manager issued (ticket #464), so two
 * readers never mix, and a reader is created lazily at its first question —
 * opening and navigating a Tour start no probe, no agent and no process.
 *
 * The engine binds the reader's one technical ACP session to the Tour Step the
 * reading displays: the first question of a Step opens it with the Step
 * Context — description, code or diff, Code Provenance and the Step's
 * completed exchanges in order (ADR 0043) — and every later question on that
 * Step sends only the question. Changing Step or Tour, an explicit stop, an
 * error or the reader's close releases the session and its child process;
 * interrupted and failed exchanges never enter the history a later session
 * replays.
 *
 * Nothing here converses by itself: the MCP App server's app-only tools are
 * the seam, and navigation merely tells the composition where the reading
 * moved (`select`), which releases the Step left behind without starting
 * anything. No MCP server configuration is relayed to the answering agent:
 * the reader server knows none of its Host's, so the graphical-reader
 * exclusion of ticket #461 holds by construction.
 */
import type { AgentController, AgentControllerState, AgentProfile } from "codetour-agent-management";
import { StepConversations, type StepConversationView } from "../../agent/stepConversations";
import type { FrozenTourRefs } from "../../core/codeProvenance";
import type { CodeTour } from "../../store";
import type { ReadingSession } from "../readingSession";
import { freezeReadonlyTourRefs } from "../stepContext";
import { buildStepQuestionGrounding, createReaderAgentController } from "../stepChatSupport";

/**
 * One reading session's conversation stack: the Agent Controller that chooses
 * and launches the answering agent, and the engine that owns the lifecycle.
 */
interface Reader {
  readonly controller: AgentController;
  readonly conversations: StepConversations;
}

/** How the MCP App reader composes its answering agents. */
export interface McpAppConversationOptions {
  /** The Agent Profiles the catalogue's rules choose among. */
  readonly profiles?: readonly AgentProfile[];
  /** Carries the `CODETOUR_ACP_*` escape hatches, exactly as the terminal reader's. */
  readonly env?: NodeJS.ProcessEnv;
  /**
   * The frozen-refs resolution of the reading renderer, shared so the code a
   * question sends is the code the reading displays (ADR 0043). Absent, the
   * composition keeps its own map under the same freeze rule.
   */
  readonly refsFor?: (workspace: string, tour: CodeTour) => FrozenTourRefs;
}

/** What the reader's agent picker call settled on. */
export interface McpAppAgentChoice {
  /** The catalogue state the picker paints, as the Agent Controller reports it. */
  readonly state: AgentControllerState;
  /** True when a requested name took effect: the selection moved to it. */
  readonly changed: boolean;
  /** The selected Step's conversation, when the reader has asked anything there. */
  readonly conversation?: StepConversationView;
}

/** The Tour Step conversations of the MCP App reader, as its tools drive them. */
export interface McpAppConversation {
  /**
   * Asks one explicit question about the Step the session has selected,
   * opening the reader's technical session on demand. Resolves with the
   * Step's conversation once the answer settles.
   */
  ask(session: ReadingSession, question: string): Promise<StepConversationView>;
  /**
   * The reading moved to the session's selected Step: the engine binds to it
   * and releases the Step left behind (ADR 0042). No reader exists yet, no
   * probe, agent or process starts — navigation stays model-free.
   */
  select(session: ReadingSession): void;
  /**
   * The reader stopped the answer in flight on the selected Step: the
   * exchange keeps what streamed, marked interrupted, and the session and its
   * child are released. Answers with the Step's conversation, or undefined
   * when the reader never asked anything.
   */
  stop(session: ReadingSession): StepConversationView | undefined;
  /**
   * The conversation of the session's selected Step, for the reading the View
   * paints — undefined when the reader never asked anything, so a reading
   * fetch starts nothing.
   */
  view(session: ReadingSession): StepConversationView | undefined;
  /**
   * The reader's agent picker (spec #457 follow-up to #465): the catalogue
   * state the selector paints, from the Agent Controller's own state — no
   * Agent Profile name is hardcoded anywhere in this path. This is an
   * explicit reader action: reading and navigation never call it, so they
   * start no probe and no agent. The reader is created on demand here,
   * exactly as its first question creates it, and opening the selector asks
   * the controller to settle what it lists (ADR 0033).
   *
   * With a name, the reader's choice: the controller releases the old agent's
   * sessions and the engine drops its own, so the next question opens on the
   * chosen agent with the Step Context and the completed history exactly once
   * (ADR 0042). A name the catalogue refuses — unknown, not installed — a
   * choice that changes nothing, or one made while an answer streams, leaves
   * the selection and the engine's session where they were, and `changed`
   * reports it honestly.
   */
  agent(session: ReadingSession, name?: string): Promise<McpAppAgentChoice>;
  /**
   * Releases the technical reader and every agent process it started, on View
   * teardown or explicit reading close. The server's explicit close separately
   * disposes the ReadingSession; this method never does that. No reader is not
   * an error.
   */
  close(sessionId: string): Promise<void>;
  /** Releases every reader: nothing outlives the server that held them. */
  dispose(): Promise<void>;
}

/**
 * The conversation composition of one MCP App server. Readers are created on
 * demand at the first question of their reading session and released on the
 * boundaries the engine owns plus the session's close.
 */
export function createMcpAppConversation(
  options: McpAppConversationOptions = {}
): McpAppConversation {
  const readers = new Map<string, Reader>();
  /** The Tour refs each workspace's Tour was frozen at, by Tour identity. */
  const frozen = new Map<string, FrozenTourRefs>();

  const refsFor = options.refsFor ?? ((workspace: string, tour: CodeTour): FrozenTourRefs => {
    const key = JSON.stringify([workspace, tour.id]);
    const existing = frozen.get(key);
    if (existing) return existing;
    const refs = freezeReadonlyTourRefs(workspace, tour);
    frozen.set(key, refs);
    return refs;
  });

  /**
   * The conversation key of one Step: the Tour's identity and the position,
   * never the title. A reader who returns to a visited Step finds the
   * exchanges of that conversation.
   */
  const keyOf = (tour: CodeTour, stepIndex: number): string =>
    JSON.stringify([tour.id, stepIndex]);

  /**
   * The reader a question opens on demand. The Agent Probe runs behind the
   * first question, and a question asked while it runs waits for it: no
   * question is handed to a profile this reader has not verified (ADR 0033).
   */
  const readerFor = (session: ReadingSession): Reader => {
    const existing = readers.get(session.id);
    if (existing) return existing;
    const controller = createReaderAgentController(session.workspace, {
      profiles: options.profiles,
      env: options.env
    });
    const reader: Reader = {
      controller,
      // The engine opens the one ACP session of a Step at its first question
      // and closes it on every boundary it owns (ADR 0042).
      conversations: new StepConversations({ openSession: () => controller.openSession() })
    };
    void controller.open().catch(() => undefined);
    readers.set(session.id, reader);
    return reader;
  };

  /** The reading that already exists, if the reader asked anything there. */
  const existingReader = (sessionId: string): Reader | undefined => readers.get(sessionId);

  /** The selected Step of a session, or the refusal an empty reading earns. */
  const selectedStepOf = (session: ReadingSession) => {
    const selection = session.selection;
    const step = selection?.tour.steps[selection.stepIndex];
    if (!selection || !step) {
      throw new Error("This reading session has no Tour Step selected to ask about.");
    }
    return { selection, step };
  };

  return {
    async ask(session, question) {
      const { selection, step } = selectedStepOf(session);
      const reader = readerFor(session);
      return reader.conversations.ask(
        keyOf(selection.tour, selection.stepIndex),
        question,
        buildStepQuestionGrounding({
          workspaceRoot: session.workspace,
          tour: selection.tour,
          step,
          refs: refsFor(session.workspace, selection.tour)
        })
      );
    },

    select(session) {
      // Only a reading that already exists can be moved: a Step change must
      // start no probe and no process (ADR 0042). Losing the selected Tour is
      // a boundary too: bind to no Step and release the session left behind.
      const reader = existingReader(session.id);
      if (!reader) return;
      const selection = session.selection;
      if (!selection) {
        reader.conversations.deactivate();
        return;
      }
      reader.conversations.activate(keyOf(selection.tour, selection.stepIndex));
    },

    stop(session) {
      const reader = existingReader(session.id);
      const selection = session.selection;
      if (!reader || !selection) return undefined;
      return reader.conversations.stop(keyOf(selection.tour, selection.stepIndex));
    },

    view(session) {
      const reader = existingReader(session.id);
      const selection = session.selection;
      if (!reader || !selection) return undefined;
      return reader.conversations.view(keyOf(selection.tour, selection.stepIndex));
    },

    async agent(session, name) {
      // The picker opens only on this explicit action: a reader is created on
      // demand here and nowhere in reading or navigation.
      const reader = readerFor(session);
      if (name === undefined) {
        // Opening the selector asks the controller to settle what it lists
        // (ADR 0033): the profiles still unverified are probed once, so the
        // catalogue the picker paints is the one the probe established.
        await reader.controller.probeUnverified();
        return { state: reader.controller.state(), changed: false };
      }
      const before = reader.controller.state().agents.find(agent => agent.selected)?.name;
      reader.controller.chooseAgent(name);
      const state = reader.controller.state();
      const after = state.agents.find(agent => agent.selected)?.name;
      // Honest outcome: a name the catalogue refuses (unknown, not installed),
      // a choice that changes nothing, or one made while an answer streams
      // leaves the selection where it was — and then the engine's session
      // stays too, so a refused choice releases nothing.
      const changed = after === name && before !== name;
      if (changed) {
        // Both calls are required (ADR 0042): the controller releases the old
        // agent's sessions, and the engine drops its own session so the next
        // question opens on the chosen agent with the Step Context and the
        // completed history exactly once. Either call alone would let the next
        // question reach the new agent without its context or its history.
        reader.conversations.agentChanged();
      }
      const selection = session.selection;
      const step = selection?.tour.steps[selection.stepIndex];
      const conversation = selection && step
        ? reader.conversations.view(keyOf(selection.tour, selection.stepIndex))
        : undefined;
      return { state, changed, ...(conversation ? { conversation } : {}) };
    },

    async close(sessionId) {
      const reader = readers.get(sessionId);
      if (!reader) return;
      readers.delete(sessionId);
      await reader.conversations.dispose();
      await reader.controller.dispose();
    },

    async dispose() {
      const open = [...readers.values()];
      readers.clear();
      frozen.clear();
      for (const reader of open) {
        await reader.conversations.dispose();
        await reader.controller.dispose();
      }
    }
  };
}
