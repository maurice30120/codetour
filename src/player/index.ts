// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { reaction } from "mobx";
import {
  commands,
  Comment,
  CommentAuthorInformation,
  CommentController,
  CommentMode,
  comments,
  CommentThread,
  CommentThreadCollapsibleState,
  ExtensionContext,
  MarkdownString,
  Range,
  Selection,
  TextDocument,
  TextEditorRevealType,
  Uri,
  window,
  workspace
} from "vscode";
import { clearMermaidRenderCache } from "codetour-description-renderer";
import { CONTENT_URI, SMALL_ICON_URL } from "../constants";
import { classifyStepContextTarget } from "../core/stepContextTarget";
import { resolveStepAnchor } from "../core/stepContextWindow";
import { CodeTour, CodeTourStep, store } from "../store";
import { initializeStorage } from "../store/storage";
import {
  getActiveStepMarker,
  getActiveTourNumber,
  getFileUri,
  getStepFileUri,
  getStepLabel,
  getTourTitle
} from "../utils";
import {
  ActiveAnchor,
  clearActiveAnchorDecoration,
  registerActiveAnchorModule,
  setActiveAnchorDecoration
} from "./activeAnchor";
import { registerCodeStatusModule } from "./codeStatus";
import { getStepDiff, StepDiff } from "./diff";
import { registerPlayerCommands } from "./commands";
import { registerDecorators } from "./decorator";
import { registerFileSystemProvider } from "./fileSystem";
import { registerTextDocumentContentProvider } from "./fileSystem/documentProvider";
import { renderPreviewDescription } from "./description";
import { getCommentLineAbove } from "./commentPlacement";
import { registerStatusBar } from "./status";
import { registerNativeDraftEditor, isEditingSession } from "./stepEditing";
import {
  disposeTourWebview,
  getTourCodeViewColumn,
  renderTourStep,
  showTourWebview
} from "./tourWebview";
import { registerTreeProvider } from "./tree";

const CONTROLLER_ID = "codetour";
const CONTROLLER_LABEL = "CodeTour";

let id = 0;

export { generatePreviewContent } from "./description";

export class CodeTourComment implements Comment {
  public id: string = (++id).toString();
  public contextValue: string = "";
  public author: CommentAuthorInformation = {
    name: CONTROLLER_LABEL,
    iconPath: Uri.parse(SMALL_ICON_URL)
  };
  public body: MarkdownString;

  constructor(
    content: string,
    public label: string = "",
    public parent: CommentThread,
    public mode: CommentMode
  ) {
    this.body = new MarkdownString(content);
    this.body.isTrusted = true;
  }
}

let controller: CommentController | null;
let currentDiff: StepDiff | undefined;
let currentSelection: Selection | undefined;
let currentAnchor: ActiveAnchor | undefined;
let renderVersion = 0;

// The presentation used for the active tour. Recording keeps the native
// comment threads, because the recording flows build on them.
function isWebviewPlayback() {
  return store.isExpandedViewOpen && !store.isRecording;
}

export async function focusPlayer() {
  const activeTour = store.activeTour;
  if (!activeTour) {
    return;
  }

  const step = activeTour.tour.steps[activeTour.step];
  if (step?.display === "diff") {
    await renderCurrentStep();
  } else if (currentAnchor) {
    // Resuming doesn't depend on a native comment thread: the anchor of the
    // current step is enough to bring the reader back to the code.
    await showDocument(currentAnchor.uri, currentAnchor.range, currentSelection);
  }

  if (isWebviewPlayback()) {
    // Resume focuses the existing reading panel.
    await showTourWebview();
  }
}

export async function startPlayer() {
  // Starting a tour invalidates any anchor or render still in flight for a
  // previous tour, so a late resolution can never resurface.
  ++renderVersion;
  currentDiff = undefined;
  currentSelection = undefined;
  currentAnchor = undefined;
  clearActiveAnchorDecoration();

  if (controller) {
    controller.dispose();
  }

  controller = comments.createCommentController(
    CONTROLLER_ID,
    CONTROLLER_LABEL
  );

  // Recording offers commenting ranges in every document, including files
  // outside the workspace root.
  controller.commentingRangeProvider = {
    provideCommentingRanges: (document: TextDocument) => {
      if (store.isRecording) {
        return [new Range(0, 0, document.lineCount, 0)];
      } else {
        return null;
      }
    }
  };
}

