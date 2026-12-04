import { FileType, Uri, window, workspace, type TextDocument } from "vscode";
import { realpath } from "node:fs/promises";
import * as path from "node:path";
import {
  codeUnavailable, COMMIT_SHA, isCodeTourArtifact, type FrozenTourRefs, type TourWorkspaceState
} from "../core/codeProvenance";
import {
  classifyStepContextTarget, FILE_NOT_FOUND, requireStepText,
  type StepContextTarget, type StepContextTargetResolution
} from "../core/stepContextTarget";
import { api, initializeGitApi } from "../git";
import type { CodeTour, CodeTourStep } from "../store";
import { getFileUri, getStepFileUri } from "../utils";

export type PendingFrozenRefs = FrozenTourRefs | Promise<FrozenTourRefs>;

/** True when the frozen refs still have to be resolved by Git. */
export function pendingRefs(refs: PendingFrozenRefs): refs is Promise<FrozenTourRefs> {
  return typeof (refs as Promise<FrozenTourRefs>).then === "function";
}

/**
 * Resolves the Tour's declared refs once, at open. A Tour that declares
 * none is frozen synchronously: reading it must not pay a Git round-trip,
 * and the current code is its provenance.
 */
export function freezeTourRefs(tour: CodeTour, root?: Uri): PendingFrozenRefs {
  const declaredRef = tour.ref && tour.ref !== "HEAD" ? tour.ref : undefined;
  if (!declaredRef && !tour.baseRef) return {};
  return resolveTourRefs(tour, root, declaredRef);
}

async function resolveTourRefs(
  tour: CodeTour, root: Uri | undefined, declaredRef: string | undefined
): Promise<FrozenTourRefs> {
  if (!api) await initializeGitApi();
  const file = tour.steps.find(step => step.file)?.file;
  const repository = api?.getRepository(root ?? (file ? getFileUri(file) : Uri.parse(tour.id)));
  const resolve = async (ref?: string) => {
    if (!ref || !repository) return undefined;
    try {
      const { hash } = await repository.getCommit(ref);
      return COMMIT_SHA.test(hash) ? hash : undefined;
    } catch {
      return undefined;
    }
  };
  const [ref, baseRef] = await Promise.all([resolve(declaredRef), resolve(tour.baseRef)]);
  return {
    ref, baseRef,
    unavailableRef: ref ? undefined : declaredRef,
    unavailableBaseRef: baseRef ? undefined : tour.baseRef
  };
}

/** The Tour as the reader displays it: its declared refs replaced by the frozen ones. */
export function readingTourOf(tour: CodeTour, refs: FrozenTourRefs): CodeTour {
  return {
    ...tour,
    ref: refs.ref ?? refs.unavailableRef,
    baseRef: refs.baseRef ?? refs.unavailableBaseRef
  };
}

/**
 * The Tour Workspace's state, as the Code Provenance derivation reads it: a
 * worktree with staged, unstaged or untracked changes is a local state Git
 * cannot reproduce, so that — not `HEAD` — is the version the reader displays.
 * Read synchronously from the Git extension's cached repository state: opening
 * a Step pays no round-trip, and a workspace Git does not serve is never
 * claimed to be modified (ADR 0043).
 *
 * A change under `.tours/` is a CodeTour artifact, not the user's code, so it
 * leaves the label alone: the same rule `git status` applies for the terminal
 * and the web readers, held here by one shared predicate (ticket #407).
 */
export function tourWorkspaceState(root?: Uri): TourWorkspaceState {
  try {
    const state = root ? api?.getRepository(root)?.state : undefined;
    const localChanges = Boolean(state) && [
      state?.workingTreeChanges, state?.indexChanges, state?.untrackedChanges
    ].some(changes => (changes ?? []).some(change => isUserCodeChange(root, change.uri)));
    return { localChanges };
  } catch {
    return {};
  }
}

/** True for a changed file that is the user's code, not a CodeTour artifact. */
function isUserCodeChange(root: Uri | undefined, uri: Uri): boolean {
  if (!root) return true;
  return !isCodeTourArtifact(path.relative(root.fsPath, uri.fsPath));
}

/**
 * The shared classification of a resolved file target: the buffer the reader
 * holds — saved or not — when the document is open, the file on disk
 * otherwise. The target's size decides nothing here: the Context Window of
 * what was read is what the ceiling measures (#388).
 */
