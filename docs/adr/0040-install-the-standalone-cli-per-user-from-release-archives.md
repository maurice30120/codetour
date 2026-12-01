# Install the standalone CLI per user from release archives

Before 0.2.0 the Installer (`scripts/install-latest.sh`, `scripts/install-latest.ps1`)
installed only the VS Code extension. It configured the agent Hosts only when a
`codetour` command already happened to be on `PATH`, and a release published no
CLI at all. A user without VS Code could not install anything, and the CLI the
skills call had no supported install path.

We decide that **the Installer installs the standalone CLI per user, from an
archive attached to the GitHub release, with Node bundled inside it**. Release CI
builds the standalone distribution (`scripts/package-standalone.js`) on five
runners — `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64` —
and publishes `codetour-cli-<target>-<version>.tar.gz` (`.zip` on Windows) next to
the platform VSIX. Each archive holds one top-level directory with the same name.
A final job writes `SHA256SUMS` (`sha256sum` format) over every release asset.

**The Installer verifies before it installs.** It downloads `SHA256SUMS` and
refuses, installing nothing, when the VSIX or the CLI archive is missing from it or
does not match. An explicit URL override (`CODETOUR_VSIX_URL`, `CODETOUR_CLI_URL`)
names a file outside the release, so that file alone is not verified.

**The installation is one per-user directory**: `~/.codetour` on macOS and Linux,
`%LOCALAPPDATA%\codetour` on Windows. `cli/` holds the extracted distribution and
the VSIX, so `codetour --install vscode` finds it. `bin/` holds one `codetour`
launcher, and only `bin/` goes on `PATH`, because `cli/` contains a `node` that
would shadow the user's own. `installation.json` marks the directory as
Installer-managed. A re-run downloads into the same directory, swaps `cli/` in
one rename and restores the previous one on failure. The path to `cli/` never
changes, so a Host launcher that records it, such as Pi's, survives upgrades.

**`PATH` is edited once and marked.** On POSIX the Installer appends one line,
ending in `# Added by the CodeTour Installer`, to the profile of the user's shell:
`~/.zshrc` for zsh, `~/.bashrc` and `~/.bash_profile` (or `~/.profile`) for bash,
and `~/.profile` otherwise. A re-run finds the line and does not add it again. On
Windows it adds `bin` to the user `Path`, keeping the registry value's
expandable type.

**The Hosts are chosen in the CLI's picker**, which now also offers VS Code,
preselected when `code` is detected. `CODETOUR_HOSTS` answers it in advance. Without
a terminal the Installer installs every compatible Host. When VS Code is absent,
the Installer installs the CLI and the agent Hosts and skips only the extension.

**`codetour --uninstall` removes what the Installer added**, but only when the
running CLI lives in an Installer-managed directory. It removes the marked
profile lines or the `Path` entry, then the directory. A development build or a
CLI installed any other way is never deleted. Windows cannot delete a running
`node.exe`, so the CLI starts a detached `cmd` that waits a few seconds and then
removes the directory.

**Why not `npm -g`.** It requires Node and npm to be installed already and a
writable global prefix, which often means `sudo` or a version manager. It would
also run the CLI on whichever Node the user has, not the version the
distribution was tested on. The bundled archive needs nothing but `curl` and
`tar`, or PowerShell.

**Consequences.** Release CI builds and publishes five per-OS archives and grows
two jobs: the checksums and an Installer test on macOS, Linux and Windows. The
Installer edits shell profiles and the user `Path`, so it must stay idempotent,
and uninstall must undo exactly what it wrote. Self-removal on Windows is
deferred and best-effort. Platforms outside the five targets get no CLI from the
Installer.

**Considered and rejected.** `npm -g` (above). Putting `cli/` itself on `PATH`
(it would shadow the user's `node`). Installing into a system directory (it needs
admin rights). One version directory per release with a moving symlink (Windows
has no reliable unprivileged symlink, and a recorded launcher path would break on
every upgrade). Leaving the CLI unverified (the archive carries an executable
runtime).
