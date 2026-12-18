import { test } from "node:test";
import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { palette } from "../palette";
import { createWebReaderPage } from "./page";
import { WEB_READER_ASSETS } from "./web-assets.generated";

const assets = path.resolve(__dirname, "../../../../src/cli/web/assets");

test("the embedded web assets match the versioned sources", () => {
  for (const [name, content] of Object.entries(WEB_READER_ASSETS)) {
    assert.equal(
      readFileSync(path.join(assets, name), "utf8"),
      content,
      `${name} in the bundle diverges from src/cli/web/assets; run node scripts/embed-web-assets.js`
    );
  }
  assert.deepEqual(Object.keys(WEB_READER_ASSETS).sort(), ["app.css", "app.js"]);
});

test("the served page carries its style and script under one nonce and loads nothing remote", () => {
  const page = createWebReaderPage({ nonce: "nonce-value" });
  assert.equal((page.match(/<script nonce="nonce-value">/g) ?? []).length, 1);
  assert.equal((page.match(/<style nonce="nonce-value">/g) ?? []).length, 1);
  // The three zones of the reader, the quit command, and no CDN: every asset
  // travels inside the CLI bundle.
  for (const id of ["tour-list", "rail", "article", "description", "code", "conversation", "quit"]) {
    assert.match(page, new RegExp(`id="${id}"`), `the page has no #${id}`);
  }
  assert.doesNotMatch(page, /https?:\/\//, "the page must not reference a remote origin");
  assert.doesNotMatch(page, /<link\b|<script src=/);
  // The page and the two other readers draw from the shared palette (ADR 0024).
  assert.ok(page.includes("--codetour-background:" + palette.background));
  assert.ok(page.includes("--codetour-diffAddedBackground:" + palette.diffAddedBackground));
  assert.ok(WEB_READER_ASSETS["app.css"].includes("var(--codetour-text)"));
  // The three zones stack on a narrow window instead of shrinking the code.
  const style = WEB_READER_ASSETS["app.css"];
  assert.match(style, /@media \(max-width:700px\)\{[^}]*main\{display:block\}/);
  assert.match(style, /grid-template-columns:minmax\(180px,240px\)/);
});

/** Every `--codetour-*` custom property the stylesheet reads. */
function referencedVariables(style: string): Set<string> {
  const names = new Set<string>();
  for (const match of style.matchAll(/var\((--codetour-[A-Za-z0-9_-]+)\)/g)) {
    names.add(match[1]);
  }
  return names;
}

test("the stylesheet reads only variables the palette emits", () => {
  const page = createWebReaderPage({ nonce: "nonce-value" });
  const emitted = new Set(
    [...page.matchAll(/(--codetour-[A-Za-z0-9_-]+):/g)].map(match => match[1])
  );
  const referenced = referencedVariables(WEB_READER_ASSETS["app.css"]);
  assert.ok(referenced.size > 0, "the stylesheet reads the shared palette at all");
  const orphan = [...referenced].filter(name => !emitted.has(name));
  assert.deepEqual(orphan, [], "the stylesheet reads variables the palette never emits");
  // A key of the palette is emitted verbatim, so no style can rename it.
  for (const name of Object.keys(palette)) {
    assert.ok(emitted.has("--codetour-" + name), "the palette key " + name + " is not emitted");
  }
});

test("a button takes the shared visual policy's border, not the text colour", () => {
  const style = WEB_READER_ASSETS["app.css"];
  const rule = style.match(/button\{([^}]*)\}/);
  assert.ok(rule, "the stylesheet styles a button");
  const border = rule[1].match(/border:1px solid var\((--codetour-[A-Za-z0-9_-]+)\)/);
  assert.ok(border, "the button border reads one palette variable: " + rule[1]);
  // The palette value behind that variable is the strong border of ADR 0024,
  // and never the text colour the property falls back to.
  const key = border[1].replace("--codetour-", "");
  const value = (palette as Record<string, string>)[key];
  assert.equal(value, palette.borderStrong);
  assert.notEqual(value, palette.text);
});

interface FakeElement {
  id: string;
  tagName: string;
  textContent: string;
  innerHTML: string;
  hidden: boolean;
  disabled: boolean;
  className: string;
  type: string;
  attributes: Record<string, string>;
  listeners: Record<string, (event?: any) => void>;
  children: FakeElement[];
  readonly firstChild: FakeElement | undefined;
  appendChild(child: FakeElement): void;
  removeChild(child: FakeElement): void;
  addEventListener(event: string, callback: (event?: any) => void): void;
  setAttribute(name: string, value: string): void;
  click(): void;
}

function element(id: string, tagName = "div"): FakeElement {
  const created: FakeElement = {
    id, tagName, textContent: "", innerHTML: "", hidden: false, disabled: false,
    className: "", type: "", attributes: {}, listeners: {}, children: [],
    get firstChild() { return created.children[0]; },
    appendChild(child) { created.children.push(child); },
    removeChild(child) {
      created.children.splice(created.children.indexOf(child), 1);
    },
    addEventListener(event, callback) { created.listeners[event] = callback; },
    setAttribute(name, value) { created.attributes[name] = value; },
    click() { created.listeners.click?.({}); }
  };
  return created;
}

