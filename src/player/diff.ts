// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Uri, workspace } from "vscode";
import { FS_SCHEME_CONTENT } from "../constants";
import { api, initializeGitApi } from "../git";
import { CodeTour, CodeTourStep } from "../store";
import { getFileUri } from "../utils";

const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** The workspace-relative label of the compared paths, shown in the diff title. */
export function getStepDiffPath(step: CodeTourStep): string {
  return step.baseFile ? `${step.baseFile} → ${step.file}` : step.file!;
}

export interface StepDiff {
  original: Uri;
  modified: Uri;
  title: string;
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
  if (!api) await initializeGitApi();
  const file = getFileUri(step.file!, workspaceRoot);
  const repository = api?.getRepository(file);
  if (!repository) throw new Error("Git repository is unavailable.");
  const details = await repository.getObjectDetails(ref, file.fsPath);
  if (details.mode !== "100644" && details.mode !== "100755") {
    throw new Error("The snapshot is not a regular file.");
  }
  const uri = api.toGitUri(file, ref);
  await workspace.openTextDocument(uri);
  return uri;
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
    const original = await originalSide(step, tour, workspaceRoot, repository);
    // Both sides confirmed absent: the commits hold no such file, so there
    // is no comparison to show — an empty diff would pretend there is one.
    if (modified.scheme === FS_SCHEME_CONTENT && original.scheme === FS_SCHEME_CONTENT) {
      return {
        kind: "unavailable",
        reason: `neither ${step.file} in ${tour.baseRef} nor ${step.file} in ${tour.ref} is a file.`
      };
    }
    const path = getStepDiffPath(step);
    return {
      kind: "diff",
      diff: { original, modified, title: `${path} (${tour.baseRef} ↔ ${tour.ref})` }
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
  workspaceRoot: Uri | undefined,
  repository: {
    getObjectDetails(ref: string, path: string): Promise<{ mode: string }>;
  }
): Promise<Uri> {
  const baseFile = getFileUri(step.baseFile || step.file!, workspaceRoot);
  let mode: string;
  try {
    mode = (await repository.getObjectDetails(tour.baseRef!, baseFile.fsPath)).mode;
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
  if (mode !== "100644" && mode !== "100755") {
    throw new Error("The starting snapshot is not a regular file.");
  }
  if (!api) throw new Error("Git repository is unavailable.");
  const original = api.toGitUri(baseFile, tour.baseRef!);
  await workspace.openTextDocument(original);
  return original;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
