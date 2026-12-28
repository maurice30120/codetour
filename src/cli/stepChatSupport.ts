import type * as acp from "@agentclientprotocol/sdk";
import {
  AGENT_CATALOGUE,
  agentCatalogueLabel,
  createAgentController,
  type AgentController,
  type AgentProfile,
  type StepChatContext
} from "codetour-agent-management";
import type { StepConversationGrounding } from "../agent/stepConversations";
import { comparisonProvenance, type FrozenTourRefs } from "../core/codeProvenance";
import { comparisonPaths } from "../core/stepContextDiff";
import type { ReviewComment, ReviewCommentTarget } from "../core/reviewComments";
import { stepSourceCode } from "../core/stepContextWindow";
import type { CodeTour, CodeTourStep } from "../store";
import { resolveReadonlyStepContext, type ReadonlyStepContext } from "./stepContext";

/**
 * The terminal's explanation when no ACP agent is installed on the machine:
 * the catalogue, in its rank order, is the only list this sentence spells.
 */
export const NO_AGENT_INSTALLED_MESSAGE =
  `No ACP agent is installed (${agentCatalogueLabel("sentence")}).`;

/**
 * A reading surface's Agent Controller, over the CLI's Agent Profiles: the one
 * the terminal reader and the local web reader each hold, and the composition
 * the VS Code panel is handed too (ADR 0044). It owns the probe, the selection
 * and its fallback, the model memory and the ACP sessions of one reading; both
 * CLI readers compose it here with the catalogue's profiles instead of keeping
 * a composition of their own.
 */
export function createReaderAgentController(
  root: string,
  options: {
    profiles?: readonly AgentProfile[];
    env?: NodeJS.ProcessEnv;
    /** Relayed to answering agents; the graphical reader is excluded (#461). */
    mcpServers?: readonly acp.McpServer[];
  } = {}
): AgentController {
  return createAgentController({
    workspaceRoot: root,
    profiles: options.profiles ?? terminalAgentProfiles(options.env ?? process.env),
    mcpServers: options.mcpServers
  });
}

/**
 * The Agent Profiles the terminal reader operates on: the versioned catalogue,
 * restricted by name under `CODETOUR_ACP_PROVIDER`, or replaced by the single
 * explicit profile `CODETOUR_ACP_COMMAND` (with `CODETOUR_ACP_ARGS`) declares.
 * The explicit options stay in front of the catalogue, exactly as before
 * (ADR 0033): a reader who names an agent keeps it, whatever is installed.
 */
export function terminalAgentProfiles(
  env: NodeJS.ProcessEnv = process.env
): readonly AgentProfile[] {
  const command = env.CODETOUR_ACP_COMMAND?.trim();
  if (command) {
    return [{
      name: "custom",
      rank: 0,
      entry: cwd => ({
        command,
        args: (env.CODETOUR_ACP_ARGS ?? "").split(" ").filter(Boolean),
        cwd
      })
    }];
  }
  const only = env.CODETOUR_ACP_PROVIDER?.trim().toLowerCase();
  if (!only) return AGENT_CATALOGUE;
  return AGENT_CATALOGUE.filter(profile => profile.name.toLowerCase().includes(only));
}

/**
 * The Step context a question is grounded in: the code the reader sees, or
 * the comparison a diff Step displays. The displayed bytes and the sent
 * bytes are one resolution — the diff the reader renders is the diff the
 * agent receives — and a target that cannot be resolved is reported as
 * unavailable rather than replaced by another file.
 */
