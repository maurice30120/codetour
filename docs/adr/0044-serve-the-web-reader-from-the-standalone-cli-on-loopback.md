# Serve the web reader from the standalone CLI on loopback

> **Superseded by issue #457 (December 2026); removal completed and verified
> by ticket #459.** This ADR describes the removed custom HTTP Web reader. The
> Web renderer, the static HTML export, the `--no-open` option and this
> proprietary loopback server were deleted in PR #458 in favor of one standard
> MCP App (`ui://codetour/reader`) rendered by generic MCP Apps Hosts; #459
> stabilized that replacement (clean-install build of the server's transitive
> workspace packages, official-client contract suites on Linux, Windows and
> macOS) and removed the last web-reader leftovers from `scripts/install-local.sh`.
> The CLI keeps only the `terminal` and `vscode` renderers. Kept only as
> historical design context; see `experiments/mcp-apps/README.md` for the
> replacement.

Status: accepted (spec #383)

`codetour --renderer web [title]` starts a local server, written with Node's built-in `http` module, inside the existing standalone CLI. The server binds `127.0.0.1` on a free random port and opens the default browser. The workspace is the Git root of the current directory, fixed at launch. The server is a thin adapter over the same agent-management package and conversation engine that VS Code and the terminal reader use in-process. Commands travel as HTTP JSON, events as one SSE stream per tab. ACP stays on stdio between Node and the agent.

**One server, one reader.** All tabs of one server share one reader state, so a reader never holds two ACP sessions. Closing or refreshing a tab does not stop the server. Ctrl+C, closing the terminal, or the Quit button stops it and kills every ACP child process. There is no daemon, no idle shutdown, and no remote access.

**Local security.** A random token in the opened URL is exchanged for an `HttpOnly`, `SameSite=Strict` cookie. Every request checks `Host` (against DNS rebinding), and every state-changing request checks `Origin`. The CSP is strict and nothing loads from a CDN. The browser never names a path: it asks for a step, and the server resolves the file. No route serves a file: images and Mermaid diagrams are inlined as data URIs when the Step is rendered, so the page needs no network and no path into the workspace, and the CSP allows `img-src data:` alone.

**Sign-in.** The server may call ACP `authenticate`, but it never runs an agent's terminal sign-in command. A login command needs an interactive terminal that a background server cannot provide, so the browser shows the command to copy, then offers Retry, which re-probes the agent.

**Considered and rejected.** Electron, which would mean a second distribution. WebSocket, unnecessary for a server-to-client stream. A terminal embedded in the browser, or opening an OS terminal window, both of which need native or per-OS code. A shared daemon serving several readers. The static `--renderer html` export stays as it is.
