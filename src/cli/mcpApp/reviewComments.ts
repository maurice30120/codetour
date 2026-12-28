/**
 * The MCP App reader's review comments (ticket #469, spec #457).
 *
 * A reader annotates the code or the diff a Tour Step displays, and asks —
 * explicitly, and only explicitly — for an analysis of the comments it
 * selected. The comments themselves are retained by the Core
 * (`src/core/reviewComments.ts`), under each Tour Workspace's own Git
 * directory like the Step Diff Link snapshots (ADR 0048), so they survive the
 * reopening of the reader that wrote them and two workspaces never mix theirs.
 *
 * Reading and writing comments is model-free: `list` and `add` touch only the
 * Core store and the shared Step resolution, and start no probe, no agent and
 * no process. The one action that sends anything is `ask`: it validates that
 * every selected comment belongs to this workspace and to the Step the reading
 * displays — a comment attached to another target is refused, never sent — and
 * then hands the demand to the Tour Step conversation composition of ticket
 * #465, which grounds it in the same Step Context the reading displays (ADR
 * 0043) and owns its lifecycle (ADR 0042). A failed or interrupted analysis
 * touches the conversation, never the retained comments.
 *
 * Nothing here converses by itself: the MCP App server's app-only tools are
 * the seam, and navigation stays model-free.
 */
import * as path from "node:path";
import type { StepConversationView } from "../../agent/stepConversations";
import type { FrozenTourRefs } from "../../core/codeProvenance";
import {
  ReviewCommentStore,
  type ReviewComment,
  type ReviewCommentTarget
} from "../../core/reviewComments";
import type { CodeTour } from "../../store";
import type { ReadingSession } from "../readingSession";
import { freezeReadonlyTourRefs, resolveReadonlyStepContext } from "../stepContext";
import { workspaceGitDirectory } from "../stepDiffSnapshots";
import { buildReviewAnalysisDemand } from "../stepChatSupport";
import type { McpAppConversation } from "./conversation";

/**
 * The file a workspace's review comments are retained in: under the
 * workspace's own Git directory, beside the Step Diff Link mirror (ADR 0048),
 * so the retention is never part of what `git status` sees and each worktree
 * of a repository keeps its own. A workspace without a Git directory keeps its
 * comments beside its Tours.
 */
export function reviewCommentsPath(workspace: string): string {
  try {
    return path.join(workspaceGitDirectory(workspace), "codetour", "review-comments.json");
  } catch {
    return path.join(workspace, ".tours", "review-comments.json");
  }
}

/** The production Core store, wired to the retention location above. */
export function createReviewCommentStore(): ReviewCommentStore {
  return new ReviewCommentStore({ storagePath: reviewCommentsPath });
}

/** How the MCP App reader composes its review comments. */
export interface McpAppReviewCommentsOptions {
  /** The Core retention; the production wiring when absent. */
  readonly store?: ReviewCommentStore;
  /**
   * The Tour Step conversation composition (ticket #465) the explicit analysis
   * action is handed to. Required: without it no analysis can be sent.
   */
  readonly conversation: McpAppConversation;
  /**
   * The frozen-refs resolution of the reading renderer, shared so a comment
   * attaches to the target the reading displays (ADR 0043). Absent, the
   * composition keeps its own map under the same freeze rule.
   */
  readonly refsFor?: (workspace: string, tour: CodeTour) => FrozenTourRefs;
}

/** The review comments of the MCP App reader, as its tools drive them. */
export interface McpAppReviewComments {
  /**
   * The review comments attached to the Step the session displays, oldest
   * first. Model-free: reads the Core retention and starts nothing.
   */
  list(session: ReadingSession): ReviewComment[];
  /**
   * Creates one comment attached to the target the reading displays: the
   * Step's file, the reader's line or the resolved Tour Anchor line, and the
   * comparison a diff Step shows. Model-free: writes the Core retention and
   * starts nothing.
   */
  add(session: ReadingSession, input: { body: string; line?: number; endLine?: number }): ReviewComment;
  /**
   * The explicit action: sends the selected comments, with the Step Context
   * the conversation grounds them in, to the answering agent. Every selected
   * comment must belong to this workspace and to the displayed Step — anything
   * else is refused, never sent. Resolves with the Step's conversation once
   * the answer settles.
   */
  ask(session: ReadingSession, input: { commentIds: readonly string[]; question?: string }): Promise<StepConversationView>;
}

/**
 * The review-comment composition of one MCP App server. The retention is the
 * Core store; the only path to an agent is the shared conversation composition.
 */
export function createMcpAppReviewComments(options: McpAppReviewCommentsOptions): McpAppReviewComments {
  const store = options.store ?? createReviewCommentStore();
  const conversation = options.conversation;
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

  /** The selected Step of a session, or the refusal an empty reading earns. */
  const selectedStepOf = (session: ReadingSession) => {
    const selection = session.selection;
    const step = selection?.tour.steps[selection.stepIndex];
    if (!selection || !step) {
      throw new Error("This reading session has no Tour Step selected to comment on.");
    }
    return { selection, step };
  };

  return {
    list(session) {
      const { selection } = selectedStepOf(session);
      return store.list(session.workspace, {
        tourId: selection.tour.id,
        stepIndex: selection.stepIndex
      });
    },

    add(session, input) {
      const { selection, step } = selectedStepOf(session);
      // The attachment is the target the reading displays, resolved by the one
      // shared policy every reader uses (ADR 0043): the Step's file, the
      // reader's line or the resolved Tour Anchor line, and the comparison a
      // diff Step shows — never a substituted target.
      const context = resolveReadonlyStepContext(
        session.workspace,
        selection.tour,
        step,
        refsFor(session.workspace, selection.tour)
      );
      const line = input.line ?? context.anchorLine ?? step.line;
      const target: ReviewCommentTarget = {
        tourId: selection.tour.id,
        stepIndex: selection.stepIndex,
        ...(step.file ? { file: step.file } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(input.endLine !== undefined ? { endLine: input.endLine } : {}),
        ...(context.comparison ? { comparison: context.comparison } : {})
      };
      return store.add(session.workspace, { target, body: input.body });
    },

    async ask(session, input) {
      const { selection } = selectedStepOf(session);
      // Only the comments of the displayed Step may be sent: an identity the
      // store never held, or a comment attached to another target, is refused
      // rather than transmitted (ticket #469).
      const ids = [...new Set(input.commentIds)];
      if (ids.length === 0) {
        throw new Error("A review analysis needs at least one selected review comment.");
      }
      const comments = ids.map(id => {
        const comment = store.get(session.workspace, id);
        if (!comment) {
          throw new Error(`Unknown review comment: ${id}`);
        }
        if (comment.target.tourId !== selection.tour.id || comment.target.stepIndex !== selection.stepIndex) {
          throw new Error(
            `Review comment ${id} is attached to another Tour Step; select that Step before analyzing it.`
          );
        }
        return comment;
      });
      // The demand travels through the shared conversation composition, which
      // grounds it in the Step Context the reading displays (ADR 0043) and owns
      // the session lifecycle (ADR 0042): the first message of a Step carries
      // the context and the demand last, later ones carry only the demand.
      const demand = buildReviewAnalysisDemand({ comments, question: input.question });
      return conversation.ask(session, demand);
    }
  };
}
