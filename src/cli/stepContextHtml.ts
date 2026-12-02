import { escapeHtml } from "../player/markdown";
import type { ReadonlyStepContext } from "./stepContext";

/**
 * One Step Context as the code/diff HTML every browser surface shows: the
 * static export (`html.ts`) and the web reader. Git's authoritative diff
 * arrives pre-computed, so this renderer never recomputes a comparison; it
 * only escapes rows and tints them by whole line (ADR 0024).
 */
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
    : escapeHtml(context.text || "");
  return '<section class="code-context" aria-label="Read-only source"><h2>' +
    label + '</h2><pre><code>' + body + '</code></pre></section>';
}
