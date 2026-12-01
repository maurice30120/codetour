# Revise a Tour with a partial proposal guarded by a fingerprint

CodeTour created Tours and never changed them: an agent that had written a
Project Tour or a Changes Tour either rewrote the whole file through the creation
commands — losing the fields no skill knows (`$schema`, `isPrimary`, `nextTour`,
`when`, a field a later version adds) — or wrote the `.tour` file itself, which
takes the validation, the Git comparison and the workspace confinement out of the
rules that own them. A user asking for one more step had no way to get one
(ADR 0038 leaves the creation commands as the only writers).

We decide that **a revision is a partial proposal, and every write it makes is
guarded by the fingerprint of the file the user approved**: `codetour
revise-tour` takes a document that describes only what changes — `title`,
`description`, `updateSteps` (the whole step at a current index),
`insertSteps` (full steps, each optionally after a current index) and
`removeSteps` (current indices) — merges it over the raw Tour, validates the
merged result exactly as a creation would, and writes it atomically.

**Everything the proposal does not describe is preserved.** The merge reads the
current file as an untrusted document and replaces only the fields the proposal
names, so `ref`, `baseRef`, `isPrimary`, `nextTour`, `when`, `$schema` and any
field this version does not know survive byte for byte, in their current order.
The same rule holds inside the step list: a step the proposal did not name keeps
the exact document the file holds, so revising one step of a Changes Tour leaves
every other step byte-identical — including the `display: "diff"`, `file` and
`baseFile` decoration the creation applied, which is re-applied only to the steps
the proposal supplied. US11 of spec #359 is this rule: a user asking about one
step gets one step changed.

**`--dry-run` returns a SHA-256 fingerprint, and a write requires it.** The
preview validates the merged Tour, writes nothing, and reports the SHA-256 of the
exact bytes of the current file next to the warnings a creation would report. A
write carries that value back; the CLI re-reads the file immediately before
persisting and refuses with `STALE_TOUR`, writing nothing, when the fingerprint
no longer matches. Without a fingerprint a write is a usage error (exit 2), so no
caller can overwrite a file it never read. The approval the user gave is of a
specific preview, and the fingerprint is what makes "this preview" mean
something.

**The journal records `action: revised`.** A revision appends the same creation
journal record as a creation (`<workspace>/.tours/.log/creations/`), with
`action: "revised"` where a creation writes `"created"`. Readers accept a record
without the field as `"created"`, because every writer of that era only created
Tours, so the response summary states which Tours the response created and which
it modified without reading anything new. The `kind` is inferred from the Tour
itself (`changes` when it carries a `baseRef` or a `ref`, `project` otherwise).

**Why a partial proposal and not a whole Tour.** A whole-document round trip
cannot distinguish "the user did not ask about this field" from "the user asked
to drop it", so a revision would either delete what the skill does not know or
need the skill to echo a document it cannot fully interpret. A partial document
also keeps the correction cycle short: a refusal names the index or field that is
wrong, and the agent corrects one entry instead of rebuilding a Tour.

**Why the revision keeps its own validation instead of reusing creation.** The
stored comparison is the Tour's, not the current HEAD's: a revision validates a
Changes Tour against the commit the file already names (anchors, renames between
`baseRef` and `ref`, `display: "diff"` decoration) and does not require `ref` to
equal HEAD, because editing an existing Tour must not invalidate it. Every other
rule — structural step rules, Mermaid, images, orientation and step-count
warnings, workspace confinement, atomic write — is the creation's own code, so the
two paths cannot drift.

**Considered and rejected.** Letting the agent patch the file directly (no
validation, no confinement, no journal); requiring the whole merged Tour in the
proposal (loses unknown fields, and a round trip through an agent's context is
where a Tour gets silently rewritten); locking the file for the duration of the
approval (a lock cannot span a human conversation, and a stale write is what the
fingerprint detects); a `--force` that skips the fingerprint (the one thing the
flag exists to prevent); revising in place without a preview (spec #359 makes the
user's approval of a preview the condition of every write).

**Superseded.** Nothing: ADR 0038 keeps the creation commands and the journal,
and this decision adds a writer beside them rather than replacing one.
