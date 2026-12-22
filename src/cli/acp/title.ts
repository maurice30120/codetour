/**
 * The name of the thread the reading lives in.
 *
 * A Host opens one thread for one ACP session and lets no agent create another,
 * so the panel cannot show a thread per Tour Step: what it can do is name the one
 * thread after the Step the reading is on (ADR 0053). `session_info_update` is
 * the protocol's only agent-side lever on thread identity, and Zed 1.33.0 routes
 * it to the thread's title editor; drawing the received name remains a manual
 * Host-rendering check.
 *
 * The name is the Step selector's own label from `stepLabel` — position, the em
 * dash, then the title — followed by the Tour's title as the context that tells
 * two readings apart. Position first, because a narrow tab truncates the tail
 * and the position is the part a reader needs.
 */
import * as acp from "@agentclientprotocol/sdk";
import type { CodeTour } from "../../store";
import { stepLabel } from "./session";

/** The Tour and the Step this reading is on, spelled the way the panel names it. */
export function readingTitle(tour: CodeTour, stepIndex: number): string {
  const label = stepLabel(tour.steps[stepIndex], stepIndex, tour.steps.length);
  // A Tour may declare no title at all: the label then stands alone rather
  // than trailing a separator that names nothing.
  return tour.title.length > 0 ? label + " · " + tour.title : label;
}

/**
 * How the thread's name reaches the Host: one `session_info_update` in the
 * session it names.
 *
 * It is thread metadata, not transcript content: it adds no message, moves no
 * editor and asks the Host for nothing. A reader who renamed the thread keeps
 * their name — Zed prefers the reader's override to any title an agent states —
 * so this never takes a surface away from the person reading.
 */
export async function emitReadingTitle(
  client: acp.AgentContext,
  sessionId: acp.SessionId,
  title: string
): Promise<void> {
  await client.notify(acp.methods.client.session.update, {
    sessionId,
    update: { sessionUpdate: "session_info_update", title }
  });
}
