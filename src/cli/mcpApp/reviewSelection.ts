/**
 * The View's review-comment checkbox state (ticket #469). New comments start
 * checked, while reconciling the same list preserves the reader's choices.
 * Transitions return fresh state rather than mutating the caller's previous
 * selection.
 */
export interface ReviewSelectionState {
  /** The identities in the list most recently displayed. */
  readonly known: ReadonlySet<string>;
  /** The subset the explicit analysis action will send; always within `known`. */
  readonly checked: ReadonlySet<string>;
}

/** Reconciles a freshly listed set of comments with the reader's choices. */
export function reconcileReviewSelection(
  state: ReviewSelectionState,
  commentIds: readonly string[]
): ReviewSelectionState {
  const known = new Set(commentIds);
  const checked = new Set([...state.checked].filter(id => known.has(id)));
  for (const id of known) {
    if (!state.known.has(id)) checked.add(id);
  }
  return { known, checked };
}

/** Applies one checkbox change without mutating the previous state. */
export function setReviewCommentChecked(
  state: ReviewSelectionState,
  id: string,
  checked: boolean
): ReviewSelectionState {
  if (!state.known.has(id)) return state;
  const next = new Set(state.checked);
  if (checked) next.add(id);
  else next.delete(id);
  return { ...state, checked: next };
}
