import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import { rmSync } from "node:fs";
import { ReadingSessionManager } from "../readingSession";
import type { StepConversation } from "./agent";
import { FIRST_VISIT } from "./session";
import {
  connect,
  currentValueOf,
  openSession,
  optionsOf,
  workspace
} from "../../test/acpHost";

/**
 * The ACP façade over the shared reading-session manager (ticket #464, spec
 * #457 decision 5): the façade holds no selection state of its own — the
 * manager is the authority for the Host Session, the canonical Tour Workspace,
 * the Tour, the Tour Step and the selection revision, and the wire a Host
 * drives is that authority observed.
 */

const ARCHITECTURE = {
  title: "Architecture",
  description: "How the reader is built",
  steps: [
    { title: "Introduction", description: "Welcome." },
    { title: "The reader", description: "The reader loop." },
    { title: "The panel", description: "The panel." }
  ]
};

const CHANGES = {
  title: "Changes",
  description: "What the branch changes",
  steps: [{ title: "The diff", description: "The change." }]
};

test("the façade reads and writes its selection through the shared reading-session manager", { timeout: 30_000 }, async () => {
  const root = workspace({ "architecture.tour": ARCHITECTURE, "changes.tour": CHANGES });
  const readingSessions = new ReadingSessionManager();
  const host = connect({ readingSessions });
  try {
    const session = await openSession(host, root);

    // The Host Session is held by the manager under the ACP session identity:
    // one authority, not a façade-side copy.
    const held = readingSessions.current(session.sessionId);
    assert.ok(held, "the manager holds the Host Session the façade opened");
    assert.equal(held.selection?.tour.title, "Architecture");
    assert.equal(held.selection?.stepIndex, 0);
    assert.equal(held.revision, 0);

    // A selection made on the wire is the manager's selection, revision included.
    const stepped = await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: session.sessionId,
      configId: "step",
      value: "1"
    });
    assert.equal(currentValueOf(stepped.configOptions[1]), "1");
    const afterWire = readingSessions.current(session.sessionId)!;
    assert.equal(afterWire.selection?.stepIndex, 1, "the wire change is the manager's selection");
    assert.equal(afterWire.revision, 1, "the wire change bumped the manager's revision");

    // A selection made through the manager is what the façade announces next:
    // both interfaces read one authority.
    const changes = held.tours.find(tour => tour.title === "Changes")!;
    await readingSessions.select({
      sessionId: session.sessionId,
      workspace: root,
      tourId: changes.id,
      stepIndex: 0
    });
    const echoed = await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: session.sessionId,
      configId: "step",
      value: "0"
    });
    assert.equal(
      currentValueOf(echoed.configOptions[0]),
      changes.id,
      "the façade announces the Tour the manager holds"
    );
    assert.equal(
      readingSessions.current(session.sessionId)!.revision,
      2,
      "re-selecting the Step already selected bumped nothing (ADR 0049)"
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("two Host Sessions on one workspace keep their selections apart", { timeout: 30_000 }, async () => {
  const root = workspace({ "architecture.tour": ARCHITECTURE });
  const readingSessions = new ReadingSessionManager();
  const host = connect({ readingSessions });
  try {
    const first = await openSession(host, root);
    const second = await openSession(host, root);
    assert.notEqual(first.sessionId, second.sessionId);

    await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: first.sessionId,
      configId: "step",
      value: "2"
    });

    assert.equal(readingSessions.current(first.sessionId)?.selection?.stepIndex, 2);
    assert.equal(
      readingSessions.current(second.sessionId)?.selection?.stepIndex,
      0,
      "the second panel's selection is untouched by the first panel's navigation"
    );
    assert.equal(readingSessions.current(second.sessionId)?.revision, 0);

    // On the wire too: the second session still announces its own Step.
    const echoed = await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: second.sessionId,
      configId: "step",
      value: "0"
    });
    assert.equal(currentValueOf(echoed.configOptions[1]), "0");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("closing the Host Session closes its reading session in the manager", { timeout: 30_000 }, async () => {
  const root = workspace({ "architecture.tour": ARCHITECTURE });
  const readingSessions = new ReadingSessionManager();
  const host = connect({ readingSessions });
  try {
    const session = await openSession(host, root);
    assert.ok(readingSessions.current(session.sessionId));

    await host.connection.agent.request(acp.methods.agent.session.close, {
      sessionId: session.sessionId
    });

    assert.equal(
      readingSessions.current(session.sessionId),
      undefined,
      "a closed Host Session holds no reading state"
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("walking the Tours through the façade asks no question and starts no conversation", { timeout: 30_000 }, async () => {
  // Zero LLM calls (ticket #464): a selection is never a question. The
  // conversation port is plugged with a double that fails the test if a
  // question is ever asked, and the whole walk — open, change of Step, change
  // of Tour, return — must complete without one.
  const root = workspace({ "architecture.tour": ARCHITECTURE, "changes.tour": CHANGES });
  const readingSessions = new ReadingSessionManager();
  const conversation: StepConversation = {
    ask: () => Promise.reject(new Error("selecting must never ask a question")),
    select: () => undefined,
    cancel: () => undefined,
    status: () => FIRST_VISIT
  };
  const host = connect({ readingSessions, conversation });
  try {
    const session = await openSession(host, root);
    const tourOption = session.configOptions![0];
    const changes = optionsOf(tourOption).find(option => option.name === "Changes")!;

    await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: session.sessionId,
      configId: "step",
      value: "1"
    });
    await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: session.sessionId,
      configId: "tour",
      value: changes.value
    });
    await host.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: session.sessionId,
      configId: "tour",
      value: optionsOf(tourOption).find(option => option.name === "Architecture")!.value
    });

    assert.equal(readingSessions.current(session.sessionId)?.selection?.tour.title, "Architecture");
    await host.settle();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
