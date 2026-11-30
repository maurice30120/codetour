---
name: codetour-write
description: Create a CodeTour or revise an existing Tour from a request, with an explicit preview and approval before a revision is written. Use when the user asks to create, change, extend, fix, translate or review with a Tour.
user-invocable: true
---

# CodeTour write

Create a new Tour or revise an existing one with the CodeTour CLI. A creation
uses the existing creation commands; a revision uses `codetour revise-tour`,
which previews first and writes only after the user approves the exact preview.
This skill never writes a `.tour` file itself.

`<cli>` is the `codetour-cli` argument when the host passes one (Pi), and
`codetour` from `PATH` otherwise (Copilot).

## Arguments

- `request=...` — the user's words (Pi). In Copilot, the request is the skill
  invocation text. An empty request means: ask what to create or change.
- `codetour-cli=[...]` — a JSON array of argv words for the installed CLI (Pi).
  Run exactly those words; without it, `<cli>` is `codetour`.

## 1. Decide: create or revise

Honour what the user already said. Ask in free text, in the user's language,
only when the request does not say:

- **Create** — a new Tour ("explique ce dépôt", "review my branch", "un tour
  critique de la branche").
- **Revise** — a change to a Tour that exists ("ajoute une étape", "corrige
  l'étape 3", "traduis le tour en anglais").

If it is still ambiguous, ask once: create a new Tour, or change an existing
one? Stop without writing when the user cancels.

A "tour critique" is a **Changes Tour** with `reviewMode: "critical"`.

On a non-interactive host (no way to ask a question or to approve a preview),
create only when the request is complete; always refuse a revision, because a
revision needs the user's approval of a preview.

## 2. Create a Tour

For a creation, read and follow
[the generation skill](../codetour-generate/SKILL.md) and the reference module
of its path. The generation rules, the proposal shape, the anchors, the Mermaid
and workspace rules are exactly the same; this skill adds nothing to them.

Resolve only what is missing, once, in free text and in the user's language:
the type (Project Tour or Changes Tour), and for a Changes Tour the review mode
(neutral or critical). Never choose a default in silence.

Create the Tour with `create-project-tour` or `create-changes-tour`, then
report its title and path. Do not open a reader and do not ask how to open it:
create, announce, and stop.

## 3. Revise an existing Tour

### 3.1 Identify the Tour

List the workspace Tours at the workspace root:

```sh
<cli> --internal-list-tours
```

The JSON array names each Tour's `title` and discovered `id`. Use the Tour the
user named; if the request does not identify one and several exist, show the
titles in free text and ask which one. If none exists, say so and offer to
create one instead.

Read the Tour file itself before changing it (the `id` is a `file://` URL; the
Tour is the corresponding `.tour` file). A revision keeps the Tour's original
language unless the user explicitly asks for a translation.

### 3.2 Build the partial proposal

Send only what changes:

```json
{
  "title": "new title (optional)",
  "description": "new description (optional)",
  "updateSteps": [
    { "index": 2, "title": "…", "description": "…", "file": "…", "line": 12 }
  ],
  "insertSteps": [
    { "after": 2, "title": "…", "description": "…" }
  ],
  "removeSteps": [4]
}
```

- `title` and `description` replace the current values when present.
- `updateSteps` replaces the whole step at `index` (an index of the Tour as it
  is now). Copy the current step and change only the fields the user asked
  about; a field you omit disappears, so copy it when it must stay.
- `insertSteps` adds full new steps; `after` is a current index, `-1` inserts at
  the start, and omitting `after` appends.
- `removeSteps` removes current indices.
- Every other field and every untouched step is preserved by the CLI
  (`ref`, `baseRef`, `isPrimary`, `nextTour`, `when`, and fields this version
  does not know). Do not restate them.
- A step keeps the creation rules: `description`, optional `title`,
  `questions`, at most one anchor (`file` with `line` or `pattern`, `directory`,
  `selection`, `display` with `baseFile`).
- A critical Changes Tour reports only problems actually visible in the code;
  never invent a finding to fill a step.
- Never translate, rewrite or reformat a step the user did not ask to change.

### 3.3 Preview and approval

Run the preview first, from the workspace root:

```sh
<cli> revise-tour --workspace "<absolute workspace root>" --tour "<id or .tour path>" --proposal - --dry-run
```

The success document carries the current file's `fingerprint`. Show a short
preview of **only the changes**: the steps added, removed or rewritten, and
each changed title or description. Do not dump the whole Tour. Write nothing
yet.

Wait for an explicit approval. On refusal, or on a request for another version,
change the proposal and preview again. Never write without an approval of the
preview that was shown.

### 3.4 Write after approval

After the approval, run the same command without `--dry-run`, with the
fingerprint the preview returned:

```sh
<cli> revise-tour --workspace "<absolute workspace root>" --tour "<id or .tour path>" --proposal - --fingerprint "<fingerprint>"
```

- Exit `0`: the Tour was revised. Report its title, its path, and which steps
  changed. Do not open it.
- `STALE_TOUR` (exit `1`): the file changed between the preview and the
  approval. Nothing was written. Tell the user, read the Tour again, and build
  and show a new preview; never reuse the old approval.
- Any other refusal (exit `1`): nothing was written. Fix every `issues` entry
  and preview again. Do not lower the Tour's quality to get past validation.
- Exit `2`: the command line or the proposal file was unusable. Report the
  diagnostic; do not retry blindly.

## 4. Report

Name the Tours this response created or modified, with their title and path.
For a revision, say "modified" and name the steps that changed. Never replace a
Tour with a step list, an excerpt or a prose summary.

## When the CLI cannot run

If the CLI is missing, say so, recommend `<cli> --install copilot` or
`<cli> --install pi` to reinstall the integration, and stop. A text answer is
not a Tour.
