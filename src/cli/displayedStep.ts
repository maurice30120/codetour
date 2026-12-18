import type { CodeTourStep } from "../store";
import type { ReadonlyStepContext } from "./stepContext";

/**
 * What a reading surface displays of one Tour Step: the target the reader
 * sees, the title it heads the Step with, and the note it adds beside it.
 *
 * The terminal reader and the web server both display these three facts, and
 * both have to answer them the same way for the same Step — they are the
 * reader's only way of knowing which Step is being read. Deciding them here,
 * once, is what stops the two surfaces from drifting apart the next time a
 * target rule or a title fallback changes.
 *
 * It is not the description renderer: `stepDescription.ts` turns the Step's
 * Markdown into the HTML both surfaces display, and this module decides what
 * that display is headed with and what it points at.
 */
export interface DisplayedStep {
  /** The readable Tour Anchor: the target with its line, when it has one. */
  target: string;
  /** The Step's title, or the number it falls back to. */
  title: string;
  /** What degraded in the Step Context, or the note of a VS Code-only action. */
  note: string | undefined;
}

/**
 * The displayed facts of the Step at `index`.
 *
 * A Step declares at most one target — a file, a non-file URI, a directory or
 * a view — and the first one it declares is the one shown, exactly as the
 * shared target classification reads it (ADR 0043). The line is the anchor the
 * Step Context resolved, which is the line the code display and the agent's
 * prompt both use, and falls back to the Step's declared one.
 *
 * The note is the same diagnostic the prompt reports to the agent: a code
 * target's degraded anchor stays visible when the code could still be shown,
 * and every other target's note — the action only VS Code can run — is the
 * one the classification attached.
 */
export function describeDisplayedStep(
  step: CodeTourStep,
  index: number,
  context: ReadonlyStepContext
): DisplayedStep {
  const target = step.file || step.uri || step.directory || step.view || "";
  const line = context.anchorLine ?? step.line;
  return {
    target: stepTarget(target, line),
    title: stepTitle(step, index),
    note: context.kind === "code" ? context.diagnostic : context.note
  };
}

/**
 * The readable Tour Anchor: a target with its 1-based line, when it has one.
 *
 * Every surface that names the place a Step points at spells it this way — the
 * terminal reader and the web server in the facts above, and the location a
 * Host's editor is walked to on a change of Step (ticket #437). It is decided
 * once, beside the title, so no surface invents a second spelling of it.
 */
export function stepTarget(target: string, line: number | undefined): string {
  return target ? target + (line ? ":" + line : "") : "";
}

/**
 * The title a reader heads a Step with: the Step's own, or the number it falls
 * back to. A surface that lists Steps without displaying them — the Host's Step
 * selector — labels them with this and nothing else.
 */
export function stepTitle(step: CodeTourStep, index: number): string {
  return step.title || "Step " + (index + 1);
}
