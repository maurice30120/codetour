# Consolidated Zed, MCP App and ACP server POC

Branch: `poc/codetour-mcp-app`.

This branch starts at `integration/457-mcp-apps-acp` (`7ccac68`) and merges
`spec-490/vibe-mcp-apps` (`c841e03`), `integration/428-poc-zed` (`ec486f5`),
`fix/457-ci-492` (`803bd07`) and the updated MCP/ACP integration tip
`5aa939a`. It preserves the original integration history and all source
branches. `origin/main` (`042d4d0` at consolidation) is already an ancestor.

## Open PR inventory at consolidation

| PR | Disposition in this POC |
| --- | --- |
| [#403](https://github.com/maurice30120/codetour/pull/403) | Its head `2d433b3` is an ancestor of the POC. Later #457 changes retire the bespoke Web reader. |
| [#438](https://github.com/maurice30120/codetour/pull/438) | Its current head `7663979` is an ancestor of the POC. |
| [#453](https://github.com/maurice30120/codetour/pull/453) | Its head `0892ec2` is an ancestor of the POC. |
| [#458](https://github.com/maurice30120/codetour/pull/458) | Its head `8b0b4ea` is an ancestor of the POC. |
| [#492](https://github.com/maurice30120/codetour/pull/492) | Its head `7ccac68` is the POC starting point, including #459–#473 and review fixes. |
| [#491](https://github.com/maurice30120/codetour/pull/491) | Merged into this branch. README conflict resolved by retaining final-review evidence, appending the Vibe matrix column and retaining both verification records. |
| [#454](https://github.com/maurice30120/codetour/pull/454), [#455](https://github.com/maurice30120/codetour/pull/455) | CI diagnostic bases, already ancestors. They add no missing POC implementation. |
| [#456](https://github.com/maurice30120/codetour/pull/456) | **Merged**, including its 37 previously divergent commits: Step progress, same-title Tour disambiguation, local `/next` and `/prev`, native `/diff`, and the History-only fallback. |
| [#369](https://github.com/maurice30120/codetour/pull/369) | Separate generation/review-method changes, **not merged**. |

After the expanded integration, all 60 local and remote references associated
with #428, #430–#459/#457 and #490 are ancestors of this POC. The new
`fix/457-ci-492` and updated integration tip were included explicitly. Older
release, layout, Web and research branches remain intact; some historical
branches were squash-merged. No branch deletion was performed.

## Combined behavior

- ACP selectors and local `/next`/`/prev` use the shared ReadingSessionManager.
  The cross-interface test verifies that commands change the selection and
  revision the MCP App reads, while another reader stays isolated.
- Step labels retain current/read/unread marks, and same-title Tours remain
  distinguishable. Progress counts only successfully emitted ACP Step Blocks.
- The numbered title and existing first-visit/return line lead the block,
  followed by its comparison section, snapshot link, `Native diff — /diff`,
  resolved description and rule. Thread titles and conversation history remain.
- `/diff` uses the declared commit snapshots and existing launcher. Structured
  comparison data, multi-platform Host URLs, snapshot compare-and-restore,
  revision guards and graphical-MCP filtering remain shared with the MCP App.
- The later #446 policy remains: exactly Tour and Step selectors. The retired
  #428-era third Agent selector is not reinstated; its historical observations
  remain identified in ADR 0057. Focus/Compact remain unvalidated and absent.
- Competing Zed ADRs are now 0057 (view evaluation) and 0058 (native `/diff`).
  Existing 0052–0056 records and the retirement of 0051 remain intact.

Uncommitted visualization vocabulary and ADR drafts remain in the original
checkout on `integration/383-codetour-web-local`. Untracked files in other
worktrees also remain untouched. They are not silently included in this POC.

## CI repair

The existing #492 Ubuntu MCP Apps job failed five contract cases because
fixture commits depended on a global Git identity. The compiled review-comment
test had the same defect. Fixture Git helpers use test identities and strip
empty inherited author variables; the CI workflow supplies an ephemeral
identity. No personal or global Git configuration is changed.

Reproduction: run the existing file-step contract and diff-comment tests with
Git author/committer environment variables unset and `GIT_CONFIG_GLOBAL`
pointing at a file containing `[user] useConfigOnly = true`. Both failed before
the fix and pass after it. The complete 34-test HTTP/stdio contract suite also
passes under that identity-free configuration.

The integrated CI follow-up also makes a question wait for the requested model
confirmation, makes agent disposal awaitable, and stabilizes readiness and
process-cleanup assertions. Its regressions are included in the root suite.

## Initial MCP-only validation (before the Zed merge)

- Root production build: passed.
- MCP App build and typecheck: passed.
- MCP App contracts: 34/34, without personal Git identity.
- MCP App shared sessions: 2/2; UI state: 7/7; clean-install/server boot: 1/1.
- Compiled diff-review identity regression: 1/1.
- Full root `npm test`: passed on Node 26.13.1 (the shell default): workspace-identity 2/2; compiled 916 pass, 0 fail, 10 platform skips (926 total); description-renderer 87/87; tour-generation 82/82; agent-management 110/110; scripts 124/124.
- The initial MCP App contracts and session/UI tests were additionally rerun on pinned Node 24.18.0: 34/34 contracts and 9/9 session/UI tests. The expanded validation below also runs the complete root suite on Node 24.

## Expanded Zed/MCP/ACP validation (Node 24.18.0)

- Focused Zed ACP contracts: 85/85.
- MCP App HTTP/stdio contracts: 38/38.
- Shared sessions, including local ACP commands: 2/2; UI state: 7/7.
- Clean-install/server boot: 1/1; MCP App typecheck: passed.
- Full root `npm test`: passed. Workspace-identity 2/2; compiled 963 pass, 0 fail, 10 platform skips (973 total); description-renderer 87/87; tour-generation 82/82; agent-management 110/110; scripts 126/126.
- Standalone distribution: 13/13, including a packaged ACP handshake and the reading-only MCP App artifact.

This consolidation does not establish a new real-host acceptance result.
Cross-platform validation and the real-host gaps in
[README.md](README.md), [VSCODE.md](VSCODE.md), [VIBE.md](VIBE.md) and
[ZED.md](ZED.md) remain explicit. In particular, Vibe boundary support does not
establish graphical client support, and Zed MCP Apps remains NO-GO.

No existing PR was merged or closed on GitHub, no branch was deleted, and
`main` was not changed by this consolidation.
