/**
 * `codetour --internal-open-step-diff <tour> <step> [workspace]`: the terminal
 * route to the native diff of a Step's comparison, and the home of the
 * composition both routes share.
 *
 * The command exists because of a measurement, not a preference: on Zed 1.33.0
 * no click reaches `zed --diff` — the editor's open listener answers
 * `unhandled url` to anything diff-shaped, and the native diff is a process
 * launch only a command can perform (ADR 0048). The ACP façade's `/diff`
 * command (spec #439, ticket #443) is the reader-facing route inside the panel;
 * this internal command remains for a reader at a terminal. Both walk the same
 * composition — `openSelectedStepDiff` below — so the two can never compare a
 * different pair than the block names: the comparison the Tour declares, read
 * by the one resolution every surface uses, the two sides materialised from its
 * commits, the pure opening plan, and the executor.
 */
import { promises as fs } from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
import { messageOf, type ComparisonIdentity } from "codetour-agent-management";
import { comparisonUnavailable } from "../core/stepContextDiff";
import { loadTour } from "../store/tourSchema";
import type { CodeTour } from "../store";
import { canonicalWorkspacePath } from "./openInVscode";
import { freezeReadonlyTourRefs, resolveStepComparison } from "./stepContext";
import {
  materialiseStepDiff, purgeStepDiffSnapshots, releaseStepDiffSnapshots
} from "./stepDiffSnapshots";
import {
  executeOpenStepDiffPlan,
  isZedReachable,
  planOpenStepDiff,
  type StepDiffExecutionDeps
} from "./openStepDiff";
import { repositoryRoot } from "./workspaceTours";

/** The injectable seams of the command; fakes drive it in process. */
export interface InternalOpenStepDiffDeps {
  /** Whether the editor's CLI answers on this machine. */
  zedAvailable?: () => Promise<boolean>;
  /** The execution seam of the plan's executor. */
  execution?: Partial<StepDiffExecutionDeps>;
}

/**
 * The workspace a Tour file belongs to, when the command is given no workspace
 * argument: the Git worktree root of the directory the file sits in.
 *
 * This is the resolution the other surfaces already make — `repositoryRoot` is
 * what the ACP façade names a workspace with (`workspaceRootOf`) and what the
 * terminal runner is handed — and it has to be, because the block prints the
 * command with two arguments only (ADR 0048). The Tour file's own directory is
 * not the workspace: the product files generated Tours under `.tours/`, so
 * taking the directory would make `<workspace>/.tours` the root the comparison
 * is read in, and every `git ls-tree` pathspec would then match nothing — both
 * sides would read as absent and a Step naming a file present in both commits
 * would report an unavailable comparison.
 *
 * A directory in no worktree is its own workspace: it has no commits for the
 * Tour to declare, so the comparison is unavailable by itself and no better
 * root exists to name.
 */
function workspaceOfTourFile(tourFile: string): string {
  const directory = path.dirname(tourFile);
  try {
    return repositoryRoot(directory);
  } catch {
    return directory;
  }
}

/**
 * The outcome of opening one Step's comparison: the pair that was opened and
 * which side its commits lack, or the sentence that says why nothing opened —
 * never a substituted version (ADR 0043).
 */
export type SelectedStepDiff =
  | {
      readonly kind: "opened";
      readonly comparison: ComparisonIdentity;
      readonly baseAbsent: boolean;
      readonly arrivalAbsent: boolean;
    }
  | { readonly kind: "unavailable"; readonly message: string };

/**
 * Opens the comparison of the Step at `stepIndex`, from the selection a caller
 * holds — a Host Session's confirmed selection, or a command's Tour file.
 *
 * This is the one composition both routes share (ADR 0048): the comparison is
 * read by the one resolution every surface uses, both sides are materialised
 * from the Tour's persisted commits — never the worktree (ADR 0018, ADR 0043) —
 * the pure plan puts the base on the left and the arrival on the right at the
 * Step's line, and only the executor touches a process. Expected failures come
 * back as the sentence that explains them, in English, rather than as a thrown
 * error, so a panel can show them and keep its session.
 *
 * `purgeFirst` is for the one-shot command, whose process starts clean: it
 * removes what a process that ended without closing left. The façade does not
 * purge here — it purges at `session/new` and `session/close`, and purging on
 * every `/diff` would delete a mirror an editor is still reading (ADR 0048's
 * measured exception). A successful launch releases the mirror either way, so
 * the exit purge cannot delete a diff the editor is drawing.
 */