function runClient() {
  const ids = ["tour-title", "provenance", "quit", "tour-list", "rail", "article",
    "step-title", "anchor", "description", "code", "note", "conversation",
    "conversation-history", "conversation-question", "conversation-send", "conversation-stop", "conversation-clear", "agent-select", "model-select", "agent-connect", "agent-retry", "connection-notice", "captured-provenance"];
  const elements = new Map(ids.map(id => [id, element(id)]));
  const documentListeners: Record<string, (event?: any) => void> = {};
  const posts: { path: string; body: any }[] = [];
  let streamListeners: Record<string, (event: any) => void> = {};
  let streamClosed = false;
  const document = {
    title: "",
    getElementById: (id: string) => elements.get(id),
    createElement: (tagName: string) => element("", tagName),
    addEventListener: (event: string, callback: (event?: any) => void) => {
      documentListeners[event] = callback;
    }
  };
  class FakeEventSource {
    constructor(readonly url: string) {}
    addEventListener(event: string, callback: (event: any) => void) {
      streamListeners[event] = callback;
    }
    close() { streamClosed = true; }
  }
  const fetch = (postPath: string, init: { body: string }) => {
    posts.push({ path: postPath, body: JSON.parse(init.body) });
    return Promise.resolve({ ok: true, status: 200 });
  };
  const script = createWebReaderPage({ nonce: "n" })
    .match(/<script nonce="n">([\s\S]*?)<\/script>/)![1];
  vm.runInNewContext(script, { document, EventSource: FakeEventSource, fetch, JSON });
  const key = (name: string, extra: Record<string, unknown> = {}) => {
    let prevented = false;
    documentListeners.keydown({
      key: name, preventDefault: () => { prevented = true; }, ...extra
    });
    return prevented;
  };
  return {
    elements, posts, key,
    stream: {
      emit: (state: unknown) => streamListeners.state({ data: JSON.stringify(state) }),
      closed: () => streamClosed
    }
  };
}

const state = (step: number) => ({
  tour: { id: "file:///repo/.tours/a.tour", title: "Architecture" },
  tours: [
    { id: "file:///repo/.tours/a.tour", title: "Architecture", active: true },
    { id: "file:///repo/.tours/b.tour", title: "Other", active: false }
  ],
  steps: [
    { index: 0, title: "Introduction", active: step === 0 },
    { index: 1, title: "Second step", active: step === 1 }
  ],
  provenance: "Snapshot 1234567",
  step: {
    index: step,
    count: 2,
    title: step === 0 ? "Introduction" : "Second step",
    anchor: "src/a.ts:3",
    descriptionHtml: "<p><strong>Welcome</strong></p>",
    sourceHtml: '<section class="code-context"><h2>src/a.ts</h2></section>'
  }
});

test("the client renders the pushed state and names a Step by index", () => {
  const client = runClient();
  client.stream.emit(state(0));
  assert.equal(client.elements.get("tour-title")!.textContent, "Architecture");
  assert.equal(client.elements.get("provenance")!.textContent, "Snapshot 1234567");
  assert.equal(client.elements.get("step-title")!.textContent, "Introduction");
  assert.equal(client.elements.get("description")!.innerHTML, "<p><strong>Welcome</strong></p>");
  assert.match(client.elements.get("code")!.innerHTML, /Read-only|code-context/);
  assert.equal(client.elements.get("tour-list")!.children.length, 2);
  assert.equal(client.elements.get("tour-list")!.children[0].children.length, 1);
  assert.equal(client.elements.get("rail")!.children.length, 2);
  assert.equal(client.elements.get("rail")!.children[0].children[0].className, "active");

  // → asks for the next Step by index; ← at the first Step asks for nothing.
  assert.equal(client.key("ArrowRight"), true);
  assert.deepEqual(client.posts, [{ path: "/api/step", body: { index: 1 } }]);

  // A Tour is chosen by identity, never by a path.
  client.elements.get("tour-list")!.children[1].children[0].click();
  assert.deepEqual(client.posts[1], {
    path: "/api/tour", body: { id: "file:///repo/.tours/b.tour" }
  });
});

test("the client's arrows stay inside the Tour and its Quit button stops the reader", async () => {
  const client = runClient();
  client.stream.emit(state(0));
  client.key("ArrowLeft");
  client.key("ArrowRight", { ctrlKey: true });
  assert.deepEqual(client.posts, [], "no command leaves the Tour's bounds or a modified key");

  client.elements.get("quit")!.click();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(client.posts, [{ path: "/api/quit", body: {} }]);
  assert.equal(client.stream.closed(), true);
});

