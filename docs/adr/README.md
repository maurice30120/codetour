# Architecture Decision Records

Each file records one decision, under its own number: the Records table cites each record once, with its link. Numbers are sequential, and a gap stays a gap: no record is ever renumbered to fill one.

Before release 0.2.0 the records carried other numbers, and some were retired with the features they described. Commits, pull requests, issues and the CHANGELOG written before 0.2.0 use the former numbers: read them through the tables below. Inside this repository, a reference to a retired record is written “former ADR NNNN”.

## Records

| ADR | Former number | Decision |
|---|---|---|
| 0001 | 0001 | [Expose two specialized tour generation tools](0001-expose-two-specialized-tour-generation-tools.md) |
| 0002 | 0002 | [Use stable generated tour files](0002-use-stable-generated-tour-files.md) |
| 0003 | 0003 | [Limit V1 tours to safe content](0003-limit-v1-tours-to-safe-content.md) |
| 0004 | 0004 | [Use different Git reference policies by tour type](0004-use-different-git-reference-policies-by-tour-type.md) |
| 0005 | 0007 | [Render Mermaid diagrams within CodeTour](0005-render-mermaid-diagrams-within-codetour.md) |
| 0006 | 0008 | [Drop VS Code Web support](0006-drop-vscode-web-support.md) |
| 0007 | 0009 | [Centralize Markdown rendering and sanitization](0007-centralize-markdown-rendering-and-sanitization.md) |
| 0008 | 0010 | [Keep the commits actually analyzed in a Changes Tour](0008-persist-resolved-changes-tour-comparison.md) |
| 0009 | 0011 | [Pin the development and CI Node toolchain](0009-pin-the-development-and-ci-node-toolchain.md) |
| 0010 | 0012 | [Pin vscode-jsonrpc 8.2.0 at the root for the extension bundle](0010-pin-vscode-jsonrpc-at-the-root-for-the-extension-bundle.md) |
| 0011 | 0013 | [Run Tour Step Conversations over ACP as a read-only client](0011-run-tour-step-conversations-over-acp-as-a-read-only-client.md) |
| 0012 | 0014 | [Fall back between ACP agents using provider-specific modes](0012-fallback-between-acp-agents-with-provider-modes.md) |
| 0013 | 0015 | [English UI and code, model answers in the reader's language](0013-english-ui-and-code-answers-in-the-prompt-language.md) |
| 0014 | 0016 | [Retain Node.js and npm for development and CI](0014-retain-nodejs-and-npm-for-development-and-ci.md) |
| 0015 | 0017 | [Package the native rasterizer per platform](0015-package-the-native-rasterizer-per-platform.md) |
| 0016 | 0018 | [Keep native playback with an optional Expanded Description View](0016-keep-native-playback-with-an-optional-expanded-view.md) |
| 0017 | 0019 | [Keep Tour Step Conversations in panel-scoped memory](0017-keep-step-conversations-in-panel-scoped-memory.md) |
| 0018 | 0020 | [Render Changes Tour diffs from persisted Git snapshots](0018-render-changes-tour-diffs-from-persisted-git-snapshots.md) |
| 0019 | 0021 | [Ground Tour Step Conversations in the displayed code](0019-ground-step-conversations-in-the-displayed-code.md) |
| 0020 | 0022 | [Edit Tour Step descriptions in native Markdown documents](0020-edit-step-descriptions-in-native-markdown-documents.md) |
| 0021 | 0024 | [Show Mermaid source in the terminal reader](0021-show-mermaid-source-in-the-terminal-reader.md) |
| 0022 | 0025 | [Render the terminal reader on the alternate screen](0022-render-the-terminal-reader-on-the-alternate-screen.md) |
| 0023 | 0026 | [Answer Step questions in a right-hand terminal panel](0023-answer-step-questions-in-a-right-hand-terminal-panel.md) |
| 0024 | 0027 | [Adopt the OpenCode dark palette in the standalone readers](0024-adopt-the-opencode-dark-palette.md) |
| 0025 | 0028 | [Give the terminal reader an OpenCode-style layout](0025-give-the-terminal-reader-an-opencode-style-layout.md) |
| 0026 | 0029 | [Keep optional voice narration out of the terminal rendering](0026-keep-optional-voice-narration-out-of-the-terminal-rendering.md) |
| 0027 | 0031 | [Share one Tour Step Conversation store above the responder seam](0027-share-one-tour-step-conversation-store-above-the-responder-seam.md) |
| 0028 | 0032 | [Spell inline identifiers from a fixed dictionary](0028-spell-inline-identifiers-from-a-fixed-dictionary.md) |
| 0029 | 0041 | [Deliver CodeTour as an Agent Plugins 1.0 plugin with one guarded generation run](0029-deliver-codetour-as-an-agent-plugins-1-0-plugin-with-one-guarded-run.md) |
| 0030 | 0042 | [Record CodeTour run usage metrics in the run state as plugin-side observability](0030-record-copilot-run-usage-metrics-in-the-run-state.md) |
| 0031 | 0043 | [Report the served CodeTour integration before each Copilot generation](0031-report-the-served-codetour-integration-before-each-generation.md) |
| 0032 | 0047 | [ADR 0032 — Open the Tour in VS Code through the extension's URI contract](0032-open-tour-in-vs-code-over-the-extension-uri-contract.md) |
| 0033 | 0048 | [ADR 0033 — Select the ACP agent and model explicitly, from a probed local catalogue](0033-select-the-acp-agent-and-model-explicitly.md) |
| 0034 | 0049 | [ADR 0034 — Restrict Pi's tools through a replacement launcher](0034-restrict-pi-tools-through-a-replacement-launcher.md) |
| 0035 | 0051 | [ADR 0035: Hand off the terminal from a Copilot session to the CodeTour reader](0035-hand-off-the-terminal-from-a-copilot-session-to-the-codetour-reader.md) |
| 0036 | 0052 | [ADR 0036 — Choose the model in the terminal reader, among the values the agent announces](0036-choose-the-model-in-the-terminal-reader.md) |
| 0037 | 0056 | [Compare a generation run's workspace through one canonical spelling](0037-compare-a-run-workspace-through-one-canonical-spelling.md) |
| 0038 | 0057 | [Create Tours with a skill and a local CLI, and ship no MCP server](0038-create-tours-with-a-skill-and-a-local-cli-and-ship-no-mcp-server.md) |
| 0039 | 0058 | [Revise a Tour with a partial proposal guarded by a fingerprint](0039-revise-a-tour-with-a-partial-proposal-guarded-by-a-fingerprint.md) |
| 0040 | — | [Install the standalone CLI per user from release archives](0040-install-the-standalone-cli-per-user-from-release-archives.md) |
| 0042 | — | [Open one ACP session per Tour Step and reinject its history only when the session opens](0042-open-one-acp-session-per-tour-step-and-reinject-history-only-on-open.md) |
| 0043 | — | [Build one Step Context for every reader, without ever substituting another version of the code](0043-build-one-step-context-for-every-reader-without-substituting-versions.md) |
| 0044 | — | [Serve the web reader from the standalone CLI on loopback](0044-serve-the-web-reader-from-the-standalone-cli-on-loopback.md) — **superseded/historical (spec #457); file retained as design context** |
| 0045 | — | [Leave the author's Mermaid fence to a Host that draws its own diagrams](0045-leave-the-mermaid-fence-to-a-host-that-draws-its-own-diagrams.md) |
| 0046 | — | [Select the Tour and the Step with two session configuration options](0046-select-the-tour-and-the-step-with-two-session-configuration-options.md) |
| 0047 | — | [Write a Step Block as one agent message, not a thread of its own](0047-write-a-step-block-as-one-agent-message.md) |
| 0048 | — | [Materialise a Step's comparison under the workspace's Git directory, and open it with the one launch a reader can reach](0048-materialise-a-steps-comparison-under-the-git-directory-and-open-it-with-a-command.md) |
| 0049 | — | [Keep one conversation per Tour Step inside a Host Session that holds none](0049-keep-one-conversation-per-tour-step-inside-a-host-session-that-holds-none.md) |
| 0050 | — | [Follow a change of Step with one location the Host's editor can open](0050-follow-a-step-change-with-one-location-the-host-can-open.md) |
| 0052 | — | [Record the end-to-end verification of the corrected Zed path](0052-record-the-end-to-end-verification-of-the-corrected-zed-path.md) |
| 0053 | — | [Name the one thread a reading lives in, and state each return to a Step](0053-name-the-one-thread-a-reading-lives-in-and-state-each-return.md) |
| 0054 | — | [Propose Host registrations with displayed changes, and remove only what the CLI owns](0054-propose-host-registrations-with-displayed-changes-and-remove-only-what-the-cli-owns.md) |
| 0055 | — | [Record the Zed MCP Apps host evaluation: NO-GO for the bundle, façade path unchanged](0055-record-the-zed-mcp-apps-host-evaluation.md) |
| 0056 | — | [Open MCP App targets through declared per-surface Editor Adapters](0056-open-mcp-app-targets-through-declared-editor-adapters.md) |

**Cross-branch numbering and retirement note.** `integration/428-poc-zed` still has a live 0051 and uses 0052 and 0053 for different records; this branch retired 0051 and now occupies 0052–0056, including **0054–0056** for the records above. The old 0052/0053 collision plan is historical only: those numbers are occupied and this index issues **no pending renumbering instruction**. At any future merge with `integration/428-poc-zed`, preserve this branch's retirement of 0051 and resolve every competing number explicitly in one `docs(adr)` commit containing any necessary file renames and every docs, src and test reference update; neither side may silently keep a duplicate or competing 0051 decision. Until then the sibling branches keep their own numbers, and no record is renumbered merely to fill a gap.

Retired after 0.2.0 — **0051**, *Let the Host choose the Agent Profile that answers*: removed by spec #446, ticket #447 (ADR 0046's two selectors replaced the Host-chosen agent). The file is deleted and, per the rule above, the number stays a gap; this note is its marker in the index, the table below staying scoped to pre-0.2.0 former numbers.

## Retired former numbers

These records no longer exist; their decisions were superseded or removed with the feature they governed.

| Former number | Decision |
|---|---|
| 0005 | Run a workspace-confined stdio MCP server |
| 0006 | Distribute and discover the MCP server with the extension |
| 0023 | Store Tour images under .tours/images and verify them at the MCP boundary |
| 0030 | Ship the MCP server in the standalone artifact as codetour mcp |
| 0033 | Keep targeted context opt-in behind a default-off flag |
| 0034 | Register the CodeTour MCP server in the Copilot user config |
| 0035 | Persist reusable research knowledge as functions and methods |
| 0036 | Store memory methods as identifier-named files written only by the harness |
| 0037 | Isolate memory benchmark modes by workspace |
| 0038 | Keep the experimental Knowledge mode manual, deterministic and exclusive of memory functions |
| 0039 | Scope the native Knowledge CLI against the hybrid memory ADRs |
| 0040 | Expose the Knowledge core through the existing MCP server |
| 0044 | Verify Knowledge entries at MCP discovery and report invalid contracts for fixing |
| 0045 | Record Knowledge catalogue lists and usage in the run state |
| 0046 | Define symbol proof fingerprints from stripped spans with a catalog-level engine fingerprint |
| 0050 | Compare-and-swap Knowledge writes under one catalogue lock |
| 0053 | Expose the Knowledge revision as the entry file digest without validating the contract |
| 0054 | Pin Knowledge dependencies at publication, not at read |
| 0055 | Project the Knowledge catalogue flat with a bounded relation line |
