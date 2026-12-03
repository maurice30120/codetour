import { escapeHtml } from "../player/markdown";
import type { ReadonlyStepContext } from "./stepContext";

/**
 * One Step Context as the code/diff HTML every browser surface shows: the
 * static export (`html.ts`) and the web reader. Git's authoritative diff
 * arrives pre-computed, so this renderer never recomputes a comparison; it
 * only escapes rows and tints them by whole line (ADR 0024).
 *
 * The Tour Anchor is marked here too, and only here: a code row carries
 * {@link ANCHOR_LINE_CLASS} when its line number is the context's anchor, so
 * the web reader and the static export situate a Step the same way. The mark
 * owns its own palette surface, distinct from the diff's tints, and a row of a
 * unified diff is never marked — its rows are not lines of the displayed
 * source (ticket #413).
 */

/** The class a code row carries when it is the line the Step anchors to. */
export const ANCHOR_LINE_CLASS = "anchor-line";

/** A rendered code row: its line number in the gutter, then the source. */
const CODE_ROW = /^\s*(\d+) {2}/;

/** The line number a rendered code row displays, when it displays one. */
function displayedLine(line: string): number | undefined {
  const match = CODE_ROW.exec(line);
  return match ? Number(match[1]) : undefined;
}

export function renderStepContextHtml(context?: ReadonlyStepContext): string {
  if (!context || context.kind === "none" || context.kind === "directory") return "";
  const label = escapeHtml(context.label || "Source context");
  if (context.kind === "unavailable") {
    return '<section class="code-context"><h2>' + label + '</h2><p>' +
      escapeHtml(context.diagnostic || "Target unavailable") + '</p></section>';
  }
  const body = context.kind === "diff"
    ? (context.text || "").split("\n").map(line => {
        const klass = line.startsWith("+") && !line.startsWith("+++") ? " diff-add" :
          line.startsWith("-") && !line.startsWith("---") ? " diff-remove" :
          line.startsWith("@@") ? " diff-hunk" : " diff-context";
        // One block per diff row so the tinted background covers the whole
        // line instead of only the glyphs of the line.
        return '<div class="diff-line' + klass + '">' +
          (escapeHtml(line) || " ") + '</div>';
      }).join("")
    // One block per code row for the same reason: the anchor's surface has to
    // cover its whole line, and no other row may carry it.
    : (context.text || "").split("\n").map(line => {
        const marked = context.anchorLine !== undefined &&
          displayedLine(line) === context.anchorLine;
        return '<div class="code-line' + (marked ? " " + ANCHOR_LINE_CLASS : "") + '">' +
          (escapeHtml(line) || " ") + '</div>';
      }).join("");
  return '<section class="code-context" aria-label="Read-only source"><h2>' +
    label + '</h2><pre><code>' + body + '</code></pre></section>';
}
