import { DiagramMode, renderDescription } from "codetour-description-renderer";
import { readTourImages } from "./stepImages";

export interface StepDescriptionRenderOptions {
  /**
   * How the Step's diagrams reach the surface. `"rasterized"` — the default,
   * and what the web reader and the static export keep — hands the page the
   * sanitized SVG (ADR 0005, ADR 0021). `"source"` leaves the author's
   * `mermaid` fence to a Host that draws diagrams itself; the page and the
   * export never ask for it.
   */
  diagramMode?: DiagramMode;
}

/**
 * One Step description as the Markdown a browser surface renders, both the
 * static export and the web reader: Mermaid diagrams and local images become
 * self-contained data URIs (ADR 0005), and the sanitized SVG stays sharp at
 * every zoom level, unlike the terminal's half-block preview (ADR 0021).
 *
 * `diagramMode: "source"` is the one other output a caller may ask for: the
 * Host reading the description draws the diagrams, so the author's fence
 * survives untouched (ADR 0045). Everything else — local images resolved
 * against the Tour workspace, links left as the author wrote them — is the same
 * in both modes.
 *
 * Image bytes only ever come from inside the Tour workspace: `readTourImages`
 * refuses traversal and outward symlinks, and an unreadable reference becomes
 * the shared renderer's compact warning instead of a hidden file read.
 */
export async function renderStepDescriptionMarkdown(
  root: string,
  description: string,
  options: StepDescriptionRenderOptions = {}
): Promise<string> {
  const { images } = await readTourImages(root, description);
  return renderDescription(description, "dark", {
    diagramMode: options.diagramMode ?? "rasterized",
    diagramFormat: "svg",
    resolveImageBytes: imagePath => images.get(imagePath)
  });
}
