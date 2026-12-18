// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { reaction } from "mobx";
import * as vscode from "vscode";
import { COMMAND_PREFIX } from "../constants";
import { store } from "../store";
import { getTourTitle } from "../utils";

function createCurrentTourItem() {
  const currentTourItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left
  );

  currentTourItem.command = `${COMMAND_PREFIX}.resumeTour`;
  currentTourItem.color = new vscode.ThemeColor(
    "statusBarItem.prominentForeground"
  );

  currentTourItem.show();
  return currentTourItem;
}

let currentTourItem: vscode.StatusBarItem | null = null;
export function registerStatusBar() {
  reaction(
    // @ts-ignore
    () => [
      store.activeTour
        ? [
            store.activeTour.step,
            store.activeTour.tour.title,
            store.activeTour.tour.steps.length,
            store.activeTour.codeProvenance
          ]
        : null,
      store.isRecording
    ],
    () => {
      if (store.activeTour) {
        if (!currentTourItem) {
          currentTourItem = createCurrentTourItem();
        }

        const prefix = store.isRecording ? "Recording " : "";
        const tourTitle = getTourTitle(store.activeTour.tour);

        const provenance = store.activeTour.codeProvenance;
        currentTourItem.text = `${prefix}CodeTour: #${
          store.activeTour.step + 1
        } of ${store.activeTour.tour.steps.length} (${tourTitle})${provenance ? ` · ${provenance}` : ""}`;
      } else {
        if (currentTourItem) {
          currentTourItem.dispose();
          currentTourItem = null;
        }
      }
    }
  );
}
