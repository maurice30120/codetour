# Mistral Vibe evaluation — MCP Apps spike #457, spec #490

- **Spec**: #490 (part of spec #457) — verify the compatibility of the single
  CodeTour MCP App bundle with Mistral Vibe, reading without an LLM.
- **Date**: 2026-12-28, macOS 26.6.2 arm64
- **Bundle under test**: the shipped CLI bundle of integration tip `3527253`
  (`dist/cli.js` + `dist/mcp-app.html`, 282,511 bytes on disk), built with the
  pinned Node 24.18.0 — the same bundle the #470 matrix covers. Witness: the
  official-client contract suite (`npm run test:contract --prefix
  experiments/mcp-apps`) passes **34/34** on this exact tree, so any host-side
  failure would isolate to the host, not the bundle. No failure occurred.
- **Verdict summary**:
  - **Vibe App Server boundary (`session/mcpApp/*`, stdio): GO.** Discovery,
    resource read, app-only tool calls, model-free navigation A → B → A and
    the opening call were all verified live with no model call (evidence
    below).
  - **Vibe terminal (CLI 3.2.9) as a reader host: NO-GO.** The terminal
    cannot render `ui://` resources and exposes no MCP Apps surface; the
    terminal reader (`codetour --renderer terminal`) is the reading path
    there (verified on the same Tour).
  - **Vibe Desktop (graphical client): NOT VERIFIED.** Not installed on this
    machine; the App Server code names it as the client that declares
    `mcpServerApps` (DSK-2287). No full-compatibility claim is made for any
    Vibe client: the five capabilities are demonstrated at the App Server
    boundary, not in a real Vibe client UI.

This document separates four kinds of statement, and never lets one
impersonate another:

- **Verified**: observed in a live run against the distributed Vibe 3.2.9, or
  read from the installed product.
- **Documented**: stated by the installed product's own source or comments,
  not observed in a run here.
- **Absent**: evidence shows the capability is not present (static inspection
  of the installed build).
- **Not run / unverified**: no evidence either way. N/A is not a pass.

## Host environment (verified, read-only inspection)

- **Mistral Vibe 3.2.9**, distributed build installed as the `mistral-vibe`
  uv tool (`vibe --version` → `vibe 3.2.9`). This is the **published,
  distributed version** — not a build of `main`; every result below describes
  that published version only. Three components matter:
  - `vibe-app-server` 3.2.9 — the Python App Server every client talks to
    (stdio JSON-RPC, newline-delimited); it owns the MCP routes and serves
    `session/mcpApp/readResource` and `session/mcpApp/callTool`.
  - `vibe-rs` 3.2.9 — the Rust terminal TUI (36.8 MB binary at
    `vibe/_bin/vibe-rs`).
  - `vibe-acp` — the ACP entry (Vibe as an agent; covered by the #457 ACP
    tests, not by this host study).
- **No Vibe Desktop installed** on this machine (`/Applications` and
  `~/Applications` carry none; no `vibe-desktop` binary). No graphical Vibe
  client was available to drive.
- All runs used a **temporary `VIBE_HOME`** with a scrubbed environment; no
  existing session, configuration or installation was modified (isolation
  notes below).

## What the shipped bundle requires from a host

Same five requirements as the Zed evaluation (ZED.md), restated for Vibe:

1. **MCP Resources** — `resources/read` on `ui://codetour/reader` serving the
   single-file HTML bundle.
2. **`_meta.ui` metadata** — `resourceUri` on tools and `visibility:
   ["app"]` filtering so app-only tools stay hidden from the model.
3. **Entrypoints** — `[{ type: "global" }, { type: "thread" }]` on
   `show_codetour` for user-action opening.
4. **A sandboxed iframe/webview** enforcing the bundle CSP, with the
   app↔host protocol (`ui/initialize`, app-initiated tool calls).
5. **Actions returned to the server** — the app calls its server's app-only
   tools and the selection comes back.

Vibe splits these across two layers: the **App Server** (requirements 1, 2
and 5, plus the app↔server routing of 4) and the **client** (the sandbox of 4
and any user action of 3). The issue's premise is confirmed: the presence of
routes in the App Server does not imply a client can display or launch the
reader.

## Registration procedure (reproducible, verified)

