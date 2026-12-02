import { renderDescription } from "codetour-description-renderer";
import { readTourImages } from "./stepImages";

/**
 * One Step description as the Markdown a browser surface renders, both the
 * static export and the web reader: Mermaid diagrams and local images become
 * self-contained data URIs (ADR 0005), and the sanitized SVG stays sharp at
 * every zoom level, unlike the terminal's half-block preview (ADR 0021).
 *
 * Image bytes only ever come from inside the Tour workspace: `readTourImages`
 * refuses traversal and outward symlinks, and an unreadable reference becomes
 * the shared renderer's compact warning instead of a hidden file read.
 */
export async function renderStepDescriptionMarkdown(
  root: string,
  description: string
): Promise<string> {
  const { images } = await readTourImages(root, description);
  return renderDescription(description, "dark", {
    diagramFormat: "svg",
    resolveImageBytes: imagePath => images.get(imagePath)
  });
}
