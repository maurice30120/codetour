# Keep one conversation per Tour Step inside a Host Session that holds none

Status: accepted (spec #428)

The ACP session a Host opens is not a conversation. It holds what the reader is reading — the workspace the Host named, the Tour, the Step — and it survives every change of Step, so moving through a Tour never renegotiates anything. What holds exchanges is the Tour Step: each Step has its own conversation, opened as its own ACP Session at that Step's first question and released when the reader moves on, exactly as ADR 0042 describes for every other surface. A reader who returns to a visited Step finds the exchanges of that Step and continues them, and two Steps' exchanges are never mixed, because they were never the same session.

**Two panels, two readings.** A conversation belongs to a Host Session, not to a workspace: the same project open in two windows is two Host Sessions reading the same Step, and each has its own exchanges and its own agent. Sharing one would put the second panel's question into the history the first panel's agent is re-injected with — the same contamination, one level up.

**Why the split, and not one conversation for the whole session.** A Host Session that conversed would be one agent memory holding two Steps at once: the reader's question about the third Step would be answered with the first Step's code still in the session, which is exactly the contamination the spec forbids. It would also keep one agent process warm for the whole reading, against ADR 0042's boundary on every change of Step. And it would move the façade onto the conversation's side of the line: the façade orchestrates and never converses (ADR 0047 already had to say so for the Step Block).

**One engine, not a second one.** The lifecycle — a question blocked while its conversation's previous answer is in progress, only completed exchanges feeding the history, a stop interrupting the answer in flight and ignoring its late completion, a failure landing in the conversation — is the shared `StepConversations` store of ADR 0027, and the answering agent is chosen and launched by the Agent Catalogue's rules through the Agent Controller the terminal and web readers compose. The ACP façade adds one thing those readers do not have: another Host's selection arriving as a notification. It forwards it as the port's `select` (the reader moved) and `cancel` (the reader cancelled) — which the engine below names `activate` and `stop` — and nothing else. The Step conversation's key is the Tour's identity and the Step's position, never its title: a Host may switch Tours, and two Tours may both have a "Step 1".

**Grounding is the shared Step Context, on open only.** The message that opens a Step's conversation carries what every other Host sends: the author's description through the shared renderer, and the code the reader displays, windowed around the anchor by the same policy (ADR 0019, ADR 0043) — never the whole document, never a substituted version. A later question on the same session carries the reader's words alone, because the ACP session is the conversation (ADR 0042), and a Step reopened after a visit carries its own completed exchanges, oldest first. The Tour's refs are frozen the first time a question grounds in that Tour, so every later question of the reading sends the version the Tour declared. There is no second Step Context builder: the resolution is `stepContext`'s and the composition is the one `stepChatSupport` performs.

**Selection stays the catalogue's.** No agent, no model and no effort is offered to the Host (ADR 0046 already announces exactly the Tour and the Step, and this record adds nothing to that list). The Effective Agent and the Effective Model are the ones the agent's own handshake confirmed, exactly as in another reader's panel; a Host cannot see them, and cannot choose them. When the catalogue finds nothing that can answer, the panel is told so in the place an answer would have been — "no ACP agent available", with reading still usable — and never receives a fabricated answer or silence.

**Cancellation reaches one conversation.** `session/cancel` is a notification, so it cannot be refused: it is forwarded to the conversation of the Step the ACP session is reading and released with it, while the Tour and the Step keep their selection and the Host Session stays open. The turn answers `cancelled`, and what had streamed is not displayed as the answer to the question — a stopped answer is not an answer. The next question on that Step opens a fresh session and replays the Step Context and the Step's completed exchanges; the other Steps' conversations were never touched.

**What is guaranteed, and what is best effort.** The release is the guarantee: a stopped or abandoned Step holds no agent process, and the whole reading releases its agents when the Host closes the channel — the shipped command cannot exit otherwise, which is what its test observes. The inner `session/cancel` notification is best effort: the shared engine cancels and releases in one step, so the notification races the close of that session's transport and, measured against the repository's fake agent, does not reach it. Nothing a reader or a Host relies on depends on that notification — the answer stops, the process goes, the selection stays — but this record does not claim the agent was told politely before it was let go.

**What is not verified.** That a Host's panel groups these messages and turns as a reader expects is the spec's measured claim about a pinned editor, checked by hand; this record does not measure it. Nor does it measure whether a Host's stop is sent before or after it closes the prompt turn: both orders end the same way here, because the notification only sets a flag and releases a session.

**Considered and rejected.** One conversation for the whole Host Session, for the contamination and the warm process above. One ACP Session per Step kept open for the whole reading, which spends an agent process per Step visited and contradicts ADR 0042. Streaming each answer as it arrives, which needs a second route into the panel than `emitBlock` (ADR 0047) and a decision no criterion asks for about a stopped partial answer; the port can grow it without moving this boundary. Exposing the answering agent or its model as a session option, which the spec forbids and which would move the catalogue's policy into the Host. Answering a Step change with a model, which ADR 0047 and spec #428 already forbid.

```mermaid
flowchart TD
    Host[Host Session: workspace, Tour, Step] -->|first question| Open[Open the Step's ACP Session]
    Host -->|change of Step| Release[Release the Step left behind]
    Host -->|session/cancel| Stop[Stop that Step's answer]
    Open --> Context[Step Context on open: description and window]
    Open -->|next question| Ask[The reader's words alone]
    Release --> Host
    Stop --> Host
    Host -->|channel closed| Dispose[Release every agent]
```
