# CodeTour

CodeTour is a VS Code extension that records and plays back guided tours of a codebase, plus a generation skill and a local CLI through which an AI agent authors those tours.

## Language

### Tours

**Tour**:
An ordered sequence of contextual explanations attached to relevant locations in a codebase.
_Avoid_: Walkthrough file, generated documentation

**Tour Step**:
One contextual stop in a Tour, anchored to a code location or content surface and carrying a description.
_Avoid_: Comment, slide

**Tour Anchor**:
A stable location in the codebase that associates a Tour Step with the code or directory it explains.
_Avoid_: Pointer, target

**Project Tour**:
A guided explanation of a codebase's purpose, structure and important execution paths, for a developer discovering the project.
_Avoid_: Global tour, architecture tour

**Changes Tour**:
A guided explanation of the intent, implementation and impact of the committed changes on a branch since it diverged from its base; uncommitted changes are excluded unless explicitly included.
_Avoid_: Change mode, diff tour, branch tour

**Tour Revision**:
A change to an existing Tour, such as adding, removing or rewriting a Tour Step.
_Avoid_: Edit, patch

**Tour Step Draft**:
An unsaved change to a Tour Step's explanation.
_Avoid_: Pending edit, local copy

**Mermaid Diagram**:
A visual explanation whose Mermaid source is embedded in a Tour's explanatory Markdown and rendered by CodeTour for the reader.
_Avoid_: Schema, generated image

### Generation

**Tour Generator**:
An AI agent that analyses a workspace and proposes a Project Tour, a Changes Tour or a Tour Revision through the CodeTour generation and write skills and the local `codetour` commands.
_Avoid_: Tour writer, generator model

**Tour Workspace**:
The single project directory a Tour Generator may inspect and in which generated Tours are persisted; every creation names it explicitly with `--workspace <dir>`, and nothing is written outside it.
_Avoid_: Current folder, ambient workspace

**Generation Run**:
One generation, scoped to exactly one Tour Workspace and one agent session, which is the unit the Creation Journal and the Response Summary refer to.
_Avoid_: Session, task, generation attempt

**Creation Journal**:
The record the CLI appends after a successful write, one file per write under `<workspace>/.tours/.log/creations/`, naming the workspace, the Tour, the kind of write, whether it was created or revised, and the run that made it.
_Avoid_: Run state, hook cache, agent memory, transcript

**Response Summary**:
What the `agentStop` hook prints on stderr at the end of a response that created or modified Tours: those Tours, each said as created or modified, then at most one token reading for the response as a whole; it never blocks, never asks for a continuation and never changes the agent's exit status.
_Avoid_: Run telemetry, cost accounting, guard decision

**Pre-Launch Report**:
The display a host emits before a generation, naming the resolved Tour Workspace, the installed integration files, the installed plugin or package and the CLI that will serve the session, with one problem per hazard reported at error level and never stopping the run.
_Avoid_: Integration banner, doctor output, gate

**AgentStop Hook**:
The Copilot `agentStop` hook of the Agent Plugin: it reads the Creation Journal and the session transcript, prints the Response Summary and always answers `{}` with exit 0.
_Avoid_: Guard, auto-consolidation, retry loop, second agent

### Images

**Tour Image**:
An image generated to illustrate one specific Tour, stored under `.tours/images/<tour-name>/` and referenced by that Tour's Markdown.
_Avoid_: Generated image, tour asset

**Project Image**:
An image that belongs to the codebase, stored outside `.tours/`; Tour generation may reference it but never create it.
_Avoid_: Workspace image, user image

### Reading

**Reading**:
One continuous walk through a Tour in a Host Session: selections, Step Blocks and Follow Agent rows share one panel thread, while conversations remain with their Tour Step Conversations.
_Avoid_: thread per Step, session per Step

**Playback Surface**:
A user-visible place where a Tour or Tour Step description is presented while reading a Tour.
_Avoid_: Component, container

