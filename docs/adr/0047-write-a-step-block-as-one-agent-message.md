# Write a Step Block as one agent message, not a thread of its own

Status: accepted (spec #428)

Selecting a Tour Step must show that Step in the Host's agent panel — its title, its position, its description and the diagrams the Host draws — with nothing typed, no slash command, no permission prompt and no model call, and a walk through a Tour must read as one continuous transcript. The protocol offers an agent two ways of putting text in front of a person: open a session and converse in it, or write a `session/update` into a session the client already opened. Only the second is the shape of this content. Opening a session per Step would move the façade onto the conversation's side of the line ADR 0042 draws — the façade orchestrates and never converses, and the ACP Session that answers a Step's questions belongs to that Step's exchanges — and it would put a thread boundary where the spec asks for continuity: an agent cannot create a thread in the panel, and a session is what a reader sees as one.

**The decision.** A Step Block is one `session/update` carried by `agent_message_chunk` with a `text` content block, written from the Host Session with no prompt in flight. It is written when the selection actually moves: on the `session/set_config_option` handler that confirms the change, after the reply is answered, and never on a selection that keeps the reader where they were. A change of Tour opens on the Tour's first Step, so it counts as a change of Step and writes a block; re-choosing the Step already being read writes nothing. No other variant is used: `agent_thought_chunk` is reasoning, `tool_call` is an action the reader did not take, and a `_meta`-keyed custom update has no renderer anywhere, so it would show as nothing at all.

**What the block carries, and in what order.** The title through the reader's own `stepTitle`, so a surface never invents a second spelling of the name of a Step; the position as `N / M`; then the description. The sections are ordered rather than concatenated, because the Step Diff Link (ticket #433) belongs at the head of the block: it is inserted as a first section and nothing else moves. Nothing of the machine enters the text — no absolute path, no clock, no reader — so the same Step always reads the same block. The description is the author's Markdown through the one shared renderer in its source diagram mode (ADR 0045): a `mermaid` fence survives for the Host to draw, a local image is still resolved into a `data:` URI because no Host can read the Tour workspace for itself, and code links are left exactly as written.

**One route, one order.** Every message leaves through the single `emitBlock` of `src/cli/acp/block.ts` — this block, and the answer an asked question is given — so a Host never has two ways of showing the same thing. Writes are queued per session: a block waits for the reply that confirmed it (an update naming a session the Host has not finished answering, or a Step it has not been told about, is what a Host drops), and it waits for the block before it. Reading a Step's description touches the disk, and two blocks rendered at once would reach the panel in whichever order the disk answered them, which would stop the transcript reading as the Tour the reader walked. A write that fails is reported and never takes the session down.

**No model, and how that is proven.** The block is produced from the Tour and the workspace alone. The façade's one path to a model is the conversation responder the prompt handler is given, so that is where the counter sits: a full traversal of a multi-step Tour, in the tests, reaches it zero times, starts no child process, and asks the Host to serve nothing. What the façade does on its own is deterministic text and file reads.

**Considered and rejected.** A session — a visible thread — per Step, for the reasons above. One `tool_call` per Step to satisfy the Host's "open this file" affordance, which adds an entry per Step to the transcript against the one-block-per-step requirement (that is ticket #437, and it is not an acceptance criterion). Emitting the block before the reply, which is smaller but races the Host's own view of the selection. A renderer of its own for the panel, which the spec forbids and which would drift from the web reader the first time a description rule changes. A placeholder line reserved for the Step Diff Link, which would show a reader something that does nothing.

**What is not verified.** That Zed 1.33.0 draws an `agent_message_chunk` that arrives outside a prompt turn is the spec's measured claim, checked by hand against a pinned Zed and reported PASS or FAIL there — this record does not measure it. The shipped binary does carry the staging path for exactly this traffic (`ACP pre-response session updates staging exceeded limits`), which says such updates are accepted and buffered between a prompt and its response; a long Tour emitting a block per selection may reach that bound, and it is a risk to observe, not something this design avoids.

```mermaid
flowchart TD
    Select[Host changes the Step] --> Reply[Reply: the full option set]
    Reply -->|new Step| Queue[Queued after the previous block]
    Queue --> Text[Title, position N / M, description]
    Text -->|source mode| Fence[Mermaid fence and data-URI images]
    Fence --> Emit[emitBlock: one agent_message_chunk]
    Emit --> Panel[Host's panel: one continuous transcript]
    Reply -->|same Step| Nothing[No block]
    Select --> Feed[No prompt, no model, no process]
```
