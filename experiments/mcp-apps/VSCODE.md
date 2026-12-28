# VS Code validation — MCP Apps spike #457

Ticket #463 record (2026-12-28). This document separates four kinds of
statement, and never lets one impersonate another:

- **Verified**: observed in a real run or read from the installed product.
- **Documented**: stated by official VS Code documentation (primary source,
  retrieved 2026-12-28), not observed here.
- **Absent**: evidence shows the capability is not present (docs + static
  inspection of the installed build).
- **Not run / unverified**: no evidence either way. N/A is not a pass.

## Host environment on this machine (verified, read-only inspection)

- **VS Code Insiders 1.152.0-insider**, commit
  `c8a9e84ff2ee7145a054e64601e1e08d43ac3951`, arm64 — via
  `code-insiders --version` and the installed `product.json`.
- **Built-in Copilot Chat** (`github.copilot-chat`) **0.80.2026121808** — via
  the installed extension manifest
  (`…/Visual Studio Code - Insiders.app/Contents/Resources/app/extensions/copilot/package.json`).
- **VS Code Stable: not installed** on this machine (no
  `/Applications/Visual Studio Code.app`, no `code` CLI). The ticket forbids
  installing system software, so **Stable was not run**.
- Host OS: macOS 26.6.2 (25G83) arm64. Automated runs used the pinned
  toolchain Node 24.18.0 / npm 12.0.1.

## What VS Code documents about MCP Apps (documented, not observed here)

From https://code.visualstudio.com/api/extension-guides/ai/mcp and
https://code.visualstudio.com/docs/agents/reference/ai-settings (retrieved
2026-12-28):

- MCP Apps in Copilot sessions are **Experimental**; VS Code renders the UI
  for Copilot sessions in a connected client.
- Display modes: **`inline` only** (not `fullscreen`, not `pip`) — a permanent
  panel/dock display is **absent per documentation**.
- MCP Apps run in **sandboxed iframes with CSP enforcement**; servers declare
  `connectDomains`, `resourceDomains`, `frameDomains`.
