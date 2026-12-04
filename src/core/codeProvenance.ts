/**
 * The Code Provenance labels every reader shows next to the Tour title, and
 * the frozen refs they name (ADR 0043, tickets #390 and #407).
 *
 * One derivation builds the label from what a reader actually displays — the
 * Step's own content, the refs the Tour froze when it opened, and the state of
 * the Tour Workspace — so VS Code, the terminal reader and the web reader
 * cannot spell the same version differently. A Tour's description is displayed
 * and never read as state: a hand-edited or translated description cannot
 * change the label. Refs are resolved once, when the Tour opens, and kept
 * frozen for the whole reading session: `HEAD` and an absent ref mean the
 * current code, a branch or tag is its commit at open, and an explicit SHA is
 * a snapshot even when it equals `HEAD`.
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

/**
 * The state of the Tour Workspace, which decides between the current code and
 * the local state Git cannot reproduce. A host probes it — the Git extension
 * in VS Code, `git status` in the CLI — and the derivation only reads what the
 * probe reports; no reader decides the label itself.
 */
export interface TourWorkspaceState {
  /** The worktree carries uncommitted changes. */
  localChanges?: boolean;
}

/**
 * The directory CodeTour writes its own artifacts to — the Tours the CLI
 * generates and the journal of their creation (ticket #407).
 */
export const CODE_TOUR_ARTIFACT_DIRECTORY = ".tours";

/**
 * True for a workspace-relative path that belongs to CodeTour's own artifacts:
 * the directory itself, or anything below it. A change there is not the user's
 * code, so it never makes the Tour Workspace a local state Git cannot
 * reproduce. The three readers obey this one rule from their own probe: the
 * Git extension's cached changes are filtered by this predicate, and the CLI
 * hands `git status` the same directory to exclude. A path outside the
 * workspace — a relative path starting with `..`, or an absolute one — is
 * never CodeTour's.
 */
export function isCodeTourArtifact(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/");
  return (
    normalized === CODE_TOUR_ARTIFACT_DIRECTORY ||
    normalized.startsWith(CODE_TOUR_ARTIFACT_DIRECTORY + "/")
  );
}

export const COMMIT_SHA = /^[a-f0-9]{40}$/i;

/** The label of a Tour Workspace whose worktree carries no local change. */
export const CURRENT_CODE_PROVENANCE = "Current code";

/** The label of a Tour Workspace whose worktree carries local changes. */
export const LOCAL_CHANGES_PROVENANCE = "Local changes";

/**
 * The join between a provenance label and the time it was captured, shared by
 * the three readers: VS Code, the terminal reader and the web reader display
 * the string {@link capturedProvenance} builds from it.
 */
export const CAPTURED_PROVENANCE_SEPARATOR = ", captured at ";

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

/** The label of the worktree a Tour Workspace's state describes. */
export function workspaceCodeProvenance(workspace: TourWorkspaceState = {}): string {
  return workspace.localChanges ? LOCAL_CHANGES_PROVENANCE : CURRENT_CODE_PROVENANCE;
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
 * embedded content and snapshot are decided in that order; a step without code
 * still belongs to its Tour's frozen version, and only a Tour that froze no
 * ref is labelled by the state of its Tour Workspace.
 */
export function displayedCodeProvenance(
  workspace: TourWorkspaceState,
  displayed: DisplayedCode
): string {
  if (displayed.comparison) {
    return comparisonProvenance(displayed.comparison.baseRef, displayed.comparison.ref);
  }
  if (displayed.embedded) return "Embedded content";
  if (displayed.snapshotRef) return snapshotProvenance(displayed.snapshotRef);
  if (displayed.refs?.ref) return snapshotProvenance(displayed.refs.ref);
  if (displayed.refs?.unavailableRef) return codeUnavailable(displayed.refs.unavailableRef);
  return workspaceCodeProvenance(workspace);
}

export function capturedProvenance(label: string, date = new Date()): string {
  const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return `Context: ${label}${CAPTURED_PROVENANCE_SEPARATOR}${time}`;
}