**Expanded Description View**:
The side panel displaying the active Tour Step's explanation while the code retains its Anchor marker.
_Avoid_: Prototype, variant A

**Tour Step Conversation**:
A discussion with an agent about one Tour Step, grounded in its displayed code and explanation; each Tour Step has its own.
_Avoid_: Tour chat, workspace chat

**Review Comment**:
A reader's annotation attached to the target a Tour Step displays — a code location or the comparison a diff Step shows — created and reread through the Core retention (`src/core/reviewComments.ts`) per Tour Workspace, under the workspace's own Git directory beside the Step Diff Link mirror, so it survives the reopening of the reader that wrote it and two workspaces never mix theirs. Reading and writing review comments is model-free; only the reader's explicit analysis action sends the selected comments, with the Step Context the Tour Step Conversation grounds them in, to the answering agent, and a failed or interrupted analysis never destroys the retained comments.
_Avoid_: Note, remark, code comment

**Step Context**:
What a Tour Step Conversation's agent is given about its Tour Step when a session opens: the full description, the targeted code or diff with its Code Provenance, and the step's completed exchanges in order.
_Avoid_: Prompt context, grounding

**Context Window**:
The bounded run of lines around a Tour Anchor that a Step Context carries when the whole file is longer; never smaller than the explicitly targeted code.
_Avoid_: Excerpt, snippet

**Code Provenance**:
Which version of the code a reader displays and grounds the agent in: the current code, a Git snapshot at one commit, a comparison between two commits, embedded content, local changes, or unavailable code.
_Avoid_: Source, origin, version label

**Forbidden tool**:
A tool call a Tour Step Conversation's agent is never allowed to run — one that writes, deletes, moves or executes; the reader is told when one runs anyway.
_Avoid_: Disallowed tool, unsafe tool

**Step Narration**:
The optional local text-to-speech rendering of the active Tour Step's description while reading, off by default and never advancing the Tour.
_Avoid_: Voiceover, audio tour, TTS playback

**Narration Spell Dictionary**:
The fixed code constant mapping identifier tokens to the letter-by-letter spoken spelling the voice reads in their place.
_Avoid_: Acronym map, A–Z mapping, word list

### Agents

**Agent Plugin**:
The Agent Plugins 1.0 package under `packages/copilot-plugin/`: a manifest, the Copilot components and the generation, reading and revision skills the standalone CLI embeds and installs for a host.
_Avoid_: Extension bundle, marketplace plugin, plugin directory

**Agent Profile**:
One ACP agent CodeTour knows how to start for a Tour Step Conversation, with a fixed rank in the local catalogue that decides which agent answers by default.
_Avoid_: Provider, ACP provider, backend, model host

**Agent Availability**:
Whether an Agent Profile can answer right now: unknown, not installed, installed but unverified, authentication required, available, or connection error; only an available agent answers by default.
_Avoid_: Health, readiness, agent status

**Effective Agent**:
The Agent Profile that a Tour Step Conversation's session is actually bound to, as the agent's own handshake confirmed it; before any session exists, the reader only has a preselected profile.
_Avoid_: Current provider, active agent, selected agent

**Effective Model**:
The model an agent confirmed for the running session, which is what the reader sees; the reader's choice is a request until the agent confirms it.
_Avoid_: Selected model, current model, default model

**Agent-Managed Model**:
The state of an agent that advertises no model selection at all: the reader chooses no model and the agent alone decides.
_Avoid_: Auto model, hidden model

**Agent Probe**:
The one bounded handshake that turns an Agent Profile's unknown or unverified availability into a state the reader can act on, without asking a question.
_Avoid_: Health check, ping, preflight

