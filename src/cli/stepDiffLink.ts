/**
 * The comparison section a Step Block carries under its numbered title for the
 * change the Step comments (spec #428, ticket #433; reordered by spec #439,
 * ticket #443 — ADR 0058).
 *
 * The two sides are snapshots of the Tour's own base and arrival commits,
 * materialised under the workspace's Git directory, so a modified worktree
 * cannot change what the reader is shown (ADR 0018, ADR 0043). The section
 * names the file and its known line, then the two commits, because that is the
 * identity of the comparison — not a state of the checkout.
 *
 * What a click can do on Zed 1.33.0 is measured, not assumed: the agent panel's
 * file handler accepts `file://` URLs and `#L…` position fragments, and rejects
 * the OS-level `zed://file` shape as `invalid zed url`. The native diff exists
 * only as `zed --diff <path> <path>`, a process launch no click performs. So the
 * link opens the side the Tour declares through the panel-accepted file URL, and
 * the one action that opens the native diff — the CLI's own command — is stated
 * beside it. ADR 0048 records both measurements and why this is the honest shape
 * rather than a handler that pretends.
 *
 * The target itself is produced by the one conversion from an absolute path to
 * a Host file URL (`hostFileUrl`), which emits the URL-path form of the path —
 * drive letters, UNC paths, separators, spaces, Unicode and reserved characters
 * included — on every platform, instead of concatenating the prefix with a
 * native path.
 */
import * as path from "path";
import { fileURLToPath } from "url";
import type { ComparisonIdentity } from "codetour-agent-management";
import type { FrozenTourRefs } from "../core/codeProvenance";
import { comparisonUnavailable } from "../core/stepContextDiff";
import type { CodeTour } from "../store";
import { stepTarget } from "./displayedStep";
import { freezeReadonlyTourRefs, resolveStepComparison } from "./stepContext";
import { relativeTourPath } from "./openInVscode";
import { hostFileUrl } from "./hostFileUrl";
import { materialiseStepDiff } from "./stepDiffSnapshots";

/** The name the spec gives the entry, used verbatim in the block. */
export const STEP_DIFF_LINK = "Step Diff Link";

/** Standalone command retained in structured data; ACP presents /diff. */
export const OPEN_STEP_DIFF_FLAG = "--internal-open-step-diff";

