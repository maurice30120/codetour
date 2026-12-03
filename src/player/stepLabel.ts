import type { CodeTourStep } from "../store";

/**
 * The two facts the VS Code reading panel displays of a Tour Step, spelled
 * once for the panel and readable without a webview.
 *
 * The panel has its own visual contract — its anchor is a sentence with a
 * spaced line and a diff suffix — so it does not consume the shared
 * `displayedStep` module the terminal reader and the web server share. It
 * must still agree with them on what the three readers display of the same
 * Step: a Step reduced to a directory or a view shows that folder or view,
 * and a Step without a title shows its number. Keeping the two expressions
 * here, rather than inline in the webview's composer, is what lets a test hold
 * them to the other readers' answer.
 */

/** The panel's title for the Step at `index`: the author's, or its number. */
export function getStepTitle(step: CodeTourStep, index: number): string {
  return step.title || `Step ${index + 1}`;
}

/**
 * The panel's Tour Anchor: the file and its line, or the folder or view the
 * Step is reduced to, or the presentation label of a Step with no target.
 */
export function getStepAnchorLabel(step: CodeTourStep): string {
  const file = step.file || step.uri;
  if (!file) return step.directory || step.view || "Presentation";
  return file + (step.line ? ` : ${step.line}` : "") +
    (step.display === "diff" ? " · Diff" : "");
}
