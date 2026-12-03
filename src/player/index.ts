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
import { messageOf } from "codetour-agent-management";
import { CONTENT_URI, SMALL_ICON_URL } from "../constants";
import { classifyStepContextTarget, FILE_NOT_FOUND } from "../core/stepContextTarget";
import { codeUnavailable, displayedCodeProvenance } from "../core/codeProvenance";
import {
  freezeTourRefs, pendingRefs, readingTourOf, resolveEditorTarget, tourWorkspaceState,
  visibleDocument
} from "./stepCode";
import { resolveStepAnchor, stepSourceCode } from "../core/stepContextWindow";
import { CodeTour, CodeTourStep, store } from "../store";
import { initializeStorage } from "../store/storage";
import {
  getActiveStepMarker,
  getActiveTourNumber,
  getFileUri,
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

  const active = store.activeTour!;
  const currentStep = active.step;
  const step = active.tour.steps[currentStep];
  if (!step) return;

  const workspaceRoot = active.workspaceRoot;
  const frozen = active.frozenRefs ?? freezeTourRefs(active.tour, workspaceRoot);
  const refs = pendingRefs(frozen) ? await frozen : frozen;
  if (version !== renderVersion || !controller) return;
  const tour = readingTourOf(active.tour, refs);
  const resolution = await getStepDiff(step, tour, workspaceRoot);
  let diff = resolution.kind === "diff" ? resolution.diff : undefined;
  const file = resolution.kind === "none"
    ? await resolveEditorTarget(step, workspaceRoot, refs)
    : undefined;
  if (version !== renderVersion || !controller) return;
  let uri = diff?.modified ?? file?.uri ?? CONTENT_URI;
  let unavailableFile = false;
  let sourceDiagnostic: string | undefined;
  let document: TextDocument | undefined;
  let anchorStartLine: number | undefined;
  let anchorDiagnostic: string | undefined;
  let line = step.line !== undefined
    ? step.line - 1
    : step.selection
    ? step.selection.end.line - 1
    : undefined;

  const markUnavailableFile = (notice: string) => {
    unavailableFile = true;
    sourceDiagnostic = notice;
    line = 0;
    uri = CONTENT_URI;
    document = undefined;
    if (version === renderVersion) {
      const message = notice === FILE_NOT_FOUND ? `file unavailable: ${step.file || step.uri} (${notice})` : notice;
      void window.showWarningMessage(`CodeTour: ${message}. You can continue the tour.`);
    }
  };
  if (resolution.kind === "unavailable") {
    markUnavailableFile(`comparison unavailable: ${step.file} (${resolution.reason})`);
  } else if (file?.target.diagnostic) {
    markUnavailableFile(file.target.diagnostic);
  }

  const hasCodeAnchor = step.file !== undefined || step.uri !== undefined || step.contents !== undefined;
  const marker = step.file && line === undefined && step.pattern === undefined
    ? getActiveStepMarker()
    : undefined;
  if (hasCodeAnchor && !unavailableFile && (diff || file?.uri)) {
    try {
      document = visibleDocument(uri);
      if (!document?.isDirty) {
        document = await workspace.openTextDocument(uri, { encoding: "utf8" });
      }
      if (version !== renderVersion) return;
      const source = document.getText();
      const target = classifyStepContextTarget(step, { read: () => source });
      // The reader displays what the agent can receive: a target the shared
      // classification refuses, or a Context Window the transport cannot
      // carry, is reported instead of shown (#388, ADR 0043).
      const code = target.kind === "code"
        ? stepSourceCode({ path: step.file || step.uri, source: target.text ?? "", anchors: step })
        : undefined;
      const diagnostic = target.diagnostic
        ?? (code?.kind === "too-large" ? code.diagnostic : undefined);
      if (diagnostic) {
        markUnavailableFile(diagnostic);
        diff = undefined;
      } else if (line !== undefined || step.pattern !== undefined || marker) {
        const anchor = resolveStepAnchor(source, marker ? { pattern: marker } : step);
        anchorStartLine = anchor.range && anchor.range.start - 1;
        line = anchor.range && anchor.range.end - 1;
        if (!marker && !diff) anchorDiagnostic = anchor.diagnostic;
      }
    } catch (error) {
      if (version !== renderVersion) return;
      markUnavailableFile(diff
        ? `comparison unavailable: ${step.file} (${messageOf(error)})`
        : FILE_NOT_FOUND);
      diff = undefined;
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
  if (isWebviewPlayback() && (!hasCodeAnchor || unavailableFile)) {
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
      if (version !== renderVersion || !store.activeTour) {
        return;
      }
      // In webview mode a file that cannot be opened leaves the step
      // readable in the panel: no anchor is invented and the tour continues.
      markUnavailableFile(FILE_NOT_FOUND);
      currentAnchor = undefined;
      currentSelection = undefined;
    }
  }
  if (version !== renderVersion || !store.activeTour) return;
  const inaccessible = resolution.kind === "none"
    ? (step.display === "diff" ? undefined : refs.unavailableRef)
    : refs.unavailableBaseRef || refs.unavailableRef;
  active.codeProvenance = unavailableFile
    ? codeUnavailable(inaccessible)
    : displayedCodeProvenance(tourWorkspaceState(workspaceRoot), {
        comparison: diff ? { baseRef: tour.baseRef!, ref: tour.ref! } : undefined,
        embedded: step.contents !== undefined,
        snapshotRef: !diff && step.display !== "diff" && file?.uri?.scheme === "git"
          ? refs.ref
          : undefined,
        refs
      });
  active.renderedSource = {
    step: currentStep,
    uri: unavailableFile ? undefined : file?.uri,
    diagnostic: sourceDiagnostic
  };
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
    if (store.activeTour!.codeProvenance) label += ` · ${store.activeTour!.codeProvenance}`;
  }

  const uri = currentAnchor!.uri;
  const thread = controller!.createCommentThread(uri, range, []);
  store.activeTour!.thread = thread;

  const mode =
    store.isRecording && store.isEditing
      ? CommentMode.Editing
      : CommentMode.Preview;
  let content = step.description;
  const diagnostic = store.activeTour!.renderedSource?.diagnostic;
  if (mode === CommentMode.Preview) {
    if (diagnostic) content += `\n\n${diagnostic}`;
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
