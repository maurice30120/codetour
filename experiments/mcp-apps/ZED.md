# Zed evaluation — MCP Apps spike #457, ticket #473

- **Ticket**: #473 (P2, part of spec #457, revised scope) — evaluate hosting the same MCP App bundle in Zed
- **Verdict**: **NO-GO** (motivated, evidence-based). A motivated NO-GO does not block the migration (ticket AC3; spec #457 exit criteria P2).
- **Date**: 2026-12-28, macOS 26.6.2 (25G83) arm64
- **Decision record**: ADR 0055 (`docs/adr/0055-record-the-zed-mcp-apps-host-evaluation.md`)

## Host environment on this machine (verified, read-only inspection)

- **Zed 1.33.0** — `zed --version` prints `Zed 1.33.0 – /Applications/Zed.app` (run 2026-12-28). This is the **latest stable** release (2026-12-16, per https://zed.dev/releases/stable fetched 2026-12-28), so the installed build is also the current upstream stable; no newer stable exists to check.
- Binary statically inspected: `/Applications/Zed.app/Contents/MacOS/zed` (Mach-O arm64, 183.6 MB; `Contents/Frameworks/` is empty — the one binary is the whole app).
- `~/.config/zed/settings.json` was **read only, never written** (the ticket forbids changing real host settings). It is JSONC with comments.

## What the shipped bundle requires from a host (verified in this tree)

From `src/cli/mcpApp/server.ts` and `src/cli/mcpApp/mcp-app.html` (ext-apps SDK 2.2.0, server/client 2.3.1), a host must provide all of:

1. **MCP Resources** — `resources/read` on `ui://codetour/reader` (`READER_RESOURCE_URI`) serving the single-file HTML bundle.
2. **`_meta.ui` metadata** — `resourceUri` on tools, and `visibility: ["app"]` filtering so app-only navigation tools (`codetour_step`, …) stay hidden from the model (spec #457 decision 3, P0 isolation).
3. **Entrypoints** — `[{ type: "global" }, { type: "thread" }]` on `show_codetour`.
4. **A sandboxed iframe/webview** enforcing the bundle CSP: `default-src 'none'; script-src 'nonce-…'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`, with a fresh nonce stamped per resource read.
5. **The app↔host protocol** — `ui/initialize`, `ui/message`, and app-initiated `callServerTool` round-trips (actions returned to the server).

## Native MCP direct — VERIFIED ABSENT (three independent sources agree)

1. **Primary documentation** (https://zed.dev/docs/ai/mcp, fetched 2026-12-28): *"Zed currently supports MCP's Tools and Prompts features."* Resources are not listed; MCP Apps, `ui://` and `_meta.ui` are not mentioned anywhere on the page.
2. **Static inspection of the installed Zed 1.33.0 binary** (read-only, `strings` on the Mach-O):

   | Probe | Matches | Reading |
   |---|---|---|
   | `context_servers` | 11 | sanity — MCP config key present |
   | `tools/list` | 5 | sanity — Tools supported |
   | `prompts/list` | 1 | sanity — Prompts supported |
   | `resources/read` | **0** | Resources absent |
   | `resources/list` / `resources/templates/list` / `notifications/resources` | **0** | Resources absent |
   | `_meta.ui` | **0** | MCP Apps metadata absent |
   | `ui://` | **0** | MCP Apps resource scheme absent |
   | `resourceUri` | **0** | absent |
   | `mcp.apps` / `mcp_apps` / `mcpapps` (case-insensitive) | **0** | absent |
   | `WKWebView` | **0** | no Apple webview; the single `webview` match is an accessibility-role name string, not a webview implementation |
   | `visibility` / `entrypoint` | 31 / 6 | all unrelated (CSS visibility, collaboration channels, devcontainer `entrypoint`, wasm entrypoint, bundled TS docs) |

3. **Upstream source** (zed-industries/zed `main`, GitHub code search, 2026-12-28):
   - `"_meta.ui" repo:zed-industries/zed` → **0 results**; `"ui://" repo:zed-industries/zed` → **0 results**.
   - `ResourcesRead repo:zed-industries/zed` → only `crates/context_server/src/types.rs` (the request *type definition*; never used anywhere else in the repo). `ListTools` → `types.rs` **and** `listener.rs` (actually used). The Resources request types are dead code — consistent with the binary carrying zero `resources/read` strings (the linker strips the unused `&'static str` constants).

**Consequence even for the tools-only subset**: with no `_meta.ui.visibility` filtering, the app-only navigation tools would be exposed to the model, violating spec #457 decision 3 (P0 isolation) — and the reader resource could never be rendered anyway (no Resources, no webview). Native MCP direct cannot host this bundle, and cannot host a conformant subset of it.

## External ACP — bundle hosting VERIFIED ABSENT; the façade path is verified separately

- Zed hosts external agents over ACP (https://zed.dev/docs/ai/external-agents, fetched 2026-12-28); the CodeTour ACP façade registration (`agent_servers.CodeTour` → `codetour acp serve`) is the supported `zed-acp` proposal of ticket #472.
- That façade **was verified end-to-end on this pinned Zed 1.33.0** by spec #428/#446 (ADR 0052; `spec-446-notes/manuel-zed.md`): Tour/Step selectors, Step blocks, follow locations, `file://` code links with `#L` positions, per-Step conversations, cancellation. It is a **transcript surface** (ADR 0047 blocks) — it renders no `ui://` resource and hosts no iframe, so it is not the MCP App bundle.
- **MCP Apps over ACP is an open upstream feature request**: zed-industries/zed discussion **#58470** (opened 2026-06-03, still open; single comment 2026-08-21, fetched 2026-12-28). It states plainly: *"Zed doesn't yet support any form of webview in gpui"*, and proposes Zed running its own MCP client plus a sidecar proxy plus an agent-panel webview. **No PR references #58470** (GitHub PR search `58470 repo:zed-industries/zed` → 0 results, 2026-12-28).
- Zed's docs "Agent Path Support" table says external agents can receive forwarded MCP servers over ACP — but per #58470's own proposal, rendering the app would still require the absent Zed-side webview; forwarding changes nothing for MCP Apps.
- **Webview anywhere in Zed**: issue **#21208 "Webview via Extensions"** is **open since 2024-11-26** (48 comments) — no webview surface exists in Zed at all, in any extension or panel context.

## Upstream branch — NONE (verified 2026-12-28)

- No PR or branch implements MCP Apps: code search `"_meta.ui"` / `"ui://"` in zed-industries/zed → 0; PR search `MCP Apps repo:zed-industries/zed` → only unrelated OAuth/context-server PRs; PR search `58470` → 0.
- The stable releases page (https://zed.dev/releases/stable, fetched 2026-12-28) contains **zero** mentions of `mcp app`, `webview`, `ui://`, `_meta.ui`, `iframe` across all release notes; the latest stable (1.33.0, 2026-12-16) equals the installed build.

## Generic bridge assessment (AC1: evaluated because the native paths are absent)

1. **In-Zed bridge (MCP proxy + isolated WebView inside Zed)**: blocked by the absent gpui webview — the primary challenge #58470 itself names, and issue #21208 has been open for two years. Building it means forking/tracking deep upstream gpui work: not minimal, not isolable. This is exactly the ticket's NO-GO condition ("le pont exige des changements profonds ou spécifiques").
2. **Out-of-Zed bridge (sidecar process hosting a browser host such as the official basic-host, plus a proxy)**: the bundle would render in a browser window **outside** Zed, not in Zed; editor navigation back into Zed would need a separate adapter; it adds a second server and a second host surface to maintain — against this run's simplification guidance (no complex generic bridge, no second server) and outside the ticket's subject ("l'hébergement du même bundle **dans Zed**"). The GO criteria (same resource, actions returned to the server, a second MCP App, permissions, CSP, Entrypoints, context cost, inline/PiP/dock) cannot be demonstrated *in Zed* by construction.
3. **Second-App genericity**: moot — no host surface exists in Zed on which to prove genericity with a second MCP App.

## Editor navigation via adapter (AC3 — tested separately, exists on the façade path)

Independent of the bundle verdict, editor navigation **exists and is verified on the ACP façade path**: follow locations (`ToolCallLocation` rows on a tool call, `src/cli/acp/follow.ts`), `file://` code links with `#L` fragments modeling Zed's `crates/acp_thread/src/mention.rs` (`src/cli/acp/codeLinks.ts`), and Step Diff Link `file://` targets (ADR 0048/0052). **Caveat carried from ADR 0052's addendum**: the corrected `file://` contract's click-through remains a PENDING manual validation on Zed 1.33.0 — the old `zed://` PASS visuals do not count for the current contract. This navigation evidence belongs to the façade path and does not rescue bundle hosting.

## Platform coverage and maintenance measurement (AC3)

- **Upstream gap**: total for the bundle — 0 of the 5 host requirements in the table above are met, on any platform (the absence is platform-independent: gpui has no webview anywhere, and the docs statement is platform-general).
- **Platform coverage**: Zed 1.33.0 ships on macOS/Linux/Windows; the capability is absent on all three. Nothing platform-specific was run here (macOS only).
- **Maintenance cost of any bridge**: tracking upstream gpui-webview and MCP-Apps work with no maintainer commitment (#58470 unanswered by maintainers since June 2026; #21208 open since November 2024). Upstream divergence would be total and permanent until upstream lands the feature.

## Validation matrix (ticket #473 acceptance criteria)

| Criterion | State | Evidence |
|---|---|---|
| AC1 — native MCP direct | **Verified absent** | docs + binary strings + upstream code (above) |
| AC1 — external ACP (bundle) | **Verified absent** | #58470 open feature request, no PR; façade is a transcript surface, not the bundle |
| AC1 — upstream branch | **Verified absent** | no PR/branch; releases page clean; installed == latest stable |
| AC1 — generic bridge (only if necessary) | **Assessed: not minimal** | in-Zed needs deep gpui webview work; out-of-Zed fails the ticket's subject and the run's simplification guidance |
| AC2 — GO demonstration (same resource, actions to server, second App, permissions/CSP/Entrypoints/context cost/inline/PiP/dock) | **Cannot be demonstrated — no host surface** | GO impossible; not claimed |
| AC3 — editor navigation via adapter, separately | **Exists on the façade path, verified** (click-through of the corrected `file://` contract still a pending manual gate) | ADR 0052, `spec-446-notes/manuel-zed.md`, `src/cli/acp/follow.ts`, `src/cli/acp/codeLinks.ts` |
| AC3 — upstream gap, platform coverage, maintenance | **Measured** | section above |
| AC3 — motivated NO-GO documented, migration not blocked | **This record + ADR 0055** | — |

## Not run (honest — static/documentary evidence is not a manual host validation)

- **No live Zed GUI session**: no agent session can drive the Zed GUI (ADR 0052 states the same constraint); the ticket forbids changing real host settings, so no `context_servers` entry was ever written to the real `settings.json`; the available UI-automation tooling (Playwright MCP) drives browsers, not the Zed shell. A live manual run on Zed 1.33.0 — configure `codetour mcp-app serve --stdio` as a context server, observe the tool list and the absence of any reader surface — remains the final confirmation gate. The absence verdict above rests on three independent static/documentary sources that agree; it is not presented as a manual pass.
- **Live VS Code Stable/Insiders + Copilot validation remains an open gate** from #463 (spec exit criterion P2 sequences the Zed verdict "après validation produit VS Code"). This NO-GO rests on Zed-side absence evidence that is independent of that gate, and per the ticket a motivated NO-GO does not block the migration.
- Linux/Windows: not run locally (macOS only); the absence evidence is platform-general by construction.

## Effect on existing records

- `src/cli/hostConfiguration.ts`'s `zed-mcp` proposal remains correctly `capability-absent` — ticket #472 wrote it as "the gated #473 evaluation, not yet run"; this record completes that evaluation with a NO-GO, so the state stays, now evidence-backed. No code change was needed.
- `zed-acp` (the façade registration) remains the supported Zed path, unchanged.
- The README's "Next gate: Zed" section is updated to point at this verdict.
