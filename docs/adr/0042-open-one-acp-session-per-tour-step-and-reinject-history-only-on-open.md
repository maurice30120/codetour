# Open one ACP session per Tour Step and reinject its history only when the session opens

Status: accepted (spec #383)

A reader holds at most one ACP conversation session, bound to the active Tour Step and opened lazily at the first question. On every later question to the same step, CodeTour sends only the new question: ACP v1 makes the session itself the conversation, so successive prompts on one `sessionId` continue it. Moving to another step or Tour, an explicit stop, an error, a crash, or a change of agent releases the session and its child process. The next question opens a new session whose first prompt carries the Step Context: the step's full description, its code, and its completed exchanges in order. Interrupted or failed answers are left out.

**Why close on stop.** A stopped answer is shown to the reader but excluded from the history CodeTour keeps. Keeping the session would let the agent remember a partial exchange that CodeTour will never reinject. Closing the session keeps the agent and the reader's history identical, at the cost of one restart.

**Why not `session/load` or `session/resume`.** Both are optional in ACP v1. Rebuilding the conversation from CodeTour's own history works the same way with every agent, and adds no ACP persistence.

**Accepted risks.** Every step change and every return to a step pays for a restart. The code captured when a session opens is never refreshed during that session: there is no watcher and no automatic invalidation. The agent may therefore reason about an older version of the file until the session closes. A model change on the same agent is applied live and keeps the session.

**Considered and rejected.** One session shared by every step of a Tour, which leaks one step's context into another. Re-sending the full history on every prompt, which is today's behaviour and duplicates what the agent already holds. Detecting file changes to restart the session, which costs more than the stale-context risk it removes.