export async function stopPlayer() {
  ++renderVersion;
  currentDiff = undefined;
  currentSelection = undefined;
  currentAnchor = undefined;
  clearActiveAnchorDecoration();
  disposeTourWebview();
  if (store.activeTour?.thread) {
    store.activeTour!.thread.dispose();
    store.activeTour!.thread = null;
  }

  if (controller) {
    controller.dispose();
    controller = null;
  }
}

const VIEW_COMMANDS = new Map([
  ["comments", "workbench.panel.comments"],
  ["console", "workbench.panel.console"],
  ["debug", "workbench.view.debug"],
  ["debug:breakpoints", "workbench.debug.action.focusBreakpointsView"],
  ["debug:callstack", "workbench.debug.action.focusCallStackView"],
  ["debug:variables", "workbench.debug.action.focusVariablesView"],
  ["debug:watch", "workbench.debug.action.focusWatchView"],
  ["explorer", "workbench.view.explorer"],
  ["extensions", "workbench.view.extensions"],
  ["extensions:disabled", "extensions.disabledExtensionList.focus"],
  ["extensions:enabled", "extensions.enabledExtensionList.focus"],
  ["output", "workbench.panel.output"],
  ["problems", "workbench.panel.markers"],
  ["scm", "workbench.view.scm"],
  ["search", "workbench.view.search"],
  ["terminal", "terminal.focus"]
]);