**Agent Controller**:
The one object a Playback Surface owns to select, probe, launch and release the Agent Profiles that answer its Tour Step Conversations — the selection rules, the Agent Probe and its refresh, the confirmed Effective Agent and Effective Model, the reader's model memory, and the connection plan the host presents — with one instance per reader and never a singleton.
_Avoid_: Conversation controller, agent manager, agent stack

**ACP Session**:
One conversation held with a single agent process over the Agent Client Protocol, bound to one Tour Step and opened at its first question; that first message carries the Step Context, later questions continue the same session, and leaving the step, an explicit stop, an error, a crash, a change of agent or the reader's close releases the session with its process.
_Avoid_: Chat session, Step Chat session, ACP connection

**Host Session**:
The session a Host opens with CodeTour and keeps for the whole reading: it holds the workspace the Host named and the Tour and Tour Step currently selected, it survives every change of step, and it carries no conversation of its own — the exchanges belong to the ACP Session of the step they were asked on (ADR 0042).
_Avoid_: ACP Session, panel session, chat session

**Reading Session**:
One reader's held reading state in the shared reading-session manager (`src/cli/readingSession.ts`, spec #457 decision 5): the canonical Tour Workspace, the discovered Tours, the selected Tour and Tour Step, and a selection revision that starts at 0 for the initial selection and is bumped by every later actual change of Tour or Step, including none → first Tour/Step when Tours appear on a later restore. The MCP App view and the ACP façade are adapters over this one authority — a Host Session is associated with its Reading Session explicitly by identity, never inferred from a thread — so two readers never mix and a stale response cannot overwrite the latest selection.
_Avoid_: reader state, view session, thread identity

**Step Visit**:
The reading-dependent line under a Step Block's heading: `First visit.` when no question has reached that Step in this Host Session; otherwise a `Back on this Step — …` line stating `no completed exchange`, `1 completed exchange`, or `N completed exchanges`. The count includes only exchanges the next Step Context would replay — not pending, failed or interrupted — and the line never reprints the discussion (ADR 0053).
_Avoid_: active block, restored thread, replayed answer

**Step Diff Link**:
The markdown link that opens a Tour Step's block and names the file it comments with the Tour's base and arrival commits; its two sides are those commits' snapshots, materialised under the workspace's own Git directory in a mirror of the relative path — every opening compares the bytes on disk to the commit's and restores them if they changed, the read-only permission being an extra protection rather than a claim that a buffer cannot be modified — and a click opens the arrival side through the agent panel's `file://` URL because the panel rejects the OS-level `zed://file` shape and no click can launch a native diff (ADR 0048).
_Avoid_: PR link, diff button, GitHub link, compare link

**Host file URL**:
The target a click opens a workspace file with on a Host: a `file://` URL accepted by the agent panel's file handler, with the absolute path in URL-path form percent-encoded segment by segment, a UNC server as the URL authority, and a declared line position travelling as the `#L<line>` fragment the panel parses — built by the one conversion of `src/cli/hostFileUrl.ts` (measured against Zed's `mention.rs` and `thread_view.rs`) for the Step Diff Link's snapshot target and the ACP Playback Surface's resolved code links alike, and decoded independently by the test simulator `src/test/hostFileUrl.ts` (ADR 0045, ADR 0048).
_Avoid_: zed://file, OS-listener URL, deep link

**Editor Adapter**:
The per-Host port that opens a validated Tour Anchor or Step Diff Link side in an editor on an explicit reader action. A Playback Surface without one keeps its standard Host link opening and states its limits.
_Avoid_: generic URL fallback, private editor URI scheme

### Distribution

**Host**:
A tool that receives a CodeTour integration: VS Code receives the extension, GitHub Copilot CLI and Pi receive the Agent Plugin, and Zed receives the ACP agent the CLI serves.
_Avoid_: Agent (for the install target), target, platform

**Installer**:
The one-command script that installs or updates every CodeTour component on a machine — the VS Code extension, the standalone CLI and the integration of each chosen Host.
_Avoid_: Setup script, bootstrap, install-local