function tourFileInsideWorkspace(tourId: string, workspace: string): boolean {
  let tourFile: string;
  try {
    tourFile = fileURLToPath(tourId);
  } catch {
    return true;
  }
  const relative = path.relative(workspace, tourFile);
  return relative.length > 0 && relative !== ".." &&
    !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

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
 * The structured comparison facts shared by the ACP and MCP App readers.
 *
 * This is the one decision every reading surface renders from: the ACP block's
 * Markdown section ({@link stepDiffLinkSection}) and the MCP App reader
 * (ticket #468) both consume these facts, so no surface can name a different
 * pair, a different side or a different command than another. Reading the
 * Tour's commits and writing the two sides happens here, never in a surface's
 * text build, so the text of a Step stays a function of the Step: this is the
 * only part of a block that touches Git or the disk.
 */
export type StepDiffLinkData =
  | { readonly kind: "none" }
  | {
      readonly kind: "unavailable";
      /** The comparison the Tour declares, named so the reader learns which one is missing. */
      readonly comparison: ComparisonIdentity;
      /** `Step Diff Link — <why the comparison cannot be opened>`. */
      readonly label: string;
    }
  | {
      readonly kind: "ready";
      readonly comparison: ComparisonIdentity;
      /** `Step Diff Link — <file>: base `<base7>` → arrival `<ref7>`<absence>`. */
      readonly label: string;
      /**
       * The Host file URL the link opens: the arrival side the Step comments,
       * or the base side when the arrival commit does not hold the file.
       */
      readonly targetUrl: string;
      /** The Host file URL of the materialised base side. */
      readonly baseUrl: string;
      /** The Host file URL of the materialised arrival side. */
      readonly arrivalUrl: string;
      /** Git confirmed the base commit does not hold the base file: a creation. */
      readonly baseAbsent: boolean;
      /** Git confirmed the arrival commit does not hold the file: a deletion. */
      readonly arrivalAbsent: boolean;
      /** The one command that opens the native diff, or why it cannot be stated. */
      readonly command: string;
    };

/**
 * The facts of the Step Diff Link of the Step at `stepIndex`.
 *
 * The comparison is read by the one resolution the command that opens it also
 * uses, so the link and the command can never name two different pairs
 * (ADR 0048). A Step that compares nothing gets no data: a line reserved for
 * a comparison that does not exist would show the reader something that does
 * nothing. The refs are the Tour's frozen ones when the caller holds them —
 * a reading surface that froze the Tour at its open passes them so every
 * surface of that reading names the same commits (ADR 0043); a caller that
 * holds none freezes them at call time, as the block always has.
 */
export function stepDiffLinkData(
  workspace: string,
  tour: CodeTour,
  stepIndex: number,
  refs?: FrozenTourRefs
): StepDiffLinkData {
  const step = tour.steps[stepIndex];
  if (!step) return { kind: "none" };
  const read = resolveStepComparison(
    tour, step, () => refs ?? freezeReadonlyTourRefs(workspace, tour)
  );
  if (read.kind === "none") return { kind: "none" };
  if (read.kind === "unavailable") {
    // The same reading a diff Step gives an unresolvable commit: the reader is
    // told which comparison is missing, never shown another version of the file.
    return {
      kind: "unavailable",
      comparison: read.comparison,
      label: STEP_DIFF_LINK + " — " + comparisonUnavailable(read.comparison, read.message)
    };
  }
  const comparison = read.comparison;
  const materialised = materialiseStepDiff(workspace, comparison);
  if (materialised.kind === "unavailable") {
    return {
      kind: "unavailable",
      comparison,
      label: STEP_DIFF_LINK + " — " + materialised.message
    };
  }

  const baseCommit = comparison.baseRef.slice(0, 7);
  const arrivalCommit = comparison.ref.slice(0, 7);
  const absence = materialised.baseAbsent
    ? " — created in the arrival commit"
    : materialised.arrivalAbsent ? " — absent from the arrival commit" : "";
  const label = STEP_DIFF_LINK + " — " + comparison.file +
    ": base `" + baseCommit + "` → arrival `" + arrivalCommit + "`" + absence;
  // The target is the one multi-platform conversion of each absolute path,
  // never a prefix concatenated with a native path (ticket #448).
  const baseUrl = hostFileUrl(materialised.basePath);
  const arrivalUrl = hostFileUrl(materialised.arrivalPath);
  // Two arguments and no workspace, because that is what a reader can run: they
  // stand at the workspace root the Tour file's path is relative to, and the
  // command resolves the workspace itself — the worktree root of the Tour file's
  // directory, never that directory, which is `.tours/` for a generated Tour.
  // The printed form is the tested form (block and command tests both), so a
  // reader never has to know an argument the line does not say. A Tour filed
  // outside the workspace cannot be named that way at all, and the line says so
  // rather than printing a bare file name that would resolve somewhere else — the
  // block's only absolute paths are Host file URLs of the workspace's own files
  // (ADR 0047, as amended), and this command line prints none.
  const command = tourFileInsideWorkspace(tour.id, workspace)
    ? "Native diff: `codetour " + OPEN_STEP_DIFF_FLAG + " " +
      relativeTourPath(tour.id, workspace) + " " + (stepIndex + 1) + "`"
    : "Native diff: not stated — this Tour file lies outside the workspace, and the command " +
      "names the Tour relative to the workspace's own root.";
  return {
    kind: "ready",
    comparison,
    label,
    // The arrival side is what the Step comments, so it is what the link opens;
    // a file the arrival commit does not hold leaves the base side to open.
    targetUrl: materialised.arrivalAbsent ? baseUrl : arrivalUrl,
    baseUrl,
    arrivalUrl,
    baseAbsent: materialised.baseAbsent,
    arrivalAbsent: materialised.arrivalAbsent,
    command
  };
}

/**
 * The head section of a Step's block: the link when the comparison can be
 * opened, the sentence that says why when it cannot, and nothing at all for a
 * Step that comments no change. A pure rendering of {@link stepDiffLinkData} —
 * the decision lives there, this keeps only the block's Markdown spelling.
 */
export async function stepDiffLinkSection(
  workspace: string,
  tour: CodeTour,
  stepIndex: number
): Promise<string> {
  const data = stepDiffLinkData(workspace, tour, stepIndex);
  if (data.kind === "none") return "";
  if (data.kind === "unavailable") return data.label;
  return ["[" + data.label + "](" + data.targetUrl + ")", data.command].join("\n");
}

/** Title-first ACP comparison section over the same facts the MCP App reads. */
export async function stepComparisonSection(
  workspace: string,
  tour: CodeTour,
  stepIndex: number
): Promise<string> {
  const data = stepDiffLinkData(workspace, tour, stepIndex);
  if (data.kind === "none") return "";
  if (data.kind === "unavailable") return data.label;
  return [
    comparisonLine(data.comparison, tour.steps[stepIndex].line, data.baseAbsent, data.arrivalAbsent),
    "[" + linkLabel(data.arrivalAbsent) + "](" + data.targetUrl + ")",
    NATIVE_DIFF_ACTION
  ].join("\n");
}
