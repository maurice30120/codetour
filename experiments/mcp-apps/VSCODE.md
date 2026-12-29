# VS Code validation — MCP Apps spike #457

Ticket #463 record (2026-12-28). This document separates four kinds of
statement, and never lets one impersonate another:

- **Verified**: observed in a real run or read from the installed product.
- **Documented**: stated by official VS Code documentation (primary source,
  retrieved 2026-12-28), not observed here.
- **Absent**: evidence shows the capability is not present (docs + static
  inspection of the installed build).
- **Not run / unverified**: no evidence either way. N/A is not a pass.

## Current editor-opening status (ADR 0056 follow-up)

This section records the editor-adapter follow-up; the ticket #463 sections below remain historical evidence, not a claim that the new click was run in a real Host.

- **Confirmed Host mismatch:** VS Code Insiders 1.152.0 rejects `ui/open-link` for every non-http(s) scheme, including the existing `file://…#L…` Target URL. Changing the fragment or using a private `vscode:` URI does not pass that gate.
- **Confirmed CLI route:** direct `code-insiders --goto <abs>/src/second.ts:2` on a real fixture workspace exited 0 and opened `second.ts` with the cursor at **Ln 2, Col 1** (real-host probe, parent session).
- **Implemented and automatically tested:** a declared per-surface Editor Adapter now opens the current validated target and both diff sides through an app-only server action. The real View buttons, official-client server seam, spawned stdio transport and packaged archive are tested with fake CLIs; no test launches the user's editor.
- **Live status (cumulative project evidence, parent session through merge `5ed664c`):** after the merge, a fixture update and a host restart, the user confirmed **« Ouverture réussie »** for Next followed by **Open in editor** in the real inline Copilot view — the current-target per-surface adapter is real-host verified. That session opened the reader through the experimental opt-in below (Entrypoints are absent from this build), so the opening was model-mediated, not model-free.
- **Still manual gates:** diff-side opening and supported https external opening with an adapter declared, and the receiving-window/visible-cursor confirmation for the remaining button paths. A CLI exit 0 alone is not represented as GUI evidence.

### Declare the VS Code adapter explicitly

> **Privacy warning — do not commit this entry.** The `env` below contains the
> approving shell's machine-specific `PATH` and the absolute workspace path.
> This workspace `.mcp.json` entry **must not be committed to source control**;
> keep it local to this machine. For this POC, retaining the approval-gated
> setup-shell PATH is an explicit accepted judgement, not a removed data flow.
> `codetour host setup vscode` displays the same warning before approval.

Add one string-valued environment entry to the existing `mcpServers.codetourApp` registration (ADR 0056). Use the absolute CLI path for the actual VS Code variant:

```json
{
  "mcpServers": {
    "codetourApp": {
      "type": "stdio",
      "command": "/ABSOLUTE/PATH/TO/node",
      "args": ["/ABSOLUTE/PATH/TO/dist/cli.js", "mcp-app", "serve", "--stdio"],
      "env": {
        "CODETOUR_WORKSPACE": "/ABSOLUTE/PATH/TO/GIT-WORKTREE",
        "PATH": "/THE/PATH/OF/THE/SHELL/THAT/PERFORMED/THE/SETUP",
        "CODETOUR_EDITOR_ADAPTER": "{\"type\":\"vscode-cli\",\"command\":\"/ABSOLUTE/PATH/TO/code-insiders\",\"args\":[\"--goto\"]}"
      },
      "tools": ["*"]
    }
  }
}
```

For Stable, name `code` instead of `code-insiders`. The automated proposal writes the same declaration with `code` by default; select Insiders at setup time without probing or changing the Host separately:

```bash
CODETOUR_VSCODE_CLI=code-insiders codetour host setup vscode
# or: CODETOUR_VSCODE_CLI=/absolute/path/to/code-insiders codetour host setup vscode
```

**The registration also records the setup shell's `PATH`.** A VS Code launched
from the Dock or Spotlight spawns the server with the minimal launchd PATH
(`/usr/bin:/bin:/usr/sbin:/sbin`), on which no agent CLI lives: the reader's
Agent Catalogue resolves its fixed commands on PATH, so every profile would
report *not-installed* and no answering agent could ever be spawned (the
`codetour_agent` picker would list nothing selectable). The `env.PATH` entry
carries the PATH of the shell that performed the setup, so the Host-launched
server discovers and spawns the same agents a terminal launch would.
`codetour host setup vscode` records it automatically from the approving
shell; a hand-written registration must add it explicitly. No machine path is
hardcoded in the product, and the catalogue's commands, arguments and
read-only confinement are unchanged. The ready proposal prints the privacy
warning above **before** its approval question; the scripted-terminal regression
asserts that ordering and that refusal still writes nothing, while the separate
PATH-recording regression proves the setup-shell PATH is retained.

