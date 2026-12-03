import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  StepChatAgentUnavailableError,
  type AgentSession,
  type AgentSessionEvents,
  type AgentSessionMessage,
  type AgentSessionModels,
  type StepChatAgentIdentity,
  type StepChatContext
} from "codetour-agent-management";
import {
  StepConversations,
  type StepConversationAgents
} from "./stepConversations";

// The Tour Step Conversation engine shared by every playback surface: one
// lifecycle, one history rule, one interruption, one ACP session per reader,
// independently of how a surface paints the exchanges (ADR 0027, ADR 0042).

const stepContext: StepChatContext = { available: false, description: "Step" };

function grounding() {
  return { context: () => stepContext, workspaceRoot: "/tour" };
}

/** One scripted ACP session: records its messages, streams, never times. */
class FakeSession implements AgentSession {
  readonly messages: AgentSessionMessage[] = [];
  cancels = 0;
  closed = false;
  identityValue: StepChatAgentIdentity | undefined;
  modelsValue: AgentSessionModels | undefined;

  constructor(
    private readonly answer: (
      message: AgentSessionMessage,
      events?: AgentSessionEvents
    ) => Promise<string> | string
  ) {}

  identity(): StepChatAgentIdentity | undefined {
    return this.identityValue;
  }

  models(): AgentSessionModels | undefined {
    return this.modelsValue;
  }

  prompt(
    message: AgentSessionMessage,
    events?: AgentSessionEvents
  ): Promise<string> {
    this.messages.push(message);
    return Promise.resolve(this.answer(message, events));
  }

