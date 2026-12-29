# Standalone CodeTour distribution

The standalone distribution is a single artifact with one launcher and one product: `codetour` reads existing Tours in the terminal or VS Code, creates new ones from a JSON proposal (`codetour create-project-tour`, `codetour create-changes-tour`), serves the MCP Apps reader to a Host (`codetour mcp-app serve`) and speaks the Agent Client Protocol to a Host (`codetour acp serve`). It includes the CodeTour CLI bundle, the single-file MCP App UI (`dist/mcp-app.html`), the embedded agent-integration files it installs, the TermDOM and punycode dependency closures, the platform-specific Mermaid rasterizer, and the official Node.js 24.18.0 runtime. End users do not need to install Node.js, a VS Code extension, or have administrator privileges, and none of the served integrations needs a development checkout. Git must be available on PATH because CodeTour discovers the current Git worktree and reads historical snapshots through Git; Project Tours also work before a workspace is a Git repository, but Changes Tours and historical snapshots always require Git.

## Build

Build on the target OS and architecture (Windows x64, macOS Intel, macOS Apple Silicon, Linux x64 or Linux arm64), using the pinned development toolchain and the normal dependency installation described in the root README:

```sh
npm ci
npm ci --prefix packages/description-renderer
npm run build
npm run package:standalone -- --output /path/to/new/codetour-distribution
npm run test:standalone
```

On Windows provide a Windows output path such as `C:\Users\you\codetour-distribution`. The output directory must not already exist. The build needs `curl` and `tar`. It downloads the official Node runtime for the host target and verifies its pinned SHA-256 before extraction. For offline builds, set `CODETOUR_NODE_ARCHIVE` to the matching official archive; the same checksum validation is applied. When updating the Node pin in ADR 0009, update the version and all five checksums in `scripts/package-standalone.js`.

Package the output directory as an archive with all files and permissions preserved for distribution. On macOS and Linux the executable bit on both `codetour` and `node` must remain set.

## Release archives and the Installer

The Release workflow builds the distribution on each of the five targets and attaches it to the GitHub release as `codetour-cli-<target>-<version>.tar.gz` (`codetour-cli-win32-x64-<version>.zip` on Windows), next to the platform VSIX. Each archive holds one top-level directory with the archive's base name, which contains the launcher (`codetour`, `codetour.cmd` on Windows), `node` and `dist/`. The release also carries `SHA256SUMS`, one `<sha256>  <filename>` line per asset.

The Installer (`scripts/install-latest.sh`, `scripts/install-latest.ps1`; ADR 0040) downloads the archive and the VSIX for the running platform and refuses to install either unless it matches `SHA256SUMS`. It then lays out one per-user directory, `~/.codetour` on macOS and Linux and `%LOCALAPPDATA%\codetour` on Windows:

```text
~/.codetour/
  bin/codetour          launcher on PATH (bin\codetour.cmd on Windows)
  cli/                  the extracted distribution and the platform VSIX
  installation.json     marks the directory as Installer-managed
```

Only `bin/` goes on `PATH`, so the bundled `node` never shadows the user's. On macOS and Linux the Installer appends one line ending in `# Added by the CodeTour Installer` to the shell profile (`~/.zshrc`, `~/.bashrc` and `~/.bash_profile` or `~/.profile`, or `~/.profile`). On Windows it adds `bin` to the user `Path`. A re-run swaps `cli/` in place and adds no second `PATH` entry. Because the VSIX sits next to the launcher, `codetour --install vscode` finds it. The Installer then runs `codetour --install`, the picker, on the terminal. `CODETOUR_HOSTS` answers the picker in advance, and without a terminal the Installer runs `--install all`. When `code` is absent, the extension is skipped and the Installer still succeeds.

`codetour --uninstall`, with no agent id, removes every integration. When the running launcher belongs to an Installer-managed directory, it also removes the `PATH` line or entry and the directory. On Windows the directory is removed a few seconds later by a detached `cmd`, because a running `node.exe` cannot delete itself. The bundled `NODE-LICENSE`, `RESVG-LICENSE`, CLI notices and TermDOM package licenses are part of the distribution.

## Run

From any directory inside a Git worktree, run the packaged `codetour` launcher (`codetour.cmd` on Windows):

```sh
/path/to/codetour-distribution/codetour
/path/to/codetour-distribution/codetour "Tour title" --renderer terminal
```

