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
 * Agent Controller the terminal and web readers compose: the Host is offered the
 * Agent Profile that answers, and nothing of the model or the effort, and the
 * Effective Agent and Effective Model are the ones the agent's own handshake
 * confirmed (ADR 0033, ADR 0051). Nothing here is written
 * twice: the Step Context is `stepContext`'s resolution plus the Step Chat
 * composition in `stepChatSupport`, and the per-Step lifecycle is the shared
 * `StepConversations` engine.
 */
import type {
  AgentController,
  AgentProfile,
  AgentProfileState
} from "codetour-agent-management";
import { StepConversations } from "../../agent/stepConversations";
import type { CodeTour } from "../../store";
import type { FrozenTourRefs } from "../../core/codeProvenance";
import { freezeReadonlyTourRefs, resolveReadonlyStepContext } from "../stepContext";
import { buildStepChatContext, createReaderAgentController } from "../stepChatSupport";
import type {
  ReadingScope,
  StepConversation,
  StepQuestion,
  StepSelection
} from "./agent";

/**
 * One workspace's reading: the Agent Controller that chooses and launches the
 * answering agent, the engine that owns the conversation lifecycle, and the
 * probe the controller started for it.
 */
interface Reader {
  readonly controller: AgentController;
  readonly conversations: StepConversations;
  /** Resolves once the initial Agent Probe settled; never rejects. */
  readonly ready: Promise<void>;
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
 * and what the Tours are discovered in. A reading starts when the Host asks
 * what can answer it — one bounded Agent Probe, the one ADR 0033 runs at panel
 * opening — and a Step change starts nothing afterwards, so walking a Tour
 * stays free whatever this composition holds.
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
  const readerFor = (hostSession: string, workspace: string): Reader => {
    const key = readerKey(hostSession, workspace);
    const existing = readers.get(key);
    if (existing) return existing;
    const controller = createReaderAgentController(workspace, {
      profiles: options.profiles,
      env: options.env
    });
    const reader: Reader = {
      controller,
      // The engine opens the one ACP Session of a Step at its first question
      // and closes it on every boundary it owns (ADR 0042).
      conversations: new StepConversations({ openSession: () => controller.openSession() }),
      // The Agent Probe runs once per reading, started here and awaited by
      // whoever needs its result: a question asked while it runs waits for it,
      // and so does the agent selector (ADR 0033, ADR 0051).
      ready: controller.open().catch(() => undefined)
    };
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
      const reader = readerFor(hostSession, workspace);
      const refs = refsFor(workspace, tour);
      const key = keyOf(tour, stepIndex);
      const view = await reader.conversations.ask(
        key,
        text,
        {
          workspaceRoot: workspace,
          // The Step Context is built once, for the message that opens the
          // Step's session: the author's description and the code the reader
          // displays, through the same resolution every reader uses. Nothing
          // of the whole document travels, and a target that cannot be resolved
          // is reported instead of substituted (ADR 0019, ADR 0043).
          context: () => {
            const displayed = resolveReadonlyStepContext(workspace, tour, step, refs);
            const context = buildStepChatContext(step, displayed);
            return displayed.provenance && displayed.readFile
              ? {
                  context,
                  reference: {
                    provenance: displayed.provenance,
                    readFile: displayed.readFile
                  }
                }
              : context;
          }
        }
      );
      const asked = text.trim();
      const exchange = view.exchanges[view.exchanges.length - 1];
      // A question blocked by one still in flight, or an empty one, never
      // reached the agent: it owes the panel no answer.
      return exchange && exchange.question === asked ? exchange.answer : "";
    },

    async agents(scope: ReadingScope): Promise<readonly AgentProfileState[]> {
      // Opening the panel is what asks this question, and the answer is what
      // the Agent Probe established for this workspace: the profiles that can
      // answer here, and which one answers now (ADR 0033, ADR 0051).
      const reader = readerFor(scope.hostSession, scope.workspace);
      await reader.ready;
      return reader.controller.state().agents;
    },

    chooseAgent(scope: ReadingScope & { name: string }): readonly AgentProfileState[] {
      // The choice is the controller's: a name it refuses — one this machine
      // does not hold, or any choice made while an answer streams — leaves the
      // profile it already had, and that unchanged state is what the Host is
      // told. The Step's conversation keeps its exchanges and releases its
      // session, so the next question opens on the agent just chosen (ADR 0051).
      const reader = readerFor(scope.hostSession, scope.workspace);
      reader.controller.chooseAgent(scope.name);
      return reader.controller.state().agents;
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

    cancel(selection: StepSelection): void {
      existingReader(selection.hostSession, selection.workspace)?.conversations.stop(
        keyOf(selection.tour, selection.stepIndex)
      );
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
