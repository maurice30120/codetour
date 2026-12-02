/**
 * The Code Provenance labels every reader shows next to the Tour title, and
 * the frozen refs they name (ADR 0043, ticket #390).
 *
 * One derivation builds the label from what a reader actually displays, so
 * VS Code, the terminal reader and the web reader cannot spell the same
 * version differently. A Tour's refs are resolved once, when it opens, and
 * kept frozen for the whole reading session: `HEAD` and an absent ref mean
 * the current code, a branch or tag is its commit at open, and an explicit
 * SHA is a snapshot even when it equals `HEAD`.
 */

/** The refs a Tour declared, as resolved and frozen when the Tour opened. */
export interface FrozenTourRefs {
  /** The arrival commit the reader displays, once resolved. */
  ref?: string;
  /** The comparison's starting commit, once resolved. */
  baseRef?: string;
  /** The declared arrival ref Git could not resolve, kept so it can be named. */
  unavailableRef?: string;
  /** The declared base ref Git could not resolve, kept so it can be named. */
  unavailableBaseRef?: string;
}

export const COMMIT_SHA = /^[a-f0-9]{40}$/i;

/** What a Tour Step actually displays, as the label derivation sees it. */
export interface DisplayedCode {
  /** The comparison a diff step displays, loaded from its two commits. */
  comparison?: { baseRef: string; ref: string };
  /** The code embedded in the step itself. */
  embedded?: boolean;
  /** The frozen commit a file step reads, when it reads one. */
  snapshotRef?: string;
  /** The Tour's frozen refs, which a step without code still belongs to. */
  refs?: FrozenTourRefs;
}

export function currentCodeProvenance(tour: { description?: string }): string {
  return tour.description?.endsWith("including uncommitted changes (non-reproducible local state).")
    ? "Local changes"
    : "Current code";
}

export function codeUnavailable(ref?: string): string {
  return ref ? `Code unavailable (${shortRef(ref)} inaccessible)` : "Code unavailable";
}

export function shortRef(ref: string): string {
  return COMMIT_SHA.test(ref) ? ref.slice(0, 7) : ref;
}

export function snapshotProvenance(ref: string): string {
  return `Snapshot ${shortRef(ref)}`;
}

export function comparisonProvenance(baseRef: string, ref: string): string {
  return `Comparison ${shortRef(baseRef)} → ${shortRef(ref)}`;
}

/**
 * The label of the version a reader displays. The displayed comparison,
 * embedded content and snapshot are decided in that order; a step without
 * code still belongs to its Tour's frozen version, never to the worktree.
 */
export function displayedCodeProvenance(
  tour: { description?: string },
  displayed: DisplayedCode
): string {
  if (displayed.comparison) {
    return comparisonProvenance(displayed.comparison.baseRef, displayed.comparison.ref);
  }
  if (displayed.embedded) return "Embedded content";
  if (displayed.snapshotRef) return snapshotProvenance(displayed.snapshotRef);
  if (displayed.refs?.ref) return snapshotProvenance(displayed.refs.ref);
  if (displayed.refs?.unavailableRef) return codeUnavailable(displayed.refs.unavailableRef);
  return currentCodeProvenance(tour);
}

export function capturedProvenance(label: string, date = new Date()): string {
  const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return `Context: ${label}, captured at ${time}`;
}
