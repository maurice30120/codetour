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
- The UI displays the step Markdown **as text** for now. Rich Markdown/Mermaid
  rendering, CodeTour Step conversations, code navigation and the Step Diff Link
  are intentionally *not* implemented in this first wiring experiment.
- Tool data is projected into the UI through `structuredContent`, with a short
  fallback `content` message for clients that do not support MCP Apps.
- The served UI is a single bundled HTML file, and no outbound connections are
  needed by its iframe.

## Shipped entry and this harness (ticket #471)

The server and the UI sources are **production code** in `src/cli/mcpApp/`
(`server.ts`, `serve.ts`, `ui.ts`, `mcp-app.html`): the standalone CLI archive
ships them behind `codetour mcp-app serve` (`--stdio` or loopback-only
`--http`), with the single-file UI as `dist/mcp-app.html` next to the CLI
bundle, so an installed archive needs no development checkout. This experiment
directory is now a thin development harness around that same server —
`server.ts` here only injects the UI bundle this directory's own build
produces, and `main.ts` remains the `tsx` development entry. There is one
server, not a parallel reader. See `src/cli/standalone-distribution.md` for the
shipped contract and `USER-GUIDE.md` for the installed-CLI usage.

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
selections leaving the current selection intact).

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
