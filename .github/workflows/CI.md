# Plugin CI and downloads

Both workflows use Node.js 24.18.0 (from `.nvmrc`) and npm 12.0.1.
They run `npm ci` for the root, `packages/description-renderer` and
`packages/tour-generation` using committed `package-lock.json` files, then run
the npm test and packaging scripts.

The Test workflow runs for pull requests and for pushes to the default branch.
Linux and Windows run the compiled, renderer, script, package and standalone
suites as a matrix. In the Test workflow, all Darwin suites and all MCP Apps
macOS suites share the single `test-macos` job on `macos-15` and run
sequentially there. GitHub's [hosted-runner reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)
identifies `macos-15` as the explicit arm64 pool and `macos-15-intel` as Intel.
The one-job consolidation, every suite, their step order, and the 90-minute
timeout remain unchanged. Switching only the `runs-on` label is an availability
experiment, not a guarantee: hosted runs 52501430934 and 52506588622 each
cancelled both former `macos-15-intel` jobs after 15 minutes with zero steps,
and consolidated run 52513139936 then cancelled its only `test-macos` job (job
162463634126) on `macos-15-intel` after 15 minutes with zero steps. Intel
coverage is not claimed for this run. These builds verify the VSIX but do not
retain it as an Actions artifact.

The compiled suites also run the agent-management package tests on each OS.

The `mcp-apps` job validates the experimental MCP Apps reader
(`experiments/mcp-apps/`, a development harness around the production server
in `src/cli/mcpApp/` since ticket #471) on Linux and Windows. On macOS, the
same two suites run in `test-macos` after every existing root Darwin suite;
the experiment dependencies are installed there with
`npm install --prefix experiments/mcp-apps --no-package-lock --no-audit --no-fund`.
For both paths, `test:clean-install` deletes build artifacts and proves the
experiment's `npm run build` recompiles the transitive workspace packages
(`codetour-description-renderer`, `codetour-agent-management`) before the
server boots, and `test:contract` drives the server with the official MCP v2
client over loopback HTTP (tool discovery, resource read, Tour Step navigation,
refused selections leaving the current selection intact). On macOS the
clean-install suite is deliberately after the root packaging and standalone
suites because it deletes artifacts; the contract suite follows it. These
protocol suites do not substitute for the manual upstream basic-host and VS
Code host checks recorded in issue #457.

Since ticket #471 the root build also produces the single-file MCP App UI
(`npm run build:mcp-app-ui` → `dist/mcp-app.html`), and the standalone suite
additionally drives the installed archive the way a Host does: the official
MCP client reads `ui://codetour/reader` and navigates a real Tour through
`codetour mcp-app serve --stdio`, an ACP client completes the `initialize`
handshake through `codetour acp serve`, the removed Web renderer options stay
refused, and the artifact is asserted to carry the reading-only reader UI and
no generation server declaration.

To download an installable VSIX, publish a GitHub release. The Release workflow
checks out its tag and, on five runners (`darwin-arm64`, `darwin-x64`,
`linux-x64`, `linux-arm64`, `win32-x64`), packages the platform VSIX and the
standalone CLI archive (`codetour-cli-<target>-<version>.tar.gz`, `.zip` on
Windows) and attaches both to that release. The `darwin-arm64` build runs on the
arm64 macOS pool: when GitHub cannot hand out that runner, re-run the failed
`Release` job, which uploads the missing asset with `--clobber`. A final job
writes `SHA256SUMS` over every asset. A last job then runs the Installer
against that release on macOS, Linux and Windows, checks the installed
`codetour --version` and `--agents`, and uninstalls. Download the file matching your platform from the release's **Assets**
section, then use **Extensions: Install from VSIX...** in VS Code. The
README's *Install or update with one command* (`scripts/install-latest.sh`)
wraps the same download, verifies it against `SHA256SUMS`, installs the CLI
per user and the extension, and configures the chosen Hosts in a single
terminal command. Marking a release as a pre-release keeps it out of `releases/latest`
(a beta therefore never replaces a stable build in the default install path);
opt into it with `CODETOUR_TAG=<tag>` or `CODETOUR_CHANNEL=beta`. Beta
releases are cut from the pushed `beta` branch: fast-forward it to the commit
to package before publishing the pre-release, so its raw URL serves the
current script.

To attach or rebuild files for an existing release, open **Actions > Release >
Run workflow**, select `main` and enter that release's tag. This manual run only
attaches the VSIX files, CLI archives and `SHA256SUMS`; it does not publish to the VS Marketplace. Publishing a new
release still publishes to the Marketplace if `VSCE_PAT` is configured, and
otherwise leaves the VSIX available on GitHub without requiring a secret.

Both workflows use standard GitHub-hosted runners and skip their jobs if the
repository becomes private. They store no Actions artifacts or dependency
caches, so these workflows do not add billable Actions storage. Release assets
do not use Actions artifact storage. Existing Actions artifacts and caches from
earlier runs are unaffected.

See [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
for public-repository runner pricing and
[GitHub release storage limits](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases#storage-and-bandwidth-quotas)
for release downloads.
