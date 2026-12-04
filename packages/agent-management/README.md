# codetour-agent-management

The one copy of CodeTour's ACP agent stack, shared by every reading surface.
The VS Code panel, the terminal reader and the local web reader (ADR 0044) all
choose an agent, probe it, launch it, converse with it and release it through
this package; none of them carries its own copy of the rules.

```ts
import { createAgentController } from "codetour-agent-management";

const controller = createAgentController({ workspaceRoot }); // one per reader
await controller.open();                                     // the Agent Probe, in rank order
const session = controller.openSession();                    // no process before its first message
const answer = await session.prompt({ text: question, context });
```

Design constraints:

- **Host-free** — no `vscode`, no HTTP client, no import from a parent
  directory. `test/noHostImports.test.ts` scans the package's own sources and
  fails on any of them.
- **Neutral towards CodeTour** — the package knows neither Tour, nor Tour Step,
  nor Code Provenance. A description, a display path, code and an opaque
  provenance label cross its boundary as plain strings, in `TourStepContext`: a
  display path, a description, the code, an optional notice and an optional
  opaque provenance label. It interprets none of them, and it carries no Tour
  file, no step identifier and no provenance rule.
- **One copy** — the three readers compose this package instead of duplicating
  the ACP process, the catalogue, the probe or the session layer. It is built by
  the root build before webpack, resolved through the root `tsconfig` paths and
  the webpack alias, and injected into each reader at its composition root.
- **One instance per reader, never a singleton** — two Agent Controllers share
  no state, so one reader's selection and model memory never leak into another.
- **Read-only conversations** — the ACP client announces no file-writing and no
  terminal capability, refuses the corresponding agent requests, and checks the
  tools the agent actually executes instead of trusting the mode name. A
  forbidden call is marked on the tool use so the reader reports it.
- **No host command** — a terminal sign-in the agent requires is returned as a
  plan the host presents and runs; the package never executes it.

## Entry points

| Module | Role |
| --- | --- |
| `src/agentCatalogue.ts` | `AGENT_CATALOGUE` and `AgentSelection`: the ranked Agent Profiles, their availability and the selection rules (ADR 0033). |
| `src/agentProbe.ts`, `src/agentAuth.ts` | The bounded Agent Probe, its timeout, and the sign-in plan of an agent that asks for one. |
| `src/acpAgentProcess.ts` | Spawning the agent entry over its NDJSON stdio transport: the process boundary is the test seam. |
| `src/acpSession.ts` | `openAskSession`: one ACP session, its capabilities, its model options, the forbidden tool kinds and its close (ADRs 0042, 0043). |
| `src/agentController.ts` | `createAgentController`: selection, probe, fallback, confirmed agent and model, lazy launch, cancellation and close in one object (ADR 0036). |
| `src/stepChatAgent.ts`, `src/fallbackStepChatAgent.ts` | The `StepChatResponder` implementations: one agent, and the ordered fallback the initial selection alone may take (ADR 0012). |
| `src/stepChatContract.ts` | The Tour Step Conversation contract every reader consumes: request, answer events, tool uses, agent identity and the unavailable-agent failure. |
| `src/piReadonlyLauncher.ts`, `src/vibeAcpEntry.ts` | The read-only Pi launcher (ADR 0034) and the Vibe entry the catalogue starts. |
| `src/messageOf.ts`, `src/comparisonIdentity.ts` | The two neutral facts the package and its hosts spell once: a caught value's message, and what identifies a comparison. |

## What the package does not arbitrate

- **Tour Step Conversations.** The conversation lifecycle — the per-step store,
  blocking a question while the previous answer streams, the follow-up history,
  the interruption of an answer in flight, the failure messages and the release
  of the agent resources — lives in the conversation engine
  (`src/agent/stepConversations.ts`, ADR 0027), above the responder seam. Tour
  Step Conversations belong to the conversation engine, not to this package: the
  package answers one question, in one ACP session, and knows nothing about the
  step a question belongs to.
- **The Step Context.** What a question is grounded in is built once by the
  CodeTour conversation engine (ADR 0043) and handed over; the package carries
  it into the message that opens a session and never substitutes, extends or
  re-reads it.
- **What the reader displays.** No Markdown, no HTML, no terminal cell, no
  webview, no page. The package exposes state and streaming events; each host
  paints them its own way and states the Code Provenance it shows.
- **The host's environment.** Which files a workspace holds, which editor or
  browser tab is open, and how a terminal sign-in is presented are the host's
  decisions. The package never reaches for them and never runs a command on the
  user's behalf.

## Related documents

- [Glossary](../../GLOSSARY.md) — the vocabulary this package is named after:
  Agent Profile, Agent Availability, Agent Controller, ACP Session, Effective
  Agent and Effective Model.
- [ADR 0011](../../docs/adr/0011-run-tour-step-conversations-over-acp-as-a-read-only-client.md)
  — the read-only ACP client policy.
- [ADR 0027](../../docs/adr/0027-share-one-tour-step-conversation-store-above-the-responder-seam.md)
  — the conversation store that stays above this package.
- [ADR 0033](../../docs/adr/0033-select-the-acp-agent-and-model-explicitly.md) —
  the catalogue, the probe and the explicit agent and model selection.
- [ADR 0042](../../docs/adr/0042-open-one-acp-session-per-tour-step-and-reinject-history-only-on-open.md)
  — one ACP session per Tour Step, history reinjected only when a session opens.
- [ADR 0043](../../docs/adr/0043-build-one-step-context-for-every-reader-without-substituting-versions.md)
  — the Step Context built by the engine, never by this package.

## Development

From the repository root:

```bash
npm run build --prefix packages/agent-management
npm test --prefix packages/agent-management
```

`npm test` compiles the package and runs its compiled `node:test` suite,
`test/noHostImports.test.ts` included. The package has no runtime dependency
besides `@agentclientprotocol/sdk` and no host SDK.
