// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { reaction } from "mobx";
import * as vscode from "vscode";
import { FS_SCHEME_CONTENT, ICON_URL } from "../constants";
import type { FrozenTourRefs } from "../core/codeProvenance";
import { api } from "../git";
import { CodeTour, CodeTourStep, CodeTourStepTuple, store } from "../store";
import { getFileUri, getStepFileUri, getWorkspaceUri } from "../utils";
import { freezeTourRefs, pendingRefs } from "./stepCode";

const DISABLED_SCHEMES = [FS_SCHEME_CONTENT, "comment"];

const TOUR_DECORATOR = vscode.window.createTextEditorDecorationType({
  gutterIconPath: vscode.Uri.parse(ICON_URL),
  gutterIconSize: "contain",
  overviewRulerColor: "rgb(246,232,154)",
  overviewRulerLane: vscode.OverviewRulerLane.Right,
  rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
});

export async function getTourSteps(
  editor: vscode.TextEditor
): Promise<CodeTourStepTuple[]> {
  const steps: CodeTourStepTuple[] = store.tours.flatMap(tour =>
    tour.steps.map(
      (step, stepNumber) => [tour, step, stepNumber] as CodeTourStepTuple
    )
  );

  const contents = editor.document.getText();
  const tourSteps = await Promise.all(
    steps.map(async ([tour, step, stepNumber]) => {
      const uri = await displayedStepUri(tour, step);

      if (uri.toString().localeCompare(editor.document.uri.toString()) === 0) {
        let line;
        if (step.line) {
          line = step.line - 1;
        } else if (step.pattern) {
          const match = contents.match(new RegExp(step.pattern, "m"));
          if (match) {
            line = editor.document.positionAt(match.index!).line;
          }
        }

        return [tour, step, stepNumber, line];
      }
    })
  );

  // @ts-ignore
  return tourSteps.filter(i => i);
}

/**
 * The file the reader displays for a step: the frozen snapshot when the Tour
 * declares a ref, the worktree file otherwise.
 */
async function displayedStepUri(tour: CodeTour, step: CodeTourStep) {
  const workspaceRoot = getWorkspaceUri(tour);
  const declared = await getStepFileUri(step, workspaceRoot);
  if (step.contents !== undefined || !step.file || (step.uri && declared.scheme !== "file")) {
    return declared;
  }
  if (!api) return declared;
  const refs = await frozenRefsOf(tour);
  if (!refs.ref) return declared;
  const file = getFileUri(step.file, workspaceRoot);
  return api.getRepository(file) ? api.toGitUri(file, refs.ref) : declared;
}

/**
 * The refs of the Tour whose markers are painted: the reading Tour keeps the
 * refs it froze at open, every other Tour resolves its own for this update.
 * Nothing is cached across updates, so a branch that moved is never shown
 * with an older snapshot.
 */
async function frozenRefsOf(tour: CodeTour): Promise<FrozenTourRefs> {
  const active = store.activeTour;
  const pending = active?.tour.id === tour.id
    ? active.frozenRefs ?? freezeTourRefs(tour, getWorkspaceUri(tour))
    : freezeTourRefs(tour, getWorkspaceUri(tour));
  return pendingRefs(pending) ? await pending : pending;
}

let hoverProviderDisposable: vscode.Disposable | undefined;
function registerHoverProvider() {
  return vscode.languages.registerHoverProvider("*", {
    provideHover: async (
      document: vscode.TextDocument,
      position: vscode.Position
    ) => {
      if (!store.activeEditorSteps) {
        return;
      }

      const tourSteps = store.activeEditorSteps.filter(
        ([, , , line]) => line === position.line
      );
      const hovers = tourSteps.map(([tour, _, stepNumber]) => {
        const args = encodeURIComponent(JSON.stringify([tour.id, stepNumber]));
        const command = `command:codetourIA._startTourById?${args}`;
        return `CodeTour: ${tour.title} (Step #${
          stepNumber + 1
        }) &nbsp;[Start Tour](${command} "Start Tour")\n`;
      });

      const content = new vscode.MarkdownString(hovers.join("\n"));
      content.isTrusted = true;
      return new vscode.Hover(content);
    }
  });
}

export async function updateDecorations(
  editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor
) {
  if (!editor || DISABLED_SCHEMES.includes(editor.document.uri.scheme)) {
    return;
  }

  store.activeEditorSteps = await getTourSteps(editor);
  if (store.activeEditorSteps.length === 0) {
    return clearDecorations(editor);
  }

  const ranges = store.activeEditorSteps!.map(
    // A point range keeps the gutter icon on the first visual line when wrapped.
    ([, , , line]) => new vscode.Range(line!, 0, line!, 0)
  );
  editor.setDecorations(TOUR_DECORATOR, ranges);
}

function clearDecorations(editor: vscode.TextEditor) {
  store.activeEditorSteps = undefined;
  editor.setDecorations(TOUR_DECORATOR, []);
}

let disposables: vscode.Disposable[] = [];
export async function registerDecorators() {
  reaction(
    () => [
      store.showMarkers,
      store.tours.map(tour => [tour.title, tour.steps])
    ],
    () => {
      const activeEditor = vscode.window.activeTextEditor;

      if (store.showMarkers) {
        if (hoverProviderDisposable === undefined) {
          hoverProviderDisposable = registerHoverProvider();
          disposables.push(hoverProviderDisposable);
        }

        disposables.push(
          vscode.window.onDidChangeActiveTextEditor(editor => {
            if (editor) {
              updateDecorations(editor);
            }
          })
        );

        if (activeEditor) {
          updateDecorations(activeEditor);
        }
      } else if (activeEditor) {
        clearDecorations(activeEditor);

        disposables.forEach(disposable => disposable.dispose());
        hoverProviderDisposable = undefined;
        disposables = [];
      }
    }
  );

  store.showMarkers = vscode.workspace
    .getConfiguration("codetour")
    .get("showMarkers", true);

  vscode.commands.executeCommand(
    "setContext",
    "codetour:showingMarkers",
    store.showMarkers
  );
}
