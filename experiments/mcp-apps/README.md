# CodeTour MCP Apps spike — #457

The combined Zed, MCP App and ACP server branch is documented in
[INTEGRATION.md](INTEGRATION.md), including source branches, merge decisions,
cross-interface navigation and validation results.

**Single-interface contract:** this MCP App bundle is the only graphical CodeTour UI to develop for VS Code, browser Hosts and future Zed support. There will be **no bespoke CodeTour Web frontend**; the Web case uses an unmodified, generic MCP Apps Host such as the official `basic-host`. A normal browser is not itself an MCP Apps Host.

This is a **separate experiment** based on the ongoing Zed ACP port (#428, #446).
It does **not** modify the ACP agent, launch Zed, implement a WebView in Zed,
or claim Zed supports MCP Apps. No GPUI widget is introduced.

## Scope of this initial commit

- One standard MCP Apps UI resource: `ui://codetour/reader`.
- One app-only opening tool: `show_codetour`, declared with `visibility:
  ["app"]` and `entrypoints: [{ "type": "global" }, { "type": "thread" }]`
  (ticket #460, spec #457 decision 2). The model neither sees nor calls it:
  the reader opens on an explicit **user action** from the Host's own UI —
  globally (app list) or inside a thread — with no arguments. ACP never forces
  an opening; no ACP code path references this server or its tools.
- **Minimal opening result** (ticket #461, spec #457 decision 2): `show_codetour`
  answers with a short text acknowledgement carrying no reading data — its only
  `structuredContent` is the opaque `sessionId` handle the View presents back on
  every call (ticket #464). Even where a Host exposes the opening tool to the
  model, the result carries nothing graphical to re-inject into a later model
  message.
- **The View fetches its own data** (ticket #461): two app-only, read-only
  tools carry the reading, called directly by the View without spending LLM
  tokens — `codetour_reading` (presenting the explicit `sessionId` the opening
  issued; the server never infers a reader from the thread, ticket #464) for
  the View's own fetch on open, and `codetour_step` for previous/next and
  selectors.
- Experimental, **default-off** fallback (ticket #463, spec #457 decision 4):
  `CODETOUR_EXPERIMENTAL_MODEL_OPENING=1` in the server environment exposes
  **only** `show_codetour` to the model (`visibility: ["model", "app"]`);
  `codetour_step` and `codetour_reading` stay app-only, and the Entrypoints and
  resource are unchanged. Any value other than exactly `"1"` keeps the default.
  The absent-direct-opening evidence and the cost are documented in VSCODE.md;
  the fallback does **not** validate model-free opening. Ticket #461's minimal
  opening result applies here too: even model-called, `show_codetour` leaks no
  reading data — only the opaque `sessionId` the View presents back.
- One app-only, read-only tool for navigation: `codetour_step`, called directly
  by the View for previous/next and selectors without spending LLM tokens.
- One app-only, read-only tool for the View's own data fetch: `codetour_reading`
  (ticket #461, spec #457 decision 2), through which the View retrieves the
  reading itself — the opening result carries no reading data.
- One shared reading-session authority (ticket #464, spec #457 decision 5):
  `src/cli/readingSession.ts` holds the session, the canonical Tour Workspace
  (ADR 0037), the Tour, the Tour Step and the selection revision — the same
  manager the ACP façade reads, so a selection made through one interface is
  the selection the other reads. Association is **explicit**: `show_codetour`
  issues a `sessionId` the View presents on every `codetour_reading` /
  `codetour_step` call and when reopening; an identity the server does not hold
  is refused, and nothing is inferred from the thread an Entrypoint opened in.
  Two concurrent views hold two isolated sessions; a response that settled
  against an older revision cannot overwrite the latest selection; reopening
  with the same identity restores only a still-valid selection of that same
  session, and a new opening without an identity starts isolated.
- **Displayed-revision actions and technical release (review sync):** Ask,
  Stop, Annotate and Analyze capture the painted `sessionId` and `revision`.
  The server restores that identity and runs `conversation.select` for boundary
  cleanup, then refuses a stale revision before any prompt, comment write,
  analysis or stop. Navigation/refresh and conversation responses have separate
  ordering guards, and a late opening/reading response cannot replace a newer
  Host-delivered identity. View teardown calls app-only `codetour_release`:
  it releases the technical reader and agent processes but retains the
  ReadingSession and selection for same-identity restoration. Explicit
  `codetour_close` remains the separate action that also disposes the
  ReadingSession. Action buttons derive their disabled state from the current
  operation and the engine's `responding` flag, so Stop re-enables Analyze only
  when no answer is genuinely in flight.
- The actual CodeTour workspace discovery (`discoverWorkspaceTours`), titles
  (`stepTitle`) and shared description renderer are reused, **not copied**.
- Step descriptions render as **rich Markdown** — headings, lists, links, code
  blocks and embedded images (ticket #466). The server prepares the Markdown
  with `renderStepDescriptionMarkdown` and converts it through the one shared
  ADR 0007 pipeline (`renderMarkdownToHtml` in `src/player/markdown.ts`), so the
  bundle receives sanitized HTML and never instantiates its own Markdown engine
  or sanitizer. Local images arrive inlined as `data:` URIs; an unavailable
  image becomes the shared compact warning and leaves the text and navigation
  usable. Mermaid fences are drawn by the shared description renderer in its
  default rasterized mode (ADR 0045, amended for this surface by ticket #467):
  the bundle has no Mermaid runtime of its own and its CSP forbids fetching
  one, so — like the web reader and the static export — it receives each
  captioned fence as a sanitized SVG `data:` URI through the same ADR 0007
  pipeline. The bundle adds zoom, pan and reset controls over that image
  (pure view-state module `diagramView.ts`, unit-tested; no diagram source is
  re-rendered client-side). An invalid fence shows the shared compact warning
  inline without blocking the description or navigation, and a hostile fence
  is neutralized by the renderer's strict mode plus `sanitizeSvg` beneath the
  bundle CSP.
- **Explicit Tour Step questions are implemented** (ticket #465, spec #457
  decision 6): four app-only tools — `codetour_ask` (an explicit question
  about the selected Step), `codetour_stop` (stop the answer in flight),
  `codetour_release` (View teardown's technical release) and `codetour_close`
  (explicit ReadingSession disposal). Ask and Stop are driven by the View's own
  question box, release by its teardown, and close remains an explicit disposal
  contract — never by the model and never automatically. They reuse the
  shared `StepConversations` engine (`src/agent/stepConversations.ts`, ADR
  0027/0042) through a per-reading-session composition
  (`src/cli/mcpApp/conversation.ts`) over the real Agent Controller: the
  first question of a Step opens the reader's one technical ACP session with
  the Step Context — full description, code window or diff, Code Provenance
  and the Step's completed exchanges in order (ADR 0043, via the one shared
  `buildStepQuestionGrounding` every reader uses) — and every later question
  on that Step sends only the question. Changing Step or Tour, a stop, an
  error, release or close releases the technical session and its child process;
  release retains the ReadingSession and selection, while explicit close also
  disposes that ReadingSession. Interrupted and failed exchanges never enter
  the history a later session replays; a
  late answer carries the revision it was captured at, so the View ignores it
  rather than painting it over the Step the reader moved to. Readings carry
  the selected Step's conversation, so a return to a visited Step finds its
  exchanges. Navigation itself stays model-free: opening and walking the Tour
  start no probe, no agent and no process, and no context is sent unless the
  reader asks. The ACP façade gained the same close release on `session/close`
  (its `StepConversation` port grew an optional `close`).
- **The answering agent can be chosen explicitly** (spec #457 follow-up to
  #465): one app-only tool — `codetour_agent` — driven by the View's own
  agent picker, never by the model and never automatically. Called with no
  name it opens the picker on that explicit action and returns the Agent
  Controller's own catalogue state (every profile in rank order with its
  probed availability, detail and selected flag — no profile name is
  hardcoded anywhere in the path, and a failing profile stays visible through
  its detail); called with a name it makes that profile answer from now on,
  calling both `AgentController.chooseAgent` and `StepConversations.agentChanged`
  so the old agent's process dies and the next question opens on the chosen
  agent with the Step Context and the completed history exactly once (ADR
  0042). A name the catalogue refuses — unknown, not installed — a choice
  that changes nothing, or one made while an answer streams, changes nothing
  and is reported as such, never as a success. Reading and navigation never
  fetch the picker, so they start no probe and no agent.
- **Review comments are implemented** (ticket #469): three app-only tools —
  `codetour_review_comments` (list the selected Step's comments),
  `codetour_review_comment` (annotate the displayed code or diff) and
  `codetour_review_ask` (the explicit action that sends the selected comments
  for analysis) — driven by the View's own review section, never by the model
  and never automatically. Annotate and Analyze present the displayed revision;
  a stale request is refused before it can attach to or analyze another Step.
  Comments are created and reread through the Core
  retention (`src/core/reviewComments.ts`) under the workspace's own Git
  directory beside the Step Diff Link mirror (ADR 0048), so they survive the
  reopening of the reader and two workspaces never mix theirs; each attaches
  to the target the reading displays — the Step's file, the reader's line or
  the resolved Tour Anchor line, and the comparison a diff Step shows. Reading
  and writing comments start no probe, agent or model call; only the explicit
  analysis action sends anything, through the shared #465
  conversation composition, which grounds the demand in the same Step Context
  the reading displays (ADR 0043, via the one shared
  `buildReviewAnalysisDemand` and `buildStepQuestionGrounding`). A failed or
  interrupted analysis touches the conversation, never the retained comments,
  and never enters the history a later analysis replays (ADR 0042).
- Code reading **is** implemented (ticket #468): the target, the Tour Anchor,
  the Code Provenance, the shared Step Context code preview or complete diff,
  and the Step Diff Link all come from the production seams
  (`resolveReadonlyStepContext`, `describeDisplayedStep`, `stepDiffLinkData`,
  `hostFileUrl`), not from a parallel reader. Opening a target uses the declared
  per-surface Editor Adapter when one exists (ADR 0056), and otherwise preserves
  the Host's link adapter and states the limit.
- Tool data reaches the UI through `structuredContent` on the app-only data
  tools (`codetour_reading`, `codetour_step`), each with a short
  fallback `content` message for clients that do not support MCP Apps. The
  opening result's `structuredContent` carries only the opaque `sessionId`, no
  reading data (tickets #461/#464). The step carries
  both the prepared Markdown (`description`, the text fallback) and the
  sanitized HTML (`descriptionHtml`) the bundle renders.
- **Graphical-context isolation** (ticket #461, spec #457 decision 3): the
  graphical reader server is excluded from the MCP server configurations
  relayed to ACP agents, and every other server is preserved. The guard lives
  in `codetour-agent-management` (`src/mcpServerGuard.ts`) and is applied at
  the ACP `session/new` relay seam and at the ACP façade's receipt of a Host's
  configuration. Reading navigation launches no agent and sends no prompt — no
  model call and no automatic context update.
- The served UI is a single bundled HTML file, and no outbound connections are
  needed by its iframe. Its own Content-Security-Policy denies everything by
  default (`default-src 'none'`), allows images from `data:` URIs only, and
  runs its single inlined module script under a fresh per-read nonce stamped by
  the server — no `script-src 'unsafe-inline'`, so inline event-handler
  attributes stay blocked by the policy itself, beneath the shared sanitizer
  (ticket #466).

## Shipped entry and this harness (ticket #471)

The server and the UI sources are **production code** in `src/cli/mcpApp/`
(`server.ts`, `serve.ts`, `ui.ts`, `editorAdapter.ts`, `openTarget.ts`, `diagramView.ts`, `mcp-app.html`): the
standalone CLI archive
ships them behind `codetour mcp-app serve` (`--stdio` or loopback-only
`--http`), with the single-file UI as `dist/mcp-app.html` next to the CLI
bundle, so an installed archive needs no development checkout. This experiment
directory is now a thin development harness around that same server —
`server.ts` here only injects the UI bundle this directory's own build
produces, and `main.ts` remains the `tsx` development entry. There is one
server, not a parallel reader. See `src/cli/standalone-distribution.md` for the
shipped contract and `USER-GUIDE.md` for the installed-CLI usage.

## Reading code and diffs (ticket #468)

`codetour_step` projects each selected Step with the facts every reader shares:

- `step.target` / `step.line`: the cible and the Tour Anchor, spelled by
  `describeDisplayedStep` with the anchor line the shared resolution settled
  on (a clamped anchor shows the line actually used).
- `step.provenance`: the Code Provenance of the displayed version — current
  code, local changes, snapshot, comparison, embedded content or unavailable.
- `step.note`: the anchor diagnostic of a readable target, or the note of an
  action only VS Code can run. The description is always rendered with it.
- `step.code`: the shared Step Context resolution — `kind` `code` (the numbered
  preview around the Tour Anchor), `diff` (the complete unified diff of the
  comparison) or `unavailable` (the diagnostic; no text, never a substituted
  version). Invalid anchors and unavailable code keep the description visible.
- `step.diffLink`: the Step Diff Link facts of a Step that declares a
  comparison, from `stepDiffLinkData` — the same decision the ACP block renders
  (ADR 0048): the label naming the file and both commits, the Host file URLs of
  the two materialised snapshot sides, which side a creation or deletion leaves
  empty, and the native-diff command. Both sides are the persisted commits'
  bytes (ADR 0018), materialised under the workspace's Git directory; local
  worktree modifications never leak into the reading, and an inaccessible
  commit is reported as unavailable, never substituted (ADR 0043).
- `step.targetUrl`: the Host file URL of an existing workspace file target,
  its anchor line travelling as the `#L<line>` fragment. Absent for a missing
  file, a non-file URI, a directory or a view — the UI states that limit
  instead of naming a substituted target. The URL names the workspace file (as
  the ADR 0050 follow location does); the provenance beside it states which
  version this reader displays.

The Tour's refs are frozen once per workspace and Tour, as the ACP façade
freezes them (ADR 0043): a branch or tag resolves to the commit it pointed at
when the reading first touched the Tour.

The UI renders the provenance, note, code and Step Diff Link sections as text
(`textContent`, never interpolated HTML — the code is untrusted too); the
description renders as the sanitized HTML of the shared ADR 0007 pipeline
(ticket #466). Without an Editor Adapter, opening a target or diff side keeps
the Host's `ui/open-link` adapter (`app.openLink`) when the Host advertised the
`openLinks` capability; when it did not, or refuses, the UI states the limit and
shows the URL.

Every reading above runs with **no LLM call**: `codetour_step` is app-only
(`_meta.ui.visibility: ["app"]`) and read-only, and the contract suite drives
the whole flow with the official MCP client and no model.

## Editor opening (ADR 0056)

- A VS Code surface declares `CODETOUR_EDITOR_ADAPTER` in trusted Host configuration: a `vscode-cli` command and args ending in `--goto`. `codetour host setup vscode` displays and writes that declaration (`code` by default; `CODETOUR_VSCODE_CLI` selects Insiders or an absolute path). See [VSCODE.md](VSCODE.md) for the exact JSON and the conflict behavior of older entries.
- The reading advertises only `editorOpen: true`. Target, arrival and base buttons call the app-only `codetour_open` port with `sessionId`, `revision` and target kind — never a path, URL, command or argument list. The server derives the current validated target from the shared reading, refuses stale revisions, confines native-real paths inside the canonical Tour Workspace and spawns with `shell: false`. Diff sides use line 1; an external linked-worktree Git directory is refused.
- Without a declaration the tool is absent and `ui/open-link` is unchanged. Supported http(s) links always keep `ui/open-link`. Opening starts no agent and sends no prompt; a CLI exit 0 means only that the CLI accepted the request.
- Regression evidence covers the real compiled View buttons with a fake Host App, the official-client server seam with a real fake CLI process, refusal of symlink escapes and command/shell/path injection, spawned stdio, and the packaged archive. **The new click in a real VS Code Copilot session remains a manual gate**, performed by the parent; no real Host or setting was driven for this change.

## Portable Host contract

- One `ui://codetour/reader` resource and one UI bundle across all Hosts. Never branch on VS Code, Web or Zed in UI code.
- Host capabilities may differ: this is **identical UI code**, not a promise of identical permissions, docking or editor navigation.
- The historical CodeTour Web reader and standalone HTML export have been deleted in this branch. Browser UI is hosted by a standard MCP Apps Host only; no Web-only CodeTour view remains.
- The generic Web Host may require its own MCP client and authenticated transport. This does not justify a custom CodeTour renderer.
- Agent conversations remain a separate backend port. Editor opening uses one common app-only port with explicitly declared per-surface adapters; Host link opening remains the port for undeclared surfaces and http(s).

## Browser via the official generic MCP Apps Host

This uses the upstream `basic-host` example directly; the repository contains **no** custom CodeTour host or page for browsers. Do not copy its code into CodeTour.

## Local run from a clean checkout

Prerequisites: Node.js 20+, npm, a Git worktree with at least one Tour, and
the usual CodeTour root dependencies installed. This spike is intentionally
outside the root workspaces; its own dependencies are local to the experiment,
while the production server module it serves resolves the MCP SDK packages
from the root install (they are root dependencies since ticket #471).

```bash
# From the repository root
npm ci
npm ci --prefix packages/description-renderer
npm install --prefix experiments/mcp-apps --no-package-lock --no-audit --no-fund
npm run build --prefix experiments/mcp-apps
CODETOUR_WORKSPACE=/absolute/path/to/worktree npm run start --prefix experiments/mcp-apps -- --http
```

The `build` script first compiles the transitive workspace packages the server
imports — `codetour-description-renderer` **and** `codetour-agent-management`,
whose `dist/` the production TypeScript resolves — then the single-file UI
bundle (ticket #459). `npm run start` and `start:stdio` rebuild first, so the
reader is executable from a clean install with no pre-existing artifacts. The
server still needs the root CodeTour dependencies installed.

Two automated suites guard this flow in CI on Linux, Windows and macOS:
`npm run test:clean-install --prefix experiments/mcp-apps` deletes every build
artifact, rebuilds from zero and boots the server against the official MCP
client; `npm run test:contract --prefix experiments/mcp-apps` runs the full
protocol contract (discovery, metadata, resource read, initial selection,
navigation on a real two-step Tour, and refused invalid or out-of-workspace
selections leaving the current selection intact). Since ticket #460 the
contract also pins the opening metadata on `show_codetour` (app-only
visibility, global and thread Entrypoints, no required input), a
self-contained bundle, Next/Previous/direct selection with close and reopen,
empty-Tour and no-Tours workspaces, and a refusal matrix (foreign Tour,
arbitrary paths, invalid step indices) that never mutates the selection.
Since ticket #466 the
contract also verifies, through the official client on a real Tour fixture:
rich Markdown and an embedded image rendered via the shared ADR 0007 pipeline;
filtering of scripts, event-handler attributes and dangerous URIs; the served
bundle's CSP (no external origin, per-read script nonce matching the inlined
script tag); and an unavailable image leaving the text and navigation usable.
Since ticket #464 the contract also pins the shared reading-session model:
the `sessionId` and `revision` every reading carries, refusal of selections
without an explicit session association (never inferred from the thread), two
concurrent views keeping their selections apart, reopening without the
identity starting a new isolated session, a disappeared target reusing no
undue state on restore, and concurrent navigation keeping one consistent
selection with monotonic revisions. `npm run test:session --prefix
experiments/mcp-apps` composes the ACP façade and this server over **one**
`ReadingSessionManager` in a single process and verifies from both wires —
the in-memory ACP Host and the official MCP client — that a selection made
through one interface is the selection the other reads, and that a session
identity held for one Tour Workspace cannot be driven from another.
Since ticket #467 the contract also verifies: an existing captioned Mermaid
fence drawn as a sanitized SVG image through the shared pipeline; the served
bundle carrying the diagram zoom/reset controls under the unchanged CSP; an
invalid Mermaid syntax producing the readable shared warning without blocking
the description or navigation; and a hostile Mermaid fence (script injection
in labels, `javascript:`/external click callbacks) rendered as sanitized SVG
with no executable markup and no external reference. `npm run test:ui` runs
the unit tests of the diagram view-state module (zoom/pan/reset transitions).
Since ticket #468 it also verifies the code reading contract: target, Tour
Anchor and Code Provenance on a file Step, invalid-anchor and unavailable-code
cases keeping the description visible, Changes Tour diffs (modified, created,
deleted, renamed) and their Step Diff Links read from the persisted snapshots
despite local worktree modifications, an inaccessible commit reported without
substitution, and the Host file URL of an openable target with the limit
stated for the others.
Since ticket #463 the same command also runs `contract-stdio.test.mjs`, which
pins the same contract over **stdio** — the transport VS Code uses — plus the
experimental default-off model-opening fallback (default stays app-only; the
exact opt-in `"1"` exposes only `show_codetour` to the model). These are
automated official-client protocol tests, not a manual VS Code host
validation (see VSCODE.md).

The test server listens on **127.0.0.1:3001/mcp**. The official basic-host example currently uses Bun to start its development server. Install Bun for that external Host if needed; CodeTour itself continues using Node/npm.

In an independent checkout of the official
`modelcontextprotocol/ext-apps/examples/basic-host`, run:

```bash
npm install
SERVERS='["http://127.0.0.1:3001/mcp"]' npm run start
```

Open http://localhost:8080. The explicit IPv4 loopback endpoint matches the
CodeTour server bound to `127.0.0.1` (and avoids a localhost IPv6 mismatch).
The host can also default to `http://localhost:3001/mcp`. Since ticket #460 the
model-facing tool list stays empty (both tools are app-only): open the reader
by clicking **Show CodeTour** under **Apps** (global Entrypoint) or under
**In this conversation** (thread Entrypoint). The Host calls `show_codetour`
with `{}` on that click and renders `ui://codetour/reader` in its sandbox.

Expected manual checks:

1. At least one real workspace Tour is listed and its first step appears.
2. Select another step and press Previous/Next: the title, position, anchor
   and description change without any ACP Session or LLM call.
3. Switch Tour: step selection resets and no other Tour's description leaks.
4. Empty workspace, zero-step Tour, rapid step changes and stale selections
   report safe UI states or explicit errors.
5. The same View loads in a second MCP Apps-compliant host unchanged.
6. A file Step shows its target with the Tour Anchor line, the Code Provenance
   label and the numbered code preview; a Step whose anchor is past the end of
   the file shows the clamping diagnostic with the description still visible;
   a missing or binary target shows its diagnostic instead of code.
7. A Changes Tour diff Step shows the complete unified diff of the persisted
   commits and its Step Diff Link (file, both commits, created/deleted side
   named), unchanged by local uncommitted edits; an inaccessible commit shows
   the unavailable sentence and no link.
8. With an Editor Adapter, « Open in editor » and the diff-side buttons call
   only `codetour_open`; record the real receiving window and visible position.
   Without one, they keep the Host file URL through `ui/open-link` or state the
   limit and show the URL. Record which Hosts advertise `openLinks` and how they
   handle `file://`; supported http(s) links always remain external.

## Ticket #460 verification record (2026-12-28, macOS 26.6.2 arm64)

**Automated** (Node 24.18.0, the pinned toolchain): `npm run typecheck`,
`npm run test:contract` (6 protocol tests through the official MCP client
2.3.1 over Streamable HTTP) and `npm run test:clean-install` all pass. The
contract suite pins: discovery and the #460 opening metadata on
`show_codetour` (Entrypoints global + thread, `visibility: ["app"]`,
resource `ui://codetour/reader`, no required input), the resource read, a
self-contained bundle (no external origin loaded), initial selection,
Next/Previous/direct selection on a real two-step Tour, close and reopen
with the selection restored, empty-Tour and no-Tours workspaces, and
refusal of out-of-workspace, arbitrary-path and invalid-step selections
without mutating the current selection.

**Manual Host run — VERIFIED** with the unmodified upstream
`basic-host` 2.2.0 (`@modelcontextprotocol/ext-apps-basic-host`), ext-apps
repo commit `28501ce` cloned 2026-12-28, served with bun 1.3.10 against this
server (SDK `@modelcontextprotocol/ext-apps` 2.2.0, `server` 2.3.1,
`client` 2.3.1) on Node 24.18.0, driven in Chromium 159 via Playwright
against a real two-step Git fixture plus a zero-step Tour:

- The Host connected over **Streamable HTTP** to `http://127.0.0.1:3001/mcp`
  and discovered `show_codetour`, `codetour_step` and `ui://codetour/reader`.
- Both Entrypoints rendered as user actions: **Apps** (global) and **In this
  conversation** (thread). The model-facing tool list stayed **empty**
  (app-only visibility respected by the Host).
- Clicking the global Entrypoint called `show_codetour` with `{}` and rendered
  the reader in the Host's double-iframe sandbox: Tour/Step selectors,
  position **1 / 2**, title, target `src/first.ts:1`, description.
- Next → 2 / 2 (`src/second.ts:1`, Next disabled), Previous → 1 / 2, direct
  Step selection → 2 / 2, Tour switch → zero-step Tour showed "No steps" /
  "This Tour has no steps." — all without any model or ACP session.
- Closing the call (×) sent the teardown; reopening via the **thread**
  Entrypoint restored the exact selection (Demo Tour, step 2 / 2).
- Evidence: Playwright accessibility snapshots and the Host console log
  (`[HOST] Connected via Streamable HTTP transport`, `Calling tool
  show_codetour with input {}`, `Reading UI resource: ui://codetour/reader`).
  The only console error was a benign `favicon.ico` 404. No screenshot file
  was saved: the Playwright output root is the off-limits main checkout.
- Limitation: the shared Playwright browser was navigated away once mid-run
  by another local session (a transient foreign server on port 8457); the
  run was repeated and the results above come from the repeated run.

**Not run**: VS Code Stable/Insiders with Copilot (ticket #463) and Zed
(ticket #473). No LLM token or host-permission measurement was taken; the
basic-host has no model, so "no LLM call" here means no model exists in the
Host, not a metered zero.

**Post-merge addendum (integration tip `6aa19cf`, ticket #466 merged)**: the
#466 merge was resolved on `ticket/457-460` preserving both behaviors — the
#460 app-only global/thread Entrypoints above and #466's sanitized rich
HTML/CSP. The contract suite was consolidated onto one shared fixture helper
(9 tests: the 6 #460 tests plus #466's rich-Markdown, hostile-markup/CSP and
unavailable-image tests, assertions unchanged) and typecheck, contract and
clean-install suites were re-run green on the merged tree.

## Ticket #461 verification record (2026-12-28, macOS 26.6.2 arm64)

> **Scope note (integration merge of #461 on top of #464/#472):** this record
> documents the original #461 run against the pre-#464 server (implicit
> workspace-keyed selection, no-argument `codetour_reading`, opening result
> without `structuredContent`). The reconciled contract on the current tree
> keeps the minimal opening but carries only the opaque `sessionId` in
> `structuredContent`, and `codetour_reading`/`codetour_step` require that
> explicit identity (ticket #464); the current contract, session and
> standalone suites pin the reconciled flow. The basic-host run below predates
> the reconciliation — re-verifying close/reopen restoration in a real Host
> belongs to the #463/#470 host matrix.

**Automated** (Node 24.18.0, npm 12.0.1, the pinned toolchain):
`npm run typecheck` clean; `npm run test:contract` **12/12**; `npm run
test:clean-install` **1/1**; `codetour-agent-management` **101/101**; the root
compiled suite **783 pass / 0 fail** (10 pre-existing terminal-conditional
skips); the root script tests **132/132** (standalone bundle 6,959,750 bytes,
under the 8,000,000 budget). New contract tests pin: the View's app-only
`codetour_reading` fetch; the minimal opening acknowledgement (text fallback,
no `structuredContent`, no reading fields); and a sentinel-data observation —
every reader-bound tool is `visibility: ["app"]`, the opening result carries no
sentinel, and the View's own fetches do (proving the sentinels are live and the
isolation not vacuous). New ACP-seam tests (`packages/agent-management`
`acpSession`/`mcpServerGuard`, and `src/cli/acp/mcpIsolation.test.ts`) observe
on the wire, with the real Agent Controller and the deterministic fake ACP
agent: the graphical reader server is excluded from the configuration relayed
to an answering agent while a third-party server is preserved, and reading
navigation launches no agent and sends no prompt (no model call, no automatic
context update).

**Manual Host run — VERIFIED** with the unmodified upstream `basic-host`
(bun 1.3.5, host :8080 / sandbox :8081) against this server on Node 24.18.0,
driven in Chromium 159 via Playwright against the real two-step fixture. The
host persists tool calls in `localStorage` and restores them on reload, so the
persisted state was cleared first for a clean observation:

- The Host discovered `show_codetour`, `codetour_reading`, `codetour_step` and
  `ui://codetour/reader` over Streamable HTTP.
- Clicking the global Entrypoint called `show_codetour` with `{}`; the Host log
  records the result sent to the app as `{content: Array(1)}` — **no
  `structuredContent`** — and the Tool Result panel shows the **174-character**
  text acknowledgement (pre-#461 it was 966 characters of full reading data).
- The View nevertheless rendered the full reading — Tour, Step, position
  **1 / 2**, target `src/first.ts:1`, rich description — proving it fetched the
  data itself through the app-only `codetour_reading` tool.
- **Next** rendered **2 / 2** (`src/second.ts:1`) through `codetour_step`; the
  opening Tool Result stayed at 174 characters.
- The model-facing **Tool list evaluated empty**: all three graphical tools are
  app-only, so the Host presents none of them to the model.

**Observation limits (honest)**: the basic-host contains no model, so "no LLM
call" means no model exists in the Host, not a metered zero (that measurement
is ticket #462). The fake ACP agent proves what the *agent* received on the
wire, not what a final model sees — host-side model observation is tickets
#462/#463. The ACP relay guard matches the reader server by its canonical
registration name (`codetourApp`); a Host registering the same server under a
different, user-chosen name bypasses that name match, and the app-only
visibility declaration remains the primary defense. App-initiated
`callServerTool` calls are not separately logged by the Host frontend; the
self-fetch is proven by data rendering despite a minimal opening result. No
screenshot file was saved (the Playwright output root is the off-limits main
checkout); evidence is the snapshot transcripts and Host console log. macOS
only; no live VS Code host session or Zed run was performed for this ticket
(see the #463 record below for the VS Code static-inspection evidence, and
ticket #473 for Zed).

**Post-merge addendum (integration tip `57e4bb6`, tickets #463/#467/#468/#471
merged)**: ticket #471 moved the production server and View to
`src/cli/mcpApp/` (the experiment's `server.ts` is now a thin wrapper and its
`ui.ts` moved), so #461 was ported onto that structure — the minimal opening
acknowledgement and the app-only `codetour_reading` tool now live in
`src/cli/mcpApp/server.ts`, and the View's self-fetch in
`src/cli/mcpApp/ui.ts`, preserving #463's default-off model-opening opt-in.
Every suite that read reading data from `show_codetour` (the #460/#466 HTTP
tests, and the #463 stdio, #467 diagram, #468 code/diff and #471 shipped-CLI
tests) was migrated to fetch it through `codetour_reading`, and #468's
anchor-line target spelling (`src/first.ts:1`) was applied. Re-run on the
merged tree (Node 24.18.0): experiment typecheck clean, `test:contract`
**25/25** (HTTP + stdio), `test:ui` **5/5**, `test:clean-install` **1/1**,
`codetour-agent-management` **101/101**, root compiled suite **798 pass / 0
fail** (10 pre-existing terminal-conditional skips), root script tests
**136/136**. The #461 manual basic-host evidence above was gathered against
the pre-merge experiment server; the merged production server adds #468 code/
diffs and #467 diagrams, which the automated contract suite covers.

## Ticket #464 verification record (2026-12-28, macOS arm64, Node 24.18.0 / npm 12.0.1)

**Automated** — all through the real wires, no internal structures asserted:

- `npm run typecheck --prefix experiments/mcp-apps` — clean (covers
  `reading-session.test.ts` and `diagramView.ts`).
- `npm run test:contract --prefix experiments/mcp-apps` — **28/28** on the
  merged tree (integration tip `57e4bb6`, tickets #463/#467/#468 merged): the
  9 #460/#466 tests, 4 #467 Mermaid tests and 5 #468 code/diff tests — all
  updated to present the `sessionId` the opening issues, with #468's shared
  anchor-line target spelling kept — plus 4 #463 stdio tests (same
  transformation) and 6 new #464 tests: session identity + revision on every
  reading; refusal of selections without an explicit association (missing
  identity, unknown thread-flavoured identity, unknown identity on reopen —
  none mutates the selection); two concurrent views isolated; reopening
  without the identity starting a new isolated session; a disappeared Tour
  falling back without reusing undue state; concurrent navigation keeping one
  consistent selection with monotonic revisions.
- `npm run test:session --prefix experiments/mcp-apps` — **2/2**: one
  `ReadingSessionManager` shared in-process by the ACP façade and this server;
  a selection driven on the ACP wire is read back through the official MCP
  client (same `sessionId`, same revision, same canonical workspace) and back;
  a session identity held for one Tour Workspace is refused from another, even
  with identical Tour files.
- `npm run test:ui --prefix experiments/mcp-apps` — **5/5** (#467 diagram view
  state, unchanged by the merge).
- `npm run test:clean-install --prefix experiments/mcp-apps` — **1/1**.
- Root suites (`src/cli/readingSession.test.ts` 13/13, `src/cli/acp/` 57/57
  including the 4 new façade-authority tests, full compiled suite 805 pass /
  0 fail / 10 skipped on the merged tree) — the façade holds no selection
  state of its own anymore; `TourSession.selectionVersion` is the manager's
  revision.

**Merge resolution (integration tip `57e4bb6` → `ticket/457-464`)**: the
#463/#467/#468 merges touched the same server, view and contract files.
Resolved preserving both behaviors: the server keeps #468's shared
`readStep` rendering (Code Provenance, code/diff sections, Step Diff Link,
Host file URL) and #467's rasterized diagrams and #463's default-off
model-opening fallback, while selection authority moves to the shared manager;
the view keeps #467/#468's diagram controls and code sections alongside the
`sessionId`/revision handling; every contract call site (HTTP and stdio) was
transformed to the explicit-session flow and all suites re-run green.

**Second merge resolution (integration tip `3c72da6`, ticket #471)**: #471
moved the implementation into `src/cli/mcpApp/` (the one production server
both the shipped CLI entry and this harness serve) and turned
`experiments/mcp-apps/server.ts` into a thin shim. The #464 wiring was ported
into `src/cli/mcpApp/server.ts` (the manager replaces its workspace-keyed
selection map; `CodeTourAppServerOptions` gains an optional `readingSessions`
beside `loadReaderHtml`), the shim passes the manager through, the moved
`src/cli/mcpApp/ui.ts` keeps the `sessionId`/revision handling, and the new
`src/cli/mcpApp/serve.test.ts` plus `test/standalone-package.test.js` MCP
call sites were transformed to the explicit-session flow. Re-run on the
twice-merged tree: root build + tsc clean, root compiled suite 813 pass /
0 fail / 10 skipped (823 tests, including #471's serve tests), root script
tests 124/124, standalone 12/12, contract 28/28, session 2/2, ui 5/5,
clean-install 1/1.

**Red-first evidence**: the 6 new contract tests failed 6/6 against the
pre-#464 server; the manager's `restore`/`associate` tests failed at compile
time before those methods existed; the stale-overwrite test fails when the
manager's per-session serialization is bypassed (verified by temporarily
removing it: 12 pass / 1 fail, restored to 13/13).

**Manual Host run — NOT RUN for #464.** The #460 basic-host run predates the
explicit-session flow; re-verifying close/reopen restoration in a real Host
(requires the Host to re-present the `sessionId`, since identity is never
inferred from the thread) belongs to the #463/#470 host matrix. The protocol
capability itself is verified above through the official client. No LLM call
is possible in these flows by construction (read-only tools, no agent client
imported) and the ACP walk test plugs a conversation double that fails on any
question; no token measurement was taken (ticket #462).

## Ticket #463 verification record (2026-12-28, macOS 26.6.2 arm64)

**Automated** (Node 24.18.0 / npm 12.0.1, the pinned toolchain):
`npm run typecheck` clean; `npm run test:contract` **13/13 pass** pre-merge
(the 9 HTTP tests above plus 4 new stdio tests in `contract-stdio.test.mjs`),
**22/22 pass** after merging integration tip `aaddd00` (#467/#468; 18 HTTP +
4 stdio — one stdio target assertion was updated to #468's shared
anchor-line spelling `src/first.ts:1`, matching the HTTP suite);
`npm run test:ui` **5/5 pass** (post-merge, #467 diagram view state);
`npm run test:clean-install` **1/1 pass** pre- and post-merge. The new stdio
suite pins, over the exact transport VS Code uses: discovery/metadata/resource
read (Entrypoints, app-only visibility, CSP nonce), navigation on a real
two-step Tour with restoration on reopen and refusal without mutation, the
fallback default-off (including non-`"1"` opt-in values), and the opt-in
exposing only `show_codetour` to the model. TDD record: the three
characterization tests passed on first run (they pin existing stdio behavior);
the opt-in test failed first (`visibility` actual `["app"]` vs expected
`["model", "app"]`), then the `server.ts` opt-in made it green.

**Host evidence (verified, read-only)**: VS Code Insiders **1.152.0-insider**
(commit `c8a9e84ff2ee7145a054e64601e1e08d43ac3951`) with built-in Copilot Chat
**0.80.2026121808** is installed; VS Code **Stable is not installed** (and the
ticket forbids installing software). Static inspection of the installed
Insiders build: `_meta.ui.visibility` **is** implemented (workbench
`_normalizeTool` filters on `includes("model")`/`includes("app")`);
`entrypoints` has **zero** reads in workbench/sessions code — direct
Entrypoint opening is **absent** in this build, which is why the
experimental default-off fallback exists. Full matrix, documented VS Code
capabilities (inline-only, experimental, CSP sandbox), known upstream issues
and the fallback cost: see **VSCODE.md**.

**Not run (honest)**: no live VS Code Stable session (host absent); no live
Insiders + Copilot session (browser-only UI automation tooling, no Copilot
sign-in in an isolated profile, and driving the real profile risks prohibited
user-setting changes). Permissions, inline rendering, restoration and
navigation inside a real Copilot session remain **unverified** — automated
protocol tests are not represented as manual host validation. Zed: not run
(ticket #473).

The actual test results (PASS/FAIL, versions, and traces) belong in #457.
The automated suites exercise the **official MCP Client SDK** over loopback
HTTP and stdio but do not render a host iframe; they run in CI on Linux,
Windows and macOS (ticket #459). The official basic-host browser test is a
distinct required acceptance check: **performed and VERIFIED on 2026-12-28 for
ticket #460** (see the verification record above). **No live manual VS Code
Stable/Insiders session has been performed** (ticket #463 record above; a
human run with signed-in Copilot remains the next gate) and **no Zed run** has
been performed — ticket #473 completed the Zed evaluation on 2026-12-28 with a
motivated **NO-GO** verdict from static/documentary evidence (see
[ZED.md](ZED.md) and the "Next gate: Zed" section below; a live Zed GUI
confirmation remains an open manual gate, not a pass). The basic-host browser check was also
**re-verified for ticket #461** (minimal opening result, View self-fetch,
empty model-facing tool list — see the #461 record above) and **re-verified
for ticket #462** against the reconciled explicit-session contract, this time
on the shipped CLI bundle (see the #462 record below).

## Ticket #462 verification record (2026-12-28, macOS arm64, Node 24.18.0 / npm 12.0.1)

Revised scope (per the revised ticket #462 text): reuse the #460/#461
reading paths and controls; open a real Tour, change Step and return with no
model connected; with the existing traces, verify the next explicit question
carries no automatically attached navigation data; record the observation
limits without adding instrumentation. No benchmark, token table, telemetry or
json-render generation.

**Automated** — baseline first, then one missing observable coverage added:

- Baseline on the untouched tree: experiment `test:contract` **31/31**
  (HTTP + stdio), `test:session` **2/2**, `test:ui` **5/5**; root compiled
  isolation/session/serve paths (`mcpIsolation`, `acp/readingSession`,
  `readingSession`, `mcpApp/serve`) **26/26**; `tsc -p tsconfig.test.json`
  clean.
- Added exactly one test, in `src/cli/acp/mcpIsolation.test.ts` (the existing
  ACP-façade isolation seam): the official MCP client drives the production
  MCP App server over the **one shared reading-session manager** the ACP
  façade serves (#464) — `show_codetour` → `codetour_reading` →
  `codetour_step` to step 2 → `codetour_step` back to step 1 — then the next
  explicit question goes through the ACP façade, and the **existing** fake ACP
  agent journal is the trace. It asserts: the opening result carries no
  sentinel data; the view's fetches do (live, not vacuous); the journal is
  **empty** after open/step/return (no process, no session, no prompt — no
  model connected); and the one prompt the explicit question produces carries
  the question plus the designed Step Context of the step returned to
  (ADR 0042/0043) and **no** navigation data — not the step visited and left,
  not the Tour catalogue, no reading-tool fields (`selectedTourId`,
  `selectedIndex`, `descriptionHtml`, `targetUrl`, `"tours"`, `"revision"`).
- TDD record (honest): characterization — the test passed on first run (3/3)
  because #461/#464 built the behavior red-first; non-vacuousness was proven
  by a mutation check — temporarily attaching `JSON.stringify(session.selection)`
  to the question text in the façade's prompt handler made both this test and
  the #461 navigation test **fail** (1 pass / 2 fail); reverted → **3/3**
  green. No production code was changed by this ticket.
- After the change: full root compiled suite **851 tests, 841 pass, 0 fail,
  10 skipped** (pre-existing terminal-conditional skips); experiment
  `test:contract` **31/31**, `test:session` **2/2**, `test:ui` **5/5** re-run
  green; experiment typecheck clean. Integration tip `52c391e` merged —
  already up to date (it is the branch base).

**Manual Host run — VERIFIED** with the unmodified upstream `basic-host`
(`@modelcontextprotocol/ext-apps-basic-host` **2.2.0**, ext-apps repo commit
`28501ce`, the #460 clone at `/tmp/ext-apps-host` reused as-is — no reinstall,
no modification; npm bun package **1.3.10** with its postinstall fix already
applied, host :8080 / sandbox :8081), driven in Chromium via the connected
Playwright MCP browser tool. The server this time was the **shipped CLI
bundle** — `node dist/cli.js mcp-app serve --http --port 3001` (Node 24.18.0,
`CODETOUR_WORKSPACE` = the #460 two-step fixture) — not the tsx experiment
harness:

- Host log: connected via Streamable HTTP; `Server tools: [show_codetour,
  codetour_reading, codetour_step]`; `Server resources: [ui://codetour/reader]`.
  The model-facing **Tool list stayed empty** throughout — all reader tools
  are app-only.
- Clicking the global Entrypoint called `show_codetour` with `{}`; the Host
  pushed the **minimal** result to the app (Tool Result panel **260 chars**:
  "CodeTour reader opened. The reading data…" plus `structuredContent`
  carrying only the opaque `sessionId`).
- The View rendered the full reading anyway — proving the reconciled
  self-fetch through app-only `codetour_reading({sessionId})` works in a real
  Host: Tour "Demo Tour", Step "First function", position **1 / 2**, target
  `src/first.ts:1`, provenance "Current code", rich sanitized description,
  code section with numbered lines.
- **Next** rendered **2 / 2** "Second function" (`src/second.ts:1`);
  **Previous** returned to **1 / 2** "First function" — open, change Step and
  return with no model connected (the Host contains none).
- Close (×) sent the teardown notification; reopening via the thread
  Entrypoint called `show_codetour` with `{}` again and started a **new,
  isolated session at 1 / 2** — the deliberate #464 behavior (reopening
  without the session identity starts fresh). #460's older close/reopen
  restore observation predates #464/#461 and is superseded by this record.
- Only console error: benign `favicon.ico` 404.

**Observation limits (honest — N/A is not a pass)**: the basic-host contains
no model and no chat surface, so "no LLM call" there means no model exists in
the Host, not a metered zero, and **the next explicit question is not
observable in this Host** — that criterion is verified at the existing trace
seam (the fake ACP agent journal) by the automated test above, which proves
what the *agent* received on the wire, not what a final model sees. No
real-LLM observation was performed: live VS Code Stable/Insiders + Copilot
remains unverified (ticket #463), and no token measurement was made (out of
the revised scope). App-initiated `callServerTool` calls are not separately
logged by the Host frontend; the self-fetch is proven by the rendered data
despite the minimal opening result. The Playwright tool auto-writes snapshot
artifacts into the main checkout's pre-existing git-ignored `.playwright-mcp/`
directory; the main checkout's git state was not touched. macOS only; no
Linux/Windows local run. No instrumentation was added anywhere.

## Ticket #465 verification record (2026-12-28, macOS arm64, Node 24.18.0 / npm 12.0.1)

**Automated** — all through the real wires, no internal structures asserted:

- Root compiled suite `node scripts/run-compiled-tests.js dist/test` —
  **860 tests: 850 pass, 0 fail, 10 skipped** (pre-existing skips), including
  the new `src/cli/mcpApp/conversation.test.ts` (**9/9**) and the new ACP
  façade close test in `src/cli/acp/conversation.test.ts` (16/16 in that
  file). The 9 drive the production `createCodeTourAppServer` with the
  official MCP client over a linked in-memory transport, the real Agent
  Controller and the deterministic fake ACP agent as a real child process,
  asserting on the tool results the View observes plus the agent's journal:
  app-only discovery and explicit-session refusal; opening and navigation
  starting no probe/process; the first question's Step Context with Code
  Provenance and the question last; a follow-up sending only the question on
  the same session; a Step change releasing the left Step's process with the
  return finding its exchanges and reinjecting them once; a stop interrupting
  with the interrupted exchange excluded; a Step change during an answer
  ignoring the late response (stale revision) and excluding the interrupted
  exchange; an error releasing the session with the failed exchange excluded;
  close releasing the process and the session; two workspaces with identical
  Tour ids keeping their conversations apart.
- `npm run test:contract --prefix experiments/mcp-apps` — **32/32**, including
  the new spawned-server E2E: the server launched as a real process
  (`tsx main.ts --http`) with `CODETOUR_ACP_COMMAND`/`CODETOUR_ACP_ARGS`
  pointed at the built fake agent, observed over Streamable HTTP through the
  official client — A question (Step Context + Code Provenance + question
  last), follow-up A (question only, same session), B (own grounding, no A
  history), return A (reading carries A's conversation; next question
  reinjects the completed history once), close (agent released, identity
  refused afterwards).
- Root script tests **124/124**, `npm run test:standalone` **12/12**
  (catalogue assertions updated for the three new app-only tools),
  `npm test --prefix packages/agent-management` **101/101**, `npm run
  check:fast` clean, root `npm run build` and `npx tsc -p tsconfig.test.json`
  clean.
- Experiment `npm run typecheck` clean, `npm run test:session` **2/2**,
  `npm run test:ui` **5/5**, `npm run test:clean-install` **1/1**.

**Red-first and mutation evidence**: the new suite failed at compile time
before `src/cli/mcpApp/conversation.ts` and the server tools existed. Three
mutation checks confirmed the tests bite: removing `conversation.select` from
`codetour_step` failed exactly the two navigation-release tests (6 pass /
2 fail); dropping the conversation field from readings failed exactly the two
return-A tests; capturing the ask revision after the answer settled failed
exactly the late-response test; removing the ACP façade's conversation close
failed exactly the new close test. All restored to green.

**Manual Host run — NOT RUN for #465.** The View's question box, conversation
painting and teardown close are verified through the server seam (official
client) only; painting them in a real Host (basic-host, VS Code) belongs to
the #463/#470 host matrix. The MCP App view does not stream answer fragments
mid-call — a tool result paints when the call settles; the Stop button follows
the engine's response-in-progress flag. Agent-change release is covered at
the engine seam (`src/agent/stepConversationsAcp.test.ts`): neither the MCP
App view nor the ACP wire exposes an agent picker (the catalogue decides, ADR
0042), so no reader-level agent-change path exists. The MCP App composition
relays no MCP server configuration to the answering agent (the reader server
knows none of its Host's), so #461's graphical-reader exclusion holds by
construction there. Linux/Windows: NOT RUN locally (CI matrix).

### Merger integration verification (2026-12-28, final integration tree)

Merge `1a7cded` integrated `d80ba1a` into `0d3feee` with `--no-ff`. The only
conflict was this README; the resolution keeps both this #465 record and #473's
evaluated NO-GO below. Follow-up `7b1ade9` fixed a merger-review edge case:
losing the selected Tour now binds the shared engine to no Step and releases
its ACP Session, and `codetour_ask` / `codetour_stop` observe selection changes
made through the shared manager before acting. Three real-agent regressions
were red before those fixes and green afterwards; the suite also now proves
that the bounded probe exits and only one agent process remains active.

Final checks on that tree, with Node 24.18.0 / npm 12.0.1:

- Root build and test typecheck passed. Full compiled suite: **864 tests, 854
  pass, 0 fail, 10 pre-existing skips**. Focused host-launch, ACP/MCP
  isolation, shipped-stdio and conversation suites: **47/47**. Root scripts:
  **124/124**. Package suites: workspace-identity **2/2**, description-renderer
  **87/87**, tour-generation **82/82**, agent-management **101/101**.
- Standalone archive: **12/12**, including the exact six-tool launched
  catalogue. `check:fast`: **20/20**.
- Experiment typecheck passed; HTTP + stdio contract **32/32**, including the
  spawned-server real-Agent-Controller/fake-ACP A, follow-up A, B, return A
  E2E; session **2/2**; UI **5/5**; clean-install **1/1**. Catalogue, opt-in
  and sentinel assertions explicitly include `codetour_ask`, `codetour_stop`
  and `codetour_close` as app-only tools.

No real Host run, push, GitHub mutation or real host-settings change was
performed. Live VS Code Stable/Insiders + Copilot and other real-Host painting
remain manual gates; Linux/Windows were not run locally. The pre-existing VSIX
nested-`node_modules` file-budget item remains a final-review item.

## Next gate: Zed — EVALUATED, verdict NO-GO (ticket #473, 2026-12-28)

Ticket #473 evaluated hosting this bundle in Zed and recorded a motivated
**NO-GO** (does not block the migration): native MCP direct, external ACP and
upstream branches are all verified absent (Zed 1.33.0 == latest stable; docs,
installed-binary inspection and upstream code agree — zero `resources/read`,
`_meta.ui`, `ui://` or webview support), and a generic bridge is not minimal
(an in-Zed WebView needs deep gpui upstream work; an out-of-Zed host is not
hosting in Zed). Full evidence, exact commands and limits:
[experiments/mcp-apps/ZED.md](ZED.md); decision record: ADR 0055.
The verified Zed path remains the ACP façade (`zed-acp`, ADR 0052), whose
editor navigation via adapter exists independently of this verdict.

## Ticket #469 verification record (2026-12-28, macOS arm64, Node 24.18.0 / npm 12.0.1)

**Automated** — all through the real wires, no internal structures asserted:

- Root compiled suite `node scripts/run-compiled-tests.js dist/test` —
  **882 tests: 872 pass, 0 fail, 10 skipped** (pre-existing skips), including
  the new `src/core/reviewComments.test.ts` (**8/8**: create and reread after
  reopening through a fresh store, exact-target filtering, two workspaces with
  identical Tour ids isolated, one workspace answering under every spelling,
  canonical storage path, refusal of unattachable comments, diff-comparison
  retention, versioned atomic persistence, unreadable store refused) and the
  new `src/cli/mcpApp/reviewComments.test.ts` (**7/7**), which drives the
  production `createCodeTourAppServer` with the official MCP client over a
  linked in-memory transport, the real Agent Controller and the deterministic
  fake ACP agent as a real child process: app-only discovery and
  explicit-session refusal with zero agent records on list/create; attachment
  to the displayed Step's target (file, resolved Tour Anchor line, reader
  range, diff comparison) and reread after a full reopen (fresh manager, store
  and server over the same workspace); two workspaces with identical Tour ids
  keeping their comments apart; the explicit action sending exactly the
  selected comments — the Step Context block, then the demand last, the
  unselected comment nowhere — and a later analysis on the same Step sending
  only its demand (ADR 0042); refusals (empty selection, unknown identity,
  another Step's comment) sending nothing; a failed and an interrupted
  analysis preserving every comment and never entering the history a later
  analysis replays.
- `npm run test:contract --prefix experiments/mcp-apps` — **33/33**, including
  the new spawned-server E2E: the server launched as a real process
  (`tsx main.ts --http`) with `CODETOUR_ACP_COMMAND`/`CODETOUR_ACP_ARGS`
  pointed at the built fake agent, observed over Streamable HTTP through the
  official MCP client: model-free annotate and list (empty agent journal),
  exact target attachment, the explicit analysis prompt asserted block by
  block (Step Context, demand last, unselected comment absent), the bundle
  carrying the review section ids, and a close/reopen rereading the retained
  comments from disk.
- `npm run test:session` **2/2**, `npm run test:ui` **5/5**,
  `npm run test:clean-install` **1/1**, experiment `npm run typecheck` clean;
  root script tests **124/124**, `npm run test:standalone` **12/12**,
  `packages/agent-management` **101/101**, `npm run check:fast` **20/0**.

**Not run**: no real Host painting of the review section (basic-host, VS Code
Stable/Insiders + Copilot remain manual gates per the #463/#470 matrix); the
View's review painting is verified through the server seam and the bundle
content assertions only. Linux/Windows were not run locally. The annotation
input attaches to the resolved Tour Anchor line (a reader-named line travels
through the tool schema, not through a line picker in the View).

### Merger integration verification (final code tree `519cbf3`)

Merge `667fc29` integrated `f1447e0` into `f83d6e0` with `--no-ff` and no
conflicts. Follow-up `519cbf3` fixed the merger-review edge cases: semantically
malformed stores and drive-relative targets are refused; an explicit analysis
reads one retention snapshot oldest-first and refuses file/comparison drift;
broken Git metadata no longer silently moves retention to the fallback; and a
View list refresh preserves the reader's unchecked comments. The new regressions
were red before those fixes and green afterwards (Core + wire **17/17**, UI
**7/7**).

Final checks on that code tree, with Node 24.18.0 / npm 12.0.1:

- Root build and test typecheck passed. Full compiled suite: **884 tests, 874
  pass, 0 fail, 10 pre-existing skips**. Root scripts: **124/124**. Package
  suites: workspace-identity **2/2**, description-renderer **87/87**,
  tour-generation **82/82**, agent-management **101/101**. Focused host, ACP/MCP
  isolation, session, shipped-stdio, conversation and real-agent review suites:
  **105/105**.
- Standalone archive: **12/12**. `check:fast`: **20/20**.
- Experiment typecheck passed; UI **7/7**; HTTP + stdio contract **33/33**,
  including the spawned-server real-Agent-Controller/fake-ACP #469 E2E; session
  **2/2**; clean-install **1/1**. Catalogue, opt-in and sentinel assertions
  explicitly include all three review tools as app-only.

No real Host run, push, GitHub mutation or real host-settings change was
performed. Live VS Code Stable/Insiders + Copilot and other real-Host painting
remain manual gates; Linux/Windows were not run locally. The pre-existing VSIX
nested-`node_modules` file-budget item and terminalComposition flake watch item
remain final-review items.

## Ticket #470 verification record — functional parity matrix and host limits (2026-12-28, macOS arm64, Node 24.18.0 / npm 12.0.1)

**Scope.** Demonstrate the existing-path functional parity of the single MCP
App bundle against the expected behaviors of the removed Web reader (ADR 0044,
kept as history), and document the per-host limits. No Web reader was
restored; no benchmark or telemetry was added. Base: integration tip
`5ed664c`, all suites run **unmodified**.

**Evidence classes — who ran what.** **A** = automated protocol/wire evidence
run by this ticket (official MCP client over the host's transport, the real
Agent Controller with the deterministic fake ACP agent, the compiled suites).
**M** = manual real-host evidence run by this ticket (a live basic-host run,
detailed below). **P** = cumulative project evidence from the parent's real
VS Code Insiders + Copilot Chat session on this same bundle through merge
`5ed664c` — **not re-run by this ticket** and cited here so the matrix
reflects the project's total evidence, not only this ticket's. **F** = automated
final-review regression evidence on `fix/457-final-review` (2026-12-29), kept
separate from this ticket's original A run and never represented as a real-host
pass. **—** = not run by anyone.

### Parity matrix (ticket #470 AC1)

| Capability / contract — removed-reader parity and final-review regressions | basic-host (Streamable HTTP) | VS Code Stable (stdio) | VS Code Insiders (stdio) | Vibe App Server boundary (stdio) |
|---|---|---|---| --- |
| **Navigation** — Previous/Next/direct selection, position N/M, Tour and Step switch, model-free | **A+M** — contract navigation test; live: Next 1/4→2/4, Previous, Tour switch, selectors, position updates; no agent journal until the first question | **—** not separately executed this pass (user decision, stated inline below: real Insiders stands in for the Stable target; no distinct Stable pass claimed) | **A+P** — stdio contract navigation test (this ticket); live inline Next/Previous worked in the real Copilot view (parent, **P**) | **A** — spec #490 boundary run: A→B→A through `session/mcpApp/callTool` (revisions 0→1→2), still working after a failed model turn; no client painting (see [VIBE.md](VIBE.md)) |
| **Restoration** — close/reopen restores the still-valid selection of the same session; an opening without identity starts isolated (#464) | **A+M** — contract: reopen with the session identity restores the selection, a refused step leaves it intact; live: close sent the teardown and released both agent processes; thread-Entrypoint reopen called `show_codetour` with `{}` and started a **new isolated session** (basic-host does not replay the opaque sessionId — host limit, #464 design, not a regression) | **—** (same decision as above) | **A** — stdio contract restores the selection on reopen (this ticket); live close/reopen in Copilot remains open (**P** gap) | **A** — spec #490 boundary run: refused selections (unknown identity, out-of-workspace Tour) leave the selection intact (revision unchanged); same-session restore pinned by the #464 contract; no client reopen driven |
| **Markdown** — headings, lists, links, code blocks through the shared ADR 0007 pipeline, sanitized under CSP | **A+M** — contract rich-Markdown and hostile-markup/CSP tests; live: h1, link, list and code block rendered in the sandbox | **—** | **A+P** — same bundle over stdio (this ticket); the real inline render showed the rich description (parent, **P**) | **A** — spec #490 boundary run: the sanitized `descriptionHtml` travels in every reading; no client painting |
| **Images** — embedded images inlined as `data:` URIs; an unavailable image leaves text and navigation usable | **A+M** — contract image and unavailable-image tests; live: `img "Architecture"` rendered | **—** | **A** — same bundle (this ticket); live image painting in Copilot not explicitly recorded (**P** gap) | **—** not exercised at the boundary this pass (spec #490) |
| **Mermaid** — existing fences drawn as sanitized SVG with zoom/pan/reset; invalid fence diagnostic; hostile fence sandboxed; zero LLM call | **A+M** — contract Mermaid tests (display, controls, invalid syntax, malicious fence) + diagram view-state unit tests; live: captioned figure with Zoom in/out/Reset clicked without error | **—** | **A** — same bundle (this ticket); live diagram painting in Copilot not explicitly recorded (**P** gap) | **—** not exercised at the boundary this pass (spec #490) |
| **Code** — target, Tour Anchor, Code Provenance, numbered window; invalid anchor and unavailable code keep the description visible | **A+M** — contract #468 file-step tests; live: `src/first.ts:1`, provenance « Local changes », numbered window, Open-in-editor button | **—** | **A+P** — same bundle + stdio adapter contract (this ticket); the real inline render showed target `src/first.ts:1`, « Local changes » provenance and the code preview (parent, **P**) | **A** — spec #490 boundary run: target, anchor line, Code Provenance and the numbered code window verified in the step A/B readings |
| **Diffs** — Changes Tour diffs and Step Diff Links from the persisted snapshots despite local modifications; never substituted (ADR 0018/0043) | **A+M** — contract Changes Tour tests (modified/created/deleted/renamed, inaccessible commit); live: the complete unified diff of the snapshots rendered, **not** the deliberately wrong worktree content; created side named; provenance « Comparison 0b8089d → 15fc0bc » | **—** | **A** — same bundle (this ticket); live diff painting and diff-side opening in Copilot remain open (**P** gap) | **—** not exercised at the boundary this pass (spec #490) |
| **Editor opening** — open the target or diff side through the declared per-surface adapter when available, else state the limit (ADR 0056) | **A** — contract: Host file URL with the limit stated for non-openable targets; adapter path pinned by the automated fake-CLI contracts; live click not exercised (**M** gap) | **—** | **A+P** — stdio adapter contract (this ticket); real-host verified by the parent (**P**): `code-insiders --goto …/src/second.ts:2` exited 0 showing Ln 2 Col 1, and the user confirmed Next → Open in editor through merge `5ed664c` with the declared adapter | **—** not exercised (no client link handling driven; spec #490) |
| **Conversations** — first message carries the Step Context (description, code/diff, provenance, completed history) with the question last; follow-ups send only the question; return finds the Step's exchanges; stop/error/late responses excluded; one technical session per reader; two workspaces isolated | **A+M** — wire tests (real Agent Controller + fake ACP agent) and the spawned-server E2E; live: question and answer painted; the journal shows the Step Context **identical to the displayed version** (same provenance, same code window) then the question last, `mcpServers: []` (the reader server is not relayed), the later analysis demand alone on the same session, and both agent processes released on close | **—** | **A+P** — the same wire suites run against the production server, transport-independent (this ticket); the real inline render showed the Conversation section with Ask/Stop painted (parent, **P**); a live Copilot question, return and conversation restoration remain open (**P** gap) | **—** not exercised (no question asked; the #490 scope is no-LLM reading; spec #490) |
| **Review** — comments retained per workspace and Step across reopen; reading/writing starts no agent; only the explicit analysis sends the selected comments with the Step Context; failed/interrupted analyses preserve them | **A+M** — Core retention tests, wire tests and the spawned-server E2E; live: annotate started no agent (journal unchanged), the comment listed with its target `src/first.ts:1`, the analysis painted in the Step's conversation with a demand-only prompt, and the comment still listed in a **new** session after close (retention survives; the new session's conversation is correctly empty) | **—** | **A+P** — the same suites (this ticket); the real inline render showed the Review section with Annotate/Analyze selected painted (parent, **P**); live comment creation and explicit analysis in Copilot remain open (**P** gap) | **—** not exercised this pass (spec #490) |
| **Selection and stale-action correctness (F)** — a later none-to-first selection bumps revision; a stale editor refusal releases the old Step and launches nothing; code/diff review targets keep their comparison | **F** — real manager/server/fake-agent regressions: empty revision 0 becomes revision 1 on later Tour restore; stale request refused; old PID exits, no editor journal appears, and the next real prompt binds B | **—** | **F** — the same transport-independent production suites pass; live Host refusal painting and process observation remain open | **—** not exercised (spec #490) |
| **Host-registration PATH privacy (F)** — setup-shell PATH stays approval-gated; the machine-specific PATH/workspace entry must not be committed | **F** — scripted terminal captures the warning before approval; refusal writes nothing; the separate PATH-recording test passes | **—** not separately executed | **F** — the same setup automation passes; no real Host settings were written and GUI-launched PATH discovery remains open | **—** not exercised (spec #490) |

**Opening-mode caveat for the VS Code columns.** Entrypoints are absent from
the installed Insiders build, so the parent's live Insiders session opened
the reader through the documented experimental opt-in
(`CODETOUR_EXPERIMENTAL_MODEL_OPENING=1`) — a **model-mediated** opening, not
model-free opening. Model-free opening is verified only in basic-host
(**A+M**, this ticket); the opt-in does not validate it (spec #457 decision 4).

**Vibe column caveat (spec #490).** The Vibe column records evidence at the
**Vibe App Server boundary** (`session/mcpApp/readResource` and
`session/mcpApp/callTool` over stdio, driven against the distributed
vibe-app-server 3.2.9 with no model call) — the public boundary a graphical
client uses, not a painted client view. The **Vibe terminal 3.2.9 cannot
render `ui://` resources at all** (static binary inspection: zero
`mcpServerApps`/`session/mcpApp`/`ui://`/`resourceUri` strings; NO-GO as a
reader host — use the terminal reader), and **Vibe Desktop was not installed**
(not verified; it declares `mcpServerApps` per the App Server's own source
comments, DSK-2287). No Entrypoints support exists in Vibe 3.2.9, so opening
from a client UI without a model call remains an open gate; full
compatibility (the five capabilities in one real client) is **not claimed**
for any Vibe client. Full record, procedure and the five-capability matrix:
[VIBE.md](VIBE.md).

### Path verification (ticket #470 AC2 — Step Context version, interruption, return, isolation)

- **Version correspondence (the code or diff transmitted matches the version
  displayed).** Pinned by the #468 contract tests (diffs read from the
  persisted snapshots despite local worktree modifications; an inaccessible
  commit reported unavailable, never substituted), the `stepChatSupport`
  grounding tests and the conversation wire tests (the first prompt carries
  the displayed code window and provenance). **Observed live in basic-host
  (M)**: the journal's Step Context block carries the same provenance
  (« Local changes ») and the same numbered window (`src/first.ts:1-2`) the
  View displayed, and the rendered diff is the snapshots' bytes, not the
  wrong worktree content.
- **Interruption.** Pinned at the wire seam (**A**): a stop releases the
  process and the interrupted exchange never enters the history; a Step
  change during an answer ignores the late response (stale revision); an
  interrupted review analysis preserves every comment. **Not exercised live**
  by this ticket (the deterministic fake agent answers instantly); live Stop
  painting in a real host remains an open gate (**M/P** gap).
- **Return.** Pinned at the wire seam (**A**): a Step change releases the
  left Step's session; returning finds its exchanges and reinjects them once.
  Live, the reopened **new** basic-host session correctly shows an empty
  conversation (sessions are isolated by design); live return-to-Step in
  Copilot remains open (**P** gap).
- **Two-workspace isolation.** Pinned at the wire seam (**A**): two workspaces
  with identical Tour ids keep conversations and review comments apart, and a
  session identity held for one workspace cannot be driven from another
  (`reading-session.test.ts`). **Not exercised live** by this ticket (the
  manual server held a single `CODETOUR_WORKSPACE`); live two-workspace
  isolation remains an open gate (**M/P** gap).

### Reading without an agent, then integrated questions (ticket #470 AC3)

- **Model-free reading, observed live in basic-host (M)**: the agent journal
  did not exist until the first question — opening, Next navigation, Tour
  switch, diagram zoom and review annotation all started no probe, no agent
  and no process. Pinned automatically by the wire tests and the contract
  sentinel tests (**A**).
- **Integrated questions on the same path, observed live in basic-host (M)**:
  Ask painted the exchange; the explicit review analysis rode the same Step
  conversation (ADR 0049) with a demand-only later prompt (ADR 0042).
- **Limits** are documented in this record and in [VSCODE.md](VSCODE.md).

### Exact automated evidence run by this ticket (unmodified base `5ed664c`, all exit 0)

| Check | Result |
|---|---|
| Root `npm run build` | **PASS** (webpack + `build:mcp-app-ui` + resvg) |
| Root `npx tsc -p tsconfig.test.json` | **clean** |
| Compiled suite `node scripts/run-compiled-tests.js dist/test` | **901 tests: 891 pass, 0 fail, 10 skipped** (pre-existing terminal-conditional skips) — includes the mcpApp conversation (**18**), review wire (**8**) and Core review-retention (**9**) suites — **35/35** on a focused rerun — plus serve, editor-adapter/open-target and stepConversations ACP suites |
| Root script tests (11 files) | **124/124** |
| `npm run test:standalone` | **13/13** |
| `packages/workspace-identity` / `description-renderer` / `tour-generation` / `agent-management` | **2/2 · 87/87 · 82/82 · 107/107** |
| `npm run check:fast` | **20/20** |
| Experiment `npm run typecheck` | **clean** |
| Experiment `npm run test:contract` (HTTP + stdio, incl. the spawned-server #465 conversation and #469 review E2E with the real Agent Controller and fake ACP agent) | **34/34** |
| Experiment `npm run test:session` / `test:ui` / `test:clean-install` | **2/2 · 7/7 · 1/1** |

### Manual basic-host run by this ticket (M — real host, current bundle)

Unmodified upstream **basic-host 2.2.0** (ext-apps @ `28501ce`, the #460
pinned commit; prebuilt `dist`, served with bun 1.3.5, host :8080 / sandbox
:8081) against this server on Node 24.18.0 over Streamable HTTP
`http://127.0.0.1:3001/mcp`, driven in Chromium via Playwright against a real
Git fixture (two-step rich Tour with Markdown/image/Mermaid/code plus a
Changes Tour with four diff steps and deliberately wrong local worktree
content; the deterministic fake ACP agent named through `CODETOUR_ACP_*`). The
host's persisted localStorage was cleared first; a stale pre-#464 persisted
call was restored on the first load and the View **correctly refused the
unknown session identity** (« The CodeTour MCP tool returned an error. »).
Observed: discovery with an **empty model-facing tool list** (app-only
respected) and both Entrypoints as user actions; model-free opening with the
260-character minimal acknowledgement; navigation, Tour/Step switch and
position updates; rich Markdown, the embedded image, the Mermaid figure with
working zoom/reset, the code window with provenance and target; Changes Tour
diffs from the persisted snapshots with Step Diff Links; a question answered
with the Step Context asserted in the agent journal (question last,
`mcpServers: []`); review annotate (no agent started) and analysis (demand
only, same session); close releasing both agent processes; thread-Entrypoint
reopen starting a new isolated session with the review comment still retained.
The only console error was the benign `favicon.ico` 404.

### Cumulative project evidence cited but not re-run by this ticket (P)

The parent's real **VS Code Insiders 1.152.0-insider + Copilot Chat
0.80.2026121808** session on this same bundle (through merge `5ed664c`)
verified live: the MCP App rendered **inline in Copilot Chat** with Tour/Step
selectors, Previous/Next, position 1/2, title, « Local changes » provenance,
`src/first.ts:1` target, Open in editor, rich description, code preview, the
Conversation section with Ask/Stop and the Review section with
Annotate/Analyze selected; **Next/Previous worked** in that view; and
**Next → Open in editor was user-confirmed** through the declared
`code-insiders --goto` per-surface adapter (the direct probe exited 0 showing
`second.ts` at Ln 2 Col 1). That session used the experimental model-opening
opt-in (see the caveat above). The parent's agent-catalogue observation with
the host's full PATH: Copilot available/selected, Vibe/Pi/Codex available,
Claude Code not-installed.

### Host limits and remaining manual gates (honest — N/A is not a pass)

- **VS Code Stable was not separately executed this pass.** User decision,
  stated inline: **real Insiders stands in for the Stable target this pass;
  Stable is not installed and no distinct Stable pass is claimed.** This is
  not a blocker for #470.
- **Open live gates in real VS Code Insiders + Copilot** (from the parent's
  still-to-verify list, not claimed complete here): real inline agent picker
  and selection of a non-Copilot profile with old-process release; failed or
  incomplete answers visibly failing and staying out of later history;
  diff-side opening and HTTPS external opening with an adapter declared;
  explicit question, return to the Step and conversation restoration; review
  comment creation and explicit analysis; close/reopen, interruption and late
  responses; session and two-workspace isolation; live painting of images,
  Mermaid and diffs in Copilot.
- **PATH and recursive-discovery live gates remain open.** The registration
  retains the approving shell's PATH as an explicit accepted POC judgement;
  the ready setup display now warns before approval that its machine-specific
  PATH/workspace entry must not be committed (see [VSCODE.md](VSCODE.md)).
  This is not a removed data flow, and GUI-launched PATH discovery is not
  claimed live-verified. Recursive-discovery defenses (the Copilot launch flag
  and agent-child marker/server refusal) are integrated and automatically
  tested, but real Copilot-side flag honoring and marker inheritance remain
  manual gates; isolation is not called live-complete.
- **basic-host limits observed live (M)**: the host does not replay the opaque
  sessionId in the Entrypoint tool input, so an Entrypoint reopen starts a new
  isolated session (same-identity restoration is pinned at the protocol seam,
  **A**); the basic-host has no model, so « no LLM call » there means no model
  exists in the host, not a metered zero; Stop painting, two-workspace
  isolation, the agent picker and Open-in-editor clicks were not exercised
  live by this ticket (pinned at the wire seam, **A**).
- **Linux/Windows**: not run locally (CI matrix).
- **Long-running loopback HTTP resource limit (low):** Reading Session,
  frozen-ref and conversation-reader maps have no automatic eviction and can
  grow until explicit close/dispose. No arbitrary TTL/LRU was added because
  same-identity restoration and asynchronous ACP process disposal need an
  explicit idle/eviction policy; this is a documented lifetime limit, not a
  claim of bounded memory.
- **Verification-environment hazard (not a product regression)**: a fresh
  `npm install` inside `packages/agent-management` (which has no lockfile)
  pulls `@agentclientprotocol/sdk@1.9.0` while the root lockfile pins `1.8.0`;
  the dual SDK copies break type identity (`TS18046 'initialized' is of type
  'unknown'` in `src/agent/piAgentSmoke.test.ts`) and fail the root build.
  The integration worktree carries no nested `node_modules` there; removing
  mine restored a clean build. This is the known lockfile dual-type risk
  final-review item, reproduced and characterized — no source change made.
- **Blocking regressions reproduced on the unmodified base: none.** Every
  suite above passed unmodified; the only failure encountered was the
  environment hazard above, fixed in the local install only.
- Pre-existing final-review items unchanged: VSIX nested-`node_modules`
  file budget, terminalComposition flake watch item.

No push, no PR, no tracker mutation, no real host-settings change; the main
checkout and the shared basic-host checkout were left untouched (Playwright
output artifacts written into the main checkout's `.playwright-mcp/` by the
automation were removed after every call).

### Merge integration verification (final tree `89911e2`, content identical to the verified `b14393c`/`fb6266a` tree)

While this ticket worked, the integration branch advanced from `5ed664c` to
`4c5aa89` (merge of `fix/457-agent-path` — the trusted PATH recording in the
VS Code MCP registration), then was re-created as `53a8881` with an
**identical tree** (empty diff). `git merge integration/457-mcp-apps-acp`
into `ticket/457-470` produced merge commits `b14393c` then `89911e2` with no
conflicts (the incoming changes touched `USER-GUIDE.md`, ADR 0054,
`VSCODE.md`'s setup section, `src/cli/hostConfiguration.ts` and its test —
disjoint from this ticket's record sections), and the final HEAD tree is
byte-identical to the tree the checks below ran on (the only delta is this
record's own Markdown). The wording above was updated to reflect that the
PATH fix is merged while its live GUI-launched-host gate remains open. All
checks below were rerun on the merged tree with Node 24.18.0 / npm 12.0.1:

- Root `npm run build` **PASS**; `npx tsc -p tsconfig.test.json` **clean**.
- Full compiled suite `node scripts/run-compiled-tests.js dist/test`:
  **903 tests, 893 pass, 0 fail, 10 pre-existing skips** (exit 0; the +2 vs
  the base run are the incoming host-configuration tests).
- Focused `dist/test/cli/hostConfiguration.test.js`: **27/27** (includes the
  incoming PATH-recording regression tests).
- Root script tests **124/124**; `npm run test:standalone` **13/13**;
  `npm run check:fast` **20/20**.
- Experiment `npm run typecheck` **clean**; `npm run test:contract`
  (HTTP + stdio) **34/34**; `npm run test:session` **2/2**;
  `npm run test:ui` **7/7**; `npm run test:clean-install` **1/1** — all
  rerun on the settled merged tree.
- Package suites rerun on the merged tree: workspace-identity **2/2**,
  description-renderer **87/87**, tour-generation **82/82**,
  agent-management **107/107** (the merge touched no file under `packages/`).

No real Host run, push, GitHub mutation or real host-settings change was
performed for the merge; the live gates listed above remain open.

## Review-sync verification record — static verdict reproduced and fixed

**Scope and evidence class.** The static verdict against `4c5aa89` (identical for
the reviewed files to `53a8881`) was reproduced red-first at the compiled View
and production server seams before production edits. The fix branch then merged
#470 at `3527253` and recursive MCP isolation at `8831890`. **A** below means
automated JSDOM/official-client/real-server evidence with the deterministic fake
ACP agent. No real VS Code UI was driven for this record.

| Finding | Red evidence before the fix | Fix and green result (**A**) |
|---|---|---|
| Displayed-revision substitution | A delayed Ask reached B at revision 1 and sent `Description: The other half.`; Annotate retained `stepIndex: 1`; a stale-labeled analysis sent B's comment/context; Stop marked B's answer interrupted. The compiled calls omitted `revision`. | Ask/Stop/Annotate/Analyze now capture the painted identity/revision. The server restores, runs `conversation.select`, refuses a stale revision, and only then acts. Original UI/server repros pass, including agent-boundary cleanup. **Narrowed result:** A's own comment ID on B was already refused by target validation; that path was not reproduced as a B prompt. |
| Late opening and sequence coupling | A late A opening fetched/repainted A after B was delivered; a conversation request also suppressed an earlier navigation repaint. | Refresh owns a captured session identity and navigation sequence; conversation ordering is separate; stale display/identity checks remain. Both opening variants and the counter repro pass. |
| Teardown disposal | Agent PIDs exited, but reopening returned `Unknown reading session` and the manager held `undefined`. | App-only `codetour_release` releases the technical reader while retaining the ReadingSession; explicit `codetour_close` still disposes it. The integrated repro proves PID exit, same-identity B/revision restoration, and fresh-session A/revision-0 isolation. |
| Review Ask state | Stop left Analyze disabled; a reading with `responding: true` incorrectly enabled it. Counter separation alone did not fix either red test. | Button state now derives from the painted Step, active operation identity and `responding`. Both repros pass without permitting duplicate work in flight. |

**Exact automated evidence after the fixes and merges** (Node 24.18.0 / npm
12.0.1):

- Final focused compiled run (`ui.test.js`, `uiOpenTarget.test.js`,
  `conversation.test.js`, `reviewComments.test.js`): **43/43 pass, 0 fail**,
  including every original repro.
- Root `npm test`: **exit 0**, including root build/dist rebuild and test
  typecheck; compiled suite **920 tests: 910 pass, 0 fail, 10 pre-existing
  skips**; workspace-identity **2/2**, description-renderer **87/87**,
  tour-generation **82/82**, agent-management **110/110**; root scripts
  **124/124**.
- `npm run check:fast`: **20/20**. `npm run test:standalone`: **13/13**.
  Rebuilt host-configuration + serve contracts: **34/34**.
- Experiment typecheck: **clean**. After the recursive-isolation merge:
  contract **34/34**, session **2/2**, UI **7/7**, clean-install **1/1**.

**Remaining real-host gates — not claimed here.** Live Host painting of the
deferred-action refusals and Review Ask after Stop; real teardown/process
observation; and same-identity selection restoration **when the Host actually
re-presents `sessionId`**. The #470 basic-host run did not replay that identity,
so its Entrypoint reopen correctly starts a new isolated session instead; this
record does not claim a real-host restoration pass. Real VS Code Stable and
Insiders/Copilot runs, live recursive-discovery behavior, Linux/Windows local
runs and cross-platform CI remain separate gates. No push, PR, tracker mutation
or real host-settings change was performed for this record.

## Final-review correction record (F — automated, 2026-12-29)

**Scope and base.** Code fix commit `391887c1716b578a870ef5794c7bc9aa8e6d52cb`
was based on integration `204a604b0a85025fe1347852a0ae3514d4f61331`. The explicit
merge of the current integration tip reported **Already up to date**. **F** below
is automated JSDOM/official-client/real-server/fake-agent or scripted-terminal
evidence only. No real VS Code, Copilot, Zed, or other real Host was driven for
this record, and the earlier P evidence was not rerun.

| Finding | Red evidence before the fix | Green evidence after the fix |
|---|---|---|
| Stale `codetour_open` skipped the selection boundary | The real server/fake-agent repro observed no `conversation.select` call and `oldAgentAlive=true`; the stale request was refused only after the old Step had been left bound. | Restore → `conversation.select` → `assertDisplayedRevision` → side effect is now shared by the affected handlers. The old PID exits, the editor journal stays absent, and the next real prompt contains B's description and anchored code. |
| Later none-to-first selection reused revision 0 | After an initially empty revision-0 open, adding a Tour and restoring returned `restoredRevision=0`; the stale editor request succeeded with `editorLaunched=true`. | The later transition returns revision 1 and the stale request is refused without an editor launch. Initial open and a fresh session remain revision 0, with new-session isolation preserved. |
| Review-target comparison was dropped by the View | The diff comment painted `src/a.ts:14` instead of `src/old-a.ts → src/a.ts:14 (Comparison aaaaaaa → bbbbbbb)`. | UI and agent demand use `src/core/reviewTarget.ts`. Code, no-file, diff, line-range and path-variant tests pass. Both UI Vite builds alias only the exact package import to the existing pure `comparisonIdentity.ts`; there is no second canonicalization owner. Root/experiment bundles contain no Node builtin markers, and an emitted-JavaScript runtime proof returned the expected comparison. |
| ADR index and numbering notes were stale | The documentation assertion found the old 0052→0054 instruction, no occupied 0054–0056 statement, and no superseded/historical marker on 0044. | The assertion passes. The index and related notes record 0054–0056 as occupied with no pending renumbering; ADR 0044 is marked superseded/historical and its file still exists. No ADR was deleted or renumbered. |
| PATH privacy needed an explicit accepted judgement | The display captured at the approval question contained no warning. | The ready VS Code proposal now warns before approval that machine-specific PATH/workspace data must not be committed and must stay local. Refusal writes nothing, and the separate regression proves the setup-shell PATH is still recorded. **CONSERVER + AVERTIR:** the approval-gated flow remains; it was not removed. |

The repeated restore/select preambles were consolidated only where they enforce
this correctness boundary. The other Standards smells have explicit fix or
accept/defer rationales; no broad conversation, host-configuration, wire-type,
or cache refactor was undertaken. The low-severity long-running loopback HTTP
map-lifetime limit remains documented above because no safe eviction/disposal
policy exists yet.

### Final post-merge automated evidence (Node 24.18.0 / npm 12.0.1)

- Original code repros rerun on the final tree: **10/10 pass** across stale-open
  process/boundary cleanup, later none-to-first revision refusal, compiled-View
  target spelling, shared formatter path semantics, agent-demand spelling, PATH
  warning, and PATH retention. The ADR documentation assertion also passes.
- Expanded focused run before the no-op merge: **157/157 pass, 0 fail**, with
  `git diff --check` clean. This covered server/conversation/review/editor/UI,
  host setup, both reading-session adapters, and diff/provenance/review Core.
- Root `npm test` rerun after the merge: **exit 0**, including a fresh dist
  build and test typecheck. Compiled suite **926 tests / 916 pass / 0 fail / 10
  pre-existing skips**; workspace-identity **2/2**, description-renderer
  **87/87**, tour-generation **82/82**, agent-management **110/110**, root
  scripts **124/124**.
- Experiment suites rerun after the merge: contract **34/34**, session **2/2**,
  UI **7/7**, clean-install **1/1**. Experiment typecheck is clean.
- `npm run check:fast` **20/20** and `npm run test:standalone` **13/13**, both
  rerun after the merge. `dist/cli.js`, `dist/extension-node.js`, and
  `dist/mcp-app.html` were rebuilt.

### Real-host gates that remain open

These automated results are **not real-host verification**. Still open: a
separate VS Code Stable pass (not installed/not separately executed by user
decision); new-fix painting and process observation in real Insiders/Copilot;
live same-identity restoration when a Host actually re-presents `sessionId`;
live agent picker/selection and old-process release; failed/incomplete answer
visibility; diff-side and HTTPS opening; explicit question/return/conversation
restoration; review creation/analysis; close/reopen/interruption/late responses;
two-workspace isolation; live image/Mermaid/diff painting; GUI-launched PATH
agent discovery; and real Copilot recursive launch-flag/marker inheritance.
Linux/Windows local runs and cross-platform CI also remain separate gates. The
basic-host Entrypoint reopen still starts a new isolated session because that
Host does not replay the opaque identity; no same-identity real-host restoration
is claimed here.

## Spec #490 verification record — Mistral Vibe compatibility (2026-12-28, macOS arm64)

**Scope.** Add Mistral Vibe to the host compatibility matrix: a reproducible
procedure from server registration to A → B → A and back, the five
capabilities evaluated separately, and an honest verdict per Vibe client.
Docs-only delta (this record, the matrix column above, [VIBE.md](VIBE.md) and
the USER-GUIDE section); no source change, no new test bench. Base:
integration tip `3527253`, bundle built with the pinned Node 24.18.0.

**Witness (official-client contract, same bundle).** `npm run test:contract
--prefix experiments/mcp-apps` **34/34 pass** on this exact tree — the bundle
meets the common contract, so host-side results isolate to the host.

**Verified live at the Vibe App Server boundary** (distributed
vibe-app-server 3.2.9 over its public stdio JSON-RPC, temporary `VIBE_HOME`,
scrubbed environment, `VIBE_TEST_DISABLE_KEYRING=1`, invalid model key so the
model is demonstrably unreachable; no turn enqueued unless stated):

- Registration: `vibe mcp add codetour --transport stdio … --arg=--stdio
  --env CODETOUR_WORKSPACE=…` writes the `[[mcp_servers]]` entry.
- Discovery: server `enabled`, **10 tools**, all `enabled: false`
  (model-invisible); `session/mcpApp/readResource` serves
  `ui://codetour/reader` (282,508 chars, `text/html;profile=mcp-app`, source
  fingerprint `7219b8b1…`).
- Opening call without model: `session/mcpApp/callTool show_codetour {}` →
  minimal acknowledgement + opaque `sessionId`, no reading data.
- Navigation without model: `codetour_reading` / `codetour_step` A → B → A
  (revisions 0→1→2, titles/targets/code windows correct at each step).
- Refusals without mutation: unknown tool, invalid arguments, unknown session
  identity, out-of-workspace Tour id — all refused; the selection never moved.
- Model unavailable: one explicit turn failed 401 `model_unauthorized`; the
  log holds **exactly one** model-call line (that turn) — zero during
  discovery/opening/navigation; navigation still worked after the failure.
- `capabilities.mcp_server_apps: true` changes nothing at the boundary;
  with `CODETOUR_EXPERIMENTAL_MODEL_OPENING=1` only `show_codetour` becomes
  model-visible (`enabled: true`), the other nine stay app-only.

**Verdicts.** App Server boundary: **GO** (all five capability areas hold
there). Vibe terminal 3.2.9 as reader host: **NO-GO** (binary inspection: no
`mcpServerApps`/`session/mcpApp`/`ui://`/`resourceUri`; MCP server management
only) — the terminal reader (`codetour --renderer terminal`) is the reading
path there, **verified** on the same Tour (paints step 1/2, target, title,
description, code window; arrow keys A → B → A). Vibe Desktop: **not
verified** (not installed; declares `mcpServerApps` per source comments,
DSK-2287). No Entrypoints support in Vibe 3.2.9; opening from a client UI
without a model call remains an open gate; **full compatibility is not
claimed** for any Vibe client.

**Isolation findings.** A temporary `VIBE_HOME` alone does not isolate
OS-keyring credentials (a real account `whoami_cache.json` appeared without
`VIBE_TEST_DISABLE_KEYRING=1`); a credential-less `session/start` is refused
("Missing MISTRAL_API_KEY") in 3.2.9 — the model-unavailable state uses an
invalid key. No existing session, configuration or installation was modified.

**Observation for the #457 owner (out of #490 scope, not fixed):** the
reading payload's `message` field reads "This Tour has no steps." even when a
step is selected (`renderReading`, `src/cli/mcpApp/server.ts`); benign — the
text fallback uses it only when no step summary exists.

Full evidence, exact request/response shapes, the five-capability matrix and
the not-run list: [VIBE.md](VIBE.md).
