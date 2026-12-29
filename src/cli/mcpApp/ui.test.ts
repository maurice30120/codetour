import { test } from "node:test";
import * as assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { JSDOM } from "jsdom";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { AgentProfile } from "codetour-agent-management";
import { ReadingSessionManager } from "../readingSession";
import { workspace as acpWorkspace } from "../../test/acpHost";
import { processAlive, recordsOf } from "../../test/fakeAgentJournal";
import { createMcpAppConversation } from "./conversation";
import { createCodeTourAppServer } from "./server";

/**
 * Button-level regressions of the real compiled View. Only the Host App is
 * faked; production ui.ts and its rendering modules execute in JSDOM.
 */

type ToolRequest = { name: string; arguments?: Record<string, unknown> };
type ToolResult = { structuredContent?: unknown; isError?: boolean; content?: unknown };
type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (cause: unknown) => void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeApp {
  static latest: FakeApp | undefined;
  static connectImpl: () => Promise<void> = () => new Promise(() => {});
  ontoolresult: ((result: { structuredContent?: unknown }) => void) | undefined;
  onerror: ((cause: unknown) => void) | undefined;
  onteardown: (() => Promise<{}>) | undefined;
  readonly serverCalls: ToolRequest[] = [];
  handler: (request: ToolRequest) => Promise<ToolResult> = () => new Promise(() => {});

  constructor() {
    FakeApp.latest = this;
  }

  getHostCapabilities() {
    return { openLinks: {} };
  }

  async openLink() {
    return { isError: false };
  }

  async callServerTool(request: ToolRequest): Promise<ToolResult> {
    this.serverCalls.push(request);
    return this.handler(request);
  }

  connect(): Promise<void> {
    return FakeApp.connectImpl();
  }
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

async function waitUntil(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!condition() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(condition(), what);
}

function agentLaunches(log: string): number[] {
  return recordsOf(log)
    .filter(record => record.method === "agent-process")
    .map(record => record.pid as number);
}

function reading(sessionId: string, revision: number, stepTitle: string, selectedIndex = 0) {
  return {
    sessionId,
    revision,
    tours: [{
      id: "tour-1",
      title: "Tour",
      steps: [{ index: 0, title: "Step A" }, { index: 1, title: "Step B" }]
    }],
    selectedTourId: "tour-1",
    selectedIndex,
    step: {
      title: stepTitle,
      target: selectedIndex === 0 ? "src/a.ts:1" : "src/b.ts:1",
      line: 1,
      description: stepTitle + " description"
    }
  };
}

async function withView(run: (app: FakeApp, dom: JSDOM) => Promise<void>): Promise<void> {
  const dom = new JSDOM(readFileSync(path.resolve(process.cwd(), "src/cli/mcpApp/mcp-app.html"), "utf8"), {
    url: "https://codetour.test/"
  });
  const extensionPath = require.resolve("@modelcontextprotocol/ext-apps");
  const uiPath = require.resolve("./ui");
  const previousExtension = require.cache[extensionPath];
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  try {
    Object.defineProperty(globalThis, "window", { value: dom.window, configurable: true, writable: true });
    Object.defineProperty(globalThis, "document", { value: dom.window.document, configurable: true, writable: true });
    require.cache[extensionPath] = {
      id: extensionPath,
      filename: extensionPath,
      loaded: true,
      exports: { App: FakeApp },
      children: [],
      paths: []
    } as unknown as NodeModule;
    delete require.cache[uiPath];
    require("./ui");
    const app = FakeApp.latest;
    assert.ok(app, "the View constructed its Host App");
    await run(app, dom);
  } finally {
    delete require.cache[uiPath];
    if (previousExtension) require.cache[extensionPath] = previousExtension;
    else delete require.cache[extensionPath];
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
    FakeApp.latest = undefined;
    FakeApp.connectImpl = () => new Promise(() => {});
    dom.window.close();
  }
}

test("stopping a review analysis re-enables Review Ask only when no answer is in flight", async () => {
  await withView(async (app, dom) => {
    const analysis = deferred<ToolResult>();
    const stopping = deferred<ToolResult>();
    app.handler = request => {
      if (request.name === "codetour_review_ask") return analysis.promise;
      if (request.name === "codetour_stop") return stopping.promise;
      if (request.name === "codetour_review_comments") {
        return Promise.resolve({
          structuredContent: {
            sessionId: "session-1",
            revision: 0,
            comments: [{
              id: "comment-a",
              body: "Comment for A",
              target: { tourId: "tour-1", stepIndex: 0, file: "src/a.ts", line: 1 }
            }]
          }
        });
      }
      return new Promise(() => {});
    };
    app.ontoolresult?.({ structuredContent: reading("session-1", 0, "Step A", 0) });
    await flush();
    const reviewAsk = dom.window.document.getElementById("reviewAsk") as HTMLButtonElement;
    const stop = dom.window.document.getElementById("stop") as HTMLButtonElement;
    assert.equal(reviewAsk.disabled, false, "the retained comment makes analysis available");

    reviewAsk.click();
    await flush();
    assert.equal(reviewAsk.disabled, true, "an analysis already in flight cannot be duplicated");
    assert.equal(stop.disabled, false, "the in-flight analysis can be stopped");
    stop.click();
    await flush();
    stopping.resolve({
      structuredContent: {
        sessionId: "session-1",
        revision: 0,
        conversation: {
          exchanges: [{ question: "Analyze A", answer: "Working", interrupted: true }],
          responding: false
        }
      }
    });
    await flush();
    const disabledAfterStop = reviewAsk.disabled;

    // Settle the original request after observing the Stop rendering. Its
    // late completion must not be allowed to paint over the stopped state.
    analysis.resolve({
      structuredContent: {
        sessionId: "session-1",
        revision: 0,
        conversation: {
          exchanges: [{ question: "Analyze A", answer: "Working", interrupted: true }],
          responding: false
        }
      }
    });
    await flush();
    assert.equal(disabledAfterStop, false, "Stop left Review Ask disabled even though no answer remains in flight");
  });
});

test("Review Ask stays disabled when the displayed conversation is genuinely responding", async () => {
  await withView(async (app, dom) => {
    app.handler = request => {
      if (request.name === "codetour_review_comments") {
        return Promise.resolve({
          structuredContent: {
            sessionId: "session-1",
            revision: 0,
            comments: [{
              id: "comment-a",
              body: "Comment for A",
              target: { tourId: "tour-1", stepIndex: 0, file: "src/a.ts", line: 1 }
            }]
          }
        });
      }
      return new Promise(() => {});
    };
    app.ontoolresult?.({
      structuredContent: {
        ...reading("session-1", 0, "Step A", 0),
        conversation: { exchanges: [{ question: "Analyze A", answer: "Working", pending: true }], responding: true }
      }
    });
    await flush();
    assert.equal((dom.window.document.getElementById("reviewAsk") as HTMLButtonElement).disabled, true);
    assert.equal((dom.window.document.getElementById("stop") as HTMLButtonElement).disabled, false);
  });
});

test("a late opening cannot replace the session acknowledged by ontoolresult before the next action", async () => {
  FakeApp.connectImpl = () => Promise.resolve();
  await withView(async (app, dom) => {
    const firstOpening = deferred<ToolResult>();
    const readingB = deferred<ToolResult>();
    app.handler = request => {
      if (request.name === "show_codetour") return firstOpening.promise;
      if (request.name === "codetour_reading") {
        return String(request.arguments?.sessionId) === "session-B"
          ? readingB.promise
          : new Promise(() => {});
      }
      if (request.name === "codetour_ask") {
        return Promise.resolve({
          structuredContent: {
            sessionId: request.arguments?.sessionId,
            revision: request.arguments?.revision,
            conversation: { exchanges: [], responding: false }
          }
        });
      }
      return new Promise(() => {});
    };
    for (let attempt = 0; attempt < 20 && !app.serverCalls.some(call => call.name === "show_codetour"); attempt++) {
      await flush();
    }
    assert.ok(app.serverCalls.some(call => call.name === "show_codetour"));

    // The Host acknowledges B while A's opening is still deferred. B's own
    // reading fetch settles and paints before A's opening response arrives.
    app.ontoolresult?.({ structuredContent: { sessionId: "session-B" } });
    for (let attempt = 0; attempt < 20 && !app.serverCalls.some(call =>
      call.name === "codetour_reading" && call.arguments?.sessionId === "session-B"
    ); attempt++) await flush();
    readingB.resolve({ structuredContent: reading("session-B", 4, "Step B", 1) });
    await flush();
    assert.equal(dom.window.document.getElementById("title")?.textContent, "Step B");
    firstOpening.resolve({ structuredContent: { sessionId: "session-A" } });
    await flush();

    const input = dom.window.document.getElementById("question") as HTMLInputElement;
    input.value = "Still B?";
    (dom.window.document.getElementById("ask") as HTMLButtonElement).click();
    await flush();
    const ask = app.serverCalls.find(call => call.name === "codetour_ask");
    assert.ok(ask, "the next action called Ask");
    assert.deepEqual(
      ask.arguments,
      { sessionId: "session-B", revision: 4, question: "Still B?" },
      `the late A opening changed the next action's identity; calls=${JSON.stringify(app.serverCalls)}`
    );
    assert.equal(
      app.serverCalls.some(call => call.name === "codetour_reading" && call.arguments?.sessionId === "session-A"),
      false,
      "the stale opening did not fetch A"
    );
  });
});

test("a conversation request does not suppress an earlier navigation repaint", async () => {
  await withView(async (app, dom) => {
    const navigation = deferred<ToolResult>();
    const question = deferred<ToolResult>();
    app.handler = request => {
      if (request.name === "codetour_step") return navigation.promise;
      if (request.name === "codetour_ask") return question.promise;
      return new Promise(() => {});
    };
    app.ontoolresult?.({ structuredContent: reading("session-1", 0, "Step A", 0) });
    (dom.window.document.getElementById("next") as HTMLButtonElement).click();
    await flush();
    const input = dom.window.document.getElementById("question") as HTMLInputElement;
    input.value = "Question for A";
    (dom.window.document.getElementById("ask") as HTMLButtonElement).click();
    await flush();

    navigation.resolve({ structuredContent: reading("session-1", 1, "Step B", 1) });
    await flush();
    const titleAfterNavigation = dom.window.document.getElementById("title")?.textContent;
    question.resolve({
      structuredContent: {
        sessionId: "session-1",
        revision: 0,
        conversation: { exchanges: [], responding: false }
      }
    });
    await flush();
    assert.equal(
      titleAfterNavigation,
      "Step B",
      "the later conversation sequence must not invalidate the navigation response"
    );
    assert.equal(dom.window.document.getElementById("title")?.textContent, "Step B", "A's late answer stays stale");
  });
});

test("a late opening response cannot overwrite a newer session delivered by ontoolresult", async () => {
  FakeApp.connectImpl = () => Promise.resolve();
  await withView(async (app, dom) => {
    const firstOpening = deferred<ToolResult>();
    app.handler = request => {
      if (request.name === "show_codetour") return firstOpening.promise;
      if (request.name === "codetour_reading") {
        const id = String(request.arguments?.sessionId ?? "");
        return Promise.resolve({
          structuredContent: id === "session-B"
            ? reading("session-B", 4, "Step B", 1)
            : reading("session-A", 0, "Late A", 0)
        });
      }
      return new Promise(() => {});
    };

    // The initial refresh is stalled in its first show_codetour call.
    for (let attempt = 0; attempt < 20 && !app.serverCalls.some(call => call.name === "show_codetour"); attempt++) {
      await flush();
    }
    assert.ok(app.serverCalls.some(call => call.name === "show_codetour"), "the initial opening started");

    // A newer full reading arrives through the Host while that opening is
    // still pending. It must remain the View's association.
    app.ontoolresult?.({ structuredContent: reading("session-B", 4, "Step B", 1) });
    assert.equal(dom.window.document.getElementById("title")?.textContent, "Step B");
    firstOpening.resolve({ structuredContent: { sessionId: "session-A" } });
    await flush();
    await flush();

    const readingCalls = app.serverCalls.filter(call => call.name === "codetour_reading");
    assert.equal(
      dom.window.document.getElementById("title")?.textContent,
      "Step B",
      `the late A opening repainted the View; reading calls=${JSON.stringify(readingCalls)}`
    );
    assert.equal(
      readingCalls.some(call => call.arguments?.sessionId === "session-A"),
      false,
      "the stale opening must not even fetch A after B arrived"
    );
  });
});

test("review targets spell code and diff comments with the same comparison as the agent demand", async () => {
  const baseRef = "a".repeat(40);
  const ref = "b".repeat(40);
  await withView(async (app, dom) => {
    app.handler = request => {
      if (request.name === "codetour_review_comments") {
        return Promise.resolve({
          structuredContent: {
            sessionId: "session-1",
            revision: 0,
            comments: [
              {
                id: "code-comment",
                body: "Code comment",
                target: { tourId: "tour-1", stepIndex: 0, file: "src/a.ts", line: 2, endLine: 4 }
              },
              {
                id: "diff-comment",
                body: "Diff comment",
                target: {
                  tourId: "tour-1",
                  stepIndex: 0,
                  file: "src/a.ts",
                  line: 14,
                  comparison: { baseFile: "src/old-a.ts", baseRef, file: "src/a.ts", ref }
                }
              }
            ]
          }
        });
      }
      return new Promise(() => {});
    };
    app.ontoolresult?.({ structuredContent: reading("session-1", 0, "Step A", 0) });
    await flush();

    const spelled = Array.from(dom.window.document.querySelectorAll(".review-target"))
      .map(element => element.textContent);
    assert.deepEqual(spelled, [
      "src/a.ts:2-4",
      `src/old-a.ts → src/a.ts:14 (Comparison ${"a".repeat(7)} → ${"b".repeat(7)})`
    ]);
  });
});

test("a deferred review comment carries the revision of the Step that was displayed when the reader acted", async () => {
  await withView(async (app, dom) => {
    const opening = deferred<ToolResult>();
    let displayedRevision = 0;
    app.handler = request => {
      if (request.name === "codetour_review_comment") return opening.promise;
      if (request.name === "codetour_review_comments") {
        return Promise.resolve({
          structuredContent: { sessionId: "session-1", revision: displayedRevision, comments: [] }
        });
      }
      return new Promise(() => {});
    };
    app.ontoolresult?.({ structuredContent: reading("session-1", 0, "Step A", 0) });
    await flush();
    const body = dom.window.document.getElementById("reviewBody") as HTMLInputElement;
    body.value = "Comment for A";
    (dom.window.document.getElementById("reviewAdd") as HTMLButtonElement).click();
    await flush();

    displayedRevision = 1;
    app.ontoolresult?.({ structuredContent: reading("session-1", 1, "Step B", 1) });
    await flush();
    opening.resolve({ structuredContent: { sessionId: "session-1", revision: 0, comment: { id: "comment-a" } } });
    await flush();

    const call = app.serverCalls.find(request => request.name === "codetour_review_comment");
    assert.ok(call, "the Annotate action called the server");
    assert.deepEqual(call.arguments, {
      sessionId: "session-1",
      revision: 0,
      body: "Comment for A"
    });
    assert.equal(dom.window.document.getElementById("title")?.textContent, "Step B");
  });
});

test("a deferred review analysis carries the revision and comment identities captured on the displayed Step", async () => {
  await withView(async (app, dom) => {
    const opening = deferred<ToolResult>();
    let displayedRevision = 0;
    app.handler = request => {
      if (request.name === "codetour_review_ask") return opening.promise;
      if (request.name === "codetour_review_comments") {
        return Promise.resolve({
          structuredContent: {
            sessionId: "session-1",
            revision: displayedRevision,
            comments: displayedRevision === 0 ? [{
              id: "comment-a",
              body: "Comment for A",
              target: { tourId: "tour-1", stepIndex: 0, file: "src/a.ts", line: 1 }
            }] : []
          }
        });
      }
      return new Promise(() => {});
    };
    app.ontoolresult?.({ structuredContent: reading("session-1", 0, "Step A", 0) });
    await flush();
    const question = dom.window.document.getElementById("reviewQuestion") as HTMLInputElement;
    question.value = "Analyze A";
    (dom.window.document.getElementById("reviewAsk") as HTMLButtonElement).click();
    await flush();

    displayedRevision = 1;
    app.ontoolresult?.({ structuredContent: reading("session-1", 1, "Step B", 1) });
    await flush();
    opening.resolve({
      structuredContent: {
        sessionId: "session-1",
        revision: 0,
        conversation: { exchanges: [], responding: false }
      }
    });
    await flush();

    const call = app.serverCalls.find(request => request.name === "codetour_review_ask");
    assert.ok(call, "the Analyze action called the server");
    assert.deepEqual(call.arguments, {
      sessionId: "session-1",
      revision: 0,
      commentIds: ["comment-a"],
      question: "Analyze A"
    });
    assert.equal(dom.window.document.getElementById("title")?.textContent, "Step B");
  });
});

test("a deferred Stop carries the revision of the Step whose answer the reader intended to stop", async () => {
  await withView(async (app, dom) => {
    const opening = deferred<ToolResult>();
    app.handler = request => {
      if (request.name === "codetour_stop") return opening.promise;
      return new Promise(() => {});
    };
    app.ontoolresult?.({
      structuredContent: {
        ...reading("session-1", 0, "Step A", 0),
        conversation: { exchanges: [], responding: true }
      }
    });
    (dom.window.document.getElementById("stop") as HTMLButtonElement).click();
    await flush();

    app.ontoolresult?.({
      structuredContent: {
        ...reading("session-1", 1, "Step B", 1),
        conversation: { exchanges: [], responding: true }
      }
    });
    opening.resolve({
      structuredContent: {
        sessionId: "session-1",
        revision: 0,
        conversation: { exchanges: [], responding: false }
      }
    });
    await flush();

    const call = app.serverCalls.find(request => request.name === "codetour_stop");
    assert.ok(call, "the Stop action called the server");
    assert.deepEqual(call.arguments, { sessionId: "session-1", revision: 0 });
    assert.equal(dom.window.document.getElementById("title")?.textContent, "Step B");
  });
});

test("a deferred Ask carries the revision of the Step that was displayed when the reader acted", async () => {
  await withView(async (app, dom) => {
    const opening = deferred<ToolResult>();
    app.handler = request => {
      if (request.name === "codetour_ask") return opening.promise;
      // Review listing is irrelevant to this race; leave it pending just as a
      // slow Host response would, without allowing it to paint another Step.
      return new Promise(() => {});
    };
    app.ontoolresult?.({ structuredContent: reading("session-1", 0, "Step A", 0) });
    const question = dom.window.document.getElementById("question") as HTMLInputElement;
    question.value = "Question for A";
    (dom.window.document.getElementById("ask") as HTMLButtonElement).click();
    await flush();

    // Navigation wins while the Ask transport is deferred. The real server
    // repro separately proves what happens when this revisionless request
    // arrives after B has been selected.
    app.ontoolresult?.({ structuredContent: reading("session-1", 1, "Step B", 1) });
    assert.equal(dom.window.document.getElementById("title")?.textContent, "Step B");
    opening.resolve({
      structuredContent: {
        sessionId: "session-1",
        revision: 0,
        conversation: { exchanges: [], responding: false }
      }
    });
    await flush();

    const call = app.serverCalls.find(request => request.name === "codetour_ask");
    assert.ok(call, "the Ask action called the server");
    assert.deepEqual(call.arguments, {
      sessionId: "session-1",
      revision: 0,
      question: "Question for A"
    });
    assert.equal(dom.window.document.getElementById("title")?.textContent, "Step B", "the late A answer cannot repaint B");
  });
});

test("View teardown releases the agent but preserves same-identity selection restoration and new-session isolation", { timeout: 60_000 }, async () => {
  const root = acpWorkspace({
    "architecture.tour": {
      title: "Architecture",
      steps: [
        { title: "Step A", description: "Description A", file: "src/a.ts", line: 1 },
        { title: "Step B", description: "Description B", file: "src/b.ts", line: 1 }
      ]
    }
  });
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(path.join(root, "src", "b.ts"), "export const b = 2;\n");
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-mcp-app-ui-teardown-"));
  const log = path.join(agentHome, "agent.log");
  const fakeAgent = path.join(path.dirname(require.resolve("codetour-agent-management")), "fakeAcpAgent.js");
  const profile: AgentProfile = {
    name: "Fake",
    rank: 0,
    entry: cwd => ({ command: process.execPath, args: [fakeAgent, log], cwd })
  };
  const manager = new ReadingSessionManager();
  const conversation = createMcpAppConversation({ profiles: [profile] });
  const previousWorkspace = process.env.CODETOUR_WORKSPACE;
  process.env.CODETOUR_WORKSPACE = root;
  const server = createCodeTourAppServer({
    loadReaderHtml: async () => "<!doctype html><title>CodeTour MCP App</title>",
    readingSessions: manager,
    conversation
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-app-ui-teardown-test", version: "0.1.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    await withView(async app => {
      // The compiled View and the official client share one production server;
      // only the Host App transport is faked.
      app.handler = request => client.callTool(request) as unknown as Promise<ToolResult>;
      const opened = await client.callTool({ name: "show_codetour", arguments: {} });
      const sessionId = (opened.structuredContent as { sessionId?: string }).sessionId!;
      const initial = await client.callTool({ name: "codetour_reading", arguments: { sessionId } });
      const tourId = (initial.structuredContent as { selectedTourId?: string }).selectedTourId!;
      const moved = await client.callTool({
        name: "codetour_step",
        arguments: { sessionId, tourId, stepIndex: 1 }
      });
      const movedReading = moved.structuredContent as { revision?: number; selectedIndex?: number };
      assert.equal(movedReading.selectedIndex, 1);
      const asked = await client.callTool({
        name: "codetour_ask",
        arguments: { sessionId, revision: movedReading.revision, question: "Start B's agent" }
      });
      assert.notEqual(asked.isError, true);
      await waitUntil(
        () => agentLaunches(log).some(pid => processAlive(pid)),
        "the question never launched a live agent"
      );

      // Present the real B reading to the compiled View, then close only the
      // View. The Host can present this same identity when it reopens the View.
      app.ontoolresult?.({ structuredContent: moved.structuredContent });
      await flush();
      assert.ok(app.onteardown, "the View registered teardown");
      await app.onteardown!();
      await waitUntil(
        () => agentLaunches(log).length > 0 && agentLaunches(log).every(pid => !processAlive(pid)),
        "View teardown left an agent process alive"
      );

      const reopened = await client.callTool({ name: "show_codetour", arguments: { sessionId } });
      const restored = await client.callTool({ name: "codetour_reading", arguments: { sessionId } });
      assert.notEqual(
        reopened.isError,
        true,
        `teardown disposed the reading identity instead of only its technical conversation; reopen=${JSON.stringify(reopened)}; held=${JSON.stringify(manager.current(sessionId))}`
      );
      assert.notEqual(restored.isError, true);
      const restoredReading = restored.structuredContent as { selectedIndex?: number; revision?: number };
      assert.equal(restoredReading.selectedIndex, 1, "the same identity restores B");
      assert.equal(restoredReading.revision, movedReading.revision);

      const freshOpened = await client.callTool({ name: "show_codetour", arguments: {} });
      const freshId = (freshOpened.structuredContent as { sessionId?: string }).sessionId!;
      assert.notEqual(freshId, sessionId, "a new opening gets a new identity");
      const fresh = await client.callTool({ name: "codetour_reading", arguments: { sessionId: freshId } });
      const freshReading = fresh.structuredContent as { selectedIndex?: number; revision?: number };
      assert.equal(freshReading.selectedIndex, 0, "a new session does not inherit B");
      assert.equal(freshReading.revision, 0);
    });
  } finally {
    await client.close().catch(() => {});
    await conversation.dispose();
    if (previousWorkspace === undefined) delete process.env.CODETOUR_WORKSPACE;
    else process.env.CODETOUR_WORKSPACE = previousWorkspace;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(agentHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
