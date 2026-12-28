import { test } from "node:test";
import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { JSDOM } from "jsdom";

/**
 * Button-level regression of the real compiled View. Only the Host App is
 * faked; the production ui.ts, rendering and opening modules all execute.
 */

class FakeApp {
  static latest: FakeApp | undefined;
  ontoolresult: ((result: { structuredContent?: unknown }) => void) | undefined;
  onerror: ((cause: unknown) => void) | undefined;
  onteardown: (() => Promise<{}>) | undefined;
  readonly serverCalls: { name: string; arguments?: Record<string, unknown> }[] = [];
  readonly linkCalls: string[] = [];

  constructor() {
    FakeApp.latest = this;
  }

  getHostCapabilities() {
    return { openLinks: {} };
  }

  async openLink({ url }: { url: string }) {
    this.linkCalls.push(url);
    return { isError: false };
  }

  async callServerTool(request: { name: string; arguments?: Record<string, unknown> }) {
    if (request.name === "codetour_review_comments") {
      // Rendering starts this fetch; leave it pending so it cannot affect the
      // opening calls this test observes.
      return new Promise(() => {});
    }
    this.serverCalls.push(request);
    return { structuredContent: { opened: true } };
  }

  connect(): Promise<void> {
    // Suppress the initial refresh; this test delivers one reading explicitly.
    return new Promise(() => {});
  }
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test("the real View buttons use the declared editor port for target and both diff sides", async () => {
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
    app.ontoolresult?.({
      structuredContent: {
        sessionId: "session-1",
        revision: 7,
        editorOpen: true,
        tours: [{ id: "tour-1", title: "Tour", steps: [{ index: 0, title: "Step" }] }],
        selectedTourId: "tour-1",
        selectedIndex: 0,
        step: {
          title: "Step",
          target: "src/first.ts:2",
          line: 2,
          description: "Description",
          targetUrl: "file:///workspace/src/first.ts#L2",
          diffLink: {
            kind: "ready",
            label: "Step Diff Link",
            baseUrl: "file:///workspace/.git/base.ts",
            arrivalUrl: "file:///workspace/.git/arrival.ts",
            command: ""
          }
        }
      }
    });

    for (const id of ["openTarget", "openArrival", "openBase"]) {
      const button = dom.window.document.getElementById(id) as HTMLButtonElement | null;
      assert.ok(button, "#" + id);
      button.click();
      await flush();
    }

    assert.deepEqual(app.serverCalls, [
      {
        name: "codetour_open",
        arguments: { sessionId: "session-1", revision: 7, target: "target" }
      },
      {
        name: "codetour_open",
        arguments: { sessionId: "session-1", revision: 7, target: "arrival" }
      },
      {
        name: "codetour_open",
        arguments: { sessionId: "session-1", revision: 7, target: "base" }
      }
    ]);
    assert.deepEqual(app.linkCalls, [], "none of these file clicks uses ui/open-link");
  } finally {
    delete require.cache[uiPath];
    if (previousExtension) require.cache[extensionPath] = previousExtension;
    else delete require.cache[extensionPath];
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
    dom.window.close();
  }
});
