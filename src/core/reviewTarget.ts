import { comparisonProvenance } from "./codeProvenance";
import type { ReviewCommentTarget } from "./reviewComments";
import { comparisonPaths } from "./stepContextDiff";

/**
 * The target of one review comment, spelled as the reading displays it: the
 * workspace-relative path with its line or line range, and — for a diff Step —
 * the comparison it annotates, named with the same shared spellings the Step
 * Diff Link and the Code Provenance use (ADR 0048, ADR 0043).
 *
 * This formatting function is pure and host-neutral so every reader, including
 * the MCP App View bundle, can use the same spelling as the agent demand.
 */
export function spellReviewTarget(target: ReviewCommentTarget): string {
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
