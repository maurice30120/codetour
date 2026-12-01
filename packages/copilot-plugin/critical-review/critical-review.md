# Critical review method

A critical Changes Tour explains a change and then judges it. This document is
the method: the two axes, what may be reported as a finding, where a finding
goes, and what the Tour never claims. CodeTour owns this text; the approach is
inspired by Matt Pocock's `code-review` skill (MIT), and no upstream copy
travels with it (ADR 0041).

## 1. Review the comparison the Tour describes

The review runs on the same range as the Tour: from the merge-base of `baseRef`
to the full 40-character `headRef`, plus the uncommitted changes only when the
proposal includes them. Never widen or narrow that range to make a finding fit.

The creation command is the authority on the range, the anchors and the Tour
itself. When the analysis and the command disagree, the command wins: fix the
proposal, never the reading of the output.

## 2. Two axes, never merged

Two independent questions:

- **Standards** — does the change follow the rules this repository documents?
- **Spec** — does it implement what the work was asked to do?

They stay separate because a change can satisfy one and fail the other: code
that breaks every convention while doing exactly what the ticket asked, or code
that is idiomatic throughout while implementing the wrong behaviour. Merging
them into one list of complaints, or ranking one above the other, hides that
difference. Report each axis under its own label and in its own order.

## 3. Standards: always evaluated

1. Search the repository for documented rules before judging anything:
   `AGENTS.md`, `CONTRIBUTING.md`, `CONTEXT.md`, the documents under `docs/`,
   and the conventions the code itself repeats. A documented rule always wins
   over the baseline below; where a rule endorses what the baseline would flag,
   the finding is dropped.
2. Label every finding `**Standards:**` and place it in one of two classes:
   - a **demonstrated violation** — quote the rule, its file, and the code that
     breaks it;
   - a **risk or code smell** — a judgement call, said as one.
3. Never report what a tool already guarantees: compile and type errors,
   formatter and linter output, and anything the creation command validates.
   Repeating them adds noise, not review.

### The baseline

When the repository documents nothing on a point, these well-known smells still
apply, each as a judgement call and never as a violation:

- **Mysterious name** — a name that does not say what the thing holds or does.
- **Duplicated code** — the same logic shape twice in the change.
- **Feature envy** — a method that works more on another object's data than its own.
- **Data clumps** — the same few fields travelling together, a type waiting to exist.
- **Primitive obsession** — a string or number standing in for a concept that deserves its own type.
- **Repeated switches** — the same branch on the same type in several places.
- **Shotgun surgery** — one logical change forcing edits scattered across files.
- **Divergent change** — one module edited for several unrelated reasons.
- **Speculative generality** — parameters, hooks or abstractions no requirement asked for.
- **Message chains** — a navigation walk the caller should not depend on.
- **Middle man** — a layer that only forwards.
- **Refused bequest** — an implementation that ignores most of what it inherits.

## 4. Spec: only with a source

Look for the source of the requirement, in this order: an indication the user
gave, a ticket or issue reference in the commit messages, a spec file under
`docs/`, `specs/` or `.scratch/` that matches the branch or the feature.

Label each finding `**Spec:**`, quote the requirement it rests on, and keep a
verifiable reference to the source (path or URL). Report requirements that are
missing or partial, behaviour nobody asked for, and requirements whose
implementation looks wrong. Never invent a requirement and never guess at an
ambiguous one: say it is ambiguous.

When no source exists, do not ask for one and do not stall. Run the Standards
axis alone and state, in the Tour description, exactly:

```text
Spec axis not evaluated: no spec source was found.
```

## 5. Where a finding goes

- Every step keeps its factual explanation of the change — what it does, how it
  is implemented, what changes for the reader. A finding complements that
  explanation; it never replaces it.
- Attach each finding to the step whose anchor locates the motivating code: the
  offending lines for a Standards finding, the implementation of the requirement
  for a Spec finding. Quote the rule or the requirement inside the same
  description, under its label.
- Do not create a step per suspicion. Only established findings get an anchor,
  and the Tour stays one readable path.
- Findings anchor at lines that exist in the analysed commit, so the command can
  verify them.

## 6. What the Tour never claims

- No invented defect, requirement, spec or test result.
- A test inferred from reading the change is described as inferred. A test is
  called passing or failing only when the run was observed.
- What was observed and what was intended stay distinct.
- With no established defect, the Tour says so and remains a factual
  explanation. Manufacturing criticism to fill the critical label is a failure,
  not a review.

## 7. Parallel axes, or one context

With sub-agents available, run the two axes in parallel, each starting from a
fresh context, and integrate the two reports in the steps. Without them, run the
same two analyses one after the other in your own context, keeping the labels
and the separation intact. What changes is the execution, never the rules.
