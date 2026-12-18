# The local web reader's contract

`codetour --renderer web [title]` serves one reading session from the CLI
itself (ADR 0044): a `node:http` server bound to `127.0.0.1` on a random port,
one document, one SSE stream per tab, and one Tour Step Conversation engine
behind them. This document is the contract between the server and the browser,
and the boundary between the server and the conversation engine. It describes
behaviour, not pixels: the page's appearance belongs to the shared palette
(ADR 0024).

`src/cli/web/` holds the module:

- `server.ts` — the reading state, the routes, the loopback checks, and the
  publication of the state to every tab.
- `page.ts` — the one document served, with the page's style and client inlined
  from the CLI bundle under the response nonce.
- `assets/app.css` and `assets/app.js` — the readable source of that style and
  client; `web-assets.generated.ts` is the copy that travels inside the bundle,
  regenerated with `node scripts/embed-web-assets.js` and held against the
  sources by `page.test.ts`.
- `runWebTour.ts` — the CLI entry: starts the reader, prints its URL, opens the
  browser unless `--no-open`, and stops on Quit or a signal.

## One reading state, every tab

The server owns exactly one reading state: the discovered Tours, the active
Tour, the active Step, that Step's rendered description and code, its Code
Provenance, and the Tour Step Conversations of the active Step. A tab owns
none of it. It renders the last state it received and names a Tour by identity
and a Step by index, so a refreshed or second tab lands on the Step and the
conversation the reader had reached, and closing a tab stops nothing.

Every frame carries the whole state, never a patch:

- `tours`, `tour`, `steps` — what the page lists, the active Tour and Step
  marked;
- `provenance` — the Code Provenance label of what is displayed, derived by the
  shared module the VS Code extension and the terminal reader use (ADR 0043);
- `step` — the Step's index and count, its title, its Tour Anchor, the
  sanitized description and code/diff HTML, and the note of a diagnostic or an
  action only VS Code can run;
- `conversation` — the exchanges with their pending, interrupted and failed
  marks, the Agent Profile and Effective Model each answer names, the
  diagnostic of a Step Context that degraded under that question, the
  responding flag, the provenance each conversation captured when its session
  opened, the Agent Profiles and their availability, the models the agent
  announced, and the notice of the last sign-in plan;
- `emptyMessage` or `unavailableMessage` — a Tour without Steps and a Tour whose
  Step could not be displayed never say the same thing.

A mutation renders first and adopts second, and publishes once it is over: no
tab is ever shown a state produced mid-render. A conversation's streamed chunk,
a probe that settled or a model the agent confirmed asks for a publication at
any moment, and all of them are held back until the mutation that was running
is done.

## The stream

`GET /events` answers `text/event-stream` and opens one stream per tab. Every
frame is one `event: state` whose `data:` line is the whole state as JSON. A
tab receives a frame immediately on connect, then one after each mutating
command, and one for each change the engine reports. The stream carries no
command channel: commands travel as HTTP JSON, and the stream only carries the
reading outward. The reader ends every stream when it stops.

## The commands

Every command that mutates the reading answers with the whole state, so a tab
that sends one renders the result without waiting for its stream.

| Command | Body | Answer |
| --- | --- | --- |
| `GET /` | — | the document, under the nonce'd CSP |
| `GET /events` | — | one SSE stream of complete states |
| `GET /api/tours` | — | the Tour list, read-only |
| `POST /api/tour` | `{"id"}` | that Tour, at its first Step, or the Step it was already on |
| `POST /api/step` | `{"index"}` | that Step, rendered |
| `POST /api/ask` | `{"question","tourId"?,"stepIndex"?}` | `202` with the state; the answer streams |
| `POST /api/stop` | `{}` | the state, with the answer interrupted |
| `POST /api/clear` | `{}` | the state, with every conversation forgotten |
| `POST /api/agent` | `{"name"}` | the state, with that Agent Profile selected |
| `POST /api/model` | `{"value"}` | the state, with that model selected |
| `POST /api/connect` | `{"name"}` | the state, with the sign-in plan as its notice |
| `POST /api/retry` | `{}` | the state, after re-probing every Agent Profile |
| `POST /api/quit` | `{}` | `{"stopping":true}`; the reader stops |