- Setting `chat.mcp.apps.enabled` exists, default `true`.
- stdio servers are configured through a workspace-root `.mcp.json`.
- **No VS Code documentation mentions MCP Apps Entrypoints** (global/thread
  user actions that open a View from the Host's own UI).

## Static inspection of the installed Insiders 1.152.0 build (verified, read-only)

Grepping the installed, minified build artifacts on 2026-12-28:

- **App-only visibility IS implemented**: the workbench tool normalization
  (`_normalizeTool` in `out/vs/workbench/workbench.desktop.main.js`) reads
  `_meta.ui.visibility` and tests `visibility.includes("model")` /
  `visibility.includes("app")` — tools without `"model"` visibility are
  filtered out of the model-facing tool list in this build.
- **Entrypoints are NOT implemented**: zero `.entrypoints` property reads in
  `workbench.desktop.main.js` and `out/vs/sessions/sessions.desktop.main.js`;
  the only `entrypoint` strings inside the built-in Copilot Chat extension are
  unrelated (Dockerfile grammar keyword, telemetry `entryPoint` field).
- Consequence: **direct opening via Entrypoints is absent** in this installed
  Insiders build (static evidence), which is why the experimental fallback
  below exists (spec #457 decision 4). App-only visibility is present (static
  evidence). Neither was confirmed in a live Copilot session — see "Not run".

## Validation matrix (ticket #463 acceptance criteria)

| Criterion | basic-host (Streamable HTTP) | VS Code Stable | VS Code Insiders 1.152.0 |
|---|---|---|---|
| Versions | basic-host 2.2.0, ext-apps @ `28501ce` — **verified** (#460) | Host absent — **not run** | 1.152.0-insider + Copilot Chat 0.80.2026121808 — **verified** (detected) |
| Transport | Streamable HTTP — **verified** (#460) | stdio contract **verified automated** (not a host run) | stdio contract **verified automated** (not a host run) |
| Permissions accepted/refused | no permission system observed | **not run** | **not run** (unverified, not absent) |
| Entrypoints (global/thread) | **verified** as user actions (#460) | **unverified** (host absent) | **absent** (docs + static inspection); live confirmation not run |
| App-only tools hidden from model | **verified** (#460: model tool list empty) | **unverified** | **static evidence only** (visibility normalization present); live confirmation not run |
| Model-free opening | **verified** (#460) | **unverified** | **absent** via Entrypoints; experimental fallback below |
| Restoration (close/reopen) | **verified** (#460) | **unverified** | automated stdio contract only; live not run |
| Inline / panel display | inline **verified** (#460) | **unverified** | docs: inline only, panel **absent per docs**; live not run |
| Quick navigation (Prev/Next/select) | **verified** (#460) + automated both transports | **unverified** | automated stdio contract only; live not run |
| Editor navigation | not implemented in this bundle (#468 owns it) | — | — |

## Experimental fallback — implemented, DEFAULT OFF (spec #457 decision 4)

Because direct (Entrypoint) opening is absent from VS Code's documented
capabilities and from the installed Insiders build, the server supports an
explicitly activated experimental option:

```json
{
  "mcpServers": {
    "codetourApp": {
      "type": "stdio",
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/experiments/mcp-apps/node_modules/tsx/dist/cli.mjs",
               "/ABSOLUTE/PATH/TO/experiments/mcp-apps/main.ts", "--stdio"],
      "env": {
        "CODETOUR_WORKSPACE": "/ABSOLUTE/PATH/TO/GIT-WORKTREE",
        "CODETOUR_EXPERIMENTAL_MODEL_OPENING": "1"
      },
      "tools": ["*"]
    }
  }
}
```

Semantics (pinned by `contract-stdio.test.mjs`):

- Only the exact value `"1"` enables it; unset or any other value keeps the
  default app-only contract (`visibility: ["app"]` on both tools).
- When enabled, **only `show_codetour`** becomes model-visible
  (`visibility: ["model", "app"]`). `codetour_step` stays `["app"]`, so step
  navigation remains model-free. Entrypoints and the resource URI are
  unchanged — the same interface is kept.
- **Cost** (documented per spec decision 4): the model sees `show_codetour` in
  every session's tool list (context tokens per session), may call it at
  times the user did not choose (an LLM call with input/output tokens and
  latency), and opening becomes model-mediated instead of a pure user action.
  **This fallback does not validate model-free opening** — the spec's exit
  criterion "ouverture et navigation sans modèle" can only be validated by
  direct Entrypoint opening in a Host that implements it (verified today only
  in basic-host, #460).

## Known upstream VS Code issues (retrieved 2026-12-28)

- microsoft/vscode#336916 — tool `annotations` prevented MCP App rendering:
  **closed**, fixed in milestone 1.144.0 (this build 1.152.0 is newer). Our
  tools declare `readOnlyHint`; live rendering remains unverified here.
- microsoft/vscode#345894 — app→server `tools/call` `_meta` dropped: **closed**,
  milestone 1.146.0. Our app calls carry only name/arguments.
- microsoft/vscode#343243, #345186, #347326 — agent-host sessions dropped
  `_meta` from rebuilt tool results so restored app cards rendered empty:
  **closed**, milestones 1.145.0 / 1.149.0 / 1.147.0. Restoration in a live
  VS Code session remains unverified here.

## Automated verification (NOT a manual host validation)

All on Node 24.18.0 / npm 12.0.1, macOS 26.6.2 arm64, 2026-12-28:

- `npm run typecheck --prefix experiments/mcp-apps` — clean.
- `npm run test:contract --prefix experiments/mcp-apps` — **13/13 pass**:
  the 9 HTTP contract tests (#460/#466, unchanged) plus 4 new stdio tests in
  `contract-stdio.test.mjs` (the exact transport VS Code uses):
  1. stdio discovery: same tools, Entrypoints metadata, app-only visibility,
     resource read with CSP + per-read nonce.
  2. stdio navigation on a real two-step Tour: open, Next, Previous, direct
     selection, reopen restores the selection, invalid step refused without
     mutation.
  3. The experimental fallback stays off by default (and for any opt-in value
     other than exactly `"1"`).
  4. The opt-in exposes only `show_codetour` to the model; `codetour_step`
     stays app-only; the model-called opening path works.
- `npm run test:clean-install --prefix experiments/mcp-apps` — **1/1 pass**.

These are official-client protocol tests over stdio/HTTP. They validate the
server bundle, not a VS Code host session.

## Not run (honest — unverified is not absent, and not a pass)

- **No live VS Code Stable session**: the host is not installed on this
  machine and the ticket forbids installing system software. Every Stable
  cell above is unverified.
- **No live VS Code Insiders + Copilot session**: the available UI-automation
  tooling (Playwright MCP) drives browsers only, not the Electron shell; an
  isolated `--user-data-dir` profile has no Copilot sign-in; and driving the
  real user profile would risk changing user host settings (workspace trust,
  MCP permissions), which the ticket forbids. All Insiders statements above
  are version detection, static build inspection and automated protocol
  tests — not a live host validation.
- Consequently **permissions accepted/refused, inline rendering, restoration,
  quick navigation and editor navigation inside a real Copilot session remain
  unverified** on both editions.
- Linux/Windows local runs: not run (the CI `mcp-apps` matrix covers them).

## Setup (unchanged from the spike; see the fallback above for the opt-in)

Install root dependencies, the description-renderer dependencies and the
experiment's local dependencies, then build:

```bash
npm ci
npm ci --prefix packages/description-renderer
npm install --prefix experiments/mcp-apps --no-package-lock --no-audit --no-fund
npm run build --prefix experiments/mcp-apps
```

Create a workspace-root `.mcp.json` in the Git workspace you are testing (the
`tsx` path template above is illustrative — replace paths with the actual
installed ones). Without the opt-in env var, `show_codetour` is app-only with
global/thread Entrypoints (#460): a Host that implements Entrypoints opens the
reader on a user action; VS Code currently documents no Entrypoints support,
so on VS Code the reader is reachable only through the experimental fallback
above, with its documented cost.

## Single UI, including browser Hosts

The **same** `dist/mcp-app.html` is served to VS Code, `basic-host` in a browser
and a future Zed MCP Apps Host. No separate CodeTour Web UI, React fork or
host-specific renderer is planned. The goal is identical UI components and
tools, **not** identical Host-provided capabilities.

## Important limitations

- MCP Apps in VS Code are **Experimental** and **inline-only** per
  documentation; no permanent CodeTour dock.
- Descriptions render as rich Markdown through the shared ADR 0007 pipeline,
  sanitized server-side; Mermaid fences still reach the bundle as the author's
  source (ticket #467 owns diagram drawing).
- This spike does **not** control the editor or implement navigation to the
  line (ticket #468 owns code/diff reading and host adapters).
- The CodeTour extension and Zed ACP port remain unchanged.
- `readOnlyHint` is an annotation, not a bypass of approval.

## Next gate

A live VS Code Insiders + Copilot session (and a Stable install) performed by a
human with a signed-in Copilot, recording PASS/FAIL, exact versions, stdio
logs, screenshots and the no-model-call counter for step navigation in issue
#457. Then Zed (#473).