  cancel(): void {
    this.cancels++;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

interface ScriptedAgents {
  agents: StepConversationAgents;
  sessions: FakeSession[];
  /** Every message the reader sent, in order, whatever its session. */
  messages: AgentSessionMessage[];
}

/** An agent stack the tests control: one fake session per open. */
function scripted(
  answer: (
    session: FakeSession,
    message: AgentSessionMessage,
    events?: AgentSessionEvents
  ) => Promise<string> | string = () => "Réponse complète.",
  selectModel?: (value: string, sessions: FakeSession[]) => void
): ScriptedAgents {
  const sessions: FakeSession[] = [];
  const messages: AgentSessionMessage[] = [];
  return {
    sessions,
    messages,
    agents: {
      openSession: () => {
        const session: FakeSession = new FakeSession((message, events) => {
          messages.push(message);
          return answer(session, message, events);
        });
        sessions.push(session);
        return session;
      },
      ...(selectModel
        ? { selectModel: (value: string) => selectModel(value, sessions) }
        : {})
    }
  };
}

test("a first question opens one session with the Step Context, then the question", async () => {
  const agent = scripted();
  const conversations = new StepConversations(agent.agents);

  const view = await conversations.ask("tour::0", "Pourquoi ?", grounding());

  assert.equal(view.responding, false);
  assert.deepEqual(view.exchanges, [
    {
      question: "Pourquoi ?",
      answer: "Réponse complète.",
      activity: undefined,
      toolUses: [],
      // A session that names no identity leaves the exchange without one.
      agent: undefined,
      // The faked grounding context is unavailable: nothing degraded.
      contextDiagnostic: undefined,
      pending: false,
      interrupted: false,
      failed: false
    }
  ]);
  assert.equal(agent.sessions.length, 1);
  assert.deepEqual(agent.messages, [
    {
      text: "Pourquoi ?",
      context: stepContext,
      history: [],
      workspaceRoot: "/tour"
    }
  ]);
});

test("a later question on the same step sends only its question", async () => {
  const answers = ["Première réponse.", "Deuxième réponse."];
  const agent = scripted(() => answers.shift() ?? "Encore.");
  const conversations = new StepConversations(agent.agents);

  await conversations.ask("tour::0", "Première ?", grounding());
  await conversations.ask("tour::0", "Deuxième ?", grounding());

  // One session, continued by a bare question: no context and no history are
  // reinjected (ADR 0042).
  assert.equal(agent.sessions.length, 1);
  assert.deepEqual(agent.messages[1], { text: "Deuxième ?" });
  assert.equal(agent.sessions[0].messages.length, 2);
});

test("a question is blocked while the conversation's answer is in progress", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const agent = scripted(async () => {
    await gate;
    return "Réponse.";
  });
  const conversations = new StepConversations(agent.agents);

  const first = conversations.ask("tour::0", "Première ?", grounding());
  const blocked = await conversations.ask("tour::0", "Trop pressé ?", grounding());
  const otherStep = conversations.ask("tour::1", "Autre étape ?", grounding());
  await new Promise(resolve => setTimeout(resolve, 0));

  // The blocked question never reaches the session and never enters the
  // conversation; another step asks independently, on its own session.
  assert.equal(blocked.exchanges.length, 1);
  assert.equal(blocked.exchanges[0].question, "Première ?");
  assert.equal(blocked.responding, true);
  assert.equal(agent.sessions.length, 2);
  assert.equal(conversations.view("tour::1").exchanges.length, 1);

  release();
  const [firstView, otherView] = await Promise.all([first, otherStep]);
  // The reader holds one session: asking another step while an answer streams
  // abandons that answer, which keeps what streamed and is marked interrupted.
  assert.equal(firstView.exchanges[0].interrupted, true);
  assert.equal(firstView.exchanges[0].answer, "");
  assert.equal(otherView.exchanges[0].answer, "Réponse.");
});

test("the answer streams into the pending exchange, raw, with its events", async () => {
  const updates: number[] = [];
  let releaseTail!: () => void;
  const tailGate = new Promise<void>(resolve => {
    releaseTail = resolve;
  });
  const agent = scripted(async (_session, _message, events) => {
    events?.onActivity?.("Question envoyée");
    events?.onThoughtChunk?.("réflexion ");
    events?.onThoughtChunk?.("en cours");
    events?.onToolUse?.({ toolCallId: "read", kind: "read", status: "in_progress", forbidden: false });
    events?.onToolUse?.({ toolCallId: "edit", kind: "edit", title: "Edit anyway", forbidden: true });
    events?.onTextChunk?.("Premier morceau ");
    events?.onTextChunk?.("et le second.");
    await tailGate;
    return "Premier morceau et le second.";
  });
  const conversations = new StepConversations(agent.agents);

  const streaming = conversations.ask("tour::0", "En flux ?", grounding(), () =>
    updates.push(conversations.view("tour::0").exchanges.length)
  );
  await new Promise(resolve => setTimeout(resolve, 0));
  const pending = conversations.view("tour::0");
  assert.equal(pending.responding, true);
  assert.equal(pending.exchanges[0].pending, true);
  assert.equal(pending.exchanges[0].answer, "Premier morceau et le second.");
  // The latest event wins the activity line: the allowed tool call, after
  // the streamed thoughts, is the last thing the agent did.
  assert.equal(pending.exchanges[0].activity, "read (in_progress)");
  assert.deepEqual(pending.exchanges[0].toolUses, [
    { toolCallId: "read", kind: "read", status: "in_progress", forbidden: false },
    { toolCallId: "edit", kind: "edit", title: "Edit anyway", forbidden: true }
  ]);
  assert.ok(updates.length > 0);

  releaseTail();
  const final = await streaming;
  assert.equal(final.responding, false);
  assert.equal(final.exchanges[0].answer, "Premier morceau et le second.");
  assert.equal(final.exchanges[0].pending, false);
});

test("the accumulated thoughts stay the activity line until a later event", async () => {
  let releaseTail!: () => void;
  const tailGate = new Promise<void>(resolve => {
    releaseTail = resolve;
  });
  const agent = scripted(async (_session, _message, events) => {
    events?.onActivity?.("Question envoyée");
    events?.onThoughtChunk?.("Analyse ");
    events?.onThoughtChunk?.("de la constante");
    await tailGate;
    return "Réponse finale.";
  });
  const conversations = new StepConversations(agent.agents);

  const streaming = conversations.ask("tour::0", "Réfléchis ?", grounding());
  await new Promise(resolve => setTimeout(resolve, 0));
  const pending = conversations.view("tour::0");
  assert.equal(pending.exchanges[0].activity, "Analyse de la constante");
  assert.equal(pending.exchanges[0].answer, "");

  releaseTail();
  await streaming;
});

test("navigating to the step that is already active creates nothing", async () => {
  const agent = scripted();
  const conversations = new StepConversations(agent.agents);

  conversations.activate("tour::0");
  conversations.activate("tour::0");

  assert.equal(agent.sessions.length, 0, "no session without a question");
  await conversations.ask("tour::0", "Une question ?", grounding());
  conversations.activate("tour::0");
  assert.equal(agent.sessions.length, 1);
  assert.equal(agent.sessions[0].closed, false);
});

test("a step change releases the session and its child; returning restores the full history once", async () => {
  const agent = scripted();
  const conversations = new StepConversations(agent.agents);
  await conversations.ask("tour::0", "Première ?", grounding());
  await conversations.ask("tour::0", "Deuxième ?", grounding());
  const first = agent.sessions[0];

  conversations.activate("tour::1");
  assert.equal(first.closed, true, "the previous step's session was released and its child freed");

  // Another step opens its own session, grounded in its own Step Context and
  // with none of the previous step's exchanges.
  await conversations.ask("tour::1", "Autre étape ?", grounding());
  assert.equal(agent.sessions.length, 2);
  assert.deepEqual(agent.messages[2].history, []);
  assert.equal(agent.messages[2].context, stepContext);

  // Returning to the step opens a fresh session: the Step Context and the
  // whole completed history are reinjected exactly once...
  conversations.activate("tour::0");
  assert.equal(agent.sessions[1].closed, true);
  await conversations.ask("tour::0", "De retour ?", grounding());
  assert.equal(agent.sessions.length, 3);
  assert.deepEqual(agent.messages[3].history, [
    { question: "Première ?", answer: "Réponse complète." },
    { question: "Deuxième ?", answer: "Réponse complète." }
  ]);
  assert.equal(agent.messages[3].context, stepContext);

  // ...and the following question is a bare one again.
  await conversations.ask("tour::0", "Encore ?", grounding());
  assert.deepEqual(agent.messages[4], { text: "Encore ?" });
});

test("stop interrupts the answer, closes the session and ignores its late completion", async () => {
  const settle: ((answer: string) => void)[] = [];
  const agent = scripted((_session, _message, events) => {
    // Only the first answer is held open: the question after the stop must
    // settle on its own, on the fresh session.
    if (settle.length) return Promise.resolve("Réponse suivante.");
    events?.onTextChunk?.("Un morceau ");
    return new Promise<string>(resolve => {
      settle.push(resolve);
    });
  });
  const conversations = new StepConversations(agent.agents);

  const first = conversations.ask("tour::0", "Longue réponse ?", grounding());
  await new Promise(resolve => setTimeout(resolve, 0));

  const session = agent.sessions[0];
  const stopped = conversations.stop("tour::0");
  assert.equal(session.cancels, 1);
  assert.equal(session.closed, true, "the stopped session's child was released");
  assert.equal(stopped.responding, false);
  assert.equal(stopped.exchanges[0].interrupted, true);
  assert.equal(stopped.exchanges[0].pending, false);
  assert.equal(stopped.exchanges[0].answer, "Un morceau ");

  // The late completion of the cancelled answer never overwrites the
  // interrupted state.
  settle[0]("Réponse tardive.");
  await new Promise(resolve => setTimeout(resolve, 0));
  const afterLate = conversations.view("tour::0");
  assert.equal(afterLate.exchanges[0].interrupted, true);
  assert.equal(afterLate.exchanges[0].answer, "Un morceau ");
  await first.then(view => {
    assert.equal(view.exchanges[0].interrupted, true);
  });

  // The next question opens a fresh session, with the Step Context and
  // without the interrupted exchange.
  await conversations.ask("tour::0", "Nouvelle question ?", grounding());
  assert.equal(agent.sessions.length, 2);
  assert.deepEqual(agent.messages[1].history, []);
  assert.equal(agent.messages[1].context, stepContext);
  assert.equal(conversations.view("tour::0").exchanges.length, 2);
});

test("stopping with no answer in flight changes nothing", () => {
  const agent = scripted();
  const conversations = new StepConversations(agent.agents);

  const view = conversations.stop("tour::0");

  assert.deepEqual(view.exchanges, []);
  assert.equal(view.responding, false);
  assert.equal(agent.sessions.length, 0);
});

test("a stop during the grounding capture is honored and never prompts", async () => {
  let released: ((context: StepChatContext) => void) | undefined;
  const agent = scripted();
  const conversations = new StepConversations(agent.agents);

  const asked = conversations.ask("tour::0", "Pendant le grounding ?", {
    // The context capture stays open until the test releases it.
    context: () => new Promise<StepChatContext>(resolve => {
      released = resolve;
    }),
    workspaceRoot: "/tour"
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(conversations.view("tour::0").responding, true);

  // The reader stops while the displayed context is still captured: the
  // question never reaches the session.
  const stopped = conversations.stop("tour::0");
  assert.equal(stopped.exchanges[0].interrupted, true);
  released!(stepContext);
  const settled = await asked;
  assert.equal(settled.exchanges[0].interrupted, true);
  assert.equal(settled.responding, false);
  assert.equal(agent.messages.length, 0);
});

test("a crash releases the session, and the next question restores Step Context and history", async () => {
  let call = 0;
  const agent = scripted(() => {
    call++;
    if (call === 2) throw new Error("The ACP agent exited during the answer.");
    return "Réponse.";
  });
  const conversations = new StepConversations(agent.agents);

  await conversations.ask("tour::0", "Première ?", grounding());
  await conversations.ask("tour::0", "Casse ?", grounding());

  const crashed = agent.sessions[0];
  assert.equal(crashed.closed, true, "the crashed session's child was released");
  assert.equal(conversations.view("tour::0").exchanges[1].failed, true);

  await conversations.ask("tour::0", "Après le crash ?", grounding());
  assert.equal(agent.sessions.length, 2);
  assert.equal(agent.messages[2].context, stepContext);
  assert.deepEqual(agent.messages[2].history, [
    { question: "Première ?", answer: "Réponse." }
  ]);
});

test("a change of agent asked while an answer streams is ignored, and applies once it settled", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const agent = scripted(async () => {
    await gate;
    return "Réponse complète.";
  });
  const conversations = new StepConversations(agent.agents);
  const streaming = conversations.ask("tour::0", "Longue réponse ?", grounding());
  await new Promise(resolve => setTimeout(resolve, 0));
  const session = agent.sessions[0];

  // The reader asked for another agent while the answer streams: the request
  // is ignored — no interruption, no closed session — exactly as it already was
  // in the terminal and the web reader (ADR 0042, spec #383).
  conversations.agentChanged();
  assert.equal(session.closed, false, "the streaming session is never released mid-answer");

  release();
  const view = await streaming;
  assert.equal(view.exchanges[0].interrupted, false);
  assert.equal(view.exchanges[0].answer, "Réponse complète.");

  // Outside a stream the same request applies immediately.
  conversations.agentChanged();
  assert.equal(session.closed, true);
});

test("a model change asked while an answer streams is ignored, and applies once it settled", async () => {
  const requested: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const agent = scripted(async () => {
    await gate;
    return "Réponse complète.";
  }, value => requested.push(value));
  const conversations = new StepConversations(agent.agents);
  const streaming = conversations.ask("tour::0", "Longue réponse ?", grounding());
  await new Promise(resolve => setTimeout(resolve, 0));
  const session = agent.sessions[0];

  // A model change asked mid-answer never reaches the agent and never releases
  // the session it is answering on.
  await conversations.selectModel("fast");
  assert.deepEqual(requested, [], "no model request reaches the agent mid-answer");
  assert.equal(session.closed, false);

  release();
  await streaming;

  // Once nothing streams, the same request is applied.
  await conversations.selectModel("fast");
  assert.deepEqual(requested, ["fast"]);
});

test("a change of agent releases the session, and the next question restores Step Context and history", async () => {
  const agent = scripted();
  const conversations = new StepConversations(agent.agents);
  await conversations.ask("tour::0", "Première ?", grounding());

  conversations.agentChanged();
  assert.equal(agent.sessions[0].closed, true);

  await conversations.ask("tour::0", "Autre agent ?", grounding());
  assert.equal(agent.sessions.length, 2);
  assert.equal(agent.messages[1].context, stepContext);
  assert.deepEqual(agent.messages[1].history, [
    { question: "Première ?", answer: "Réponse complète." }
  ]);
});

test("a model change keeps the session, and a refusal releases it for the next question", async () => {
  const agent = scripted(undefined, (value, sessions) => {
    for (const session of sessions) {
      // The agent adopts the value it offers, and keeps its own when it
      // refuses one it does not.
      if (session.modelsValue?.options.some(option => option.value === value)) {
        session.modelsValue = { ...session.modelsValue, model: value };
      }
    }
  });
  const conversations = new StepConversations(agent.agents);
  await conversations.ask("tour::0", "Première ?", grounding());
  const session = agent.sessions[0];
  session.modelsValue = {
    options: [
      { value: "smart", name: "Smart" },
      { value: "fast", name: "Fast" }
    ],
    model: "smart"
  };

  // A value the agent adopts is applied live and keeps the session.
  await conversations.selectModel("fast");
  assert.equal(session.closed, false);
  assert.equal(conversations.models()?.model, "fast");

  // A value it refuses releases the session: the next question opens a new
  // one, which replays the reader's choice at its handshake.
  await conversations.selectModel("huge");
  assert.equal(session.closed, true);
  await conversations.ask("tour::0", "Après le refus ?", grounding());
  assert.equal(agent.sessions.length, 2);
});

test("clear forgets the conversations and releases the session", async () => {
  const agent = scripted();
  const conversations = new StepConversations(agent.agents);
  await conversations.ask("tour::0", "Une question ?", grounding());

  conversations.clear();

  assert.equal(conversations.view("tour::0").exchanges.length, 0);
  assert.equal(agent.sessions[0].closed, true);
  // The agent stack stays registered: a future question opens a session
  // lazily.
  const view = await conversations.ask("tour::0", "Encore ?", grounding());
  assert.equal(view.exchanges.length, 1);
  assert.equal(view.exchanges[0].failed, false);
  assert.equal(agent.sessions.length, 2);
});

test("replacing the agent stack releases the session", async () => {
  const first = scripted(() => "première");
  const conversations = new StepConversations(first.agents);
  await conversations.ask("tour::0", "Question ?", grounding());

  const second = scripted(() => "seconde");
  conversations.setAgents(second.agents);
  assert.equal(first.sessions[0].closed, true);

  const view = await conversations.ask("tour::0", "Encore ?", grounding());
  assert.equal(view.exchanges[1].answer, "seconde");
});

test("each exchange records the identity the session handshake confirmed", async () => {
  const agent = scripted((session, _message, events) => {
    session.identityValue = { agent: "Copilot", model: "gpt-5", effective: true };
    events?.onTextChunk?.("Réponse de Copilot.");
    return "Réponse de Copilot.";
  });
  const conversations = new StepConversations(agent.agents);

  const view = await conversations.ask("tour::0", "Qui répond ?", grounding());

  assert.deepEqual(view.exchanges[0].agent, {
    agent: "Copilot",
    model: "gpt-5",
    effective: true
  });
  assert.deepEqual(conversations.identity(), {
    agent: "Copilot",
    model: "gpt-5",
    effective: true
  });
});

test("a failed launch records the agent it tried as preselected, not as the answering one", async () => {
  const agent = scripted(session => {
    session.identityValue = { agent: "Vibe", effective: false };
    throw new StepChatAgentUnavailableError("Impossible de lancer l'agent.");
  });
  const conversations = new StepConversations(agent.agents);

  const view = await conversations.ask("tour::0", "Et si l'agent manque ?", grounding());

  assert.equal(view.exchanges[0].failed, true);
  assert.deepEqual(view.exchanges[0].agent, { agent: "Vibe", effective: false });
});

test("without an agent stack the exchange fails and the reading stays usable", async () => {
  const conversations = new StepConversations();

  const view = await conversations.ask("tour::0", "Qui répond ?", grounding());

  assert.equal(view.exchanges[0].failed, true);
  assert.equal(view.exchanges[0].pending, false);
  assert.match(view.exchanges[0].answer, /This step's responder is not available/);
  assert.equal(conversations.identity(), undefined);
});

test("an unavailable agent explains that a new question restarts it", async () => {
  const agent = scripted(() => {
    throw new StepChatAgentUnavailableError("Impossible de lancer l'agent.");
  });
  const conversations = new StepConversations(agent.agents);

  const view = await conversations.ask("tour::0", "Et si l'agent manque ?", grounding());

  assert.equal(view.exchanges[0].failed, true);
  assert.match(view.exchanges[0].answer, /Impossible de lancer l'agent\./);
  assert.match(view.exchanges[0].answer, /A new question will restart the agent/);
});

test("another failure lands as a failed exchange with its reason", async () => {
  const agent = scripted(() => {
    throw new Error("agent down");
  });
  const conversations = new StepConversations(agent.agents);

  const view = await conversations.ask("tour::0", "Et si ça casse ?", grounding());

  assert.equal(view.exchanges[0].failed, true);
  assert.match(view.exchanges[0].answer, /The answer to this question failed \(agent down\)/);
});

test("an empty completed answer still feeds the Step Context of a later session", async () => {
  let call = 0;
  const agent = scripted(() => {
    call++;
    return call === 1 ? "" : "Réponse.";
  });
  const conversations = new StepConversations(agent.agents);
  await conversations.ask("tour::0", "Vide ?", grounding());

  conversations.agentChanged();
  await conversations.ask("tour::0", "Ensuite ?", grounding());

  assert.deepEqual(agent.messages[1].history, [{ question: "Vide ?", answer: "" }]);
});

test("events and settlements of a released session are ignored", async () => {
  const releases: ((answer: string) => void)[] = [];
  const agent = scripted((_session, _message, events) => {
    events?.onTextChunk?.("Un morceau ");
    return new Promise<string>(resolve => {
      releases.push(resolve);
    });
  });
  const conversations = new StepConversations(agent.agents);
  const asked = conversations.ask("tour::0", "Longue réponse ?", grounding());
  await new Promise(resolve => setTimeout(resolve, 0));

  conversations.activate("tour::1");
  const events = agent.sessions[0];
  // A late chunk never lands in the exchange the reader left, and a new
  // question on another step has its own session.
  releases[0]("Réponse tardive.");
  await asked;
  assert.equal(conversations.view("tour::0").exchanges[0].answer, "Un morceau ");
  assert.equal(events.cancels, 0, "the late settle was ignored, nothing to cancel");
  assert.equal(conversations.view("tour::1").exchanges.length, 0);
});

test("a reopened session reports its newly captured provenance", async () => {
  const agent = scripted();
  const conversations = new StepConversations(agent.agents);
  const capture = (provenance: string) => ({
    workspaceRoot: "/tour",
    context: () => ({ context: stepContext, reference: { provenance, readFile: async () => "" } })
  });
  await conversations.ask("tour::0", "First?", capture("Snapshot first"));
  assert.match(conversations.view("tour::0").capturedProvenance ?? "", /Snapshot first/);
  conversations.activate("tour::1");
  await conversations.ask("tour::0", "Again?", capture("Snapshot second"));
  assert.match(conversations.view("tour::0").capturedProvenance ?? "", /Snapshot second/);
  assert.equal(agent.messages[1].reference?.provenance, "Snapshot second");
});
