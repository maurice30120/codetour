# Select the Tour and the Step with two session configuration options

Status: accepted (spec #428) · Amended by: ADR 0051 (a session served by a conversation announces a third option, the Agent Profile that answers)

A Host Session must offer exactly two choices — a Tour, and a Tour Step labelled by its position and its title — and changing the Tour must change the Steps on offer. The protocol gives three mechanisms and only one of them can express that. `availableCommands` is a list of slash commands and carries no selected value at all. `modes` is one exclusive enum for the whole session, its `session/set_mode` reply may be empty, and a second selector changed by it would need a separate `config_option_update` push a client is free to ignore; a mode list of Tour titles would also collide with the Host's own mode control. `configOptions` declares N independent selectors on `session/new`, and `session/set_config_option` answers with the **full** set of options and their confirmed values, so a Tour change and the rebuilt Step list travel in one typed reply and a Host can never render a Step list belonging to another Tour.

**The two selectors.** Two `type: "select"` entries and nothing else: id `tour`, named "Tour", whose values are the discovered Tours' identities; and id `step`, named "Step", whose values are the index of the Step inside the chosen Tour and whose labels are `<position>/<count> — <title>`, the title falling back to the Step's number through the reader's own rule. No `category` is set: every non-underscore category is reserved by ACP, and `model` or `mode` would make a Host treat a Tour as a model. No `modes` are announced, or the session would show a third selector. The Step values are positions rather than titles because a position is what every reader navigates by, and a Tour's identity is its file, not its title, because two Tours may share a title and a title may be renamed. A change to either option is confirmed in the same reply, and another Tour always opens on its first Step.

**A workspace with no Tour announces no option.** `SessionConfigSelect.currentValue` is required, so a selector with nothing to select has no legal value to announce and a Host cannot round-trip it. Rather than ship two options a client cannot honour, such a session announces no `configOptions` and says where Tours are discovered and how to generate one — pointing at ADR 0038 and the `codetour-generate` skill instead of restating the method. This is the one place where "the session announces exactly two options" contracts, and the contract is a property of the protocol, not a shortcut.

**What is not verified.** That Zed 1.33.0 draws two `configOptions` selects as two visible selectors, in which order, and that it reads an `agent_message_chunk` pushed outside a prompt turn, are measured claims of the spec, not of this record: they are checked by hand against a pinned Zed and reported PASS or FAIL there. Nothing in the protocol forbids the design — select options are ungated by client capability, and both `configOptions` and `modes` are optional on `session/new`. The documented fallback, if the Host turns out to render only `modes`, is a Tour as `modes` and a Step as `configOptions`; it is strictly worse, because the refresh stops being atomic and the mode list takes on a meaning it does not have.

**Considered and rejected.** A Tour as `modes` with a Step as `configOptions`, for the fallback reasons above. Exposing the agent or the model as a third option, which the spec forbids and which would move the catalogue's selection policy into the Host. Emitting a `config_option_update` after the reply instead of returning the new set, which asks a Host to apply a refresh it may ignore while the reply already carries it.

```mermaid
flowchart LR
    Host[Host opens a session] -->|session/new| New[Two select: tour, step]
    New -->|session/set_config_option tour| Reply[Reply: the full option set]
    Reply --> Room[Same tour, same step]
    Reply --> Steps[New tour's steps, first step]
    New -->|no tour in workspace| Block[No option, one block: where tours live]
```
