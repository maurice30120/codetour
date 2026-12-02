// The web reader's client: it renders the state the server pushes and sends
// the three state-changing commands. It never names a path — a Tour by id, a
// Step by index — and it holds no Tour content of its own.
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

  function renderStep(step, emptyMessage) {
    var article = byId("article");
    var note = byId("note");
    if (!step) {
      text("step-title", emptyMessage || "Tour has no steps.");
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

  function render(next) {
    state = next;
    text("tour-title", next.tour.title);
    text("provenance", next.provenance);
    replaceChildren(byId("tour-list"), next.tours.map(tourItem));
    replaceChildren(byId("rail"), next.steps.map(stepItem));
    renderStep(next.step, next.emptyMessage);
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

  listen();
})();