export async function openSelectedStepDiff(
  workspace: string,
  tour: CodeTour,
  stepIndex: number,
  deps?: InternalOpenStepDiffDeps,
  options?: { purgeFirst?: boolean }
): Promise<SelectedStepDiff> {
  const step = tour.steps[stepIndex];
  const position = stepIndex + 1;
  // The commits the Tour declares, read by the one resolution the block that
  // names the pair also uses: a ref that does not resolve is refused here
  // rather than compared as itself (ADR 0048).
  const read = resolveStepComparison(tour, step, () => freezeReadonlyTourRefs(workspace, tour));
  if (read.kind === "none") {
    return {
      kind: "unavailable",
      message: "Step " + position + " of this Tour compares nothing: there is no diff to open."
    };
  }
  if (read.kind === "unavailable") {
    // The same sentence the block shows for this comparison, so the panel and
    // the block can never drift apart about what is missing (ADR 0043).
    return { kind: "unavailable", message: comparisonUnavailable(read.comparison, read.message) };
  }
  const comparison = read.comparison;

  if (options?.purgeFirst) purgeStepDiffSnapshots(workspace);
  const materialised = materialiseStepDiff(workspace, comparison);
  if (materialised.kind === "unavailable") {
    return { kind: "unavailable", message: materialised.message };
  }

  const plan = planOpenStepDiff({
    zedAvailable: await (deps?.zedAvailable ? deps.zedAvailable() : isZedReachable()),
    basePath: materialised.basePath,
    arrivalPath: materialised.arrivalPath,
    line: step.line
  });
  if (plan.kind === "unavailable") {
    return { kind: "unavailable", message: plan.message };
  }
  try {
    await executeOpenStepDiffPlan(plan, deps?.execution);
  } catch (error) {
    return { kind: "unavailable", message: messageOf(error) };
  }
  // The editor reads the two files after this process has gone: they belong to
  // it now, and the close or the next start removes them.
  releaseStepDiffSnapshots(workspace);
  return {
    kind: "opened",
    comparison,
    baseAbsent: materialised.baseAbsent,
    arrivalAbsent: materialised.arrivalAbsent
  };
}

/**
 * Opens the comparison of one Step's file, at the Step's line.
 *
 * The Step is named by the position the block shows — the 1-based `N` of
 * `N / M` — so the command a reader copies out of a terminal is the command
 * that opens what they were reading. The composition is the shared one above;
 * this runner adds only what a command line owns: the arguments, the Tour file
 * and the workspace it resolves, and a thrown error where a panel would show a
 * sentence.
 */
export async function runInternalOpenStepDiff(
  args: string[],
  deps?: InternalOpenStepDiffDeps
): Promise<void> {
  if (args.length < 2 || args.length > 3) {
    throw new Error("Internal Step Diff requires a Tour file, a Step number and an optional workspace root.");
  }
  const [ requestedTour, requestedStep, requestedWorkspace ] = args;
  const tourFile = requestedWorkspace
    ? path.resolve(requestedWorkspace, requestedTour)
    : path.resolve(requestedTour);
  const workspace = canonicalWorkspacePath(
    requestedWorkspace || workspaceOfTourFile(tourFile)
  );
  const tour = loadTour(await fs.readFile(tourFile, "utf8"), pathToFileURL(tourFile).toString());

  const position = Number(requestedStep);
  if (!Number.isInteger(position) || position < 1 || position > tour.steps.length) {
    throw new Error("There is no Step " + requestedStep + " in this Tour.");
  }
  const result = await openSelectedStepDiff(workspace, tour, position - 1, deps, {
    purgeFirst: true
  });
  if (result.kind === "unavailable") throw new Error(result.message);
}
