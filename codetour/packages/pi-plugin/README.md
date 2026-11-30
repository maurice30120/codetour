# CodeTour Pi plugin

This directory is the versioned **Pi package** source of the CodeTour
integration for the Pi coding agent. It is embedded in the standalone CodeTour
CLI and installed by:

```sh
codetour --install pi
```

A plain `pi install ./packages/pi-plugin` installs the same directory directly;
`pi remove ./packages/pi-plugin` removes it. The managed install writes
`launcher.json` so the session uses the CLI that performed the installation
instead of whatever `codetour` happens to be on `PATH`.

## Contents

| Path | Role |
| --- | --- |
| `package.json` | Pi package manifest (`pi.extensions`, `pi.skills`, peer dependency on the host). |
| `extensions/codetour.ts` | `/codetour-read`, `/codetour-write`, the legacy `/codetour` forms, and the end-of-response report: the Tours the response created or modified, then its token reading. |
| `lib/journal.mjs` | Reads the creation journal and attributes a write to a response; the token reading and the summary lines. |
| `lib/reader.mjs` | The terminal reader: the shipped CLI's interactive reader, spawned in this terminal and waited for. |
| `skills/codetour-generate/SKILL.md` | The generation entry point: the agent explores the workspace and creates the Tour with the CLI. |
| `skills/codetour-write/SKILL.md` | Creation **or revision** from a request: a revision previews with `codetour revise-tour --dry-run` and writes only after the user approves that preview. |
| `skills/codetour-generate/references/` | The path modules the skill reads before exploring (`project-tour.md`, `changes-tour-neutral.md`, `changes-tour-critical.md`), the Mermaid and anchor guidance, and the critical-review pack only the critical module carries: the CodeTour adaptation, the verbatim upstream skill and its MIT license. |

## No server, no checkout

The package needs neither a server nor a CodeTour repository. The skills explore
the workspace the session is in and call the installed CodeTour CLI from the
workspace root:

```sh
codetour create-project-tour --workspace . --proposal -
codetour create-changes-tour --workspace . --proposal -
codetour revise-tour --workspace . --tour "<id or .tour path>" --proposal - --dry-run
```

The proposal is one JSON document on standard input (or in a file passed to
`--proposal`); the result is one JSON document on standard output, with exit
code `0` for a written Tour, `1` for a rejected proposal and `2` for a usage or
IO failure. A rejected proposal lists the `issues` to correct and writes
nothing. `revise-tour` previews with `--dry-run` and then writes with the
`fingerprint` that preview returned, so a Tour that changed in between is
refused (`STALE_TOUR`) instead of silently overwritten.

The extension passes the CLI it knows as the skill argument
`codetour-cli=["<command>","<args>"…]` (the recorded launcher); without that
argument the skill uses `codetour` from `PATH`.

## The three commands

Nothing here opens a menu of choices. The extension asks the user no question:
what a command line does not say, the skill asks for in free text.

- **`/codetour-read [title]`** reads a Tour in this terminal. It resolves the
  Tour by title, or lists the workspace Tours and lets you pick one when it does
  not know which; a single Tour opens directly, and a workspace with none says
  `No CodeTours found in this workspace. Create one with /codetour-write.` The
  reader plays in the session's own terminal — never an independent window — and
  `q` returns to Pi. A session without a TTY (print or JSON mode) is handed the
  exact command to run instead.
- **`/codetour-write [request]`** delivers
  `/skill:codetour-write [codetour-cli=[…]] [request=…]` to the agent: the skill
  decides whether the request creates or revises a Tour, and a revision shows a
  preview and waits for approval before writing anything.
- **`/codetour`** keeps its legacy forms, all of them menu-free:
  - `/codetour read [title]` — the same reader as `/codetour-read`;
  - `/codetour generate …`, `/codetour project …`, `/codetour changes
    [neutral|critical] …` — forwarded to `codetour-generate` as
    `/skill:codetour-generate [type=…] [reviewMode=…] [codetour-cli=…]
    [request=…]`. A missing type or review mode is **left out**, so the skill
    asks in free text instead of the extension defaulting one;
  - `/codetour` alone prints a one-line usage notice.

No run state is written and no server is registered: the agent creates or
revises the Tour itself with the CLI.

## The end-of-response report

When a response settles (`agent_settled`), the extension reads
`<workspace>/.tours/.log/creations/` — the journal the CLI writes after every
successful write, creation or revision — and reports, once per response:

- one line per Tour created or modified **by this response**, in the order the
  writes happened: `CodeTour: "Title" (/absolute/path.tour) — created`, or
  `— modified` for a revision (`action: "revised"` in the record; a record
  written before that field existed reads as `created`);
- one token reading for the response: `input`, `output`, `cache`, with
  `(approximate)` when the scope is not exact and `unavailable` when the host
  reports nothing.

The report never blocks, never asks for a continuation, never calls a model and
never changes the exit status. It has nothing to say when no write is
attributed, and it prints at most one token reading per response.

Attribution requires the same canonical workspace, the same session identity
(the CLI's `PI_SESSION_ID` equals `ctx.sessionManager.getSessionId()`), and a
record not older than the response's `agent_start`. A record without a session
identity is never reported; an unreadable or foreign journal entry is ignored.

The report is the whole answer to a creation: nothing follows it. No reader is
spawned and no VS Code question is asked — a created Tour is announced, never
opened (`/codetour-read` opens it when the user wants to read it).

Verified limits of this surface (Pi 1.6.0):

- **The report is visible in the interactive TUI only.** It goes through
  `ctx.ui.notify`; in `-p` and `--mode json` the host gives extensions a no-op
  UI context (`ctx.hasUI === false`), and no extension API writes to stdout. The
  creation itself is unaffected.
- **Pi has no response identity.** There is no `PI_RESPONSE_ID`, and the
  extension context carries no run id, so the response boundary is the
  `agent_start` timestamp compared with each record's `at`. `responseId` stays
  `null` in the journal; the extension never invents one.
- **Only writes made through the agent's shell tool are attributable.**
  `pi.exec()` does not export `PI_SESSION_ID`, so a child spawned by the
  extension has no session identity — the skill must run the creation or
  revision command through its shell tool.
- **Sub-agent sessions are not attributable**: the sub-agent's shell exports the
  sub-agent's `PI_SESSION_ID`, while the parent hook sees the parent session, so
  the report stays silent instead of attributing the write to the wrong
  session.
- Token figures come from the `Usage` of the assistant messages of the response
  (`agent_end`); some providers report all-zero usage, which is shown as
  unavailable, never as zero. `input` already excludes the cache, so `cache`
  (`cacheRead + cacheWrite`) is never added twice.

## Requirements

- A Pi version that supports package manifests with `pi.skills` and
  `pi.extensions`, `registerCommand`, `agent_start` / `agent_end` /
  `agent_settled`, `ctx.ui.notify` and the native picker `ctx.ui.select`. The
  picker survives in one place only: choosing which Tour to read when the
  workspace holds several and no title was given.
- The CodeTour CLI: the managed install records its absolute path in
  `launcher.json` and passes it to the skill; a direct `pi install` of this
  source expects `codetour` on `PATH`.
- No Node subprocess for the report and no extra hook runtime: everything runs
  inside Pi. The reader and the CLI are run by the extension through the managed
  launcher or by the agent's shell tool, as part of the work it performs.