A refusal is `{"error": "…"}` with its status: `400` for a command that names
nothing usable, `403` for a request this reader did not serve, `404` for a
route it does not serve, `409` when the active Tour or Step changed under a
question, `413` for a body over 64 KiB, and `503` while the reader is stopping.
`/api/ask` carries the Tour id and Step index the tab believed were active, so
a question typed while the reader navigated is refused instead of answered on
the wrong Step.

The Tour Step Conversation is served from here because this module is the
reading surface that holds it: a conversation that cannot answer lands its
failure in the exchange every tab receives, and the notice of a sign-in plan
appears next to it. No part of that failure is another module's to report.

## Loopback only

The reader is one process serving one reading, and every rule below is enforced
by the server on each request rather than trusted to the page.

- The socket binds `127.0.0.1` on a random port; there is no remote access, no
  daemon and no idle shutdown.
- The opened URL carries a 32-byte random token. `GET /?token=…` compares it in
  constant time, answers `303` to `/` and sets the `codetour-web` cookie as
  `HttpOnly`, `SameSite=Strict`, `Path=/` — the token then leaves the address
  bar, so a copied URL is harmless.
- Every request must name the loopback address and port it bound in `Host`,
  which is what stops DNS rebinding; a request carrying another host is `403`.
- Every state-changing request must also carry this reader's exact `Origin`;
  the page's own cookie is not enough for another origin to drive it.
- The document runs only its own nonce'd style and script: `default-src 'none'`
  with `script-src 'nonce-…'`, `style-src 'nonce-…'`, `img-src data:`,
  `connect-src 'self'`, `base-uri 'none'`, `form-action 'none'` and
  `frame-ancestors 'none'`. JSON answers carry `default-src 'none'`, and every
  answer is `nosniff`, `no-referrer` and `no-store`.
- The browser never names a path. It asks for a Tour by identity and a Step by
  index, and the server resolves the file inside the workspace it was launched
  in. There is no media route: images and Mermaid diagrams are inlined as data
  URIs when the Step is rendered, which is why `img-src data:` is enough and
  the reader needs no network.

## The boundary with the conversation engine

The reader is an adapter, on both sides of the state.

It **delegates**:

- the conversation lifecycle to `StepConversations` (`src/agent/`): one
  conversation per Tour Step, the exchanges in order, the pending, interrupted
  and failed marks, the provenance captured when a session opened, the release
  of a session and its child process when the Step or Tour changes, and the
  one-answer-at-a-time flow guard that ignores an agent or model change asked
  while an answer streams;
- availability, sign-in plans, the announced models, its ACP Sessions and their
  child processes to the Agent Controller (`codetour-agent-management`), which
  this module never reaches around;
- the Step Context to the shared builder over the Step the reader already
  resolved, including the reference that makes the agent read the displayed
  version rather than the worktree;
- the Code Provenance label, the description pipeline and the code/diff HTML to
  the modules the terminal reader and the static HTML export use.

It **does not rebuild** any of them. It holds no transcript of its own, derives
no second provenance, decides no agent, model or sign-in method, runs no
agent's terminal sign-in command (ADR 0044 — the page shows the plan to copy),
and re-implements no rule of the engine: a change of agent is passed on only
when the choice really changed, and the guard that refuses it mid-answer stays
in the engine.

What the module owns is the reading state itself — its serialization, the
render-then-adopt order, the routes, the loopback checks and the publication to
every tab.

## The Agent Probe runs at start and on Retry

The Agent Probe runs once when the reader starts, and again only when the
reader presses **Retry**. Opening or focusing the Agent selector starts no
agent process: the page never asks the controller for an unverified profile, so
a tab that merely opens the selector costs nothing (ticket #411, story 114;
decided with the web reader's conversation, ticket #392). The terminal reader
probes its unverified profiles when its selector opens, because that is a key
the reader pressed; a page's focus event is not a request, and a probe started
from one would launch agent processes for a reader who only looked.
