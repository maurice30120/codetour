# VS Code validation first — MCP Apps spike #457

VS Code supports MCP Apps **inline in Copilot chat** (first shipped in VS Code
1.109). This is the first acceptance Host for CodeTour, ahead of the optional
official MCP Apps `basic-host` and ahead of the experimental Zed bridge.

Official documentation:
https://code.visualstudio.com/api/extension-guides/ai/mcp

## Setup

Two ways to launch the same server:

**From the installed CLI (ticket #471)** — the standalone archive ships the
server and its UI bundle, so no checkout is needed. Point `.mcp.json` at the
installed `codetour` launcher:

```json
{
  "mcpServers": {
    "codetourApp": {
      "type": "stdio",
      "command": "/ABSOLUTE/PATH/TO/codetour",
      "args": ["mcp-app", "serve", "--stdio"],
      "env": {
        "CODETOUR_WORKSPACE": "/ABSOLUTE/PATH/TO/GIT-WORKTREE"
      },
      "tools": ["*"]
    }
  }
}
```

**From this checkout (development harness)** — this experimental package
imports CodeTour's TypeScript directly. Install the root dependencies, the
description-renderer dependencies and then the experiment's local dependencies.
Run these commands from the CodeTour checkout:

```bash
npm ci
npm ci --prefix packages/description-renderer
npm install --prefix experiments/mcp-apps --no-package-lock --no-audit --no-fund
npm run build --prefix experiments/mcp-apps
```

The build compiles the transitive workspace packages the server imports
(`codetour-description-renderer` and `codetour-agent-management`) before the
UI bundle, so a clean checkout needs no pre-existing artifacts (ticket #459).

Open the root CodeTour repository or another Git workspace containing Tours in
VS Code. Create a workspace-root `.mcp.json` in the workspace you're testing,
using the portable Copilot MCP configuration format (development-harness
variant, launching the `tsx` entry from this checkout):

```json
{
  "mcpServers": {
    "codetourApp": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/ABSOLUTE/PATH/TO/codetour/experiments/mcp-apps/node_modules/tsx/dist/cli.mjs",
        "/ABSOLUTE/PATH/TO/codetour/experiments/mcp-apps/main.ts",
        "--stdio"
      ],
      "env": {
        "CODETOUR_WORKSPACE": "/ABSOLUTE/PATH/TO/GIT-WORKTREE"
      },
      "tools": ["*"]
    }
  }
}
```

The example above is an **illustrative path template**. `tsx` is a dependency
of the experiment and typically lives at
`experiments/mcp-apps/node_modules/tsx/dist/cli.mjs`, **not** at the repository
root. Set the first argument to that actual installed path, or use an absolute
`tsx` executable command that exists on your machine. Check the installed
binary path before running. Do not copy this template without replacing paths.

For testing, launch VS Code with a **Copilot** agent session that has the
`codetourApp` MCP server and its tools enabled. Ask the agent to invoke the
`show_codetour` tool. The resource `ui://codetour/reader` should appear
inline in the Copilot conversation.

> **Ticket #460 changed the opening flow.** `show_codetour` is now app-only
> (`visibility: ["app"]`) with `global` and `thread` Entrypoints, so a model
> no longer sees or calls it by default: the reader opens on a user action
> from the Host's own UI. Whether VS Code surfaces those Entrypoints (and the
> spec's opt-in experimental fallback that exposes only `show_codetour` to the
> model) is validated in ticket #463; the model-invoked flow described above
> applies only to that explicit opt-in, not to the default configuration.

Expected evidence:
- Tool metadata has `_meta.ui.resourceUri`.
- One real Tour is displayed in a sandboxed UI with at least two Steps.
- Previous/Next and Tour/Step selection invoke only `codetour_step`, not a model.
- Empty and stale selections are reported cleanly.
- No dependence on VS Code UI APIs in `ui.ts` or `server.ts`.

## Single UI, including browser Hosts

The **same** `dist/mcp-app.html` is served to VS Code, `basic-host` in a browser and a future Zed MCP Apps Host. No separate CodeTour Web UI, React fork or host-specific renderer is planned. The browser requires a generic Host; it cannot run an MCP App protocol session alone. The goal is identical UI components and tools, **not** identical Host-provided capabilities.

The old browser reader and its static HTML export are removed in this branch. No browser-only CodeTour interface is retained. Browser playback requires a generic MCP Apps Host.

## Important limitations

- MCP Apps in VS Code are supported **inline**, not a permanent CodeTour dock.
- Descriptions render as rich Markdown (headings, lists, links, code blocks,
  images) through the shared ADR 0007 pipeline, sanitized server-side. Mermaid
  fences are drawn by the shared description renderer as sanitized SVG data
  URIs (ADR 0045 rasterized mode — the bundle has no Mermaid runtime of its
  own), with zoom, pan and reset controls in the bundle (ticket #467); an
  invalid fence shows the shared compact warning without blocking reading.
- This spike does **not** control the editor or implement navigation to the line.
- The CodeTour extension and Zed ACP port remain unchanged.
- The harness can apply permissions and tool filters; `readOnlyHint` is
  an annotation, not a bypass of approval.
- The build, typecheck and official-client protocol contract are verified in
  CI on Linux, Windows and macOS (ticket #459); a **VS Code runtime test has
  not yet been performed** and remains a required acceptance check.

## Next gate

Record PASS/FAIL, exact VS Code / Copilot versions, stdio logs, UI screenshots
and the counter showing no model call for Step navigation in issue #457.
Then use `basic-host` for secondary compatibility verification and only after
that pursue the generic Zed integration.
