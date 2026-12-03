/**
 * The one resolution of a Step's displayed target into the Step Context it
 * sends, with the Code Provenance it names (ADR 0043, ticket #388).
 *
 * A host resolves what it displays — the shared classification of the target
 * and the text it holds, the comparison a diff step shows, or why either is
 * unavailable — and hands that here. What the reader displays and what the
 * agent receives are then decided once: the Context Window of the displayed
 * text, an explicit diagnostic instead of code that cannot be shown, and the
 * label of the version the context was captured from. Nothing is ever
 * substituted and nothing is ever truncated.
 *
 * This is a pure function of its arguments: no webview, no workspace, no agent,
 * no mutable state. Every case of the Step Context policy is exercised here
 * directly, so a host can only differ from another by what it resolves, never
 * by what it decides.
 */

import type { ComparisonIdentity, StepChatContext } from "codetour-agent-management";
import {
  codeUnavailable, displayedCodeProvenance,
  type FrozenTourRefs, type TourWorkspaceState
} from "./codeProvenance";
import type { StepContextTargetResolution } from "./stepContextTarget";
import type { StepContextAnchors } from "./stepContextWindow";
import { stepSourceCode } from "./stepContextWindow";

/**
 * The Step facts the resolution reads: the explanation that always travels,
 * and the Tour Anchor the Context Window is centred on. A `CodeTourStep`
 * satisfies this shape, so a host passes the step it displays without
 * restating it.
 */
export interface StepContextStep extends StepContextAnchors {
  /** The Step's Markdown explanation, sent with every context. */
  description?: string;
}

/** What a host resolved to display for one Step's target. */
export type DisplayedStepTarget =
  | {
      /** The comparison a diff Step displays. */
      kind: "comparison";
      /** The commits and paths the comparison holds. */
      comparison: ComparisonIdentity;
      /** The complete unified diff the reader displays. */
      diff: string;
      /** The paths title the reader heads the comparison with. */
      label: string;
    }
  | {
      /** A comparison the reader could not resolve. */
      kind: "comparison-unavailable";
      comparison: ComparisonIdentity;
      /** The paths title the reader heads the missing comparison with. */
      label: string;
      /** Why it is unavailable, as the reader displays it. */
      diagnostic: string;
    }
  | {
      /** A target the shared classification resolved. */
      kind: "target";
      /** What the target displays, or what had to be reported instead. */
      classification: StepContextTargetResolution;
      /**
       * What the host itself reported about this target — a document it could
       * not open, an anchor it could not place. It wins over the
       * classification and travels with no code at all.
       */
      diagnostic?: string;
    };

/** The version a Step Context is captured from. */
export interface StepContextVersion {
  /** The refs the Tour froze when it opened. */
  refs?: FrozenTourRefs;
  /** The state of the Tour Workspace, probed when the session opens. */
  workspace?: TourWorkspaceState;
}

/** The Step Context a question is grounded in, and the version it names. */
export interface ResolvedStepContext {
  /** What the agent receives about the Step. */
  context: StepChatContext;
  /** The Code Provenance label of the version captured. */
  provenance: string;
  /** What the host's file view serves for this reading. */
  reference: {
    /** The displayed text of the Step's own file, when it has one. */
    source?: string;
    /** The frozen commit other files are read from. */
    snapshotRef?: string;
    /** The declared ref that could not be frozen, which the view refuses. */
    inaccessible?: string;
  };
}

/** True for the classifications that name a file or a URI to display. */
function displaysFile(classification: StepContextTargetResolution): boolean {
  return classification.kind === "code"
    || classification.kind === "binary"
    || classification.kind === "missing";
}

/** The Step Context of a resolved target, with its Code Provenance. */
export function resolveStepContextOf(
  step: StepContextStep,
  target: DisplayedStepTarget,
  version: StepContextVersion = {}
): ResolvedStepContext {
  const description = step.description ?? "";
  const workspace = version.workspace ?? {};
  const refs = version.refs;

  if (target.kind === "comparison") {
    return {
      context: {
        available: true,
        path: target.label,
        diff: { text: target.diff, ...target.comparison },
        description
      },
      provenance: displayedCodeProvenance(workspace, { comparison: target.comparison, refs }),
      reference: { snapshotRef: refs?.ref }
    };
  }

  if (target.kind === "comparison-unavailable") {
    return {
      context: {
        available: false,
        path: target.label,
        description,
        diagnostic: target.diagnostic,
        comparison: target.comparison
      },
      provenance: codeUnavailable(refs?.unavailableBaseRef ?? refs?.unavailableRef),
      reference: {
        snapshotRef: refs?.ref,
        inaccessible: refs?.unavailableBaseRef ?? refs?.unavailableRef
      }
    };
  }

  const classification = target.classification;
  const embedded = classification.provenance === "embedded content";
  const file = displaysFile(classification) && !embedded;
  const label = classification.label;
  // A file target keeps the frozen commit as its version; an embedded,
  // directory or absent target has no file of its own to read.
  const reference = {
    ...(file ? { snapshotRef: refs?.ref, inaccessible: refs?.unavailableRef } : {})
  };
  const declaredProvenance = displayedCodeProvenance(workspace, {
    embedded,
    snapshotRef: file ? refs?.ref : undefined,
    refs
  });

  const diagnostic = target.diagnostic ?? classification.diagnostic;
  if (diagnostic) {
    // The target cannot be shown: the description and the conversation stay,
    // and the reader and the agent are told the same thing.
    return {
      context: {
        available: false,
        ...(label ? { path: label } : {}),
        diagnostic,
        description
      },
      provenance: codeUnavailable(file ? refs?.unavailableRef : undefined),
      reference
    };
  }

  if (classification.kind === "code") {
    const source = classification.text ?? "";
    const code = stepSourceCode({ path: label, source, anchors: step });
    if (code.kind === "too-large") {
      return {
        context: {
          available: false,
          ...(label ? { path: label } : {}),
          diagnostic: code.diagnostic,
          description
        },
        provenance: codeUnavailable(file ? refs?.unavailableRef : undefined),
        reference: { ...reference, source }
      };
    }
    return {
      context: {
        available: true,
        path: label,
        code: code.text,
        description,
        ...(code.diagnostic ? { diagnostic: code.diagnostic } : {})
      },
      provenance: declaredProvenance,
      reference: { ...reference, source }
    };
  }

  // A directory presents its path alone, a view or a command is an action
  // only VS Code runs, and a step without a target presents its explanation:
  // none of them carries code, and all of them keep the description.
  return {
    context: {
      available: false,
      ...(label ? { path: label } : {}),
      description
    },
    provenance: declaredProvenance,
    reference
  };
}