export async function classifyFileUri(
  uri: Uri,
  target: StepContextTarget,
  size?: number
): Promise<StepContextTargetResolution> {
  const open = documentOf(uri);
  if (open) return classifyStepContextTarget(target, { read: () => open.getText() });
  try {
    if (size === undefined) {
      const stat = await workspace.fs.stat(uri);
      if (!(stat.type & FileType.File)) return classifyStepContextTarget(target);
      size = stat.size;
    }
    const bytes = await workspace.fs.readFile(uri);
    return classifyStepContextTarget(target, { byteLength: () => size, read: () => bytes });
  } catch {
    return classifyStepContextTarget(target);
  }
}

export async function snapshotTarget(file: Uri, ref: string) {
  if (!api) await initializeGitApi();
  const repository = api?.getRepository(file);
  if (!repository) throw new Error("Git repository is unavailable.");
  const details = await repository.getObjectDetails(ref, file.fsPath);
  if (details.mode !== "100644" && details.mode !== "100755") {
    throw new Error("The snapshot is not a regular file.");
  }
  const uri = api.toGitUri(file, ref);
  return { uri, target: await classifyFileUri(uri, { file: file.path }, details.size) };
}

export async function resolveEditorTarget(
  step: CodeTourStep,
  root: Uri | undefined,
  refs: FrozenTourRefs
): Promise<{ uri?: Uri; target: StepContextTargetResolution }> {
  const uri = await getStepFileUri(step, root);
  if (step.contents !== undefined) return { uri, target: classifyStepContextTarget(step) };
  if (!step.file && !step.uri) return { target: classifyStepContextTarget(step) };
  if (step.uri && uri.scheme !== "file") {
    return { uri, target: classifyStepContextTarget(step) };
  }
  const ref = step.display === "diff" ? undefined : refs.ref;
  const inaccessible = step.display === "diff" ? undefined : refs.unavailableRef;
  try {
    if (inaccessible) throw new Error(codeUnavailable(inaccessible));
    if (ref) return await snapshotTarget(uri, ref);
    return { uri, target: await classifyFileUri(uri, step) };
  } catch (error) {
    return { target: {
      kind: "missing", diagnostic: error instanceof Error ? error.message : FILE_NOT_FOUND
    } };
  }
}

/**
 * The document that displays a target. The editor showing it wins; an open
 * document that no editor shows any more is the next candidate, so a Step
 * whose file the reader replaced in the code column still sends the buffer it
 * displayed — unsaved edits included — instead of degrading to no code
 * (#388, from #408).
 */
export function displayedDocument(uri: Uri): TextDocument | undefined {
  return visibleDocument(uri) ?? documentOf(uri);
}

/** The open document of a URI, whether or not an editor still shows it. */
function documentOf(uri: Uri): TextDocument | undefined {
  return workspace.textDocuments.find(document =>
    document.uri.toString() === uri.toString()
  );
}

export function visibleDocument(uri: Uri) {
  return window.visibleTextEditors.find(editor =>
    editor.document.uri.toString() === uri.toString()
  )?.document;
}

export async function readReferenceFile(
  root: Uri | undefined, target: string, ref?: string
): Promise<string> {
  if (!root || root.scheme !== "file") throw new Error("Workspace files are unavailable.");
  const relative = path.relative(root.fsPath, target);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error("File is outside the workspace.");
  }
  if (ref) {
    const snapshot = (await snapshotTarget(Uri.file(target), ref)).target;
    if (snapshot.text === undefined) throw new Error(snapshot.diagnostic ?? FILE_NOT_FOUND);
    return snapshot.text;
  }

  const [actualRoot, actualTarget] = await Promise.all([realpath(root.fsPath), realpath(target)]);
  const actualRelative = path.relative(actualRoot, actualTarget);
  if (actualRelative === ".." || actualRelative.startsWith(".." + path.sep) || path.isAbsolute(actualRelative)) {
    throw new Error("File is outside the workspace.");
  }
  const open = documentOf(Uri.file(target));
  if (open) return requireStepText(relative, { read: () => open.getText() });
  const result = await classifyFileUri(Uri.file(target), { file: relative });
  if (result.text === undefined) throw new Error(result.diagnostic ?? FILE_NOT_FOUND);
  return result.text;
}