export function buildStepChatContext(
  step: CodeTourStep,
  context: ReadonlyStepContext
): StepChatContext {
  const description = step.description ?? "";
  const file = step.file || step.uri;
  if (context.kind === "code") {
    // The window comes from the shared policy, built on the whole displayed
    // source rather than on the reader's narrowed text, so the terminal and
    // VS Code send byte-identical code for the same step (ADR 0043). A window
    // the transport cannot carry is a diagnostic, never a cut-down file.
    const source = context.source ?? context.text ?? "";
    const code = stepSourceCode({ path: file, source, anchors: step });
    if (code.kind === "too-large") {
      return {
        available: false,
        ...(file ? { path: file } : {}),
        diagnostic: code.diagnostic,
        description
      };
    }
    return {
      available: true,
      path: file,
      code: code.text,
      description,
      ...(code.diagnostic ? { diagnostic: code.diagnostic } : {})
    };
  }
  if (context.kind === "diff" && context.comparison) {
    // The complete unified diff the reader displays, with the commits and
    // paths it compares: one resolution feeds both the display and the
    // agent, so the two can never drift (ADR 0043).
    return {
      available: true,
      path: comparisonPaths(context.comparison),
      diff: { text: context.text ?? "", ...context.comparison },
      description
    };
  }
  if (context.comparison) {
    // A diff Step whose comparison could not be resolved: the agent learns
    // which commits and paths are missing, and no other file stands in.
    return {
      available: false,
      path: file,
      description,
      diagnostic: context.diagnostic,
      comparison: context.comparison
    };
  }
  // The shared classification decided this target cannot be displayed —
  // binary, too large, absent, or an action only VS Code runs. The declared
  // target, if any, is what the agent is told; no code is ever substituted,
  // and a diagnostic travels exactly as the reader displays it.
  const target = step.file || step.uri || step.directory;
  return {
    available: false,
    ...(target ? { path: target } : {}),
    ...(context.diagnostic ? { diagnostic: context.diagnostic } : {}),
    description
  };
}

/**
 * The grounding of one Step question, as the shared conversation engine
 * consumes it (ADR 0027, ADR 0042): the Step Context the message that opens a
 * session carries — the code the reader displays, through the same resolution
 * every reader uses, with its Code Provenance reference — and the workspace
 * the agent answers in. Every reading surface grounds a question through this
 * one composition, so the bytes a question sends are the bytes the reading
 * displays (ADR 0043).
 */
export function buildStepQuestionGrounding(input: {
  workspaceRoot: string;
  tour: CodeTour;
  step: CodeTourStep;
  refs: FrozenTourRefs;
}): StepConversationGrounding {
  const { workspaceRoot, tour, step, refs } = input;
  return {
    workspaceRoot,
    // The Step Context is captured once, for the message that opens the
    // Step's session: the author's description and the code the reader
    // displays. Nothing of the whole document travels, and a target that
    // cannot be resolved is reported instead of substituted (ADR 0019,
    // ADR 0043).
    context: () => {
      const displayed = resolveReadonlyStepContext(workspaceRoot, tour, step, refs);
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
  };
}

/**
 * The target of one review comment, spelled as the reading displays it: the
 * workspace-relative path with its line or line range, and — for a diff Step —
 * the comparison it annotates, named with the same shared spellings the Step
 * Diff Link and the Code Provenance use (ADR 0048, ADR 0043).
 */
function spellReviewCommentTarget(target: ReviewCommentTarget): string {
  let spelled = target.comparison
    ? comparisonPaths(target.comparison)
    : target.file ?? "this tour step";
  if (target.line !== undefined) {
    spelled += `:${target.line}`;
    if (target.endLine !== undefined) spelled += `-${target.endLine}`;
  }
  if (target.comparison) {
    spelled += ` (${comparisonProvenance(target.comparison.baseRef, target.comparison.ref)})`;
  }
  return spelled;
}

/**
 * The demand an explicit review analysis sends (ticket #469): the selected
 * comments, each with the target it annotates, oldest first, and the reader's
 * own question last when there is one. The relevant context — the Step Context
 * the session opened with — travels beside this demand through the shared
 * grounding, not inside it, so the bytes the agent analyzes are the bytes the
 * reading displays (ADR 0043). Every reading surface formats the demand
 * through this one composition.
 */
export function buildReviewAnalysisDemand(input: {
  comments: readonly ReviewComment[];
  question?: string;
}): string {
  if (input.comments.length === 0) {
    throw new Error("A review analysis needs at least one selected review comment.");
  }
  const lines = [
    "Analyze the selected review comments on this tour step, in the step context this session opened with.",
    "",
    "Selected review comments, oldest first:",
    ...input.comments.map(
      (comment, index) =>
        `${index + 1}. ${spellReviewCommentTarget(comment.target)} — ${comment.body.replace(/\n/g, "\n   ")}`
    )
  ];
  const question = input.question?.trim();
  if (question) {
    lines.push("", `The reader asks: ${question}`);
  }
  return lines.join("\n");
}