test("the client renders a Tour without Steps without inventing content", () => {
  const client = runClient();
  client.stream.emit({
    tour: { id: "file:///repo/.tours/empty.tour", title: "Empty" },
    tours: [{ id: "file:///repo/.tours/empty.tour", title: "Empty", active: true }],
    steps: [],
    provenance: "Current code",
    emptyMessage: "Tour has no steps."
  });
  assert.equal(client.elements.get("step-title")!.textContent, "Tour has no steps.");
  assert.equal(client.elements.get("description")!.innerHTML, "");
});


test("the web reader exposes conversation controls", () => {
  const page = createWebReaderPage({ nonce: "n" });
  for (const id of ["conversation-history", "conversation-question", "conversation-send", "conversation-stop", "conversation-clear", "agent-select", "model-select", "agent-connect", "agent-retry", "connection-notice", "captured-provenance"]) {
    assert.match(page, new RegExp(`id="${id}"`));
  }
});

test("the conversation controls send commands and show streaming answers", async () => {
  const client = runClient();
  client.stream.emit({ ...state(0), conversation: {
    exchanges: [{ question: "Why?", answer: "Streaming", pending: true }],
    responding: true, agents: { agents: [], settled: true, unavailable: false }
  } });
  assert.equal(client.elements.get("conversation-send")!.disabled, true);
  assert.equal(client.elements.get("conversation-history")!.children[0].children[1].textContent, "Agent: Streaming");
  client.elements.get("conversation-stop")!.click();
  client.elements.get("conversation-clear")!.click();
  assert.deepEqual(client.posts, [
    { path: "/api/stop", body: {} }, { path: "/api/clear", body: {} }
  ]);
});

test("an answer names its agent with the model, and what the question was grounded in", () => {
  const client = runClient();
  client.stream.emit({ ...state(0), conversation: {
    exchanges: [{
      question: "Why?",
      answer: "Because.",
      agent: { agent: "Vibe", model: "mistral-large", effective: true },
      contextDiagnostic: "The anchor was not found; the whole file is sent."
    }],
    responding: false, agents: { agents: [], settled: true, unavailable: false }
  } });
  const [block] = client.elements.get("conversation-history")!.children;
  // The pair the terminal reader's role line and the VS Code panel name, not
  // the agent alone (stories 48 and 65).
  assert.equal(block.children[0].textContent, "You: Why?");
  assert.equal(block.children[2].textContent, "Vibe · mistral-large: Because.");
  // A Step Context that degraded stays a visible diagnostic beside the question
  // it grounded, as the terminal reader and the VS Code panel display it
  // (stories 43 and 66).
  assert.equal(block.children[1].className, "context-notice");
  assert.equal(
    block.children[1].textContent,
    "⚠ The anchor was not found; the whole file is sent."
  );
});

test("the web reader gives the marked Tour Anchor its own surface", () => {
  const style = WEB_READER_ASSETS["app.css"];
  assert.match(style, /\.code-line\{[^}]*min-height/, "a code row is a full-line block");
  const rule = style.match(/\.anchor-line\{([^}]*)\}/);
  assert.ok(rule, "the stylesheet styles the anchor's row");
  const background = rule[1].match(/background:var\((--codetour-[A-Za-z0-9_-]+)\)/);
  assert.ok(background, "the anchor's surface reads one palette variable: " + rule[1]);
  const key = background[1].replace("--codetour-", "");
  assert.equal((palette as Record<string, string>)[key], palette.anchorBackground);
});

test("the client tells a Tour that could not show its Step apart from an empty one", () => {
  const broken = runClient();
  broken.stream.emit({
    tour: { id: "file:///repo/.tours/broken.tour", title: "Broken" },
    tours: [{ id: "file:///repo/.tours/broken.tour", title: "Broken", active: true }],
    steps: [{ index: 0, title: "Unrenderable", active: true }],
    provenance: "Current code",
    unavailableMessage: "This Tour Step could not be displayed: it failed."
  });
  assert.equal(
    broken.elements.get("step-title")!.textContent,
    "This Tour Step could not be displayed: it failed."
  );

  const empty = runClient();
  empty.stream.emit({
    tour: { id: "file:///repo/.tours/empty.tour", title: "Empty" },
    tours: [{ id: "file:///repo/.tours/empty.tour", title: "Empty", active: true }],
    steps: [],
    provenance: "Current code",
    emptyMessage: "Tour has no steps."
  });
  assert.equal(empty.elements.get("step-title")!.textContent, "Tour has no steps.");
});

test("focusing the Agent selector asks for no probe", () => {
  const client = runClient();
  client.stream.emit({ ...state(0), conversation: {
    exchanges: [], responding: false, agents: { agents: [], settled: true, unavailable: false }
  } });
  // The Agent Probe runs when the reader starts and when the reader presses
  // Retry; merely focusing or opening the selector starts no agent (ticket
  // #411, story 114).
  client.elements.get("agent-select")!.listeners.focus?.({});
  client.elements.get("agent-select")!.listeners.pointerdown?.({});
  assert.deepEqual(client.posts, [], "a selector's focus probed the agents");
  client.elements.get("agent-retry")!.click();
  assert.deepEqual(client.posts, [{ path: "/api/retry", body: {} }]);
});
