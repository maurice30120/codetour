# Standalone CodeTour distribution

The standalone distribution is a single artifact with one launcher and one product: `codetour` reads existing Tours (web, HTML or terminal) and creates new ones from a JSON proposal (`codetour create-project-tour`, `codetour create-changes-tour`). It includes the CodeTour CLI bundle, the embedded agent-integration files it installs, the TermDOM and punycode dependency closures, the platform-specific Mermaid rasterizer, and the official Node.js 24.18.0 runtime. End users do not need to install Node.js, a VS Code extension, or have administrator privileges. Git must be available on PATH because CodeTour discovers the current Git worktree and reads historical snapshots through Git; Project Tours also work before a workspace is a Git repository, but Changes Tours and historical snapshots always require Git.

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

The default renderer is the terminal: it opens a separate terminal window. `--renderer html` opens the HTML reader in a browser page. To use the local interactive web reader, run `codetour "Tour title" --renderer web` from the workspace. It prints a loopback URL and opens it in your browser; add `--no-open` to print the URL without opening a browser. Quit from the page or press Ctrl+C in the launching terminal. Every tab of that page reads the same session, so a refreshed tab lands on the Tour Step the reader had reached. Next to the Tour title the page shows the Code Provenance of what it displays — `Current code`, `Snapshot <sha>`, `Comparison <base> → <sha>`, `Embedded content`, `Local changes`, or `Code unavailable (<ref> inaccessible)` — the same label the terminal reader and VS Code show for the same Step. The web assets and Mermaid renderer travel with the distribution, so rendering does not require an external network connection. None of the readers depends on a globally installed Node runtime. The distribution uses the current OS terminal application and Git; it does not install an application or alter system configuration.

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
any other title. No MCP server ships with this artifact (ADR 0038), and
`npm run test:standalone` asserts that the artifact carries neither a server
bundle nor a server declaration.

### Ask an agent in the web reader

The web reader's Conversation panel lists Agent Profiles and their availability.
Select an available profile and a model when the agent offers one, enter a
question, and choose Send. Stop interrupts an answer; Clear forgets the step
conversations. Retry refreshes availability, and Connect starts a supported
sign-in flow for the selected profile when authentication is required. The
reader probes the installed agents once when it starts and again on Retry, not
when the selector is opened, so looking at the list starts no agent process.
Install and authenticate a compatible ACP agent separately: its model service
can need a network connection even though the reader assets and diagram
rendering are offline. The Step Context is captured when the agent session opens
and is not automatically resynchronized after a file changes; the agent's own
native tools are outside that context guarantee.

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

`npm run test:standalone` builds an artifact for the running host and tests Tour discovery and HTML output with the packaged runtime, with a PATH that exposes no global Node executable on macOS. It also starts the packaged web reader on its loopback URL, checks that the archive carries the reader's stylesheet and client inside the bundle and no separate asset file, reads the document the reader serves and a Mermaid diagram in its state stream, and records every outgoing TCP connection the process opens: the recorder reports its own load, so the log staying at that load marker is what proves the page needs no network. It also creates four Tours through the packaged launcher — a Project Tour, a neutral Changes Tour and two critical Changes Tours — in a workspace with and without Git, reads each of them back with the HTML renderer and the terminal reader, and checks that the creation wrote the Tour and its journal record and nothing else. It asserts that the artifact carries no server bundle and no `Usage: codetour-mcp` marker, that the critical-review pack travels inside the bundle, and that the launcher, the licenses and the executable bits are preserved. The packager still rejects an artifact whose CLI bundle exceeds the measured size budget.

On macOS it also runs the packaged terminal reader in a pseudo-terminal and checks that a Tour Step appears and the reader exits. This does not prove the graphical terminal window works, validate Copilot, or replace testing on a fresh machine without a global runtime and without admin access. Windows and both macOS architectures each need their own actual artifact and graphical smoke test before the POC packaging acceptance criterion is complete.

On Windows, `codetour.cmd` forwards every argument to `dist\cli.js` (`%*` in the launcher, covered by the launcher template test), but a real Windows launch of `codetour.cmd` for a creation has not been executed on a build machine yet: it must be validated on Windows before release, together with spaced paths through `codetour.cmd`.
