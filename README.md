# CodeTour IA

**Explore a codebase, understand a branch, and ask questions right beside the code.**

**Install or update with one command.** The Installer detects your platform,
downloads the assets attached to the
[latest GitHub release](https://github.com/maurice30120/codetour/releases),
checks them against the release's `SHA256SUMS`, then installs the `codetour`
CLI and the VS Code extension. See [Install](#install) for the command.

CodeTour IA is a VS Code desktop extension for guided code walkthroughs. Create
tours with an AI agent or record them yourself, then follow explanations anchored
to the files they describe. Keep tours in your repository so the next developer
can start with the context you already captured.

Built on [Microsoft CodeTour](https://github.com/microsoft/codetour), this fork
adds AI-generated tours, reproducible Git comparisons, Mermaid diagrams, and
conversations about individual steps. Existing `.tour` files remain supported.

![CodeTour IA showing an anchored explanation and a Mermaid diagram in VS Code](images/screenshots/expanded-description-dark.png)

_Expanded Description View in a real VS Code session, using a small English demo
tour. [View the light theme](images/screenshots/expanded-description-light.png)._

## What’s new in this fork

| Feature                   | What you can do                                                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **Agent-generated Tours** | Ask your agent for a Project Tour or a Changes Tour; it explores the code, writes the explanation, and saves a validated Tour. |
| **Mermaid diagrams**      | Read architecture and flow diagrams inside tour descriptions, rendered locally.                                                |

The original recording and playback workflow remains available: file, directory,
selection, and content steps; Markdown explanations; Git references; linked tours;
and tour exports with embedded source.

## Install

Requires **VS Code 1.101 or later** on desktop. CodeTour IA is not yet published
on the VS Code Marketplace; install it from a GitHub release, with one command.

macOS or Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/maurice30120/codetour/main/scripts/install-latest.sh | sh
```

Windows, in PowerShell (also when you work in Git Bash):

```powershell
irm https://raw.githubusercontent.com/maurice30120/codetour/main/scripts/install-latest.ps1 | iex
```

The Installer downloads the assets that the Release workflow attached to the
[latest GitHub release](https://github.com/maurice30120/codetour/releases),
checks them against the release's `SHA256SUMS`, and installs:

- the `codetour` command for your user only, with its own Node: no admin
  rights and no `npm`, and its `bin` directory on your `PATH`;
- the VS Code extension, when the `code` command is available — without VS Code
  it is skipped and everything else is still installed;
- the CodeTour integrations of the Hosts you choose (VS Code, GitHub Copilot
  CLI, Pi).

Rerun the Installer after each new release; it replaces the previous
installation. Open a new terminal afterwards so the `codetour` command is on
your `PATH`. Rerun the Host picker with `codetour --install`, and remove
everything the Installer wrote with `codetour --uninstall`.

### Manual installation

If you cannot run the Installer, download the `.vsix` matching your platform
from [GitHub Releases](https://github.com/maurice30120/codetour/releases), then
either run **Extensions: Install from VSIX...** in VS Code and select the file,
or install it from a terminal:

```bash
code --install-extension ./codetour-<platform>-<version>.vsix
```

Then open a project folder and find **CodeTour** in the Explorer. The `codetour`
CLI is installed by the one-command Installer only; the `.vsix` alone does not
provide it.

## Generate your first tour

Ask your agent for a Tour — in the Copilot CLI with `/codetour`, or in Pi with
`/codetour-write`:

```text
Create a Project Tour of this repository with the CodeTour skill.
```

```text
Create a Changes Tour of this branch’s committed changes since main with the
CodeTour skill.
```

Add your own requirements in plain language: a language, diagrams, a different
base branch. The skill explores the code, writes the explanation and saves the
Tour in `.tours/`. Generating Tours needs an agent; recording and replaying them
does not.

## Read, ask, and edit

1. Start a tour from the **CodeTour** Explorer view or **CodeTour IA: Start Tour**.
2. Follow the inline explanations using **Next** and **Previous**.
3. Run **CodeTour IA: Show Expanded Description** to read beside the code and
   access the step conversation. Ask a question or select a suggested question
   when one is available.
4. To revise an editable step, choose **Edit**, update the Markdown draft, then
   run **CodeTour IA: Save Step**. The document’s normal Save action does not
   save the tour. Modified drafts offer Save, Discard, or Cancel when leaving.

Each step has its own conversation. Exchanges survive navigation while the
expanded panel remains open; closing it clears the conversations.

### Follow a tour inline

Use the step controls or keyboard shortcuts to move through a tour while the
CodeTour tree and status bar track your progress.

<img width="800" alt="Original CodeTour demo showing navigation between anchored tour steps" src="https://user-images.githubusercontent.com/116461/76807453-a1319c00-67a1-11ea-9b88-7e448072f33d.gif" />

### Connect a conversation agent

Install and authenticate a supported ACP agent separately, and ensure its
executable is available on VS Code’s `PATH`. CodeTour probes the installed Agent
Profiles in this order, preselects the first one that answers, and keeps your
choice for the reading session:

| Agent Profile      | Executable              | Selected mode                                                                            |
| ------------------ | ----------------------- | ---------------------------------------------------------------------------------------- |
| GitHub Copilot CLI | `copilot --acp --stdio` | Default mode, with tools restricted to `view`, `grep`, and `glob`                        |
| Vibe               | `vibe-acp`              | Ask                                                                                      |
| Pi                 | `pi-acp`                | Agent default, behind CodeTour’s read-only launcher (tools `read`, `grep`, `find`, `ls`) |
| Codex ACP          | `codex-acp`             | read-only                                                                                |
| Claude Agent ACP   | `claude-agent-acp`      | plan                                                                                     |

CodeTour installs no agent automatically. Conversations are designed for reading
and explanation: the client refuses file writes and terminal requests and checks
tool permissions. Agent Profile modes are not an operating-system sandbox.

`pi-acp` offers no way to restrict tools, so CodeTour launches Pi through a
small read-only launcher of its own, which changes nothing in your Pi
configuration; where it cannot be provided — on Windows, for example — Pi is
listed as a connection error instead of running unrestricted. See
[ADR 0034](docs/adr/0034-restrict-pi-tools-through-a-replacement-launcher.md)
and the [Pi smoke test](src/agent/pi-agent-smoke.md).

If an agent fails before producing answer text, CodeTour tries the next Agent
Profile, unless you picked one. Once an answer has started, it reports an error
without mixing in another agent’s response. You can stop an answer in progress.

## Record and share your own tours

Run **CodeTour IA: Record Tour**, open a file, and add explanations at the lines
or selections you want to describe. Stop recording when finished, then commit
the `.tour` file alongside your code. You can also export a tour with its source
embedded so someone else can replay it without cloning the repository.

### Record explanations at the code

Add steps directly from the editor and organize them in the CodeTour tree.

<img width="800" alt="Original CodeTour demo showing how to record a tour in the editor" src="https://user-images.githubusercontent.com/116461/76165260-c6c00500-6112-11ea-9cda-0a6cb9b72e8f.gif" />

### Highlight a selection

Select a span of code before adding a step to focus the explanation on the
relevant lines.

<img width="800" alt="Original CodeTour demo showing a tour step anchored to a code selection" src="https://user-images.githubusercontent.com/116461/76705627-b96cc280-669e-11ea-982a-d754c4f001aa.gif" />

### Export a self-contained tour

Export a tour with its source embedded so another developer can follow it
without a local checkout.

<img width="700" alt="Original CodeTour demo showing how to export and share a tour" src="https://user-images.githubusercontent.com/116461/77705325-9682be00-6f7c-11ea-9532-6975b19b8fcb.gif" />

_These four demonstrations come from the original CodeTour and illustrate
workflows retained in CodeTour IA. They show an older VS Code interface;
current Command Palette commands use the CodeTour IA name._

See the [user guide](USER-GUIDE.md) for recording, navigation, Markdown,
sharing, keyboard shortcuts, settings, and the extension API.

## Development

Use **Node.js 24.18.0** and **npm 12.0.1**, pinned in the repository.

```bash
npm ci
npm ci --prefix packages/description-renderer
npm test
npm run package
```

Install the local pre-commit guard once per clone with `git config core.hooksPath .githooks`:
it type-checks and runs the fast Copilot hook tests before every commit (a few
seconds, no full build), and bypasses itself for one commit with
`CODETOUR_SKIP_PRE_COMMIT=1`. It reuses the last `npm run build`, so build once
after a fresh clone.

Commit both `package-lock.json` files when changing dependencies.
For real VS Code playback checks and screenshots, follow the
[desktop smoke-test guide](test/vscode/README.md). Packaging and real Copilot
integration have separate acceptance checks; a successful development launch
alone does not establish them.

- [User guide](USER-GUIDE.md)
- [CI and platform builds](.github/workflows/CI.md)
- [Standalone distribution](src/cli/standalone-distribution.md)
- [Description renderer](packages/description-renderer/README.md)
- [Changelog](CHANGELOG.md)

## Credits and license

CodeTour IA builds on the original CodeTour by Microsoft and its contributors.
The detailed user guide retains documentation and demonstrations from that project.
Licensed under the [MIT License](LICENSE.txt).
