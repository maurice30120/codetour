// The web reader's client: it renders the state the server pushes and sends
// the state-changing commands. It never names a path — a Tour by id, a Step by
// index — and it holds no Tour content of its own.
//
// Nothing here probes the agents on its own: the Agent Probe runs when the
// reader starts and when the reader presses Retry, so focusing or opening the
// Agent selector costs no agent process (ticket #411, story 114).
(function () {
  "use strict";

  var state = null;
  var stream = null;

  function byId(id) {
    return document.getElementById(id);
  }

  function text(id, value) {
    byId(id).textContent = value || "";
  }

  function replaceChildren(container, children) {
    while (container.firstChild) container.removeChild(container.firstChild);
    for (var index = 0; index < children.length; index++) {
      container.appendChild(children[index]);
    }
  }

  function command(path, body) {
    return fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  }

  function chooseStep(index) {
    if (!state || !state.step || index < 0 || index >= state.steps.length) return;
    command("/api/step", { index: index }).catch(function () {});
  }

  function tourItem(tour) {
    var item = document.createElement("li");
    var control = document.createElement("button");
    control.type = "button";
    control.textContent = tour.title;
    control.className = tour.active ? "active" : "";
    if (tour.active) control.setAttribute("aria-current", "true");
    control.addEventListener("click", function () {
      if (!tour.active) command("/api/tour", { id: tour.id }).catch(function () {});
    });
    item.appendChild(control);
    return item;
  }

  function stepItem(step) {
    var item = document.createElement("li");
    var control = document.createElement("button");
    control.type = "button";
    control.textContent = step.title;
    control.className = step.active ? "active" : "";
    if (step.active) control.setAttribute("aria-current", "true");
    control.addEventListener("click", function () {
      if (!step.active) chooseStep(step.index);
    });
    item.appendChild(control);
    return item;
  }

  function renderStep(next) {
    var step = next.step;
    var article = byId("article");
    var note = byId("note");
    if (!step) {
      // An empty Tour and a Tour that could display none say different
      // things: the server sends whichever it is, this view never guesses.
      text("step-title", next.emptyMessage || next.unavailableMessage || "No Step to display.");
      text("anchor", "");
      byId("description").innerHTML = "";
      byId("code").innerHTML = "";
      note.hidden = true;
      note.textContent = "";
      article.hidden = false;
      return;
    }
    text("step-title", step.title);
    text("anchor", step.anchor);
    // Description and code arrive already sanitized by the server; this view
    // only places them.
    byId("description").innerHTML = step.descriptionHtml;
    byId("code").innerHTML = step.sourceHtml;
    note.hidden = !step.note;
    note.textContent = step.note || "";
    article.hidden = false;
  }

  // The agent that produced an answer, with the model it confirmed: the same
  // pair the terminal reader's role line and the VS Code panel name. An
  // exchange whose identity is not known yet keeps the neutral word.
  function agentCaption(agent) {
    if (!agent) return "Agent";
    return agent.model ? agent.agent + " · " + agent.model : agent.agent;
  }

  function exchangeBlock(exchange) {
    var block = document.createElement("div");
    var question = document.createElement("p");
    question.textContent = "You: " + exchange.question;
    block.appendChild(question);
    // A question may have been grounded in a Step Context that had to degrade
    // — an anchor that matched nothing, a line out of bounds. The diagnostic
    // the prompt reported to the agent stays visible next to it, as the
    // terminal reader and the VS Code panel display it (ADR 0043).
    if (exchange.contextDiagnostic) {
      var notice = document.createElement("p");
      notice.className = "context-notice";
      notice.textContent = "⚠ " + exchange.contextDiagnostic;
      block.appendChild(notice);
    }
    var answer = document.createElement("p");
    answer.textContent = agentCaption(exchange.agent) + ": " +
      (exchange.answer || (exchange.pending ? "…" : "")) + (exchange.interrupted ? " (interrupted)" : "");
    block.appendChild(answer);
    return block;
  }

  function renderConversation(conversation) {
    if (!conversation) return;
    text("captured-provenance", conversation.capturedProvenance);
    text("connection-notice", conversation.notice);
    var agents = conversation.agents.agents || [];
    replaceChildren(byId("agent-select"), agents.map(function (agent) {
      var option = document.createElement("option");
      option.value = agent.name;
      option.textContent = agent.name + " (" + agent.state + ")";
      option.disabled = !agent.selectable;
      option.selected = agent.selected;
      return option;
    }));
    var models = conversation.models || {};
    replaceChildren(byId("model-select"), (models.options || []).map(function (model) {
      var option = document.createElement("option");
      option.value = model.value;
      option.textContent = model.name || model.value;
      option.selected = model.value === models.model;
      return option;
    }));
    replaceChildren(byId("conversation-history"), conversation.exchanges.map(exchangeBlock));
    byId("conversation-send").disabled = conversation.responding;
    byId("conversation-stop").disabled = !conversation.responding;
  }

  function render(next) {
    state = next;
    text("tour-title", next.tour.title);
    text("provenance", next.provenance);
    replaceChildren(byId("tour-list"), next.tours.map(tourItem));
    replaceChildren(byId("rail"), next.steps.map(stepItem));
    renderStep(next);
    renderConversation(next.conversation);
    document.title = next.tour.title + " · CodeTour";
  }

  function listen() {
    stream = new EventSource("/events");
    stream.addEventListener("state", function (event) {
      render(JSON.parse(event.data));
    });
  }

  document.addEventListener("keydown", function (event) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (!state || !state.step) return;
    if (event.target && /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      chooseStep(state.step.index - 1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      chooseStep(state.step.index + 1);
    }
  });

  byId("quit").addEventListener("click", function () {
    command("/api/quit", {}).then(function () {
      if (stream) stream.close();
      text("tour-title", "CodeTour: web reader stopped.");
      byId("quit").disabled = true;
    }).catch(function () {});
  });

  byId("conversation-send").addEventListener("click", function () {
    var field = byId("conversation-question");
    if (!field.value.trim()) return;
    command("/api/ask", { question: field.value, tourId: state.tour.id, stepIndex: state.step.index }).then(function (response) {
      if (!response.ok) throw new Error("The active step may have changed. Please try again.");
      field.value = "";
    }).catch(function (error) { text("connection-notice", error.message); });
  });
  byId("conversation-stop").addEventListener("click", function () { command("/api/stop", {}).catch(function () {}); });
  byId("conversation-clear").addEventListener("click", function () { command("/api/clear", {}).catch(function () {}); });
  byId("agent-select").addEventListener("change", function () { command("/api/agent", { name: this.value }).catch(function () {}); });
  byId("model-select").addEventListener("change", function () { command("/api/model", { value: this.value }).catch(function () {}); });
  byId("agent-connect").addEventListener("click", function () { command("/api/connect", { name: byId("agent-select").value }).catch(function () {}); });
  byId("agent-retry").addEventListener("click", function () { command("/api/retry", {}).catch(function () {}); });
  listen();
})();