The proposal displays the exact JSON before approval. An older entry without the declaration is a **conflict** and is preserved, not silently migrated or removed; add the displayed environment entry manually or create a fresh registration after reviewing the conflict.

### Recursive agent-side discovery defenses (spec #457 follow-up to #461)

An ACP agent CodeTour launches to answer a Step question runs with this workspace as its working directory, so it can discover the `.mcp.json` above **itself** and spawn a second `codetourApp` — outside the #461 relay guard, which only sees the configurations CodeTour relays. Two defenses in depth keep that recursive server inert, and neither touches a Host's own launch of this registration:

1. **Launch flag (Copilot profile).** The catalogue's Copilot entry passes `--disable-mcp-server codetourApp` — the same canonical name constant (`CODETOUR_GRAPHICAL_MCP_SERVER_NAME`) the #461 relay guard filters by and this registration writes, so the three owners never drift.
2. **Environment marker + server refusal (every agent).** Every ACP agent process CodeTour launches carries the `CODETOUR_ACP_AGENT_CHILD` marker, stamped only at the agent spawn seam. `codetour mcp-app serve` refuses to start when it inherits that marker — non-zero exit, a stderr diagnostic naming the marker, no tool registered, no transport bound — whatever name the agent registered the server under and whichever agent discovered the file. A Host's own spawn carries no marker and serves normally; the CLI's self-stamped `CODETOUR_CLI_ENTRY` never triggers the refusal.

Both are pinned by automated tests at the catalogue, spawn and shipped-bundle seams. **Not live-verified here:** that the real Copilot CLI honors `--disable-mcp-server` in `--acp` mode by not spawning the server, and that an agent passes the marker env through to the MCP servers it spawns. The remaining manual gate is self-contained: in a disposable fixture workspace with this registration present, start a real Copilot ACP session, ask one Step question, and inspect its journal and child-process environment for (1) no second `codetourApp` launch and (2) `CODETOUR_ACP_AGENT_CHILD=1` inherited by any agent-spawned server. Record both outcomes as PASS or FAIL; until that real-host run, neither behavior is claimed live-verified.

### The common opening port

With a valid declaration, the reading carries `editorOpen: true` and the server exposes `codetour_open` with `visibility: ["app"]` and no Entrypoint. The View sends only:

```json
{ "sessionId": "…", "revision": 7, "target": "target" }
```

`target` is `target`, `base` or `arrival`. The server restores that session and runs `conversation.select` to observe the current Step and release the Step left behind **before** it refuses a stale revision or derives a path from the shared Tour Anchor or Step Diff Link decision. The real-server/fake-agent regression proves old-process release, no editor launch on refusal, and binding of the next real prompt to the new Step. The server does not accept a path, URL, command, argument list or `shell` from the model or View. The configured command and args never appear in the reading. The adapter resolves lexical and native-real paths, requires an existing file inside the canonical Tour Workspace, and spawns with `shell: false`; the validated `path:line` follows the configured args ending in `--goto`. Diff sides use line 1 because their links display no line position. A snapshot under a linked worktree's external Git directory is outside that workspace and is refused.

