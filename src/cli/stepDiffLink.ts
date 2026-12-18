/**
 * The comparison section a Step Block carries under its numbered title for the
 * change the Step comments (spec #428, ticket #433; reordered by spec #439,
 * ticket #443 — ADR 0053).
 *
 * The two sides are snapshots of the Tour's own base and arrival commits,
 * materialised under the workspace's Git directory, so a modified worktree
 * cannot change what the reader is shown (ADR 0018, ADR 0043). The section
 * names the file and its known line, then the two commits, because that is the
 * identity of the comparison — not a state of the checkout.
 *
 * What a click can do on Zed 1.33.0 is measured, not assumed. The native diff
 * exists only as `zed --diff <path> <path>`, a process launch no click
 * performs, and the panel's own link handler refuses the `zed://file`<path>
 * shape as `invalid zed url` — the rejections ADR 0052 records in Zed's own
 * log — because that prefix belongs to the editor's OS-level open listener,
 * not to the panel a reader clicks in. The handler the click actually reaches
 * accepts a `file://<path>` URL, a bare path, and `zed:///agent/…` mentions,
 * so the link targets the side the Tour declares through a file URL built
 * with the platform's own encoder, and the one action that opens the native
 * diff — the `/diff` command the façade handles locally — is stated beside it
 * as its own line, so a reader knows what each one opens. The internal command
 * no longer appears in the visible text (ADR 0053); a deletion identifies the
 * starting version its link opens. ADR 0048 records the mirror's measurement,
 * and ADR 0053 the evolution this section carries.
 */
import { pathToFileURL } from "node:url";
import { comparisonUnavailable } from "../core/stepContextDiff";
import type { ComparisonIdentity } from "codetour-agent-management";
import type { CodeTour } from "../store";
import { stepTarget } from "./displayedStep";
import { freezeReadonlyTourRefs, resolveStepComparison } from "./stepContext";
import { materialiseStepDiff } from "./stepDiffSnapshots";

/** The name the spec gives the entry, used verbatim in the block. */
export const STEP_DIFF_LINK = "Step Diff Link";

/** The action that opens the native diff, spelled as the reader types it. */
export const NATIVE_DIFF_ACTION = "Native diff — /diff";

/**
 * The absence a materialised comparison names, when one side's commit does not
 * hold the file: a creation or a deletion, confirmed by Git — never a failed
 * read represented as either (ADR 0018).
 */
export function comparisonAbsence(baseAbsent: boolean, arrivalAbsent: boolean): string {
  return baseAbsent
    ? " — created in the arrival commit"
    : arrivalAbsent ? " — absent from the arrival commit" : "";
}

/**
 * The comparison line under a Step's heading: the file with its line when the
 * Step declares one, then the base and arrival commits the Tour compares, then
 * the absence when one side is missing.
 */
export function comparisonLine(
  comparison: ComparisonIdentity,
  line: number | undefined,
  baseAbsent: boolean,
  arrivalAbsent: boolean
): string {
  return (
    stepTarget(comparison.file, line) +
    " — base `" + comparison.baseRef.slice(0, 7) + "` → arrival `" +
    comparison.ref.slice(0, 7) + "`" + comparisonAbsence(baseAbsent, arrivalAbsent)
  );
}

/**
 * The link's label: the available version the click opens, or — for a deletion,
 * where the arrival commit holds no side — the starting version, identified
 * rather than silently opened (spec #439).
 */
function linkLabel(arrivalAbsent: boolean): string {
  return STEP_DIFF_LINK + (arrivalAbsent ? " — starting version" : " — available version");
}

/**
 * The comparison section of a Step's block, under its numbered heading: the
 * link when the comparison can be opened, the sentence that says why when it
 * cannot, and nothing at all for a Step that comments no change.
 *
 * Reading the Tour's commits and writing the two sides happens here, never in
 * the block's text build, so the text of a Step stays a function of the Step:
 * this is the only part of the block that touches Git or the disk.
 */
export async function stepComparisonSection(
  workspace: string,
  tour: CodeTour,
  stepIndex: number
): Promise<string> {
  const step = tour.steps[stepIndex];
  if (!step) return "";
  // The comparison is read by the one resolution the command that opens it also
  // uses, so the link and the command can never name two different pairs
  // (ADR 0048). A Step that compares nothing gets no section: a line reserved
  // for a comparison that does not exist would show the reader something that
  // does nothing.
  const read = resolveStepComparison(tour, step, () => freezeReadonlyTourRefs(workspace, tour));
  if (read.kind === "none") return "";
  if (read.kind === "unavailable") {
    // The same reading a diff Step gives an unresolvable commit: the reader is
    // told which comparison is missing, never shown another version of the file
    // (ADR 0043), and no action is offered that could only fail.
    return STEP_DIFF_LINK + " — " + comparisonUnavailable(read.comparison, read.message);
  }
  const comparison = read.comparison;
  const materialised = materialiseStepDiff(workspace, comparison);
  if (materialised.kind === "unavailable") {
    return STEP_DIFF_LINK + " — " + materialised.message;
  }

  // The arrival side is what the Step comments, so it is what the link opens; a
  // file the arrival commit does not hold leaves the starting version to open,
  // and the label says which it is. The target is a file URL built with the
  // platform's own encoder: the panel's link handler accepts that shape and
  // decodes it back to the exact mirror path, whatever characters the
  // workspace path carries.
  const target = pathToFileURL(
    materialised.arrivalAbsent ? materialised.basePath : materialised.arrivalPath
  ).href;
  return [
    comparisonLine(comparison, step.line, materialised.baseAbsent, materialised.arrivalAbsent),
    "[" + linkLabel(materialised.arrivalAbsent) + "](" + target + ")",
    NATIVE_DIFF_ACTION
  ].join("\n");
}
