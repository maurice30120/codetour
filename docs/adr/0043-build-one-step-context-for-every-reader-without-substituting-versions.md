# Build one Step Context for every reader, without ever substituting another version of the code

Status: accepted (spec #383)

VS Code, the terminal reader, and the web reader build the Step Context through one policy, owned by the CodeTour conversation engine; each host only supplies the content it displays. Code is sent as a Context Window: 100 lines centred on the Tour Anchor, with lines missing at one edge of the file added at the other, each line prefixed with its 1-based number. A file shorter than the window, a file with no anchor, and an explicit selection larger than the window are always sent whole. A step that displays a resolved diff sends the complete unified diff instead, including created and deleted files.

**Why VS Code changes.** Until now, VS Code sent the whole displayed document, and both full files for a diff, while the terminal sent five lines around the anchor. One policy across readers means VS Code sends less for long files. We accept that change explicitly.

**Anchor resolution and display.** The terminal keeps its compact code preview. The preview and the Context Window for the agent use the same Tour Anchor resolution. For example, an anchor beyond the end of a file is clamped to its last line in both. When a pattern is invalid or has no match and the file is readable, the reader keeps the description and file available and shows the anchor diagnostic as soon as the step is displayed. The Step Context carries the whole file and the same diagnostic when the conversation opens.

**No substitution.** The version the reader displays is the version the agent receives: the unsaved buffer in VS Code, the exact Git snapshot for an explicit commit (even one equal to `HEAD`), embedded content when that is what is shown. A branch or tag is resolved to a SHA once, when the Tour opens. When a commit or a comparison cannot be resolved, readers show "code unavailable", keep the description and the conversation, and tell the agent which context is missing. They never fall back to the worktree or another snapshot. The ACP `fs/read_text_file` callback serves that same version; the agent's native tools stay outside this guarantee.

**Code Provenance.** Every reader shows, near the Tour title, which version is displayed: current code, snapshot, comparison, embedded content, unavailable, or local changes. The conversation shows the provenance it captured when its session opened.

**Considered and rejected.** Per-language syntactic windows, special cases for small and large files, silent fallbacks to the file on disk, and a hard cap on what is sent. Size failures are reported, never truncated.
