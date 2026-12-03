# The terminal Tour reader view model

The terminal Tour reader is a reading module behind one interface: every
interaction — navigating to a Tour Step, asking a Tour Step Conversation
question, toggling the Step Narration voice, pressing one key, resizing the
terminal — yields a **view model**, a structured snapshot of the logical
reading state. The view model carries no DOM, no terminal cells and no
processes. A rendering adapter paints it: TermDOM today
(`src/cli/terminal.ts`), any other terminal surface tomorrow. This document is
the contract between the two sides, so a future host-adapter author can paint
the reader on another Playback Surface without re-deriving the reading
semantics (spec #93, story 15).

The module lives in `src/cli/reader/`:

- `reader.ts` — the reading state machine (`createReader`, the `TourReader`
  interface).
- `viewModel.ts` — the view-model types this document describes.
- `readerInput.ts` — the pure key translation the adapter reuses.
- `statusLine.ts` — the status line as pure data.
- `narrationPolicy.ts` — the Step Narration policy (ADR 0026).
- `conversation.ts` — the Tour Step Conversation orchestration (ADR 0023).
- `collaborators.ts` — the injected collaborators.

The visual contract is frozen by ADR 0022 (alternate screen, Step-box
scrolling), ADR 0023 (right-hand conversation panel), ADR 0024 (palette) and
ADR 0025 (layout); the narration policy by ADR 0026. The view model exposes
their behavior, not their pixels.

## The reading interface

`createReader(options)` returns a `TourReader`. The adapter calls it; the
reader never calls the adapter. An `onViewChange` callback is the reader's only
outbound signal — fired after every view-model change the adapter must paint.

- `open(): Promise<void>` — the initial render, or the empty-Tour
  presentation when the Tour has no Step.
- `navigateTo(step): ReaderViewModel` — move the navigation target. The
  target changes synchronously; the display commits when the (versioned)
  render lands.
- `pressKey(event): ReaderViewModel` — handle one key input, ask-mode capture
  included.
- `wouldConsume(event): boolean` — whether the reader consumes the key: the
  adapter asks before its preventDefault and forwards only consumed keys
  to `pressKey`. Both run the same reader-side translation, once.
- `resize(columns, rows): ReaderViewModel` — a geometry change: re-render and
  restore the clamped scroll offset.
- `toggleVoice(): ReaderViewModel` — the unmodified-`v` voice toggle.
- `ask(question): Promise<void>` — ask the active Step's question; one answer
  is in flight at a time.
- `onExtentsMeasured(extents)` — the adapter's report of its measured
  scroller geometry, after each paint (see "Scroll and resize semantics").
- `close(): Promise<void>` — the session is over: ignore every further input
  and release the collaborators. `getState()` still works afterwards.
- `getState(): ReaderViewModel` — the current view model, cheap and pure.

Every method returns (or leaves current) the same logical view model; the
adapter repaints from `getState()` whenever `onViewChange` fires.

## Collaborators

The reader owns reading behavior only; everything environmental is injected
from the composition root (`runTerminalTour` in `src/cli/terminal.ts`):

- **Narration controller** (`NarrationController`, `src/cli/narration/`): the
  Step Narration engine seam — the entry point composes it over the
  platform's system speech and hands the controller to the reader. The
  enabled state, the cut and replace of utterances and the generation race
  protection live in the controller; the reader keeps only the policy
  (ADR 0026).
- **Conversation responder** (`ConversationResponder`): the agent answering
  Tour Step Conversation questions, adapted from the Step Chat support
  seams. It also exposes the model selector the answering agent announces
  (`model()`) and the request that changes it (`selectModel()`), which the
  model picker consumes (ADR 0036). Absent by design: the reader stays fully
  usable without an agent.
- **Description renderer** (`DescriptionRenderer`): renders one Step's
  description to sanitized terminal HTML at a given text width. Async — the
  await that makes renders versioned.
- **Step context resolver** and **commit file reader**: the code, diff and
  grounding context of a Step.

## View-model fields

`ReaderViewModel` (in `viewModel.ts`, the authoritative type) groups into:

**Reading state**

- `currentStep` — the navigation target, synchronous, changes at the
  keypress. `displayedStep` — the Step a committed render actually displays;
  `-1` until the first render lands. `rendering` — a render is still in
  flight for the target. `finished` — `close()` ran; every further input is
  ignored.

**Painted Step content** (the content of the last committed render; a failed
or superseded render changes nothing here)

- `tourTitle` — untruncated; the adapter fits it to `layout.titleWidth`.
- `codeProvenance` — the Code Provenance label the adapter paints next to
  the title (ADR 0043, ticket #390): `Current code`, `Snapshot <sha>`,
  `Comparison <base> → <sha>`, `Embedded content`, `Local changes` or
  `Code unavailable (<ref> inaccessible)`. One derivation for every reader
  lives in `src/core/codeProvenance.ts`; the adapter joins it to the fitted
  title and never re-spells it.
- `stepCount` — the reading position as numbers: the displayed Step's
  `index` (0-based) and the Tour's `count`. The adapter formats the
  `"step n/N"` counter — `"step 0/0"` for a Tour without steps.
- `emptyMessage` — set only on the empty paths; painted instead of a Step.
  Both paths carry the same frozen text, `"Tour has no steps. Press q to quit."`.
- `anchor` — the Step's anchor, carried structured: its untruncated `target`
  (path or URI, line included) and the `diff` flag whose `" · diff"` suffix
  the adapter derives when painting. A long path is tailed by the adapter.
- `stepTitle` — the Step's title or its `"Step n"` fallback.
- `descriptionHtml` — the sanitized, terminal-rendered description HTML.

**Rail** (`rail`, `railVisible`) — the window of Steps around the displayed
Step, each item with its index, untruncated title and active flag, plus
`before`/`after` markers for the rows hidden outside the window (one `⋮` row
each in the adapter). `railVisible` is false below the 100-column threshold;
the rail is a position indicator, never a navigator (ADR 0025).

**Source section** (`source`, undefined for `"none"`/`"directory"` contexts)
— `kind` (`"code"` | `"diff"` | `"unavailable"`), the head `label` with its
base/head parenthetical already stripped, the `tag` (`"n/a"` when
unavailable), and the raw unwrapped `lines`. Wrapping and diff row coloring
are painting.

**Tour Step Conversation** (`conversation`) — the panel title, the
`capturedProvenance` captured when the conversation opened (`"Context:
Snapshot abc1234, captured at 10:42"`, absent until the first question
captures it; like `meta`, a preformatted display fragment the panel head
paints verbatim and never recomputes), its `meta`
(`"no agent"`, `"ready"` or `"n exchanges"` — a display fragment the panel
head paints verbatim; restructuring it would churn the paint layer
disproportionately, a stated decision), `hasResponder`, `agent` — the agent
answering the panel as a `StepChatAgentIdentity | undefined`: the Agent
Profile name, its effective `model` when the agent announces one, and
`effective`, false until a session handshake confirmed the profile — the
active Step's `suggestions` in order (keys 1-9 ask them), the Step's
`exchanges` (`StepConversationExchange`, raw and unpainted from the shared
store of ADR 0027: question, streamed `answer`, the latest `activity`
line, the `toolUses` keyed by call, and the
`pending`/`interrupted`/`failed` flags), and `responding` while the Step's
answer streams — `q`/Escape interrupt it and only a second press quits. The
exchange lifecycle (store, blocking, history, interruption, failure wording)
lives in `src/agent/stepConversations.ts`; the adapter paints the role line from
`agentIdentityLabel` — the agent in the reader's lowercase chrome, its model
when known, and `(effective)` or `(preselected)` — the tool lines
(`⚙ refused kind: title`), the activity line, the answer states (streaming
plain text, settled Markdown, `failed` as the error class, an interrupted
answer keeps its streamed part plus an "Answer interrupted." line).

**Composer** (`composer`) — `mode` (`"idle"`, `"asking"`, `"responding"`,
`"unavailable"` without an agent), the full `draft`, the exact `hint` line,
and the `prompt` notices before fitting — the idle, responding and
unavailable texts; empty while asking, where the adapter paints the draft
with its `▌` caret, tailed so the caret stays visible. The caret and its
truncation are painting: the view model never carries them.

**Model picker** (`picker`, `undefined` while it is closed) — the overlay the
unmodified `m` opens (ADR 0036, ticket #266): a `title`, the announced `items`
in the agent's order, each with its `label` and an `effective` flag for the
Effective Model the agent confirms, the highlighted `selected` row (`-1` when
there is nothing to choose; it is clamped against the announced list, and
`Enter` accepts that same clamped row), the exact `hint` line, and a `notice`
for an agent that announces no model — `"agent-managed model"` once a
handshake confirmed the agent, the fact that it has not announced its models
yet before that. The list is read live from the responder, so a notice
disappears the moment a session announces values. The overlay, its rows and
its highlight are painting: one overlay above the status line, palette tokens
only, no new cell budget in `layout` (ADR 0025 stays untouched).

**Status line** (`status`) — see the next section.

**Step Narration** (`narration`) — `enabled`, `speaking`, `warning`, the
index of the Step the voice last spoke (`lastNarratedStep`, `-1` when none),
and `pendingNarration`: a navigation wants narration and it defers until its
Step is the displayed one. The voice is off by default; a single unmodified
`v` toggles it; the previous speech is cut at the navigation keypress;
narration commits only for the Step a render actually displays — a re-render
or a failed render never speaks; an engine failure surfaces as the
nonblocking `warning` and clears on the next handed utterance (ADR 0026).

**Scroll** (`scroll`) — see "Scroll and resize semantics".

**Layout and rows** — `layout`, the pure cell budget from
`src/cli/terminalLayout.ts` (columns, rail/conversation/text/code/title/composer
widths, the status line's `statusRightWidth`, `compactHints`), and `rows`,
the terminal height. One geometry input for the adapter's truncation
decisions; the view model never carries terminal cells.

**Fatal** (`fatal`) — the render error that ended the session, when one
occurred: its verbatim `message` and its `name`, the typed error's class
name (e.g. `TerminalStepRenderError`) — the boundary is DOM-free, so the
identity crosses as a string. The adapter restores the screen, repaints
the previous view model, then prints the message after the restore
(ADR 0022).

## Status line segments and precedence

`status.mode` is `"ASK"` while the ask prompt owns the keyboard, `"WAIT"`
while an answer streams, `"READ"` otherwise; ask mode wins the chip.
`status.hints` is the exact key-hint string — ask mode replaces it with
`" enter send · esc cancel"` — with the compact variant below 120 columns.
The `c clear` hint appears while the reader holds at least one exchange, and
the `m model`/`h agent` hints yield while an answer streams: the key map, not
the engine, decides what the reading surface offers, and the engine alone
decides that a change asked mid-answer is ignored.

`status.rightSegments` is ordered by fixed precedence; index 0 always
survives truncation:

1. `VOICE ON` / `VOICE OFF` — always present.
2. The narration `warning` (`"Narration failed: …"`), while one is current.
3. The agent answering, when an agent is installed: `agentIdentityLabel`, the
   Agent Profile in the reader's lowercase chrome followed by its model when
   the agent announces one, then `(effective)` once a session handshake
   confirmed it or `(preselected)` before — e.g. `copilot · gpt-5 (effective)`
   or `vibe (preselected)`.
4. The model warning (`"model: … refused"`), while one is current: the last
   model change the agent did not adopt (ADR 0036). It sits beside the Agent
   Profile it is about, before the exchange count.
5. The exchange count (`"n exchanges"`), when nonzero.

The adapter joins the segments with `" · "` and fits them into
`layout.statusRightWidth` — the layout module computes the budget: the mode
chip and key hints consume their width first (72 columns spelled out, 48
compact), and the right side, which yields first, never drops below 30
columns — cutting from the right. The reader emits the segments; only the
join and cut are painting.

## Key inputs

The adapter maps its key events to `ReaderKeyEvent` (`key`, `ctrl`, `meta`,
`alt`) and asks `wouldConsume` first: an unhandled key is passed through
to the host untouched (no preventDefault), a consumed one is forwarded to
`pressKey`. The pure `translateKey` behind both runs reader-side, once —
the adapter never reassembles the key state from the view model.

In ask mode the prompt owns the keyboard: every printable key appends to the
draft, `Enter` submits the trimmed question, `Escape` cancels, `Backspace`
deletes. In reading mode:

- `←`/`p` previous Step, `→`/`n` next Step (clamped at the boundaries);
- `v` or `V` toggles the voice — only unmodified: Ctrl+V, Cmd+V and Alt+V
  are not the narration shortcut;
- `j`/`↓` scroll one row down, `k`/`↑` one row up, `PgDn`/Space one screenful
  down, `PgUp` one screenful up;
- `a` enters ask mode when an agent is installed and no answer streams;
- `m` opens the model picker when the responder accepts a model change and no
  answer streams — see below;
- `c` clears every conversation of the reader, exactly like the web reader's
  **Clear** button: the histories are forgotten and the ACP session that
  answers is released, so the next question opens a fresh one with the whole
  Step Context and no history. Only the unmodified key is the command, and it
  stays terminal-owned while the reader holds no conversation;
- digits `1`-`9` ask the matching suggested question of the active Step,
  ignored while an answer streams;
- `q` (or `Escape`) interrupts the Step's answer in flight while one
  streams (ADR 0027), and quits the reader otherwise.

While the model picker is open it owns every unmodified key (ADR 0036): `↓`/`j`
and `↑`/`k` move the highlight, `Enter` accepts, `Escape`, `q` or `m` cancel, and
any other key changes nothing — no reading key fires underneath the overlay.
Modified combinations stay unhandled, so Ctrl+C still reaches the terminal.

## Scroll and resize semantics

The reader owns the scroll state; the adapter applies the offsets and
measures the geometry. `scroll` carries the Step-box position
(`stepScrollTop`), its viewport and content heights
(`stepViewportRows`/`stepContentRows`), and the conversation panel's
position and extents (`conversationScrollTop`/`conversationViewportRows`/`conversationContentRows`).
The panel pins to its bottom after every conversation paint and streaming delta —
unconditionally, for the whole session: the offset is module state, settled
against the reported extents.

The protocol, per paint:

1. The adapter paints the view model.
2. It reports the measured geometry through `onExtentsMeasured` — the
   Step-box `stepViewportRows`/`stepContentRows` are required; the panel's
   `conversationViewportRows`/`conversationContentRows` are optional and, when absent,
   leave the panel's scroll state untouched.
3. The reader clamps its offsets against the fresh extents (a pinned panel
   sits at its bottom; a shrunk Step box clamps its offset inside it) and
   the adapter applies the offsets from the returned view model.

Scroll keys move `stepScrollTop` by one row or one screenful, clamped to
`[0, stepContentRows - stepViewportRows]`. Every committed Step render
paints from the top again — except a resize render, which restores the
offset the resize saved, clamped against the new extents. A resize to the
same geometry repaints nothing. The adapter debounces its resize events
(100 ms in TermDOM) and calls `resize` with the new geometry.

An adapter that cannot measure rows in the reader's units should report its
own units consistently; the offsets are unit-agnostic, only the clamp and
the page arithmetic consume them.

## What stays a painting decision

Truncation (`fit`/`tail`), line wrapping, diff row coloring, the `▌` caret,
the rail `⋮` markers, the `… answering` pending placeholder, all CSS and
DOM construction, and the alternate-screen takeover and restore. The view
model deliberately excludes: terminal cell grids, DOM nodes, process
handles, internal version counters, and truncated strings — the adapter
truncates using the budgets in `layout`.

## Testing against the contract

The reader's tests (`src/cli/reader/reader.test.ts`,
`src/cli/reader/readerNarration.test.ts`) drive this interface in-process —
fakes at the collaborator seams, assertions on the view model — with no
PTY, no VT decoder and no terminal. An adapter stays thin and paint-only;
its correctness is a manual read on a real terminal. A regression in the
reader reports a view-model diff, readable from the failure message alone.