From a distributed Vibe 3.2.9 and the installed CodeTour CLI archive (or a
built checkout's `dist/cli.js`), against a real Git workspace holding a
two-step Tour (fixture: `.tours/demo.tour` "Demo Tour 490", steps
`src/first.ts:1` "First function" and `src/second.ts:2` "Second function"):

```bash
export VIBE_HOME="$(mktemp -d)/vibe-home"     # isolated home; see isolation notes
vibe mcp add codetour --transport stdio \
  --command /ABSOLUTE/PATH/TO/node \
  --arg /ABSOLUTE/PATH/TO/dist/cli.js --arg mcp-app --arg serve --arg=--stdio \
  --env CODETOUR_WORKSPACE=/ABSOLUTE/PATH/TO/GIT-WORKTREE
```

- **Verified**: the command writes a `[[mcp_servers]]` entry (name
  `codetour`, transport `stdio`, command/args/env) into
  `$VIBE_HOME/config.toml`. Note the `--arg=--stdio` form: a bare
  `--arg --stdio` is rejected by the argument parser.
- The server then speaks MCP over stdio exactly as the #463 stdio contract
  pins; the App Server spawns it per session.

## Verification record — App Server boundary (verified live, no model call)

**Configuration actually tried** (spec #490 documentation decision): published
Vibe 3.2.9 (uv tool, not `main`); transport **stdio** (`vibe mcp add
--transport stdio`, the App Server spawning `node dist/cli.js mcp-app serve
--stdio` per session); launch via the App Server's public stdio JSON-RPC;
server version vibe-app-server 3.2.9, client probe 0.1.0; CodeTour revision
`3527253` (integration tip, bundle built with Node 24.18.0); workspace the
fixture Git worktree named by `CODETOUR_WORKSPACE`. **Permissions needed:
none beyond registering the server** — the App Server serves app-initiated
calls without asking the user (its own rule: an app-visible tool "runs when
the app calls it"; only explicit denial rules and user tool filters refuse),
and no approval prompt appeared in any run.

Method: the distributed `vibe-app-server` 3.2.9 was driven over its public
stdio JSON-RPC protocol — the same boundary a graphical client uses — with
the installed `vibe.app_server` client library. Handshake: `initialize`
request, then the `initialized` notification (without it every request is
refused "initialize must be the first request"). Wire format is camelCase
(`agentConfig`, `sessionId`); the session id of a `session/start` response
sits at `state.session.id`. **No turn was ever enqueued unless stated** — no
model call can happen without one. Environment: temporary `VIBE_HOME`,
credentials scrubbed, `VIBE_TEST_DISABLE_KEYRING=1`, and
`MISTRAL_API_KEY` set to an invalid value so the model is demonstrably
unreachable (see "Model unavailable" below).

1. **Discovery of the `_meta.ui.resourceUri` binding — VERIFIED.**
   `session/start` (no `firstTurn`) boots the session; `mcp/read` then shows
   the `codetour` server `status: "enabled"` with all **10 tools discovered**
   (`show_codetour`, `codetour_reading`, `codetour_step`, `codetour_ask`,
   `codetour_stop`, `codetour_close`, `codetour_agent`,
   `codetour_review_comments`, `codetour_review_comment`,
   `codetour_review_ask`). `session/mcpApp/readResource` with
   `{server: "codetour", uri: "ui://codetour/reader"}` returns the bundle:
   **282,508 characters**, mime `text/html;profile=mcp-app`, and a `source`
   of `{kind: "mcp_server", server: "codetour", fingerprint: "7219b8b1…"}` —
   the fingerprint the host derives the app origin from.
2. **App-only tool access, and model invisibility — VERIFIED.** Every
   discovered tool carries `enabled: false` in `mcp/read` — the App Server's
   own projection of model-audience visibility (`enabled` includes
   `MODEL_AUDIENCE in visibility` in the harness naming), so **all ten reader
   tools are hidden from the model** with the default bundle. The same tools
   are callable through the app boundary: `session/mcpApp/callTool`
   `show_codetour {}` returned the minimal acknowledgement ("CodeTour reader
   opened. The reading data stays in the app view and is not added to the
   model context.") plus `structuredContent.sessionId` — no reading data.
3. **Navigation without model, A → B → A — VERIFIED.** With the reading
   session id from the opening: `codetour_reading` returned step A ("Demo
   Tour 490 — Step 1/2: First function (src/first.ts:1)", provenance
   "Current code", the numbered code window, `targetUrl`
   `file://…/src/first.ts#L1`, revision 0); `codetour_step` with
   `{tourId, stepIndex: 1}` returned step B ("Step 2/2: Second function
   (src/second.ts:2)", revision 1); `stepIndex: 0` returned step A again
   (revision 2). Titles, targets, excerpts and provenance matched at each
   step; revisions were monotonic.
4. **Refusals without mutation — VERIFIED.** Unknown tool → typed refusal
   ("The MCP server 'codetour' has no tool 'codetour_nope'"); invalid
   arguments → typed refusal ("Invalid arguments at (root): fails
   'required'"); unknown reading-session identity → `isError` result
   ("Unknown reading session: bogus. Associate explicitly before
   selecting."); out-of-workspace Tour id (`file:///etc/passwd`) → `isError`
   ("Requested Tour is no longer available in this workspace: …"). After all
   four, `codetour_reading` still showed step A at revision 2 — **the
   selection never moved**.
5. **Opening without model — VERIFIED at the boundary, NOT verified from any
   client UI.** The `show_codetour` call itself succeeds with no model call
   (item 2). But no shipping Vibe client UI was observed exposing that
   action: the terminal has no MCP Apps surface (below), no graphical client
   was available, and **no Entrypoints support exists in Vibe 3.2.9** (no
   Entrypoint handling anywhere in the App Server's MCP path; the bundle's
   global/thread Entrypoints have no host mechanism there). In the App
   Server's model an app renders a **tool call** in the session history
   (`SessionMcpApps` attaches `mcp_app` to history entries), so without an
   Entrypoint-like client action or a model call, no view appears.
6. **Model unavailable — VERIFIED.** With the invalid key, one explicit turn
   (`session/turn/enqueue`, "Say hi") failed at the provider: session status
   `{"type": "failed", "message": "Invalid API key (from env var
   MISTRAL_API_KEY)…"}`, and the log records exactly one
   `Model call failed code=model_unauthorized … httpStatus 401` line for it.
   **After that failed turn, `codetour_step` navigation still worked**
   (step B, revision 3). Log audit of the whole run: **exactly one model call
   attempt exists — the explicit turn. Zero model calls during discovery,
   opening, navigation and refusals**; no automatic context send appears.
   The only other network traces are background catalog refreshes failing
   401 (harmless with the invalid key).
7. **Capability flag comparison — VERIFIED identical.** Re-running with
   `capabilities.mcp_server_apps: true` at `initialize` (the flag Vibe
   Desktop declares) changes nothing at the boundary: same discovery, same
   resource read, same calls, same refusals. The flag only signals client
   rendering support (used for plugin unsupported-parts reporting); the
   routes are served regardless.
8. **Model-mediated opening opt-in — VERIFIED (discovery side).** With
   `CODETOUR_EXPERIMENTAL_MODEL_OPENING=1` in the server environment,
   `mcp/read` shows `show_codetour` as `enabled: true` (model-visible) and
   the other nine tools still `enabled: false` — the #463 fallback semantics
   hold at the Vibe boundary. Cost, as documented for VS Code: the model sees
   the opening tool in every session's tool list and may call it (LLM
   tokens, model-mediated opening); this does **not** validate model-free
   opening, and in the Vibe terminal no view renders either way (below) —
   only the text acknowledgement would appear in chat. Not run with a real
   model.

## Vibe terminal (CLI 3.2.9) as a reader host — ABSENT (NO-GO)

Static inspection of the installed `vibe-rs` 3.2.9 binary (36.8 MB, read-only
`strings` probes):

| Probe | Matches | Reading |
|---|---|---|
| `mcpServerApps` / `mcp_server_apps` | **0** | the terminal declares no MCP Apps rendering capability |
| `session/mcpApp` / `mcpApp/readResource` | **0** | the terminal never calls the app routes |
| `ui://` | **0** | no `ui://` resource handling |
| `resourceUri` | **0** | no `_meta.ui.resourceUri` binding handling |
| `mcp_catalog` methods (add/remove/login/logout/read/toggle/refresh) | present | MCP server **management** only |
| `entrypoints` | 2 | both are uv-receipt strings ("receipt entrypoints unreadable", "bin/python entrypoints") — unrelated to MCP Apps Entrypoints |

The installed App Server source agrees
(`vibe/core/plugins/unsupported.py`): *"Vibe Work runs a plugin's Views, the
MCP Apps of its own MCP servers and its volumes; Vibe does not yet, except
the MCP Apps of a client that renders them (Vibe Desktop, DSK-2287: it
declares `mcpServerApps` at `initialize")."*

**Consequence**: in the Vibe terminal the reader cannot be displayed or
launched graphically — with the default bundle the model never sees the
app-only tools, and no client surface renders `ui://` resources. This is a
reproduced host limitation, a valid result of this study, not a CodeTour
defect: the same bundle works in basic-host and at the Vibe App Server
boundary. **No CodeTour-side change was made** (the contract is met; the gap
is the client's).

## Vibe Desktop (graphical client) — NOT VERIFIED

- **Documented** (installed App Server source/comments): Vibe Desktop is the
  client that declares `mcpServerApps` at `initialize` (DSK-2287) and renders
  MCP Apps of local MCP servers; the `session/mcpApp/*` responses carry the
  `source` (server + fingerprint) a host derives the app origin from.
- **Not run**: Vibe Desktop is not installed on this machine; no graphical
  Vibe client was driven. Whether Desktop exposes a user action that opens an
  app-only Entrypoint tool **without a model call** (requirement 3) remains
  an open gate — the boundary serves the call (item 5 above), but no client
  UI was observed offering it.

## Capability matrix (spec #490 — the five capabilities, evaluated separately)

| Capability | Vibe App Server boundary (stdio) | Vibe terminal 3.2.9 | Vibe Desktop |
|---|---|---|---|
| 1. Discovery of the `_meta.ui.resourceUri` binding | **Verified** — 10 tools discovered; `ui://codetour/reader` served (282,508 chars) with source fingerprint | **Absent** — no `ui://`/`resourceUri` in the binary | Not verified |
| 2. Interactive rendering | Not verified — the boundary serves the bundle; no sandbox was driven | **Absent** (NO-GO) | Not verified (declares `mcpServerApps` per source comments; not installed) |
| 3. App-only tool access | **Verified** — opening/reading/step called via `session/mcpApp/callTool`; all 10 tools `enabled: false` (model-invisible) | n/a — no app surface | Not verified |
| 4. Navigation without model | **Verified** — A → B → A (revisions 0→1→2), also after a failed model turn (revision 3) | n/a — use the terminal reader below | Not verified |
| 5. Opening without model | **Verified at the boundary** — the `show_codetour` call succeeds with no model call; **no client UI action verified**; Entrypoints absent in 3.2.9 | **Absent** | Not verified |

**Full compatibility (the five capabilities demonstrated in one real client)
is NOT claimed for any Vibe client.** What is demonstrated: the bundle
satisfies the common MCP Apps contract at the Vibe App Server boundary with
zero model calls, and the terminal reader covers reading in the Vibe
terminal.

## Terminal reading fallback (verified on the same Tour)

When the graphical rendering is missing, the terminal reader is the reading
path in a Vibe terminal — no MCP Apps involved, no model involved:

```bash
cd /ABSOLUTE/PATH/TO/GIT-WORKTREE
codetour "Demo Tour 490"        # --renderer terminal is the default
```

- **Verified** in a pty on the same fixture: the reader paints "Demo Tour
  490 · Current code · step 1/2", the target `src/first.ts:1`, the title
  "First function", the description and the numbered code window; the
  footer keymap offers `←/→ step · j/k scroll · a ask · o VS Code`.
  Ordered paint evidence across arrow-key input: step 1/2 → `src/first.ts:1`
  → First function → Second function → First function (**A → B → A**).
- The reader requires an interactive TTY ("TermDOM requires an interactive
  terminal (TTY)" when stdin is piped) — run it in the terminal itself, not
  through a pipe.
- An answering agent starts only on the explicit `a` (ask) action; reading
  and navigation start nothing.

## Isolation notes (verified)

- A temporary `VIBE_HOME` **alone does not isolate credentials**: on the
  first run home, a `whoami_cache.json` holding a real account payload
  appeared — the App Server read the OS keyring (service `ai.mistral.vibe`),
  which is not scoped by `VIBE_HOME`.
- True isolation for these runs: fresh `VIBE_HOME` **plus** a scrubbed
  process environment **plus** `VIBE_TEST_DISABLE_KEYRING=1`. Under that
  combination no account cache appeared and every catalog refresh failed
  401 with the invalid key.
- **A credential-less session cannot start in Vibe 3.2.9**: with the keyring
  disabled and no key at all, `session/start` is refused ("Missing
  MISTRAL_API_KEY environment variable for mistral provider"). The "model
  unavailable" state used above is an invalid key: the session boots, and
  any actual model call fails 401 (demonstrated).
- No existing session, configuration, keychain item or installation was
  modified; all probe artifacts lived under `/tmp`.

## Observation for the #457 owner (out of #490 scope, not fixed)

The reading payload's `message` field reads "This Tour has no steps." even
when a step **is** selected (`renderReading` in `src/cli/mcpApp/server.ts`
computes it from the presence of a selection rather than of a step). Benign
in practice — the text fallback uses `message` only when no step summary
exists — but misleading inside `structuredContent`. Recorded here as an
observation; fixing it belongs to #457, not to this compatibility study.

## Not run (honest — N/A is not a pass)

- **No graphical Vibe client was driven** (Vibe Desktop not installed):
  interactive rendering, sandbox CSP enforcement, Entrypoint-style opening
  from a client UI, editor link opening (`ui/open-link` / `openLinks`
  handling of `file://`) and per-client permissions are all **unverified**.
- **No real model was used**: the model-mediated opt-in was verified on the
  discovery side only; a live model call of `show_codetour` in a Vibe client
  was not run.
- **No token/cost measurement** was taken (out of scope).
- macOS only; the boundary evidence is platform-general by construction
  (stdio JSON-RPC), but no Linux/Windows run was performed.
- The probe harness lived in `/tmp` and was not committed: this study adds
  no test bench (out of scope). The procedure above plus the recorded
  request/response shapes are the reproducible record.
