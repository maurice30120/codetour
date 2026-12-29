# Consolidated MCP App POC

Branch: `poc/codetour-mcp-app`.

This branch starts at `integration/457-mcp-apps-acp` (`7ccac68`) and merges
`spec-490/vibe-mcp-apps` (`c841e03`). It preserves the original integration
history and all source branches. `origin/main` (`042d4d0` at consolidation)
is already an ancestor; no main-branch merge or history rewrite is needed.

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
| [#456](https://github.com/maurice30120/codetour/pull/456) | Separate Zed ACP navigation/progress/native `/diff` work, **not merged**. Its 37 divergent commits require a distinct integration decision; it must not be deleted as already integrated. |
| [#369](https://github.com/maurice30120/codetour/pull/369) | Separate generation/review-method changes, **not merged**. |

All local `ticket/457-*` and `fix/457-*` branch tips were already ancestors
of `7ccac68`. No additional ticket-branch merge was necessary. Older release,
layout, Web, research and Zed branch tips were inventoried and left intact;
some squash-merged historical branches are not ancestors by commit identity.
No claim is made that every old branch is safe to delete.

Uncommitted visualization vocabulary and ADR drafts remain in the original
checkout on `integration/383-codetour-web-local`. Untracked files in other
worktrees also remain untouched. They are not silently included in this POC.

## CI repair

The existing #492 Ubuntu MCP Apps job failed five contract cases because
fixture commits depended on a global Git identity. The compiled review-comment
test had the same defect. Both fixture Git helpers now pass a test-only name
and email through `git -c`; no personal or global Git configuration is changed.

Reproduction: run the existing file-step contract and diff-comment tests with
Git author/committer environment variables unset and `GIT_CONFIG_GLOBAL`
pointing at a file containing `[user] useConfigOnly = true`. Both failed before
the fix and pass after it. The complete 34-test HTTP/stdio contract suite also
passes under that identity-free configuration.

## Validation and remaining gates

- Root production build: passed.
- MCP App build and typecheck: passed.
- MCP App contracts: 34/34, without personal Git identity.
- MCP App shared sessions: 2/2; UI state: 7/7; clean-install/server boot: 1/1.
- Compiled diff-review identity regression: 1/1.
- Full root `npm test`: passed on Node 26.13.1 (the shell default): workspace-identity 2/2; compiled 916 pass, 0 fail, 10 platform skips (926 total); description-renderer 87/87; tour-generation 82/82; agent-management 110/110; scripts 124/124.
- MCP App contracts and session/UI tests were additionally rerun on pinned Node 24.18.0: 34/34 contracts and 9/9 session/UI tests. The full root suite was not rerun under Node 24 during this consolidation.

This consolidation does not establish a new real-host acceptance result.
The current #492 CI also reports an intermittent terminal model-picker test
(`fast` instead of `balanced`); it passed in the full local run, but no
fix for its CI intermittency is claimed. That result remains distinct from the repaired
Git fixture failures. Cross-platform validation and the real-host gaps in
[README.md](README.md), [VSCODE.md](VSCODE.md), [VIBE.md](VIBE.md) and
[ZED.md](ZED.md) remain explicit. In particular, Vibe boundary support does not
establish graphical client support, and Zed MCP Apps remains NO-GO.

No existing PR was merged or closed on GitHub, no branch was deleted, and
`main` was not changed by this consolidation.
