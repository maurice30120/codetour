/**
 * `codetour --internal-open-step-diff <tour> <step> [workspace]`: the one
 * reader-facing way to the native diff of a Step's comparison.
 *
 * It exists because of a measurement, not a preference: on Zed 1.33.0 no click
 * reaches `zed --diff` — the editor's open listener answers `unhandled url` to
 * anything diff-shaped, and the native diff is a process launch only a command
 * can perform (ADR 0048). So the Step Diff Link opens the side the Tour
 * declares, and this command performs the launch it cannot.
 *
 * The runner debouches the composition and nothing else: the comparison the Tour
 * declares, the two sides materialised from its commits, the pure opening plan,
 * and the executor. It reuses the resolution every other reader uses, so the
 * command can never compare a different pair than the block names.
 */
import { promises as fs } from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
import { loadTour } from "../store/tourSchema";
import { canonicalWorkspacePath } from "./openInVscode";
import { declaredComparison } from "../core/stepContextDiff";
import { declaredStepComparison, freezeReadonlyTourRefs } from "./stepContext";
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
 * Opens the comparison of one Step's file, at the Step's line.
 *
 * The Step is named by the position the block shows — the 1-based `N` of
 * `N / M` — so the command a reader copies out of the panel is the command that
 * opens what they were reading. Leftovers of a process that ended without
 * closing are purged first, and the mirror is left in place afterwards: the
 * editor reads those files after this process has exited, so deleting them here
 * would delete the diff before it was drawn.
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
  const stepIndex = position - 1;
  const step = tour.steps[stepIndex];
  const declared = declaredStepComparison(tour, step);
  if (!declared) {
    throw new Error("Step " + position + " of this Tour compares nothing: there is no diff to open.");
  }

  // The commits the Tour declares, frozen the way every reader freezes them: a
  // ref that does not resolve is refused here rather than compared as itself.
  const refs = freezeReadonlyTourRefs(workspace, tour);
  const inaccessible = refs.unavailableBaseRef || refs.unavailableRef;
  if (inaccessible) throw new Error("Invalid persisted Git commit " + inaccessible + ".");
  const comparison = declaredComparison(
    { baseRef: refs.baseRef, ref: refs.ref },
    { baseFile: step.baseFile, file: step.file as string }
  );

  purgeStepDiffSnapshots(workspace);
  const materialised = materialiseStepDiff(workspace, comparison);
  if (materialised.kind === "unavailable") throw new Error(materialised.message);

  const plan = planOpenStepDiff({
    zedAvailable: await (deps?.zedAvailable ? deps.zedAvailable() : isZedReachable()),
    basePath: materialised.basePath,
    arrivalPath: materialised.arrivalPath,
    line: step.line
  });
  await executeOpenStepDiffPlan(plan, deps?.execution);
  // The editor reads the two files after this process has gone: they belong to
  // it now, and the close or the next start removes them.
  releaseStepDiffSnapshots(workspace);
}