Without a declaration, `codetour_open` is absent and the View keeps `ui/open-link` with its copyable limit. Supported http(s) links always keep `ui/open-link`, even with an adapter. Malformed declarations and unknown adapter types fail closed. Opening starts no agent and sends no prompt; navigation remains model-free.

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
| Entrypoints (global/thread) | **verified** as user actions (#460) | **unverified** (host absent) | **absent** in this build (docs + static inspection; live-confirmed by the parent session, which used the opt-in fallback below) |
| App-only tools hidden from model | **verified** (#460: model tool list empty) | **unverified** | **static evidence only** (visibility normalization present); live confirmation not run |
| Model-free opening | **verified** (#460) | **unverified** | **absent** via Entrypoints; experimental fallback below |
| Restoration (close/reopen) | **verified** (#460) | **unverified** | automated stdio contract only; live not run |
| Inline / panel display | inline **verified** (#460) | **unverified** | inline render **verified live** (parent session: the MCP App rendered inline in Copilot Chat); panel **absent per docs** |
| Quick navigation (Prev/Next/select) | **verified** (#460) + automated both transports | **unverified** | automated stdio contract + live Next/Previous **verified** (parent session) |
| Editor navigation | #468 Host link preserved; ADR 0056 adapter covered by automated fake-CLI contracts; basic-host not re-measured | **unverified** | direct `code-insiders --goto` **verified**; Next → Open in editor **user-confirmed live** through merge `5ed664c` (parent session, opt-in configuration); diff-side and https opening **not run** |
| Host-registration PATH privacy | setup-display automation **verified (final review)**: warning precedes approval; refusal writes nothing; setup-shell PATH remains recorded | **not separately executed** | same transport-independent setup automation **verified**; no real Host settings written and GUI-launched PATH discovery remains an open live gate |

Cells marked « parent session » are **cumulative project evidence** from the
real Insiders 1.152.0 + Copilot Chat 0.80.2026121808 session on this bundle
through merge `5ed664c` — not re-run by ticket #470, whose own evidence is the
automated suites plus a live basic-host run (see the #470 record in
[README.md](README.md)).

> **Ticket #470 (2026-12-28) extended this matrix to full reader functional
> parity** — navigation, restoration, Markdown, images, Mermaid, code, diffs,
> editor opening, conversations and review — with the exact automated evidence
> per host run by that ticket plus a live basic-host run on the current
> bundle. See the « Ticket #470 verification record — functional parity matrix
> and host limits » section in [README.md](README.md), which distinguishes
> what #470 itself ran from the cumulative parent-session evidence cited
> above. **User decision, stated inline: real Insiders stands in for the
> Stable target this pass — VS Code Stable was not separately executed, is not
> installed, and no distinct Stable pass is claimed; this is not a blocker.**
> The open live gates in real Insiders + Copilot (agent picker, failed-answer
> handling, diff-side/https opening, explicit question and return, review
> creation and analysis, close/reopen, interruption, two-workspace isolation,
> live image/Mermaid/diff painting) remain manual gates for the parent. The
> trusted agent-catalogue PATH recording remains in the approval-gated
> registration as an explicit accepted POC judgement; the pre-approval warning
> that its machine-specific PATH/workspace entry must not be committed is now
> pinned by the scripted setup-display test (see above). Its live gate in a
> GUI-launched host is not claimed complete. Recursive-discovery defenses are
> integrated, but their real Copilot-side launch-flag and marker-inheritance
> gates remain open. Final-review automated regressions also cover stale-editor
> boundary cleanup, the later none-to-first selection revision, and shared
> code/diff review-target spelling; they are not real-host reruns.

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

- `npm run typecheck --prefix experiments/mcp-apps` — clean (pre- and post-merge).
- `npm run test:contract --prefix experiments/mcp-apps` — **13/13 pass**
  pre-merge; **22/22 pass** after merging integration tip `aaddd00`
  (#467/#468): the 18 HTTP contract tests (#460/#466/#467/#468) plus the 4
  stdio tests in `contract-stdio.test.mjs` (the exact transport VS Code uses):
  1. stdio discovery: same tools, Entrypoints metadata, app-only visibility,
     resource read with CSP + per-read nonce.
  2. stdio navigation on a real two-step Tour: open, Next, Previous, direct
     selection, reopen restores the selection, invalid step refused without
     mutation (target asserted with #468's anchor-line spelling).
  3. The experimental fallback stays off by default (and for any opt-in value
     other than exactly `"1"`).
  4. The opt-in exposes only `show_codetour` to the model; `codetour_step`
     stays app-only; the model-called opening path works.
- `npm run test:ui --prefix experiments/mcp-apps` — **5/5 pass** post-merge
  (#467 diagram view-state unit tests).
- `npm run test:clean-install --prefix experiments/mcp-apps` — **1/1 pass**
  pre- and post-merge.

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
- The review-sync deferred-action races, Review Ask painting after Stop, and
  same-identity restoration after technical release are verified at the
  compiled View/protocol seams only; their live Host painting and the Host's
  re-presentation of `sessionId` remain unverified here.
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

**From the installed CLI (ticket #471)** — the standalone archive ships the
same server and its UI bundle, so no checkout is needed. Point `.mcp.json` at
the installed `codetour` launcher instead:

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

The installed launcher runs the bundled `dist/cli.js`, which serves the same
production server (`src/cli/mcpApp/server.ts`) with the `dist/mcp-app.html`
that ships in the archive — one server, two launch entries. The experimental
model-opening opt-in above works identically through the installed entry
(`CODETOUR_EXPERIMENTAL_MODEL_OPENING=1` in `env`).

**Automated alternative (ticket #472):** from the Git worktree to register,
`codetour host setup vscode` proposes exactly this `.mcp.json` entry, displays
it, and writes it only after an interactive approval — the written entry
records the approving shell's `PATH` (see above), so agent discovery and
spawn work when VS Code was launched from the GUI; `codetour host remove
vscode` deletes only the entry this CLI wrote. `codetour host list` shows the
state of every proposal. See ADR 0054 and `USER-GUIDE.md` §"Registering a Host
from the CLI".

> **Ticket #460 changed the opening flow, and ticket #463 recorded the VS Code
> outcome.** `show_codetour` is app-only (`visibility: ["app"]`) with `global`
> and `thread` Entrypoints, so a model no longer sees or calls it by default:
> the reader opens on a user action from the Host's own UI. Ticket #463 found
> no documented VS Code Entrypoints support and zero `.entrypoints` reads in
> the installed Insiders 1.152.0 build (direct opening absent there), so the
> model-invoked flow exists only through the explicit experimental opt-in
> documented in the fallback section below — not in the default configuration.
> A live Copilot session remains not run (see "Not run").
>
> **Ticket #461 minimized the opening result and isolated the graphical
> context.** `show_codetour` now answers with a short text acknowledgement
> carrying no reading data — its only `structuredContent` is the opaque
> `sessionId` handle the View presents back on every call (ticket #464) — and
> the View fetches the reading itself through the app-only `codetour_reading`
> and `codetour_step` tools, so even the model-invoked opt-in above leaks no
> reading data. The
> registration name `codetourApp` above is the **canonical name** the ACP relay
> guard (`codetour-agent-management` `src/mcpServerGuard.ts`) excludes from MCP
> server configurations relayed to ACP agents, while every other server is
> preserved. Keep this registration name unchanged so the exclusion keeps
> matching; a differently-named registration bypasses the name match (the
> app-only visibility declaration remains the primary defense).

Expected evidence:
- Tool metadata has `_meta.ui.resourceUri`.
- One real Tour is displayed in a sandboxed UI with at least two Steps.
- Previous/Next and Tour/Step selection invoke only `codetour_step`, not a model.
- Empty and stale selections are reported cleanly. A delayed Ask/Stop/Annotate/
  Analyze carrying the previously displayed revision is refused after navigation,
  with no prompt, comment write, analysis or stop on the newly selected Step.
- View teardown releases the technical agent processes. When the Host presents
  the same `sessionId` on reopen, the still-valid selection is restored; an
  opening without that identity starts isolated. Record whether the Host actually
  re-presents the identity rather than assuming it does.
- A file Step shows its target with the Tour Anchor line, the Code Provenance
  and the code preview; a Changes Tour diff Step shows the complete diff and
  its Step Diff Link with both snapshot sides (ticket #468).
- With a declaration, « Open in editor » / diff-side buttons call only the
  app-only `codetour_open` action; record the real receiving window and visible
  cursor/diff. Without one they keep the Host link adapter or state the limit.
  A supported https link still opens externally, not in the editor.
- No dependence on VS Code UI APIs in `ui.ts` or `server.ts`.

## Single UI, including browser Hosts

The **same** `dist/mcp-app.html` is served to VS Code, `basic-host` in a browser
and a future Zed MCP Apps Host. No separate CodeTour Web UI, React fork or
host-specific renderer is planned. The goal is identical UI components and
tools, **not** identical Host-provided capabilities.

## Important limitations

- MCP Apps in VS Code are **Experimental** and **inline-only** per
  documentation (not `fullscreen`, not `pip`), not a permanent CodeTour dock.
- Descriptions render as rich Markdown (headings, lists, links, code blocks,
  images) through the shared ADR 0007 pipeline, sanitized server-side. Mermaid
  fences are drawn by the shared description renderer as sanitized SVG data
  URIs (ADR 0045 rasterized mode — the bundle has no Mermaid runtime of its
  own), with zoom, pan and reset controls in the bundle (ticket #467); an
  invalid fence shows the shared compact warning without blocking reading.
- Editor opening requires an explicit trusted declaration (ADR 0056). Without
  it, the Host's `ui/open-link` adapter and its limit are unchanged. Automated
  fake-CLI tests prove argv, confinement and app-only routing, but the new
  button's real-Host GUI behavior remains a manual measurement, not a pass.
- The CodeTour extension and Zed ACP port remain unchanged.
- `readOnlyHint` is an annotation, not a bypass of approval.

## Next gate

The parent performs the final real-Host verification: a live VS Code Insiders
+ Copilot session (and a Stable install when available) with the explicit CLI
declaration, recording PASS/FAIL, exact versions, the receiving window, visible
Ln/Col or diff sides, stdio logs, screenshots and the no-model-call counter for
navigation and opening in issue #457. This implementation did not drive the real
Host or change real settings. Zed remains governed by #473's NO-GO record.
