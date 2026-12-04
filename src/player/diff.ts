// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Uri, workspace } from "vscode";
import { FS_SCHEME_CONTENT } from "../constants";
import { api, initializeGitApi } from "../git";
import { CodeTour, CodeTourStep } from "../store";
import { getFileUri } from "../utils";
import { COMMIT_SHA } from "../core/codeProvenance";
import { FILE_NOT_FOUND, requireStepText } from "../core/stepContextTarget";
import { messageOf, type ComparisonIdentity } from "codetour-agent-management";
import { snapshotTarget } from "./stepCode";
import { declaredComparison, stepContextUnifiedDiff } from "../core/stepContextDiff";

/**
 * The comparison a diff Step declares, in the shared core derivation's terms.
 * The Step's file is the caller's guard: both call sites reach this only for a
 * diff Step that has one.
 */
export function comparisonOf(step: CodeTourStep, tour: CodeTour): ComparisonIdentity {
  return declaredComparison(tour, { file: step.file!, baseFile: step.baseFile });
}

/** The workspace-relative label of the compared paths, shown in the diff title. */
export function getStepDiffPath(step: CodeTourStep): string {
  return step.baseFile ? `${step.baseFile} → ${step.file}` : step.file!;
}

export interface StepDiff {
  original: Uri;
  modified: Uri;
  title: string;
  text: string;
}

/**
 * What a step displays for a comparison: nothing of its own, the two
 * snapshots, or the reason the comparison is unavailable. A reader never
 * substitutes another version of the code for a missing comparison (ADR 0043).
 */
export type StepDiffResolution =
  | { kind: "none" }
  | { kind: "diff"; diff: StepDiff }
  | { kind: "unavailable"; reason: string };

// Unlike the ordinary tour resolver, this always uses the Git snapshot even
// when the requested SHA is the checkout's HEAD.
export async function getStepSnapshotUri(
  step: CodeTourStep,
  workspaceRoot: Uri | undefined,
  ref: string
): Promise<Uri> {
  const file = getFileUri(step.file!, workspaceRoot);
  return checkedSnapshotUri(file, ref);
}

/** True when Git itself confirmed that the path is not in the commit. */
function fileAbsentAtCommit(error: unknown): boolean {
  return (error as { gitErrorCode?: string })?.gitErrorCode === "UnknownPath";
}

export async function getStepDiff(
  step: CodeTourStep,
  tour: CodeTour,
  workspaceRoot?: Uri
): Promise<StepDiffResolution> {
  if (step.display !== "diff" || !step.file || step.uri || step.contents !== undefined) {
    return { kind: "none" };
  }
  if (!tour.baseRef || !tour.ref || !COMMIT_SHA.test(tour.baseRef) || !COMMIT_SHA.test(tour.ref)) {
    return { kind: "unavailable", reason: "the tour declares no base and arrival commit." };
  }
  try {
    if (!api) await initializeGitApi();
    const file = getFileUri(step.file, workspaceRoot);
    const repository = api?.getRepository(file);
    if (!repository) return { kind: "unavailable", reason: "the Git repository is unavailable." };
    // A missing file and an inaccessible revision are different cases. Both
    // commits must resolve before UnknownPath can mean an absent side.
    await Promise.all([repository.getCommit(tour.baseRef), repository.getCommit(tour.ref)]);
    const modified = await modifiedSide(step, tour, workspaceRoot);
    const original = await originalSide(step, tour, workspaceRoot);
    // Both sides confirmed absent: the commits hold no such file, so there
    // is no comparison to show — an empty diff would pretend there is one.
    if (modified.scheme === FS_SCHEME_CONTENT && original.scheme === FS_SCHEME_CONTENT) {
      return {
        kind: "unavailable",
        reason: `neither ${step.file} in ${tour.baseRef} nor ${step.file} in ${tour.ref} is a file.`
      };
    }
    const readSide = async (uri: Uri) => uri.scheme === FS_SCHEME_CONTENT
      ? { present: false as const }
      : { present: true as const, text: (await workspace.openTextDocument(uri)).getText() };
    const [base, head] = await Promise.all([readSide(original), readSide(modified)]);
    const text = stepContextUnifiedDiff(comparisonOf(step, tour), base, head);
    requireStepText(step.file, { read: () => text });
    const path = getStepDiffPath(step);
    return {
      kind: "diff",
      diff: { original, modified, text, title: `${path} (${tour.baseRef} ↔ ${tour.ref})` }
    };
  } catch (error) {
    return { kind: "unavailable", reason: messageOf(error) };
  }
}

/**
 * The arrival side of the comparison: the snapshot of the arrival commit, or
 * an empty document when Git confirmed the file is not in that commit — the
 * every-line-a-deletion diff of a deleted file.
 */
async function modifiedSide(
  step: CodeTourStep,
  tour: CodeTour,
  workspaceRoot: Uri | undefined
): Promise<Uri> {
  try {
    return await getStepSnapshotUri(step, workspaceRoot, tour.ref!);
  } catch (error) {
    if (!fileAbsentAtCommit(error)) throw error;
    const file = getFileUri(step.file!, workspaceRoot);
    return Uri.from({
      scheme: FS_SCHEME_CONTENT, authority: "deleted",
      path: file.path, query: tour.ref
    });
  }
}

/**
 * The base side of the comparison: the snapshot of the base commit, or an
 * empty document when Git confirmed the file is not in that commit — the
 * every-line-an-addition diff of a created file. A file the Tour declares as
 * a rename must exist at its base commit: its absence is no creation.
 */
async function originalSide(
  step: CodeTourStep,
  tour: CodeTour,
  workspaceRoot: Uri | undefined
): Promise<Uri> {
  const baseFile = getFileUri(step.baseFile || step.file!, workspaceRoot);
  try {
    return await checkedSnapshotUri(baseFile, tour.baseRef!);
  } catch (error) {
    if (!fileAbsentAtCommit(error)) throw error;
    // A declared rename whose base file is absent is no creation: the Tour
    // promises a comparison the repository does not hold.
    if (step.baseFile) {
      throw new Error(
        `the declared base file ${step.baseFile} is not in ${tour.baseRef}.`);
    }
    return Uri.from({
      scheme: FS_SCHEME_CONTENT, authority: "added",
      path: baseFile.path, query: tour.baseRef
    });
  }
}

async function checkedSnapshotUri(file: Uri, ref: string): Promise<Uri> {
  const { uri, target } = await snapshotTarget(file, ref);
  if (target.kind !== "code") throw new Error(target.diagnostic ?? FILE_NOT_FOUND);
  await workspace.openTextDocument(uri, { encoding: "utf8" });
  return uri;
}
