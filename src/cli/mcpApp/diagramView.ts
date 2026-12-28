/**
 * Ticket #467: zoom, pan and reset for the Mermaid diagrams the shared
 * renderer draws into a Step description (ADR 0045 rasterized mode, sanitized
 * SVG data URIs). This module is the one view-state seam every control and
 * pointer gesture goes through: pure transitions, no DOM, so the behavior is
 * unit-tested without a browser. The bundle never re-renders diagram source —
 * it only transforms the sanitized image the server already produced.
 */

export interface DiagramViewState {
  /** Uniform zoom factor; 1 is the initial fit. */
  scale: number;
  /** Horizontal translation in CSS pixels. */
  x: number;
  /** Vertical translation in CSS pixels. */
  y: number;
}

/** The view a freshly displayed diagram starts in, and reset returns to. */
export const INITIAL_DIAGRAM_VIEW: DiagramViewState = Object.freeze({ scale: 1, x: 0, y: 0 });

export const MIN_DIAGRAM_SCALE = 0.25;
export const MAX_DIAGRAM_SCALE = 8;

/** One zoom step: 25% per click, exact in binary floating point. */
export const DIAGRAM_ZOOM_STEP = 1.25;

function clampScale(scale: number): number {
  return Math.min(MAX_DIAGRAM_SCALE, Math.max(MIN_DIAGRAM_SCALE, scale));
}

/** One zoom-in step; the translation is preserved. Returns a new state. */
export function zoomDiagramIn(state: DiagramViewState): DiagramViewState {
  return { ...state, scale: clampScale(state.scale * DIAGRAM_ZOOM_STEP) };
}

/** One zoom-out step; the translation is preserved. Returns a new state. */
export function zoomDiagramOut(state: DiagramViewState): DiagramViewState {
  return { ...state, scale: clampScale(state.scale / DIAGRAM_ZOOM_STEP) };
}

/** A pan gesture delta in CSS pixels. Returns a new state. */
export function panDiagramBy(state: DiagramViewState, dx: number, dy: number): DiagramViewState {
  return { ...state, x: state.x + dx, y: state.y + dy };
}

/** The initial view, whatever the explored state was. Returns a new state. */
export function resetDiagramView(_state: DiagramViewState): DiagramViewState {
  return { ...INITIAL_DIAGRAM_VIEW };
}

/** The CSS transform that paints a view state on the diagram image. */
export function diagramTransform(state: DiagramViewState): string {
  return `translate(${state.x}px, ${state.y}px) scale(${state.scale})`;
}

/** The src prefix of the sanitized SVG data URIs the shared renderer emits. */
const DIAGRAM_IMAGE_SRC = "data:image/svg+xml;base64,";

/**
 * Wrap every drawn diagram image inside `container` with its view controls
 * and pointer pan, cloning the bundle's static #diagram-controls template.
 * Presentation only: the image bytes are the shared renderer's sanitized SVG
 * (ADR 0007/0045) and are never rewritten here; all listeners are added with
 * addEventListener, so the CSP needs no 'unsafe-inline'.
 */
export function enhanceDiagrams(container: HTMLElement): void {
  const document = container.ownerDocument;
  const template = document.getElementById("diagram-controls") as HTMLTemplateElement | null;
  const images = Array.from(
    container.querySelectorAll<HTMLImageElement>("img[src^='" + DIAGRAM_IMAGE_SRC + "']")
  );
  for (const image of images) {
    if (image.closest(".diagram")) {
      continue; // Already enhanced: never wrap a diagram twice.
    }
    let state: DiagramViewState = { ...INITIAL_DIAGRAM_VIEW };
    const apply = () => {
      image.style.transform = diagramTransform(state);
    };

    const figure = document.createElement("figure");
    figure.className = "diagram";
    const viewport = document.createElement("div");
    viewport.className = "diagram-viewport";
    image.parentNode?.insertBefore(figure, image);
    figure.appendChild(viewport);
    viewport.appendChild(image);
    if (template) {
      figure.insertBefore(template.content.cloneNode(true), viewport);
    }

    for (const button of Array.from(
      figure.querySelectorAll<HTMLButtonElement>("button[data-diagram-action]")
    )) {
      button.addEventListener("click", () => {
        const action = button.dataset.diagramAction;
        if (action === "zoom-in") {
          state = zoomDiagramIn(state);
        } else if (action === "zoom-out") {
          state = zoomDiagramOut(state);
        } else if (action === "reset") {
          state = resetDiagramView(state);
        }
        apply();
      });
    }

    // Pan: a pointer drag on the diagram image translates the view.
    image.draggable = false;
    let drag: { pointerId: number; lastX: number; lastY: number } | null = null;
    image.addEventListener("pointerdown", event => {
      drag = { pointerId: event.pointerId, lastX: event.clientX, lastY: event.clientY };
      image.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    image.addEventListener("pointermove", event => {
      if (!drag || event.pointerId !== drag.pointerId) {
        return;
      }
      state = panDiagramBy(state, event.clientX - drag.lastX, event.clientY - drag.lastY);
      drag = { pointerId: drag.pointerId, lastX: event.clientX, lastY: event.clientY };
      apply();
    });
    const endDrag = (event: PointerEvent) => {
      if (drag && event.pointerId === drag.pointerId) {
        drag = null;
      }
    };
    image.addEventListener("pointerup", endDrag);
    image.addEventListener("pointercancel", endDrag);
  }
}