export function getPreviousTour(): CodeTour | undefined {
  const previousTour = store.tours.find(
    tour => tour.nextTour === store.activeTour?.tour.title
  );

  if (previousTour) {
    return previousTour;
  }

  const match = store.activeTour?.tour.title.match(/^#?(\d+)\s+-/);
  if (match) {
    const previousTourNumber = Number(match[1]) - 1;
    return store.tours.find(tour =>
      tour.title.match(new RegExp(`^#?${previousTourNumber}\\s+[-:]`))
    );
  }
}

export function getNextTour(): CodeTour | undefined {
  if (store.activeTour?.tour.nextTour) {
    return store.tours.find(
      tour => tour.title === store.activeTour?.tour.nextTour
    );
  } else {
    const tourNumber = getActiveTourNumber();
    if (tourNumber) {
      const nextTourNumber = tourNumber + 1;
      return store.tours.find(tour =>
        tour.title.match(new RegExp(`^#?${nextTourNumber}\\s+[-:]`))
      );
    }
  }
}


async function renderCurrentStep() {
  const version = ++renderVersion;
  if (store.activeTour!.thread) {
    store.activeTour!.thread.dispose();
    store.activeTour!.thread = null;
  }

  const currentTour = store.activeTour!.tour;
  const currentStep = store.activeTour!.step;

  const step = currentTour!.steps[currentStep];
  if (!step) {
    return;
  }

  const workspaceRoot = store.activeTour?.workspaceRoot;
  const resolution = await getStepDiff(step, currentTour, workspaceRoot);
  let diff = resolution.kind === "diff" ? resolution.diff : undefined;
  // The step a Tour declares as a comparison never shows another version of
  // the code: an unavailable comparison leaves the description, the
  // conversation and the reading intact, with no code displayed (ADR 0043).
  const comparisonFailure = resolution.kind === "unavailable"
    ? resolution.reason
    : undefined;
  let uri = diff
    ? diff.modified
    : comparisonFailure !== undefined
    ? CONTENT_URI
    : await getStepFileUri(step, workspaceRoot, currentTour.ref);
  let unavailableFile = false;
  let document: TextDocument | undefined;
  let anchorStartLine: number | undefined;
  let anchorDiagnostic: string | undefined;
  let line = step.line !== undefined
    ? step.line - 1
    : step.selection
    ? step.selection.end.line - 1
    : undefined;

  // The existing fallback when a step's target cannot be opened: the reader
  // is warned, the step stays readable and the tour continues. Nothing is
  // substituted for a comparison: its own failure is what is reported.
  const markUnavailableFile = (
    notice = `file unavailable: ${step.file || step.uri}`
  ) => {
    unavailableFile = true;
    line = 0;
    uri = CONTENT_URI;
    if (version === renderVersion) {
      window.showWarningMessage(
        `CodeTour: ${notice}. You can continue the tour.`
      );
    }
  };
  if (comparisonFailure !== undefined) {
    markUnavailableFile(
      `comparison unavailable: ${step.file || step.uri} (${comparisonFailure})`
    );
  }

  // The comparison the reader displays is the snapshot pair the Chat's own
  // context is built from; a pair that cannot be opened is unavailable.
  if (diff) {
    try {
      document = await workspace.openTextDocument(uri);
    } catch (error) {
      diff = undefined;
      markUnavailableFile(
        `comparison unavailable: ${step.file || step.uri} (${messageOf(error)})`
      );
    }
  }
  if (version !== renderVersion || !store.activeTour || !controller) return;

  const hasCodeAnchor = step.file !== undefined || step.uri !== undefined || step.contents !== undefined;
  const marker = step.file && line === undefined && step.pattern === undefined
    ? getActiveStepMarker()
    : undefined;
  if (hasCodeAnchor && !unavailableFile && (line !== undefined || step.pattern !== undefined || marker)) {
    try {
      document = document || await workspace.openTextDocument(uri);
    } catch (error) {
      if (!isWebviewPlayback()) {
        throw error;
      }
      if (version !== renderVersion || !store.activeTour) return;
      markUnavailableFile();
    }
    if (version !== renderVersion || !store.activeTour) return;
    if (document && !unavailableFile) {
      const source = document.getText();
      const target = classifyStepContextTarget(step, { read: () => source });
      if (diff || target.kind === "code") {
        const anchor = resolveStepAnchor(source, marker ? { pattern: marker } : step);
        anchorStartLine = anchor.range && anchor.range.start - 1;
        line = anchor.range && anchor.range.end - 1;
        if (!marker && !diff) anchorDiagnostic = anchor.diagnostic;
      } else {
        anchorDiagnostic = target.diagnostic;
      }
    }
  }

  const hasSourceAnchor = line !== undefined && hasCodeAnchor && !unavailableFile;
  if (line === undefined) {
    // The step doesn't have a discoverable line number and so
    // stick the step at the end of the file. Unfortunately, there
    // isn't a way to say EOF, so 2000 is a temporary hack.
    line = document ? document.lineCount - 1 : 2000;
  }
  if (document) line = Math.min(line, document.lineCount - 1);
  if (version !== renderVersion || !store.activeTour || !controller) return;
  currentDiff = diff;

  const range = new Range(line!, 0, line!, 0);

  let selection;
  if (step.selection && !unavailableFile) {
    // Adjust the 1-based positions
    // to the 0-based positions that
    // VS Code's editor uses.
    selection = new Selection(
      anchorStartLine ?? step.selection.start.line - 1,
      step.selection.start.character - 1,
      line,
      step.selection.end.character - 1
    );
  } else {
    selection = new Selection(range.start, range.end);
  }

  currentSelection = selection;
  currentAnchor = { uri, range };

  // The anchor is resolved and opened the same way in both playback modes;
  // only the description presentation differs. In webview mode, a step
  // without an anchorable document stays readable in the panel: nothing is
  // opened and no anchor marker is invented.
  if (isWebviewPlayback() && !hasCodeAnchor && !unavailableFile) {
    // Keep the reading panel as the only presentation of this step. No
    // anchorable document exists, so none is recorded: resuming reveals
    // the panel without ever trying to show a document.
    currentAnchor = undefined;
    currentSelection = undefined;
  } else if (currentDiff) {
    try {
      await showDiff(currentDiff, range, selection, version);
    } catch (error) {
      if (version !== renderVersion) return;
      // The comparison could not be shown: the step stays readable, with no
      // other version of the code substituted for the missing comparison.
      markUnavailableFile(
        `comparison unavailable: ${step.file || step.uri} (${messageOf(error)})`
      );
      currentDiff = undefined;
      currentAnchor = undefined;
      currentSelection = undefined;
    }
  } else {
    try {
      await showDocument(uri, range, selection, version);
    } catch (error) {
      if (!isWebviewPlayback()) {
        throw error;
      }
      if (version !== renderVersion || !store.activeTour) {
        return;
      }
      // In webview mode a file that cannot be opened leaves the step
      // readable in the panel: no anchor is invented and the tour continues.
      markUnavailableFile();
      currentAnchor = undefined;
      currentSelection = undefined;
    }
  }
  if (version !== renderVersion || !store.activeTour) return;
  if (!unavailableFile && anchorDiagnostic) {
    void window.showWarningMessage(`CodeTour: ${anchorDiagnostic}`);
  }

  if (isWebviewPlayback()) {
    // The description lives only in the expanded view; code keeps its logo.
    setActiveAnchorDecoration(
      hasCodeAnchor && hasSourceAnchor && !unavailableFile ? currentAnchor : undefined
    );
    await renderTourStep();
  } else {
    disposeTourWebview();
    clearActiveAnchorDecoration();
    // Existing-step drafts retain their session across both surfaces. The
    // native comment shows registered content; the Markdown document edits
    // the shared draft without relying on comment input-change events.
    let commentRange = range;
    if (
      hasSourceAnchor &&
      !store.isEditing &&
      workspace.getConfiguration("codetour", uri).get("commentPosition", "above") === "above"
    ) {
      document = document || await workspace.openTextDocument(uri);
      const startLine = anchorStartLine ?? line;
      const commentLine = getCommentLineAbove(startLine, document);
      commentRange = new Range(commentLine, 0, commentLine, 0);
    }
    if (version !== renderVersion || !store.activeTour || !controller) return;
    await presentCurrentStepInThread(step, version, commentRange);
  }
  if (version !== renderVersion || !store.activeTour) return;

  if (step.directory) {
    const directoryUri = getFileUri(step.directory, workspaceRoot);
    commands.executeCommand("revealInExplorer", directoryUri);
  } else if (step.view) {
    const commandName = VIEW_COMMANDS.has(step.view)
      ? VIEW_COMMANDS.get(step.view)!
      : `${step.view}.focus`;

    try {
      await commands.executeCommand(commandName);
    } catch {
      window.showErrorMessage(
        `The current tour step is attempting to focus a view which isn't available: ${step.view}. Please check the tour and try again.`
      );
    }
  }

  if (step.commands) {
    for (const command of step.commands) {
      let name = command,
      args: any[] = [];

      if (command.includes("?")) {
        const parts = command.split("?");
        name = parts[0];
        args = JSON.parse(parts[1]);
      }

      try {
        await commands.executeCommand(name, ...args);
      } catch (e) {
        window.showErrorMessage(`An error has occurred: ${e}`);
      }
    }
  }
}

async function presentCurrentStepInThread(
  step: CodeTourStep,
  version: number,
  range: Range
) {
  const currentTour = store.activeTour!.tour;
  const currentStep = store.activeTour!.step;
  const workspaceRoot = store.activeTour!.workspaceRoot;

  let label = `Step #${currentStep + 1} of ${currentTour!.steps.length}`;
  if (currentTour.title) {
    const title = getTourTitle(currentTour);
    label += ` (${title})`;
  }

  const uri = currentAnchor!.uri;
  const thread = controller!.createCommentThread(uri, range, []);
  store.activeTour!.thread = thread;

  const mode =
    store.isRecording && store.isEditing
      ? CommentMode.Editing
      : CommentMode.Preview;
  let content = step.description;
  if (mode === CommentMode.Preview) {
    content = await renderPreviewDescription(content, undefined, {
      tour: currentTour,
      tours: store.activeTour!.tours,
      workspaceRoot
    });
  }
  if (version !== renderVersion || !store.activeTour || !controller) {
    thread.dispose();
    return;
  }

  let hasPreviousStep = currentStep > 0;
  const hasNextStep = currentStep < currentTour.steps.length - 1;
  const isFinalStep = currentStep === currentTour.steps.length - 1;

  const showNavigation = hasPreviousStep || hasNextStep || isFinalStep;
  if (!store.isEditing && showNavigation) {
    content += "\n\n---\n";

    if (hasPreviousStep) {
      const stepLabel = getStepLabel(
        currentTour,
        currentStep - 1,
        false,
        false
      );
      const suffix = stepLabel ? ` (${stepLabel})` : "";
      content += `← [Previous${suffix}](command:codetourIA.previousTourStep "Navigate to previous step")`;
    } else {
      const previousTour = getPreviousTour();
      if (previousTour) {
        hasPreviousStep = true;

        const tourTitle = getTourTitle(previousTour);
        const argsContent = encodeURIComponent(
          JSON.stringify([previousTour.title])
        );
        content += `← [Previous Tour (${tourTitle})](command:codetourIA.startTourByTitle?${argsContent} "Navigate to previous tour")`;
      }
    }

    const prefix = hasPreviousStep ? " | " : "";
    if (hasNextStep) {
      const stepLabel = getStepLabel(
        currentTour,
        currentStep + 1,
        false,
        false
      );
      const suffix = stepLabel ? ` (${stepLabel})` : "";
      content += `${prefix}[Next${suffix}](command:codetourIA.nextTourStep "Navigate to next step") →`;
    } else if (isFinalStep) {
      const nextTour = getNextTour();
      if (nextTour) {
        const tourTitle = getTourTitle(nextTour);
        const argsContent = encodeURIComponent(
          JSON.stringify([nextTour.title])
        );
        content += `${prefix}[Next Tour (${tourTitle})](command:codetourIA.finishTour?${argsContent} "Start next tour")`;
      } else {
        content += `${prefix}[Finish Tour](command:codetourIA.finishTour "Finish the tour")`;
      }
    }
  }

  const comment = new CodeTourComment(
    content,
    label,
    thread,
    mode
  );

  if (version !== renderVersion || !store.activeTour || !controller) {
    thread.dispose();
    return;
  }

  // @ts-ignore
  thread.canReply = false;
  thread.comments = [comment];

  const contextValues = [];
  if (hasPreviousStep) {
    contextValues.push("hasPrevious");
  }

  if (hasNextStep) {
    contextValues.push("hasNext");
  }

  thread.contextValue = contextValues.join(".");
  thread.collapsibleState =
    CommentThreadCollapsibleState.Expanded;

}

/** The message of a failure the reader reports instead of substituting. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function showDiff(diff: StepDiff, range: Range, selection: Selection, version: number) {
  const viewColumn = getTourCodeViewColumn();
  await commands.executeCommand("vscode.diff", diff.original, diff.modified, diff.title, {
    ...(viewColumn !== undefined ? { viewColumn } : {}),
    preserveFocus: false,
    preview: true,
    selection: selection || range
  });
  if (version !== renderVersion || !store.activeTour) return;
  // Never use showTextDocument here: it would replace the diff with a plain
  // editor. vscode.diff reveals the modified side and its selection itself.
  const editor = window.visibleTextEditors.find(editor =>
    editor.document.uri.toString() === diff.modified.toString()
  );
  if (editor) {
    if (selection) editor.selection = selection;
    editor.revealRange(range, TextEditorRevealType.InCenter);
  }
}

async function showDocument(uri: Uri, range: Range, selection?: Selection, version = renderVersion) {
  const viewColumn = getTourCodeViewColumn();
  const document =
    window.visibleTextEditors.find(
      editor => editor.document.uri.toString() === uri.toString() &&
        (viewColumn === undefined || editor.viewColumn === viewColumn)
    ) || (await window.showTextDocument(uri, {
      preserveFocus: true,
      ...(viewColumn !== undefined ? { viewColumn } : {})
    }));

  if (version !== renderVersion || !store.activeTour) return;

  if (selection) {
    document.selection = selection;
  }

  document.revealRange(range, TextEditorRevealType.InCenter);
}

export function registerPlayerModule(context: ExtensionContext) {
  context.subscriptions.push(
    workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration("codetour.commentPosition") && store.activeTour) {
        renderCurrentStep();
      }
    })
  );
  context.subscriptions.push(registerNativeDraftEditor());
  registerPlayerCommands();
  context.subscriptions.push(registerActiveAnchorModule());
  context.subscriptions.push(
    registerTreeProvider(context.extensionPath, () => {
      clearMermaidRenderCache();
      const activeTour = store.activeTour;
      if (
        activeTour &&
        // Refresh reading content without disturbing recorder editing.
        (!store.isEditing ||
          isEditingSession(activeTour.tour.id, activeTour.step))
      ) {
        renderCurrentStep();
      }
    })
  );
  registerFileSystemProvider();
  registerTextDocumentContentProvider();
  registerStatusBar();
  registerDecorators();
  registerCodeStatusModule();

  initializeStorage(context);

  // Any navigation, playback mode or tour change automatically refreshes the
  // visible step, so the presented description stays in sync with the code.
  reaction(
    () => [
      store.isExpandedViewOpen,
      store.isEditing,
      store.activeTour
        ? [
            store.activeTour.step,
            store.activeTour.tour.title,
            store.activeTour.tour.ref,
            store.activeTour.tour.baseRef,
            store.activeTour.tour.steps.map(step => [
              step.title,
              step.description,
              step.line,
              step.file,
              step.baseFile,
              step.display,
              step.directory,
              step.view
            ])
          ]
        : null
    ],
    () => {
      if (store.activeTour) {
        renderCurrentStep();
      }
    }
  );
}
