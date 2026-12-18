# Follow a change of Step with one location the Host's editor can open

Status: accepted (spec #428)

A reader whose editor has been told to follow the agent expects a change of Step to take them to that Step's file: spec #428 asks for the comfort of that walk, and asks for it as a comfort — a Host that follows nothing must still read a Tour, and the port must not depend on the walk happening (#437).

ACP offers no "reveal this file" call. The one field a Host acts on to move its editor is `locations`, a list of absolute paths with an optional 1-based line, documented in the schema as what "enables 'follow-along' features in clients". It exists only on `tool_call` and `tool_call_update`. So the only way this façade can say where the reading went is a tool call — and ADR 0047 explicitly rejected a tool call per Step, as an entry per Step against the one-block-per-Step rule this panel is built on.

**The decision, and what it does not reverse.** A change of Step writes one `tool_call`, after its block and never instead of it, and only when the selection actually moves. The block keeps its guarantee: it is still the one agent message a change produces, still written once per Step, still the only thing the reader reads. The follow location is not a message, it is a row the panel acts on; a test that counts blocks and a test that counts locations count different arrivals, and the transcript still reads as the Tour the reader walked. The reason 0047's rejection no longer holds is that its cost was an entry per Step in a transcript that must read continuously, and the row is written after the block, titled with the Step, and silent for a Step with nowhere to go.

**What the row carries.** A fresh `toolCallId`, because `tool_call_update` for an id a Host has never seen is dropped — by the SDK's client here and by Zed, which is why the test harness records why it collects new tool calls and not updates; reusing one row per session would send every location after the first into nothing. The title is `Open <file>:<line> — <Step title>`, spelled with the anchor every other surface uses (`stepTarget`, then `stepTitle`), so the reader recognises the Step the row belongs to without opening it. `status` is `completed`: the move is the reader's own selection, already made when the row is written, so nothing is pending and nothing failed. `kind` is `other`, because no file was read and none was edited — a panel that showed a read icon would be saying something untrue about what the façade did on the reader's behalf. The location's `path` is absolute, resolved against the workspace the Host opened, because a Host resolves a path against nothing: the line is the Step's declared 1-based line, and is omitted when the Step declares none.

**A Step with nowhere to go writes no row.** Only a Step that declares a `file` is followed. A `directory`, a `view`, a virtual document or a `uri` is a destination no editor is asked to open at a line, and the spec's follow location is the Step's file; a row with no openable target would move nobody while telling the panel otherwise. The block is still written for such a Step.

**Order, and one queue.** The row is written by the same queued write as the block, so it can never overtake the block it belongs to and the panel never holds a location for content that has not arrived — the reason ADR 0047 queues writes per session at all. A write that fails is reported and never takes the session down, exactly as before: the reader's selection succeeded whatever the panel managed to show. Neither write asks the Host for anything — no permission prompt, no terminal, no file read — and `initialize` still advertises no capability that would let it: the Host holds the file, and this façade only names it.

**The Host decides whether an editor moves.** Nothing here opens an editor, scrolls one, or knows whether the reader has follow-along on. Criterion 3 of #437 — without Follow Agent, selecting a Step moves no editor — is satisfied by not acting: the façade states where the reading went, and an editor that follows nothing does nothing with it. That is also why this record does not claim the walk as a capability of CodeTour: it hands the Host a location and reports.

**Considered and rejected.** A `tool_call_update` on one row per session, which the SDK and Zed both drop for an unseen id. Writing the location before the block, which puts a location ahead of the content that explains it. A `zed://file/...` link in the row's title or content, which is a URL a Host may render but not a location it navigates by — and, measured for ADR 0048, a click in the panel launches no process anyway. `kind: "read"`, or an actual read of the file to earn that kind, which would do work the reader did not ask for and ask the Host to serve a capability `initialize` does not advertise. Following directories, views and URIs, for the reason above. A second config option or a mode for following, which would put the Host's own setting in CodeTour's hands.

**What is not verified.** That Zed 1.33.0 actually opens or scrolls to the file on a `tool_call` written outside a prompt turn, with Follow Agent enabled, is spec #428's measured claim about a pinned editor, checked by hand and reported PASS or FAIL there — this record does not measure it, in the same way ADR 0047 did not measure its block. What the row looks like in that panel — an entry per Step change beside the block — is equally a hand measurement.

```mermaid
flowchart TD
    Select[Host changes the Step] --> Moved{Moved?}
    Moved -->|same Step| Nothing[No block, no row]
    Moved -->|new Step| Queue[One queued write]
    Queue --> Block[emitBlock: the Step's block]
    Block --> File{Step names a file?}
    File -->|no| Panel[Panel: the block alone]
    File -->|yes| Row[emitFollowLocation: one new tool_call]
    Row --> Panel2[Panel: block, then the location]
    Row -->|Follow Agent on| Editor[Host opens or scrolls to the file]
    Row -->|Follow Agent off| Still[Host moves no editor]
```