The default renderer is the terminal. The former `--renderer web` and
`--renderer html` browser-specific implementations have been removed, and the
installed CLI keeps refusing them. Browser playback is hosted only by standard
MCP Apps clients (issue #457); no additional CodeTour browser UI is maintained.

### Serve the MCP Apps reader and the ACP agent from the installed archive

Two integrations launch from the same installed launcher, with no development
checkout and no separately installed dependencies (ticket #471):

```sh
# The MCP Apps reader a Host displays (VS Code over stdio, basic-host over HTTP)
/path/to/codetour-distribution/codetour mcp-app serve --stdio
/path/to/codetour-distribution/codetour mcp-app serve --http --port 3001

# The ACP agent a Host drives
/path/to/codetour-distribution/codetour acp serve
```

`codetour mcp-app serve` requires exactly one explicit transport — `--stdio`
(the Model Context Protocol on stdin and stdout) or `--http` (Streamable HTTP
at `http://127.0.0.1:<port>/mcp`, default port 3001, overridden by `--port` or
the `PORT` environment variable). The HTTP transport binds the IPv4 loopback
interface only; there is no public-server option. The server is reading-only
(ADR 0038 exception): it serves the `ui://codetour/reader` resource — the
single-file UI that ships as `dist/mcp-app.html` next to the CLI bundle — the
app-only `show_codetour` opening tool (global and thread Entrypoints; the
explicit default-off `CODETOUR_EXPERIMENTAL_MODEL_OPENING=1` opt-in exposes
only it to the model, ticket #463; its result is a minimal acknowledgement
carrying no reading data, ticket #461), the app-only `codetour_reading` tool
the View uses to fetch the current reading itself, and the app-only, read-only
`codetour_step` selection tool, reusing the production discovery, title,
description, Step Context code/diff and Code Provenance code (tickets
#460/#461/#466/#467/#468). It exposes no generation tool and no Tour write
capability. When trusted Host configuration declares an Editor Adapter
(ADR 0056), it also exposes the app-only `codetour_open` action for the current
validated target and diff sides; the command and args stay server-side, targets
are confined to the canonical Tour Workspace, and the CLI spawns without a
shell. Without a declaration that tool is absent and `ui/open-link` is
unchanged, as it is for supported http(s) links even with an adapter.

The View's question, stop, review-annotation and review-analysis calls are
app-only and present the displayed `sessionId` and `revision`; the server
refuses a stale revision after selection-boundary cleanup and before the side
effect. View teardown calls app-only `codetour_release`, which releases the
technical reader and agent processes while retaining the ReadingSession and
selection for same-identity restoration. Explicit `codetour_close` remains the
separate action that also disposes the ReadingSession. Review comments retain
their existing Core storage and are sent to an agent only by explicit analysis.

The workspace the reader serves is the Git worktree of `CODETOUR_WORKSPACE`
when set, and of the current directory otherwise. Nothing starts either server
automatically and `--install` writes no MCP server declaration; a Host launches
the command itself. The one explicit way to register them is `codetour host`
(ticket #472, ADR 0054) — see below. See `experiments/mcp-apps/README.md` and
`experiments/mcp-apps/VSCODE.md` for Host configuration examples.

### Register a Host with `codetour host` (ticket #472, ADR 0054)

The same launcher proposes the registrations a Host reads, displays the exact
changes before any approval, and removes only what it can prove it owns:

```sh
codetour host list            # every proposal and its state, nothing written
codetour host setup vscode    # propose the workspace .mcp.json MCP entry
codetour host setup zed       # propose the user settings.json ACP entry
codetour host setup all       # every supported proposal
codetour host remove vscode   # delete only the entries this CLI owns
codetour host remove all
```

`host setup` plans against the real configuration file without writing it,
prints the file, the key path and the exact JSON entry, and asks one approval
in an interactive terminal. Any answer but an explicit `y`/`yes` — including
the end of input — refuses, and nothing is written; without a terminal the
plan is still displayed but nothing can be approved. Supported proposals today:
`vscode-mcp` (workspace-root `.mcp.json`, `mcpServers.codetourApp` launching
`codetour mcp-app serve --stdio` with `CODETOUR_WORKSPACE` set to the current
Git worktree) and `zed-acp` (user `settings.json`, `agent_servers.CodeTour`
launching `codetour acp serve`; `CODETOUR_ZED_SETTINGS` relocates the file).
The VS Code entry also declares `CODETOUR_EDITOR_ADAPTER` with `vscode-cli`,
`code` and `["--goto"]` by default; set `CODETOUR_VSCODE_CLI=code-insiders` or
an absolute CLI path when running setup to record another variant. An older
entry without that declaration is a conflict and is preserved, never migrated
silently. Zed's entry is unchanged.
Absent capabilities are reported and never written: VS Code has no documented
external-ACP surface (ticket #463) and Zed MCP Apps is the gated ticket #473
evaluation. A key that already holds a different entry is a conflict, reported
with its content and left byte-identical; an unparseable (for example
JSONC-with-comments) file blocks its proposal untouched. Re-running setup
finds the entry already current and changes nothing.

After an approval, each applied entry is launch-verified: the CLI spawns it
exactly as the Host would read it and completes the MCP or ACP `initialize`
handshake, requiring the `codetour` identity and a clean exit when the channel
closes. `host remove` deletes only an entry that still deep-equals what this
CLI would write today — same recorded launcher, same workspace — and preserves
and reports user modifications, other installations' entries and every
third-party setting; a file the removal empties is deleted with its entry.

### Create Tours with the packaged launcher

The same launcher creates a Tour from a JSON proposal, so an agent outside VS
Code can generate one with the skill or on its own. Nothing is served: the CLI
validates the proposal, applies the workspace, Git, image and Mermaid rules, and
writes the `.tour` file atomically.

```sh
cd /path/to/workspace
/path/to/codetour-distribution/codetour create-project-tour --workspace . --proposal proposal.json
/path/to/codetour-distribution/codetour create-changes-tour --workspace . --proposal proposal.json
```

`--workspace <dir>` is required on every creation, so nothing is written
outside the workspace you name; `--proposal` reads the document from a file, and
omitting it reads standard input. Standard output carries exactly one JSON
document — `{"ok":true,…}` with the absolute `tourPath`, or `{"ok":false,…}`
with the `issues` to correct — and standard error carries diagnostics only.
Exit codes are `0` for a created Tour, `1` for a refused proposal that wrote
nothing and `2` for a usage or IO failure. The
[creation rules](../../packages/tour-generation/README.md) list the fields and the
validation.

The retired `mcp` token is now an ordinary word: a Tour titled `mcp` opens like
any other title. `acp`, `mcp-app` and `host` are reserved command tokens — a Tour with
one of those titles reaches the reader through the numbered prompt or
`--internal-tour-id`, never by name. No generation MCP server ships with this
artifact (ADR 0038): the only server is the reading-only MCP App reader behind
`codetour mcp-app serve`, and `npm run test:standalone` asserts that the
artifact carries the reader UI and no generation server declaration.

### Install agent integrations with `codetour --install`

The same launcher registers CodeTour with AI agents through a registry of
integrations. `codetour --agents` lists every registered agent with its state
and one line of detail, and `codetour --doctor` reports the CLI's own
dependencies next to every integration. Unknown agent ids are explicit
rejections, never silent installs. The state is `absent` (the host is not
installed), `incompatible` (the host is installed but cannot hold the
integration), `not-installed`, `installed`, `outdated` or `incomplete`; an
installed integration keeps reporting its own files when its host is missing,
because they stay removable.

`codetour --install` with no value asks which Hosts to install: it lists
Copilot CLI, Pi and VS Code with their state, preselects VS Code when `code` is
detected, and
reads a numbered answer, an agent id, or both. An empty answer installs
the preselected Hosts, or nothing when none is preselected, and `none` installs nothing. Without an interactive terminal the command fails and names the
alternatives instead of installing everything. `codetour --install all` is
the non-interactive batch over every compatible agent, and `--install <agent>`
still names exactly one.

`codetour --install copilot` writes the Agent Plugins 1.0 plugin — the
`codetour-generate` skill with its `references/` pack and the informative
`agentStop` hook, and no server — through `copilot plugin install`, so the host
owns its cache. The plugin files travel embedded inside the CLI bundle, so the
install works from any directory with no dependency on this repository.
`codetour --uninstall copilot` removes the plugin and only the files this CLI
owns, leaving any other file untouched. `codetour --agents` and
`codetour --doctor` report the integration state.

`codetour --install vscode` installs the CodeTour VS Code extension through
the `code` CLI when a `.vsix` is found next to the launcher or in the current
directory (or through `CODETOUR_VSIX`), and verifies the installed extension
afterwards. `codetour --uninstall vscode` removes the extension. An absent
VS Code CLI is a clear message, not a failed command, and a host without a
distributable `.vsix` is reported as `incompatible`. An installed extension
whose version differs from the `.vsix` found is reported as `outdated`, and a
reinstall replaces it.

The launcher records nothing ambient: every creation names its workspace with
`--workspace`, so a client never depends on a working directory it cannot set.
Project Tours work before the workspace is a Git repository. Changes Tours,
merge-base resolution, head validation and historical snapshots still require
Git on PATH, exactly as the reader does.

Execution can be blocked by macOS Gatekeeper, Windows security controls, or an enterprise allowlist. Obtain approval through the organization's normal software-distribution process. This project does not bypass these controls. The executable and generated launchers are not signed by this build.

## Validation status

`npm run test:standalone` builds an artifact for the running host and tests Tour discovery with the packaged runtime, with a PATH that exposes no global Node executable on macOS. The legacy browser playback smoke test has been retired with its implementation. Since ticket #471 the suite also drives the installed archive the way a Host does: the official MCP client discovers the reader tools, reads `ui://codetour/reader` and navigates a real two-step Tour through `codetour mcp-app serve --stdio`; an ACP client completes the `initialize` handshake and opens a session through `codetour acp serve`; the removed `--renderer web` / `--renderer html` / `--no-open` options stay refused; and the vscode renderer opens a Tour through a fake `code` host. On POSIX these protocol tests launch the installed launcher; on Windows they launch the archive's bundled Node on `dist/cli.js`, because `cmd.exe` cannot be spawned without a shell from the test harness.

On macOS it also runs the packaged terminal reader in a pseudo-terminal and checks that a Tour Step appears and the reader exits. This does not prove the graphical terminal window works, validate Copilot, or replace testing on a fresh machine without a global runtime and without admin access. Windows and both macOS architectures each need their own actual artifact and graphical smoke test before the POC packaging acceptance criterion is complete.

On Windows, `codetour.cmd` forwards every argument to `dist\cli.js` (`%*` in the launcher, covered by the launcher template test), but a real Windows launch of `codetour.cmd` for a creation has not been executed on a build machine yet: it must be validated on Windows before release, together with spaced paths through `codetour.cmd`.
