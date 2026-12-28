# CodeTour MCP Apps spike — #457

**Single-interface contract:** this MCP App bundle is the only graphical CodeTour UI to develop for VS Code, browser Hosts and future Zed support. There will be **no bespoke CodeTour Web frontend**; the Web case uses an unmodified, generic MCP Apps Host such as the official `basic-host`. A normal browser is not itself an MCP Apps Host.

This is a **separate experiment** based on the ongoing Zed ACP port (#428, #446).
It does **not** modify the ACP agent, launch Zed, implement a WebView in Zed,
or claim Zed supports MCP Apps. No GPUI widget is introduced.

## Scope of this initial commit

- One standard MCP Apps UI resource: `ui://codetour/reader`.
- One model-visible entry tool: `show_codetour`.
- One app-only, read-only tool: `codetour_step`, called directly by the View
  for previous/next and selectors without spending LLM tokens.
- The actual CodeTour workspace discovery (`discoverWorkspaceTours`), titles
  (`stepTitle`) and shared description renderer are reused, **not copied**.
- Step descriptions render as **rich Markdown** — headings, lists, links, code
  blocks and embedded images (ticket #466). The server prepares the Markdown
  with `renderStepDescriptionMarkdown` and converts it through the one shared
  ADR 0007 pipeline (`renderMarkdownToHtml` in `src/player/markdown.ts`), so the
  bundle receives sanitized HTML and never instantiates its own Markdown engine
  or sanitizer. Local images arrive inlined as `data:` URIs; an unavailable
  image becomes the shared compact warning and leaves the text and navigation
  usable. Mermaid fences still reach the bundle as the author's source
  (`diagramMode: "source"`, ADR 0045); diagram drawing is ticket #467, and
  CodeTour Step conversations are intentionally *not* implemented in this
  wiring experiment.
- Code reading **is** implemented (ticket #468): the target, the Tour Anchor,
  the Code Provenance, the shared Step Context code preview or complete diff,
  and the Step Diff Link all come from the production seams
  (`resolveReadonlyStepContext`, `describeDisplayedStep`, `stepDiffLinkData`,
  `hostFileUrl`), not from a parallel reader. Opening a target goes through the
  Host's link adapter when the Host offers one, and states the limit otherwise.
- Tool data is projected into the UI through `structuredContent`, with a short
  fallback `content` message for clients that do not support MCP Apps. The step
  carries both the prepared Markdown (`description`, the text fallback) and the
  sanitized HTML (`descriptionHtml`) the bundle renders.
- The served UI is a single bundled HTML file, and no outbound connections are
  needed by its iframe. Its own Content-Security-Policy denies everything by
  default (`default-src 'none'`), allows images from `data:` URIs only, and
  runs its single inlined module script under a fresh per-read nonce stamped by
  the server — no `script-src 'unsafe-inline'`, so inline event-handler
  attributes stay blocked by the policy itself, beneath the shared sanitizer
  (ticket #466).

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
(ticket #466). Opening a target or a diff side calls the Host's `ui/open-link` adapter
(`app.openLink`) only when the Host advertised the `openLinks` capability;
when it did not, or refuses, the UI states the limit and shows the URL. Whether
a real Host opens `file://` URLs this way is a **manual host measurement**, not
an automated one — see the honest status below.

Every reading above runs with **no LLM call**: `codetour_step` is app-only
(`_meta.ui.visibility: ["app"]`) and read-only, and the contract suite drives
the whole flow with the official MCP client and no model.

## Portable Host contract

- One `ui://codetour/reader` resource and one UI bundle across all Hosts. Never branch on VS Code, Web or Zed in UI code.
- Host capabilities may differ: this is **identical UI code**, not a promise of identical permissions, docking or editor navigation.
- The historical CodeTour Web reader and standalone HTML export have been deleted in this branch. Browser UI is hosted by a standard MCP Apps Host only; no Web-only CodeTour view remains.
- The generic Web Host may require its own MCP client and authenticated transport. This does not justify a custom CodeTour renderer.
- Agent conversations, editor navigation and diff opening remain separate backend/Host ports.

## Browser via the official generic MCP Apps Host

This uses the upstream `basic-host` example directly; the repository contains **no** custom CodeTour host or page for browsers. Do not copy its code into CodeTour.

## Local run from a clean checkout

Prerequisites: Node.js 20+, npm, a Git worktree with at least one Tour, and
the usual CodeTour root dependencies installed. This spike is intentionally
outside the root workspaces; dependencies are local to the experiment.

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
selections leaving the current selection intact). Since ticket #466 the
contract also verifies, through the official client on a real Tour fixture:
rich Markdown and an embedded image rendered via the shared ADR 0007 pipeline;
filtering of scripts, event-handler attributes and dangerous URIs; the served
bundle's CSP (no external origin, per-read script nonce matching the inlined
script tag); and an unavailable image leaving the text and navigation usable.
Since ticket #468 it also verifies the code reading contract: target, Tour
Anchor and Code Provenance on a file Step, invalid-anchor and unavailable-code
cases keeping the description visible, Changes Tour diffs (modified, created,
deleted, renamed) and their Step Diff Links read from the persisted snapshots
despite local worktree modifications, an inaccessible commit reported without
substitution, and the Host file URL of an openable target with the limit
stated for the others.

The test server listens on **127.0.0.1:3001/mcp**. The official basic-host example currently uses Bun to start its development server. Install Bun for that external Host if needed; CodeTour itself continues using Node/npm.

In an independent checkout of the official
`modelcontextprotocol/ext-apps/examples/basic-host`, run:

```bash
npm install
SERVERS='["http://127.0.0.1:3001/mcp"]' npm run start
```

Open http://localhost:8080. The explicit IPv4 loopback endpoint matches the
CodeTour server bound to `127.0.0.1` (and avoids a localhost IPv6 mismatch).
The host can also default to `http://localhost:3001/mcp`. Call
`show_codetour` to open the View.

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
8. « Open in editor » and the diff-side buttons either open the Host file URL
   through the Host's link adapter, or state the limit and show the URL —
   record which Hosts advertise `openLinks` and how they handle `file://`.

The actual test results (PASS/FAIL, versions, and traces) belong in #457.
The automated suites exercise the **official MCP Client SDK** over loopback
HTTP but do not render a browser iframe; they run in CI on Linux, Windows and
macOS (ticket #459). The official basic-host browser test remains a distinct
required acceptance check. **No manual VS Code, Zed, or basic-host run has yet
been performed as part of this change.**

## Next gate: Zed

Only after a PASS in a compatible Host: experiment with a generic **MCP Apps
Host bridge** for Zed's ACP panel, as discussed in
https://github.com/zed-industries/zed/discussions/58470.
The UI is not allowed to directly access Zed's buffers, docks, cursor,
diff tabs or internal commands. Zed navigation is a separate host adapter.

A standalone `pip` mode is not a guaranteed dock or sidebar. MCP Apps allows
`inline`, `fullscreen` and `pip`, but the Host chooses what it can display.

Official SDK/example:
https://github.com/modelcontextprotocol/ext-apps
https://github.com/modelcontextprotocol/ext-apps/tree/main/examples/basic-host
