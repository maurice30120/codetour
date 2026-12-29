import { test } from "node:test";
import * as assert from "node:assert/strict";
import { openTarget, type OpenTargetApp } from "./openTarget";

/** Tests of the exact opening port the MCP App View delegates to. */

test("a file click with a declared adapter sends only reading identity and target kind", async () => {
  const serverCalls: { name: string; arguments?: Record<string, unknown> }[] = [];
  const linkCalls: string[] = [];
  const app: OpenTargetApp = {
    getHostCapabilities: () => ({ openLinks: {} }),
    openLink: async ({ url }) => {
      linkCalls.push(url);
      return { isError: false };
    },
    callServerTool: async request => {
      serverCalls.push(request);
      return { structuredContent: { opened: true } };
    }
  };

  const message = await openTarget(app, {
    reading: { sessionId: "session-1", revision: 7, editorOpen: true },
    target: "arrival",
    url: "file:///workspace/src/second.ts"
  });

  assert.equal(message, "");
  assert.deepEqual(serverCalls, [{
    name: "codetour_open",
    arguments: { sessionId: "session-1", revision: 7, target: "arrival" }
  }]);
  assert.equal(linkCalls.length, 0, "the refused VS Code ui/open-link path is not attempted");
  assert.equal(JSON.stringify(serverCalls).includes("file://"), false, "no path or URL travels from the View");
  assert.equal(JSON.stringify(serverCalls).includes("command"), false);
  assert.equal(JSON.stringify(serverCalls).includes("args"), false);
});

test("surfaces without an adapter and supported http(s) links keep ui/open-link", async () => {
  const serverCalls: unknown[] = [];
  const linkCalls: string[] = [];
  const app: OpenTargetApp = {
    getHostCapabilities: () => ({ openLinks: {} }),
    openLink: async ({ url }) => {
      linkCalls.push(url);
      return { isError: false };
    },
    callServerTool: async request => {
      serverCalls.push(request);
      return { structuredContent: { opened: true } };
    }
  };

  for (const example of [
    { url: "file:///workspace/src/first.ts#L2", editorOpen: false },
    { url: "https://example.com/docs", editorOpen: true },
    { url: "http://example.com/docs", editorOpen: true }
  ]) {
    const message = await openTarget(app, {
      reading: { sessionId: "session-1", revision: 3, editorOpen: example.editorOpen },
      target: "target",
      url: example.url
    });
    assert.equal(message, "");
  }
  assert.deepEqual(linkCalls, [
    "file:///workspace/src/first.ts#L2",
    "https://example.com/docs",
    "http://example.com/docs"
  ]);
  assert.equal(serverCalls.length, 0, "none of these routes calls the editor action");
});

test("a Host without openLinks states the copyable limit without calling either adapter", async () => {
  let calls = 0;
  const app: OpenTargetApp = {
    getHostCapabilities: () => undefined,
    openLink: async () => {
      calls += 1;
      return { isError: false };
    },
    callServerTool: async () => {
      calls += 1;
      return {};
    }
  };
  const url = "file:///workspace/src/first.ts#L2";
  const message = await openTarget(app, {
    reading: { sessionId: "session-1", revision: 0, editorOpen: false },
    target: "target",
    url
  });
  assert.equal(message, `This host cannot open links; open ${url} manually.`);
  assert.equal(calls, 0);
});

test("opening failures stay honest and never fall through to another adapter", async () => {
  const serverCalls: unknown[] = [];
  const linkCalls: string[] = [];
  const hostFailure: OpenTargetApp = {
    getHostCapabilities: () => ({ openLinks: {} }),
    openLink: async () => { throw new Error("host denied"); },
    callServerTool: async request => {
      serverCalls.push(request);
      return {};
    }
  };
  assert.equal(
    await openTarget(hostFailure, {
      reading: { sessionId: "session-1", revision: 0, editorOpen: false },
      target: "target",
      url: "file:///workspace/src/first.ts"
    }),
    "The host could not open the link: host denied"
  );
  assert.equal(serverCalls.length, 0);

  const editorFailure: OpenTargetApp = {
    getHostCapabilities: () => ({ openLinks: {} }),
    openLink: async ({ url }) => {
      linkCalls.push(url);
      return { isError: false };
    },
    callServerTool: async () => ({
      isError: true,
      content: [{ type: "text", text: "The editor target is outside the canonical Tour Workspace." }]
    })
  };
  const refused = await openTarget(editorFailure, {
    reading: { sessionId: "session-1", revision: 0, editorOpen: true },
    target: "target",
    url: "file:///workspace/src/first.ts"
  });
  assert.match(refused, /outside the canonical Tour Workspace/);
  assert.equal(linkCalls.length, 0, "a server refusal never falls through to ui/open-link");

  const thrown = await openTarget({
    ...editorFailure,
    callServerTool: async () => { throw new Error("spawn denied"); }
  }, {
    reading: { sessionId: "session-1", revision: 0, editorOpen: true },
    target: "target",
    url: "file:///workspace/src/first.ts"
  });
  assert.equal(thrown, "The declared editor could not open the target: spawn denied");
  assert.equal(linkCalls.length, 0);
});
