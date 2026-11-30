---
name: codetour-read
description: List the workspace CodeTours and give the exact command that opens the chosen one in the terminal reader. Use when the user asks to read, open, list or browse a Tour.
user-invocable: true
---

# CodeTour read

This skill never opens a reader itself: an agent surface cannot take over an
interactive terminal. It lists the real Tours and hands the user the exact
command to run.

`codetour` on `PATH` is the CLI here.

## 1. List the Tours

Run at the workspace root (the directory the user is working in, normally
`git rev-parse --show-toplevel`):

```sh
codetour --internal-list-tours
```

The answer is a JSON array of `{ "id", "title" }`. If it is empty, say there is
no CodeTour in this workspace, suggest creating one with `/codetour-write`, and
stop. A CLI failure (not a Git worktree, no CLI on `PATH`) is reported with
its diagnostic; do not invent a Tour list.

## 2. Identify the Tour

- The user named a Tour: resolve it with
  `codetour --internal-resolve-tour "<title>"`. If it resolves, use it. If it
  does not, show the listed titles and ask which one, in the user's language.
- The user named no Tour: show the titles as a short numbered list (titles
  only, no ids or paths) and ask which one, in the user's language.
- One Tour only: still show it, then hand over its command without a question
  unless the user asked to choose.
- Several Tours and no answer: stop. Never pick one for the user.

## 3. Hand over the reader

Give exactly one command, to run at the workspace root:

```text
! codetour "<Tour title>"
```

The leading `!` makes the Copilot CLI run it in the user's terminal, where the
interactive reader can take over. Never run that command yourself, never open
VS Code, and never replace the Tour with a step list or a summary.

Say that the reader opens at the first step and that `q` leaves it. If the CLI
is missing, say so and recommend `codetour --install copilot`.
