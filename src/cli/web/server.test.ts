import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync
} from "node:fs";
import { connect } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { CodeTour } from "../../store";
import {
  exchange, get, openBrowserSession, openStateStream, post,
  type WebReaderSession
} from "../../test/webReaderClient";
import { aliveAt, recordsOf, sessionClosed } from "../../test/fakeAgentJournal";
import { startWebReader, type WebReaderServer, type WebReaderState } from "./server";

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

// A minimal, valid 1x1 PNG: the shared renderer only inlines PNG/JPEG bytes.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "codetour-web-"));
  git(root, "init", "-q");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.invalid");
  mkdirSync(path.join(root, "src"));
  mkdirSync(path.join(root, "images"));
  writeFileSync(path.join(root, "src", "a.ts"), [
    "const alpha = 1;",
    "const beta = 2;",
    "const gamma = 3;",
    "const delta = 4;"
  ].join("\n") + "\n");
  writeFileSync(path.join(root, "images", "logo.png"), PNG);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const baseRef = git(root, "rev-parse", "HEAD");
  writeFileSync(path.join(root, "src", "a.ts"), [
    "const alpha = 1;",
    "const beta = 2;",
    "const gamma = 300;",
    "const delta = 4;"
  ].join("\n") + "\n");
  git(root, "commit", "-qam", "head");
  const ref = git(root, "rev-parse", "HEAD");

  const project: CodeTour = {
    id: pathToFileURL(path.join(root, ".tours", "project.tour")).toString(),
    title: "Project",
    steps: [
      {
        title: "Introduction",
        description: "Welcome to **CodeTour**.\n\n![logo](images/logo.png)",
        file: "src/a.ts",
        line: 3
      },
      { title: "Second step", description: "The second explanation." }
    ]
  };
  const changes: CodeTour = {
    id: pathToFileURL(path.join(root, ".tours", "changes.tour")).toString(),
    title: "Changes",
    baseRef,
    ref,
    steps: [{
      title: "The change",
      description: "Read the change.",
      file: "src/a.ts",
      display: "diff"
    }]
  };
  return { root, baseRef, ref, project, changes };
}

type Workspace = ReturnType<typeof fixture>;

/** A real server on a real Git worktree, with one browser already signed in. */
async function withReader(
  body: (context: {
    server: WebReaderServer; session: WebReaderSession; workspace: Workspace
  }) => Promise<void>
): Promise<void> {
  const workspace = fixture();
  const server = await startWebReader({
    root: workspace.root,
    controller: require("codetour-agent-management").createAgentController({ workspaceRoot: workspace.root, profiles: [] }),
    tours: [workspace.project, workspace.changes],
    tour: workspace.project
  });
  try {
    await body({ server, session: await openBrowserSession(server.url), workspace });
  } finally {
    await server.close();
    rmSync(workspace.root, { recursive: true, force: true });
  }
}

test("the reader lists the workspace's Tours and opens the preselected one", async () => {
  await withReader(async ({ session }) => {
    const page = await get(session, "/");
    assert.equal(page.status, 200);
    assert.match(String(page.headers["content-type"]), /text\/html/);
    const policy = String(page.headers["content-security-policy"]);
    assert.match(policy, /default-src 'none'/);
    assert.match(policy, /script-src 'nonce-[^']+'/);
    assert.doesNotMatch(policy, /unsafe-eval|unsafe-inline/);
    assert.doesNotMatch(page.body, /https?:\/\//, "the page loads nothing from a CDN");
    for (const zone of ['id="tour-list"', 'id="rail"', 'id="article"', 'id="conversation"']) {
      assert.ok(page.body.includes(zone), "the page is missing " + zone);
    }

    const tours = JSON.parse((await get(session, "/api/tours")).body);
    assert.deepEqual(tours.tours.map((tour: any) => [tour.title, tour.active]), [
      ["Project", true],
      ["Changes", false]
    ]);

    const stream = openStateStream(session);
    const state = await stream.next();
    stream.close();
    assert.equal(state.tour.title, "Project");
    assert.equal(state.step?.title, "Introduction");
    assert.equal(state.step?.anchor, "src/a.ts:3");
    assert.match(state.step?.descriptionHtml ?? "", /<strong>CodeTour<\/strong>/);
    assert.match(state.step?.descriptionHtml ?? "", /data:image\/png;base64,/);
    assert.equal(state.provenance, "Current code");
    assert.deepEqual(state.steps.map(step => step.title), ["Introduction", "Second step"]);
  });
});

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Waits for something a test can only observe, never for it to be quick. */
async function waitUntil(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition() && Date.now() < deadline) await delay(10);
  assert.ok(condition(), what);
}

/** Waits for frames a tab is being shown, so a test never races the socket. */
async function waitForFrames(
  frames: WebReaderState[],
  until: (frames: WebReaderState[]) => boolean,
  what: string
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!until(frames) && Date.now() < deadline) await delay(10);
  assert.ok(until(frames), what + ": " + JSON.stringify(frames.map(frame => frame.tour.title)));
}

test("a Tour change publishes one complete state and no tab sees a partial one", async () => {
  const workspace = fixture();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const rendering = new Promise<void>(resolve => { entered = resolve; });
  let holding = false;
  const server = await startWebReader({
    root: workspace.root,
    controller: require("codetour-agent-management").createAgentController({
      workspaceRoot: workspace.root, profiles: []
    }),
    tours: [workspace.project, workspace.changes],
    tour: workspace.project,
    // A render the test holds open, the way a large description holds one
    // while its images are read.
    renderStepDescription: async description => {
      if (holding) { entered(); await gate; }
      return description;
    }
  });
  try {
    const session = await openBrowserSession(server.url);
    const first: WebReaderState[] = [];
    const second: WebReaderState[] = [];
    const firstStream = openStateStream(session, state => first.push(state));
    const secondStream = openStateStream(session, state => second.push(state));
    await firstStream.next();
    await secondStream.next();
    const announced = first.length + second.length;

    holding = true;
    const changing = post(session, "/api/tour", { id: workspace.changes.id });
    // A render that never reaches the shared pipeline would leave the reader
    // without its description: the bounded wait turns that into a failure, not
    // a hung test.
    await Promise.race([rendering, delay(5_000)]);
    // A second command arrives while the render is in flight: it must wait for
    // the serialization queue, and no state may be published meanwhile.
    let answered = false;
    const stopping = post(session, "/api/stop", {}).then(response => {
      answered = true;
      return response;
    });
    await delay(150);
    assert.equal(answered, false, "a mutation answered during a render in flight");
    assert.equal(first.length + second.length, announced, "a state was published during a render");

    release();
    const changed = await changing;
    assert.equal(changed.status, 200, changed.body);
    await stopping;
    const arrived = (frames: WebReaderState[]) =>
      frames[frames.length - 1]?.tour.title === "Changes";
    await waitForFrames(first, arrived, "the first tab never got the switched Tour");
    await waitForFrames(second, arrived, "the second tab never got the switched Tour");

    // Every frame either tab was shown carries a Step: a Tour that has Steps is
    // never announced as one without them (stories 75 and 76).
    for (const frame of [...first, ...second]) {
      assert.ok(frame.step, "a tab saw a state without a Step: " +
        JSON.stringify({ tour: frame.tour.title, message: frame.emptyMessage }));
    }
    const last = first[first.length - 1];
    assert.equal(last.tour.title, "Changes");
    assert.equal(last.step?.index, 0);
    assert.equal(second[second.length - 1].tour.title, "Changes", "both tabs followed");
    firstStream.close();
    secondStream.close();
  } finally {
    release();
    await server.close();
    rmSync(workspace.root, { recursive: true, force: true });
  }
});

test("only the explicit Retry command probes the agents again", async () => {
  const workspace = fixture();
  let probes = 0;
  const controller: import("codetour-agent-management").AgentController = {
    state: () => ({ agents: [], settled: true, unavailable: false }),
    models: () => undefined,
    onStateChanged: () => () => {},
    open: async () => { probes++; },
    refresh: async () => { probes++; },
    probeUnverified: async () => { probes++; },
    connect: async () => ({ kind: "ignored" }),
    chooseAgent: () => {}, chooseModel: async () => {}, dispose: async () => {},
    openSession: () => { throw new Error("must not open a session"); }
  };
  const server = await startWebReader({
    root: workspace.root, tours: [workspace.project], tour: workspace.project, controller
  });
  try {
    const session = await openBrowserSession(server.url);
    const stream = openStateStream(session);
    await stream.next();
    stream.close();
    await get(session, "/api/tours");
    // Reading the reader, or opening its Agent selector, probes nothing: the
    // probe the focus used to trigger has no route left (ticket #411).
    assert.equal(probes, 1, "only the launch probe ran");
    assert.equal((await post(session, "/api/agents", {})).status, 404);
    assert.equal(probes, 1, "no request nested under the page probes the agents");
    const retried = await post(session, "/api/retry", {});
    assert.equal(retried.status, 200, retried.body);
    assert.equal(probes, 2, "the Retry button is the explicit re-probe");
  } finally {
    await server.close();
    rmSync(workspace.root, { recursive: true, force: true });
  }
});

test("a Tour whose Step cannot be rendered says so, unlike a Tour without Steps", async () => {
  const workspace = fixture();
  const empty: CodeTour = {
    id: pathToFileURL(path.join(workspace.root, ".tours", "empty.tour")).toString(),
    title: "Empty",
    steps: []
  };
  const broken: CodeTour = {
    id: pathToFileURL(path.join(workspace.root, ".tours", "broken.tour")).toString(),
    title: "Broken",
    steps: [{ title: "Unrenderable", description: "This description cannot be rendered." }]
  };
  let failing = false;
  const server = await startWebReader({
    root: workspace.root,
    controller: require("codetour-agent-management").createAgentController({
      workspaceRoot: workspace.root, profiles: []
    }),
    tours: [workspace.project, empty, broken],
    tour: workspace.project,
    // The shared description pipeline is the only asynchronous part of a
    // render, so a failure there is a Step that cannot be displayed.
    renderStepDescription: async description => {
      if (failing) throw new Error("The description could not be rendered.");
      return description;
    }
  });
  try {
    const session = await openBrowserSession(server.url);
    const stream = openStateStream(session);
    await stream.next();

    failing = true;
    const landed = await post(session, "/api/tour", { id: broken.id });
    assert.equal(landed.status, 200, landed.body);
    const brokenState = JSON.parse(landed.body) as WebReaderState;
    assert.equal(brokenState.tour.title, "Broken");
    assert.equal(brokenState.step, undefined);
    // The reader landed on a Tour that HAS a Step and could show none: it says
    // that, and never that the Tour has no steps (ticket #411).
    assert.match(brokenState.unavailableMessage ?? "", /could not be displayed/);
    assert.match(brokenState.unavailableMessage ?? "", /description could not be rendered/);
    assert.equal(brokenState.emptyMessage, undefined);
    const brokenFrame = await stream.next();
    assert.equal(brokenFrame.unavailableMessage, brokenState.unavailableMessage);

    failing = false;
    const emptied = await post(session, "/api/tour", { id: empty.id });
    assert.equal(emptied.status, 200, emptied.body);
    const emptyState = JSON.parse(emptied.body) as WebReaderState;
    assert.equal(emptyState.step, undefined);
    assert.equal(emptyState.emptyMessage, "Tour has no steps.");
    assert.equal(emptyState.unavailableMessage, undefined);
    assert.notEqual(
      emptyState.emptyMessage,
      brokenState.unavailableMessage,
      "an empty Tour and a Tour that could not display its Step say different things"
    );

    // Coming back to a Tour that renders clears the failure, Step and all.
    const recovered = JSON.parse(
      (await post(session, "/api/tour", { id: workspace.project.id })).body
    ) as WebReaderState;
    assert.equal(recovered.step?.title, "Introduction");
    assert.equal(recovered.unavailableMessage, undefined);
    stream.close();
  } finally {
    await server.close();
    rmSync(workspace.root, { recursive: true, force: true });
  }
});

test("a Step reduced to a directory or a view keeps the shared target, and an untitled one its number", async () => {
  const workspace = fixture();
  const labels: CodeTour = {
    id: pathToFileURL(path.join(workspace.root, ".tours", "labels.tour")).toString(),
    title: "Labels",
    steps: [
      { description: "The source folder.", directory: "src" },
      { description: "The explorer.", view: "explorer" },
      { description: "No title and no anchor.", file: "src/a.ts" }
    ]
  };
  const server = await startWebReader({
    root: workspace.root,
    controller: require("codetour-agent-management").createAgentController({ workspaceRoot: workspace.root, profiles: [] }),
    tours: [labels],
    tour: labels
  });
  try {
    const session = await openBrowserSession(server.url);
    // The target, the fallback title and the note come from the one shared
    // description module the terminal reader reads too.
    const first = openStateStream(session);
    const folder = await first.next();
    first.close();
    assert.equal(folder.step?.anchor, "src");
    assert.equal(folder.step?.title, "Step 1");

    await post(session, "/api/step", { index: 1 });
    const second = openStateStream(session);
    const view = await second.next();
    second.close();
    assert.equal(view.step?.anchor, "explorer");
    assert.equal(view.step?.title, "Step 2");
    assert.equal(view.step?.note, "action available only in VS Code");

    await post(session, "/api/step", { index: 2 });
    const third = openStateStream(session);
    const untitled = await third.next();
    third.close();
    assert.equal(untitled.step?.title, "Step 3");
    assert.equal(untitled.step?.anchor, "src/a.ts");
  } finally {
    await server.close();
    rmSync(workspace.root, { recursive: true, force: true });
  }
});

test("the displayed code, diff and Code Provenance are the shared resolver's", async () => {
  await withReader(async ({ session, workspace }) => {
    const stream = openStateStream(session);
    const project = await stream.next();
    // A code Step carries the ±5-line window with its line numbers, the file
    // label, and the provenance label every reader derives.
    assert.match(project.step?.sourceHtml ?? "", /Read-only source/);
    assert.match(project.step?.sourceHtml ?? "", /<h2>src\/a\.ts<\/h2>/);
    // The Project Tour reads the worktree, so the Step shows its current line,
    // and the shared rendering marks it as the Step's Tour Anchor — the same
    // mark the static export prints (ticket #413).
    assert.match(project.step?.sourceHtml ?? "", /    3  const gamma = 300;/);
    assert.match(project.step?.sourceHtml ?? "", /code-line anchor-line/);
    // The Project Tour declares no refs and its Tour Workspace is clean: the
    // shared derivation names the current code, and the page displays exactly
    // that — the server builds no label of its own.
    assert.equal(project.provenance, "Current code");

    const switched = await post(session, "/api/tour", { id: workspace.changes.id });
    assert.equal(switched.status, 200, switched.body);
    const changes = await stream.next();
    assert.equal(changes.tour.title, "Changes");
    // Git's authoritative unified diff, tinted row by row.
    assert.match(changes.step?.sourceHtml ?? "", /diff-line diff-add/);
    assert.match(changes.step?.sourceHtml ?? "", /diff-line diff-remove/);
    // A diff's rows are not lines of the displayed source: no anchor mark.
    assert.doesNotMatch(changes.step?.sourceHtml ?? "", /anchor-line/);
    assert.match(changes.step?.sourceHtml ?? "", /const gamma = 300;/);
    assert.equal(
      changes.provenance,
      "Comparison " + workspace.baseRef.slice(0, 7) + " → " + workspace.ref.slice(0, 7)
    );
    stream.close();
  });
});

test("two tabs share one reader state and a refresh finds the Step", async () => {
  await withReader(async ({ session }) => {
    const first = openStateStream(session);
    const second = openStateStream(session);
    assert.equal((await first.next()).step?.index, 0);
    assert.equal((await second.next()).step?.index, 0);

    const moved = await post(session, "/api/step", { index: 1 });
    assert.equal(moved.status, 200, moved.body);
    assert.equal(JSON.parse(moved.body).step.index, 1);
    assert.equal((await first.next()).step?.index, 1, "the first tab follows");
    assert.equal((await second.next()).step?.index, 1, "the second tab follows");
    first.close();
    second.close();

    // A refresh is a new page and a new stream: it lands on the same Step.
    const refreshed = openStateStream(session);
    assert.equal((await refreshed.next()).step?.index, 1);
    refreshed.close();
  });
});

test("the reader refuses a missing or forged credential, Host or Origin", async () => {
  await withReader(async ({ server, session }) => {
    assert.equal((await exchange(session.origin, "/")).status, 403);
    const forgedToken = await exchange(session.origin, "/?token=" + "0".repeat(64));
    assert.equal(forgedToken.status, 403);
    assert.equal(forgedToken.headers["set-cookie"], undefined);
    assert.equal((await exchange(session.origin, "/events")).status, 403);
    assert.equal((await exchange(session.origin, "/api/tours")).status, 403);

    const foreignOrigin = await post(session, "/api/step", { index: 1 }, {
      Origin: "http://evil.example:" + server.port
    });
    assert.equal(foreignOrigin.status, 403);
    const noOrigin = await exchange(session.origin, "/api/step", {
      method: "POST",
      headers: { Cookie: session.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ index: 1 })
    });
    assert.equal(noOrigin.status, 403);
    const noCookie = await exchange(session.origin, "/api/step", {
      method: "POST",
      headers: { Origin: session.origin, "Content-Type": "application/json" },
      body: JSON.stringify({ index: 1 })
    });
    assert.equal(noCookie.status, 403);

    // A rebound DNS name is refused on every route, the page included.
    for (const route of ["/", "/api/tours", "/events"]) {
      const rebound = await exchange(session.origin, route, {
        headers: { Cookie: session.cookie, Host: "evil.example:" + server.port }
      });
      assert.equal(rebound.status, 403, route + " accepted a foreign Host");
    }

    // None of the refused commands moved the reader.
    const stream = openStateStream(session);
    assert.equal((await stream.next()).step?.index, 0);
    stream.close();
  });
});

test("the reader answers on the loopback address only", async () => {
  await withReader(async ({ server }) => {
    assert.equal(server.host, "127.0.0.1");
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{64}$/);
    // An IPv6 loopback connection must find nothing: the socket is bound to
    // the IPv4 loopback address only, never to every interface.
    const listening = await new Promise<boolean>(resolve => {
      const socket = connect({ host: "::1", port: server.port });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
    assert.equal(listening, false);
  });
});

test("no path from the browser reaches the file system", async () => {
  await withReader(async ({ session }) => {
    const step = await post(session, "/api/step", {
      index: 0,
      file: "../../etc/passwd",
      path: "/etc/passwd",
      uri: "file:///etc/passwd"
    });
    assert.equal(step.status, 200);
    const state = JSON.parse(step.body) as WebReaderState;
    assert.equal(state.step?.anchor, "src/a.ts:3");
    assert.doesNotMatch(state.step?.sourceHtml ?? "", /root:/);

    assert.equal((await post(session, "/api/tour", { path: "/etc/passwd" })).status, 400);
    assert.equal((await post(session, "/api/tour", { id: "../../.tours/project.tour" })).status, 400);
    assert.equal((await post(session, "/api/step", { index: "/etc/passwd" })).status, 400);
    assert.equal((await post(session, "/api/step", { index: -1 })).status, 400);
    assert.equal((await post(session, "/api/step", { index: 9 })).status, 400);
  });
});

test("a Step description never reads outside the workspace", async () => {
  const workspace = fixture();
  const outside = mkdtempSync(path.join(os.tmpdir(), "codetour-web-outside-"));
  try {
    writeFileSync(path.join(outside, "secret.png"), PNG);
    symlinkSync(path.join(outside, "secret.png"), path.join(workspace.root, "images", "link.png"));
    const tour: CodeTour = {
      id: "file:///outside.tour",
      title: "Escapes",
      steps: [{
        title: "Images",
        description: [
          "![traversal](../" + path.basename(outside) + "/secret.png)",
          "![link](images/link.png)",
          "![logo](images/logo.png)"
        ].join("\n\n")
      }]
    };
    const server = await startWebReader({ root: workspace.root, tours: [tour], tour, controller: require("codetour-agent-management").createAgentController({ workspaceRoot: workspace.root, profiles: [] }) });
    try {
      const session = await openBrowserSession(server.url);
      const stream = openStateStream(session);
      const state = await stream.next();
      const html = state.step?.descriptionHtml ?? "";
      const encoded = PNG.toString("base64");
      // The one reference inside the workspace is inlined; the traversal and
      // the outward symlink are refused and reported by the shared renderer.
      assert.equal(html.split(encoded).length - 1, 1,
        "exactly one image is inlined: the outside file never crosses");
      assert.equal((html.match(/could not be loaded/g) ?? []).length, 2);
      stream.close();
    } finally {
      await server.close();
    }
  } finally {
    rmSync(workspace.root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("the reader renders Mermaid offline through the shared description renderer", async () => {
  const workspace = fixture();
  // A valid caption plus the supported flowchart kind: the description
  // renderer rasterizes the diagram itself, so the page carries an inline
  // SVG data URI and fetches nothing from a CDN (supervisor decision, ADR 0005).
  const tour: CodeTour = {
    id: "file:///diagram.tour",
    title: "Diagram",
    steps: [{
      title: "Processing",
      description: [
        "**Diagram — Processing**",
        "",
        "```mermaid",
        "flowchart LR",
        " A --> B",
        "```"
      ].join("\n")
    }]
  };
  const server = await startWebReader({ root: workspace.root, tours: [tour], tour, controller: require("codetour-agent-management").createAgentController({ workspaceRoot: workspace.root, profiles: [] }) });
  try {
    const session = await openBrowserSession(server.url);
    const stream = openStateStream(session);
    const state = await stream.next();
    const html = state.step?.descriptionHtml ?? "";
    assert.match(html, /data:image\/svg\+xml;base64,/);
    assert.doesNotMatch(html, /```mermaid|language-mermaid/);
    stream.close();
  } finally {
    await server.close();
    rmSync(workspace.root, { recursive: true, force: true });
  }
});

test("Quit stops the reader and releases every open stream", async () => {
  await withReader(async ({ server, session }) => {
    const stream = openStateStream(session);
    await stream.next();
    const quit = await post(session, "/api/quit", {});
    assert.equal(quit.status, 200);
    assert.deepEqual(JSON.parse(quit.body), { stopping: true });

    await server.stopped;
    await stream.ended;
    await assert.rejects(fetch(server.url), "nothing answers once the reader stopped");
    // Close is idempotent: a signal racing the Quit button is harmless.
    await server.close();
  });
});

test("questions stream to shared tabs and stop closes the session", async () => {
  const workspace = fixture();
  let starts = 0;
  let closes = 0;
  let emit: ((text: string) => void) | undefined;
  let finish: ((answer: string) => void) | undefined;
  const controller: import("codetour-agent-management").AgentController = {
    state: () => ({ agents: [], settled: true, unavailable: false }),
    models: () => undefined,
    onStateChanged: () => () => {},
    open: async () => {}, refresh: async () => {}, probeUnverified: async () => {},
    connect: async () => ({ kind: "ignored" }), chooseAgent: () => {},
    chooseModel: async () => {}, dispose: async () => {},
    openSession: () => {
      starts++;
      return {
        identity: () => undefined, models: () => undefined,
        prompt: async (_message, events) => {
          emit = text => events?.onTextChunk?.(text);
          return new Promise<string>(resolve => { finish = resolve; });
        },
        cancel: () => {}, close: async () => { closes++; finish?.(""); }
      };
    }
  };
  const server = await startWebReader({ root: workspace.root, tours: [workspace.project], tour: workspace.project, controller });
  try {
    const session = await openBrowserSession(server.url);
    const first = openStateStream(session);
    const second = openStateStream(session);
    await first.next(); await second.next();
    assert.equal(starts, 0);
    await post(session, "/api/ask", { question: "Why?" });
    assert.equal(starts, 1);
    emit?.("A streamed answer");
    let state: WebReaderState;
    do { state = await second.next(); } while (!state.conversation.exchanges[0]?.answer);
    assert.equal(state.conversation.exchanges[0].answer, "A streamed answer");
    // A refresh is a new page and a new stream: it finds the Step AND the
    // conversation the reader had (story 14).
    const refreshed = openStateStream(session);
    const reloaded = await refreshed.next();
    refreshed.close();
    assert.equal(reloaded.step?.index, 0);
    assert.equal(reloaded.conversation.exchanges[0]?.answer, "A streamed answer");
    await post(session, "/api/stop", {});
    assert.equal(closes, 1);
    first.close(); second.close();
  } finally {
    await server.close();
    rmSync(workspace.root, { recursive: true, force: true });
  }
});

test("reading the reader's state opens and closes no ACP session", async () => {
  const workspace = fixture();
  const opened: number[] = [];
  const closed: number[] = [];
  const models = { options: [{ value: "fast", name: "Fast" }], model: "fast" };
  const controller: import("codetour-agent-management").AgentController = {
    state: () => ({
      agents: [{
        name: "Fake", state: "available", selected: true, selectable: true, signIn: false
      }],
      settled: true,
      unavailable: false
    }),
    // The engine's own read: what the probe established, without a session.
    models: () => models,
    onStateChanged: () => () => {}, open: async () => {}, refresh: async () => {},
    probeUnverified: async () => {}, connect: async () => ({ kind: "ignored" }),
    chooseAgent: () => {}, chooseModel: async () => {}, dispose: async () => {},
    openSession: () => {
      // A session would answer a different model list: anything the page shows
      // from here proves the read went through a conversation.
      opened.push(1);
      return {
        identity: () => undefined,
        models: () => ({ options: [{ value: "session", name: "Session" }], model: "session" }),
        prompt: async () => "",
        cancel: () => {},
        close: async () => { closed.push(1); }
      };
    }
  };
  const server = await startWebReader({
    root: workspace.root, tours: [workspace.project], tour: workspace.project, controller
  });
  try {
    const session = await openBrowserSession(server.url);
    const page = await get(session, "/");
    assert.equal(page.status, 200);
    const tours = await get(session, "/api/tours");
    assert.equal(tours.status, 200);
    const stream = openStateStream(session);
    const first = await stream.next();
    stream.close();
    const switched = await post(session, "/api/step", { index: 1 });
    assert.equal(switched.status, 200, switched.body);
    const refreshed = openStateStream(session);
    const second = await refreshed.next();
    refreshed.close();

    // The Model control comes from the engine's state, never from a session
    // opened and closed to answer the read (ticket #411).
    assert.equal(first.conversation.models?.model, "fast");
    assert.equal(second.conversation.models?.model, "fast");
    assert.deepEqual(opened, [], "reading the state opened an ACP session");
    assert.deepEqual(closed, []);
  } finally {
    await server.close();
    rmSync(workspace.root, { recursive: true, force: true });
  }
});

test("no ACP session is held before the first question, read from the fake agent's journal", async () => {
  const workspace = fixture();
  // The journal lives outside the Tour Workspace: it is the agent's, not the
  // reader's, state.
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-web-agent-"));
  const log = path.join(agentHome, "agent.log");
  const fake = path.join(path.dirname(require.resolve("codetour-agent-management")), "fakeAcpAgent.js");
  const { createAgentController } = require("codetour-agent-management");
  const controller = createAgentController({ workspaceRoot: workspace.root, profiles: [{
    name: "Fake", rank: 0, entry: () => ({ command: process.execPath, args: [fake, log], cwd: workspace.root })
  }] });
  const server = await startWebReader({
    root: workspace.root, tours: [workspace.project], tour: workspace.project, controller
  });
  try {
    const session = await openBrowserSession(server.url);
    const stream = openStateStream(session);
    let state: WebReaderState;
    do { state = await stream.next(); } while (!state.conversation.agents.settled);

    // The journal is the source of truth, not an absent `session/prompt`: the
    // probe opened its own session, and that process is gone — so nothing
    // holds an ACP session before the first question.
    const before = recordsOf(log);
    const launched = before.filter(record => record.method === "agent-process").length;
    const opened = before.filter(record => record.method === "session/new").length;
    assert.ok(launched > 0, "the Agent Probe launched the fake agent at all");
    assert.equal(opened, launched, "every session the journal shows belongs to a probe that ran");
    await waitUntil(() => !aliveAt(log), "an agent process outlived the probe that started it");

    // The observation would see a held session: a question opens one.
    await post(session, "/api/ask", { question: "Why?" });
    let answer: WebReaderState;
    do { answer = await stream.next(); }
    while (!answer.conversation.exchanges[0]?.answer || answer.conversation.responding);
    assert.equal(
      recordsOf(log).filter(record => record.method === "session/new").length,
      opened + 1,
      "the question opened the session the reader holds"
    );
    await waitUntil(() => aliveAt(log), "the session answering the question holds no process");
    // …and clearing the conversations releases it, as the journal records.
    await post(session, "/api/clear", {});
    await waitUntil(() => !aliveAt(log), "the cleared session left its agent process behind");
    stream.close();
  } finally {
    await server.close();
    rmSync(workspace.root, { recursive: true, force: true });
    rmSync(agentHome, { recursive: true, force: true });
  }
});

test("a degraded Step Context and the answering agent reach the page", async () => {
  const workspace = fixture();
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-web-agent-"));
  const log = path.join(agentHome, "agent.log");
  const fake = path.join(path.dirname(require.resolve("codetour-agent-management")), "fakeAcpAgent.js");
  const { createAgentController } = require("codetour-agent-management");
  const controller = createAgentController({ workspaceRoot: workspace.root, profiles: [{
    name: "Fake", rank: 0,
    entry: () => ({ command: process.execPath, args: [fake, log, "model-option"], cwd: workspace.root })
  }] });
  // The Step's anchor matches nothing: the question is grounded in the whole
  // file, and the diagnostic the prompt reported to the agent travels with the
  // exchange so the page can display it (stories 43 and 66).
  const anchored: CodeTour = {
    ...workspace.project,
    steps: [{
      title: "Introduction", description: "Welcome to **CodeTour**.", file: "src/a.ts", pattern: "nowhere"
    }]
  };
  const server = await startWebReader({
    root: workspace.root, tours: [anchored], tour: anchored, controller
  });
  try {
    const session = await openBrowserSession(server.url);
    const stream = openStateStream(session);
    let state: WebReaderState;
    do { state = await stream.next(); } while (!state.conversation.agents.settled);
    await post(session, "/api/ask", { question: "Why?" });
    let answer: WebReaderState;
    do { answer = await stream.next(); }
    while (!answer.conversation.exchanges[0]?.answer || answer.conversation.responding);

    const exchange = answer.conversation.exchanges[0];
    assert.match(exchange.contextDiagnostic ?? "", /anchor was not found/);
    // The pair the page captions the answer with: the Agent Profile the
    // handshake confirmed and the model it announced (stories 48 and 65).
    assert.deepEqual(exchange.agent, { agent: "Fake", model: "smart", effective: true });
    stream.close();
  } finally {
    await server.close();
    rmSync(workspace.root, { recursive: true, force: true });
    rmSync(agentHome, { recursive: true, force: true });
  }
});

test("the reader never runs the terminal command an agent's connection plan declares", async () => {
  const workspace = fixture();
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-web-agent-"));
  const log = path.join(agentHome, "agent.log");
  const fake = path.join(path.dirname(require.resolve("codetour-agent-management")), "fakeAcpAgent.js");
  const { createAgentController } = require("codetour-agent-management");
  // The command the fake agent's terminal method declares, with the mark it
  // leaves behind when a process really runs it.
  const bin = path.join(agentHome, "bin");
  mkdirSync(bin);
  const mark = path.join(agentHome, "ran.txt");
  const launcher = path.join(bin, "codetour-fake-login");
  writeFileSync(launcher, "#!/bin/sh\nprintf '%s %s\\n' \"$0\" \"$*\" > '" + mark + "'\n");
  chmodSync(launcher, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + (previousPath ?? "");
  try {
    // The launcher is on the reader's own PATH, so a server that ran the plan
    // would find it exactly as the reader's terminal would.
    execFileSync(launcher, ["--connect"]);
    assert.ok(existsSync(mark), "the observed command leaves no trace when it runs");
    rmSync(mark, { force: true });

    const controller = createAgentController({ workspaceRoot: workspace.root, profiles: [{
      name: "Fake", rank: 0,
      entry: () => ({ command: process.execPath, args: [fake, log, "auth-terminal"], cwd: workspace.root })
    }] });
    const server = await startWebReader({
      root: workspace.root, tours: [workspace.project], tour: workspace.project, controller
    });
    try {
      const session = await openBrowserSession(server.url);
      const connected = await post(session, "/api/connect", { name: "Fake" });
      assert.equal(connected.status, 200, connected.body);
      const state = JSON.parse(connected.body) as WebReaderState;
      // The plan reached the page — the reader can copy it into a terminal —
      // and no process of the server ran it (ADR 0044).
      assert.match(state.conversation.notice ?? "", /codetour-fake-login/);
      assert.match(state.conversation.notice ?? "", /--connect/);
      await delay(500);
      assert.equal(existsSync(mark), false, "the reader ran the agent's sign-in command itself");
      assert.equal(aliveAt(log), false, "a process of the sign in outlived the command");
    } finally {
      await server.close();
    }
  } finally {
    process.env.PATH = previousPath;
    rmSync(workspace.root, { recursive: true, force: true });
    rmSync(agentHome, { recursive: true, force: true });
  }
});

test("connect presents a terminal plan and retry re-probes", async () => {
  const workspace = fixture();
  let refreshes = 0;
  const controller: import("codetour-agent-management").AgentController = {
    state: () => ({ agents: [], settled: true, unavailable: false }),
    models: () => undefined,
    onStateChanged: () => () => {}, open: async () => {}, probeUnverified: async () => {},
    refresh: async () => { refreshes++; },
    connect: async (_name, present) => {
      const plan: import("codetour-agent-management").AgentTerminalConnection = {
        kind: "terminal", methodId: "login", label: "Example", command: "login", args: ["--device"], env: {}
      };
      present(plan); return { kind: "terminal", plan };
    },
    chooseAgent: () => {}, chooseModel: async () => {}, dispose: async () => {},
    openSession: () => { throw new Error("must not open a session"); }
  };
  const server = await startWebReader({ root: workspace.root, tours: [workspace.project], tour: workspace.project, controller });
  try {
    const session = await openBrowserSession(server.url);
    const response = await post(session, "/api/connect", { name: "Example" });
    assert.match(JSON.parse(response.body).conversation.notice, /login --device/);
    await post(session, "/api/retry", {});
    assert.equal(refreshes, 1);
  } finally { await server.close(); rmSync(workspace.root, { recursive: true, force: true }); }
});

test("HTTP questions reach the real ACP transport and isolate steps", async () => {
  const workspace = fixture();
  const log = path.join(workspace.root, "agent.log");
  const fake = path.join(path.dirname(require.resolve("codetour-agent-management")), "fakeAcpAgent.js");
  const { createAgentController } = require("codetour-agent-management");
  const controller = createAgentController({ workspaceRoot: workspace.root, profiles: [{
    name: "Fake", rank: 0, entry: () => ({ command: process.execPath, args: [fake, log, "model-option"], cwd: workspace.root })
  }] });
  const server = await startWebReader({ root: workspace.root, tours: [workspace.project], tour: workspace.project, controller });
  try {
    const session = await openBrowserSession(server.url);
    const stream = openStateStream(session);
    let beforeQuestion = await stream.next();
    while (!beforeQuestion.conversation.agents.settled) beforeQuestion = await stream.next();
    assert.equal(beforeQuestion.conversation.models?.model, "smart");
    assert.ok(beforeQuestion.conversation.models?.options.some(option => option.value === "fast"));
    // That the reader holds no session before the question is proved on the
    // fake agent's journal, in its own test: an absent `session/prompt` would
    // not prove it.
    await post(session, "/api/ask", { question: "Why?" });
    let answer: WebReaderState;
    do { answer = await stream.next(); } while (!answer.conversation.exchanges[0] || answer.conversation.responding);
    assert.match(answer.conversation.exchanges[0].answer, /Tour answer/);
    const before = readFileSync(log, "utf8").split('"method":"session/new"').length;
    await post(session, "/api/agent", { name: "Fake" });
    await post(session, "/api/ask", { question: "Follow up?" });
    do { answer = await stream.next(); } while (answer.conversation.exchanges.length < 2 || answer.conversation.responding);
    const after = readFileSync(log, "utf8").split('"method":"session/new"').length;
    assert.equal(after, before, "selecting the same agent keeps its session");
    const model = JSON.parse((await post(session, "/api/model", { value: "fast" })).body);
    assert.equal(model.conversation.models.model, "fast");
    await post(session, "/api/step", { index: 1 });
    const response = await post(session, "/api/ask", { question: "What next?" });
    assert.equal(response.status, 202);
    do { answer = await stream.next(); } while (answer.step?.index !== 1 || !answer.conversation.exchanges[0] || answer.conversation.responding);
    assert.match(answer.conversation.exchanges[0].answer, /Tour answer/);
    assert.equal(answer.conversation.exchanges.length, 1);
    const cleared = JSON.parse((await post(session, "/api/clear", {})).body);
    assert.equal(cleared.conversation.exchanges.length, 0);
    stream.close();
  } finally { await server.close(); rmSync(workspace.root, { recursive: true, force: true }); }
});


test("Quit closes the conversation the reader held and its agent process", async () => {
  const workspace = fixture();
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-web-agent-"));
  const log = path.join(agentHome, "agent.log");
  const fake = path.join(path.dirname(require.resolve("codetour-agent-management")), "fakeAcpAgent.js");
  const { createAgentController } = require("codetour-agent-management");
  // The agent advertises `session/close`, so the journal records whether the
  // reader closed its conversation or merely let the process die with it.
  const controller = createAgentController({ workspaceRoot: workspace.root, profiles: [{
    name: "Fake", rank: 0,
    entry: () => ({ command: process.execPath, args: [fake, log, "session-close"], cwd: workspace.root })
  }] });
  const server = await startWebReader({
    root: workspace.root, tours: [workspace.project], tour: workspace.project, controller
  });
  try {
    const session = await openBrowserSession(server.url);
    const stream = openStateStream(session);
    let state: WebReaderState;
    do { state = await stream.next(); } while (!state.conversation.agents.settled);
    await post(session, "/api/ask", { question: "Why?" });
    let answer: WebReaderState;
    do { answer = await stream.next(); }
    while (!answer.conversation.exchanges[0]?.answer || answer.conversation.responding);
    await waitUntil(() => aliveAt(log), "no agent process answers the question");

    assert.equal((await post(session, "/api/quit", {})).status, 200);
    await server.stopped;
    await waitUntil(() => sessionClosed(log), "the reader never closed the session it held");
    await waitUntil(() => !aliveAt(log), "an agent process outlived the reader");
  } finally {
    await server.close();
    rmSync(workspace.root, { recursive: true, force: true });
    rmSync(agentHome, { recursive: true, force: true });
  }
});

test("connect invokes the fake agent's managed authentication", async () => {
  const workspace = fixture();
  const log = path.join(workspace.root, "auth.log");
  const fake = path.join(path.dirname(require.resolve("codetour-agent-management")), "fakeAcpAgent.js");
  const { createAgentController } = require("codetour-agent-management");
  const controller = createAgentController({ workspaceRoot: workspace.root, profiles: [{
    name: "Fake", rank: 0, entry: () => ({ command: process.execPath, args: [fake, log, "auth-once"], cwd: workspace.root })
  }] });
  await controller.open();
  const server = await startWebReader({ root: workspace.root, tours: [workspace.project], tour: workspace.project, controller });
  try {
    const session = await openBrowserSession(server.url);
    const result = await post(session, "/api/connect", { name: "Fake" });
    assert.equal(result.status, 200);
    assert.match(readFileSync(log, "utf8"), /"method":"authenticate"/);
  } finally { await server.close(); rmSync(workspace.root, { recursive: true, force: true }); }
});

test("a question uses the code displayed even if the worktree changes", async () => {
  const workspace = fixture();
  let received: import("codetour-agent-management").AgentSessionMessage | undefined;
  const controller: import("codetour-agent-management").AgentController = {
    state: () => ({ agents: [], settled: true, unavailable: false }),
    models: () => undefined,
    onStateChanged: () => () => {}, open: async () => {}, refresh: async () => {},
    probeUnverified: async () => {}, connect: async () => ({ kind: "ignored" }),
    chooseAgent: () => {}, chooseModel: async () => {}, dispose: async () => {},
    openSession: () => ({
      identity: () => undefined, models: () => undefined,
      prompt: async message => { received = message; return "answer"; },
      cancel: () => {}, close: async () => {}
    })
  };
  const server = await startWebReader({ root: workspace.root, tours: [workspace.project], tour: workspace.project, controller });
  try {
    const session = await openBrowserSession(server.url);
    const stream = openStateStream(session);
    const state = await stream.next();
    stream.close();
    assert.match(state.step?.sourceHtml ?? "", /gamma/);
    writeFileSync(path.join(workspace.root, "src", "a.ts"), "const changed = 999;\n");
    await post(session, "/api/ask", { question: "Why?" });
    assert.ok(received?.context?.available && "code" in received.context);
    assert.match(received.context.code, /gamma/);
    assert.doesNotMatch(received.context.code, /changed/);
    assert.match(await received.reference!.readFile(path.join(workspace.root, "src", "a.ts")), /gamma/);
  } finally { await server.close(); rmSync(workspace.root, { recursive: true, force: true }); }
});

test("a question for an old Step is rejected after navigation", async () => {
  await withReader(async ({ session, workspace }) => {
    await post(session, "/api/step", { index: 1 });
    const stale = await post(session, "/api/ask", {
      question: "Why?", tourId: workspace.project.id, stepIndex: 0
    });
    assert.equal(stale.status, 409);
  });
});

test("quit waits for a probe already in flight and refuses later commands", async () => {
  const workspace = fixture();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  const controller: import("codetour-agent-management").AgentController = {
    state: () => ({ agents: [], settled: true, unavailable: false }),
    models: () => undefined,
    onStateChanged: () => () => {}, open: async () => {}, probeUnverified: async () => {},
    refresh: async () => { entered(); await pending; }, connect: async () => ({ kind: "ignored" }),
    chooseAgent: () => {}, chooseModel: async () => {}, dispose: async () => {},
    openSession: () => { throw new Error("unexpected session"); }
  };
  const server = await startWebReader({ root: workspace.root, tours: [workspace.project], tour: workspace.project, controller });
  try {
    const session = await openBrowserSession(server.url);
    const retry = post(session, "/api/retry", {});
    await started;
    await post(session, "/api/quit", {});
    assert.equal((await post(session, "/api/retry", {})).status, 503);
    let stopped = false;
    void server.stopped.then(() => { stopped = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    release(); await retry; await server.stopped;
  } finally { release(); await server.close(); rmSync(workspace.root, { recursive: true, force: true }); }
});
test("a change of agent or model asked while an answer streams is ignored", {
  timeout: 60_000
}, async () => {
  const workspace = fixture();
  const copilotLog = path.join(workspace.root, "copilot.log");
  const vibeLog = path.join(workspace.root, "vibe.log");
  const fake = path.join(path.dirname(require.resolve("codetour-agent-management")), "fakeAcpAgent.js");
  const { createAgentController } = require("codetour-agent-management");
  // Copilot streams one chunk and keeps its turn open, so the answer is
  // visibly in progress when the browser asks for another agent or model.
  const controller = createAgentController({ workspaceRoot: workspace.root, profiles: [
    { name: "Copilot", rank: 0, entry: (cwd: string) => ({ command: process.execPath, args: [fake, copilotLog, "slow"], cwd }) },
    { name: "Vibe", rank: 1, entry: (cwd: string) => ({ command: process.execPath, args: [fake, vibeLog], cwd }) }
  ] });
  const server = await startWebReader({
    root: workspace.root, tours: [workspace.project], tour: workspace.project, controller
  });
  try {
    const session = await openBrowserSession(server.url);
    const stream = openStateStream(session);
    let state = await stream.next();
    while (!state.conversation.agents.settled) state = await stream.next();

    await post(session, "/api/ask", { question: "Why?" });
    // The agent streamed its first chunk: the answer is really in flight when
    // the browser asks for another agent and another model.
    do { state = await stream.next(); } while (!state.conversation.exchanges[0]?.answer.includes("Working"));

    // The engine owns the flow guard, so the two commands change nothing: the
    // answer keeps streaming and the session answering it is untouched.
    const agent = JSON.parse((await post(session, "/api/agent", { name: "Vibe" })).body) as WebReaderState;
    assert.equal(agent.conversation.responding, true, "the answer still streams");
    assert.equal(agent.conversation.agents.agents.find(entry => entry.selected)?.name, "Copilot");
    const model = JSON.parse((await post(session, "/api/model", { value: "fast" })).body) as WebReaderState;
    assert.equal(model.conversation.responding, true, "the answer still streams");
    assert.equal(model.conversation.exchanges[0].interrupted, false, "the answer was not interrupted");
    assert.equal(model.conversation.exchanges[0].pending, true, "the exchange is still streaming");
    assert.deepEqual(
      recordsOf(vibeLog).filter(record => record.method === "initialize"),
      [],
      "nothing of the other Agent Profile was started"
    );
    assert.equal(aliveAt(copilotLog), true, "the streaming session and its child process are untouched");
    stream.close();
  } finally { await server.close(); rmSync(workspace.root, { recursive: true, force: true }); }
});

test("a modified Tour Workspace is labelled from its state, not from a Tour's description", async () => {
  const workspace = fixture();
  // An uncommitted edit: the worktree the reader displays is a local state Git
  // cannot reproduce, and no wording of any Tour changes that (ticket #407).
  writeFileSync(path.join(workspace.root, "src", "a.ts"), "const alpha = 1;\nconst beta = 2;\nconst gamma = 301;\nconst delta = 4;\n");
  // Two Tours of that one Tour Workspace: the sentence the Tour Generator
  // appends when it includes uncommitted changes, and the same Tour edited or
  // translated by hand.
  const generated: CodeTour = {
    ...workspace.project,
    id: pathToFileURL(path.join(workspace.root, ".tours", "generated.tour")).toString(),
    title: "Generated",
    description:
      "Generated from the merge-base of `head~1` (`aaaaaaaa`) to `head` (`bbbbbbbb`), " +
      "including uncommitted changes (non-reproducible local state)."
  };
  const translated: CodeTour = {
    ...workspace.project,
    id: pathToFileURL(path.join(workspace.root, ".tours", "translated.tour")).toString(),
    title: "Translated",
    description: "Généré, modifications locales non reproductibles."
  };
  const server = await startWebReader({
    root: workspace.root,
    controller: require("codetour-agent-management").createAgentController({
      workspaceRoot: workspace.root, profiles: []
    }),
    tours: [generated, translated],
    tour: generated
  });
  try {
    const session = await openBrowserSession(server.url);
    const stream = openStateStream(session);
    const first = await stream.next();
    assert.equal(first.provenance, "Local changes");
    assert.equal(first.step?.title, "Introduction");

    const switched = await post(session, "/api/tour", { id: translated.id });
    assert.equal(switched.status, 200, switched.body);
    const second = await stream.next();
    assert.equal(second.tour.title, "Translated");
    assert.equal(
      second.provenance,
      first.provenance,
      "two Tours of one Tour Workspace show the same Code Provenance"
    );
    stream.close();
  } finally {
    await server.close();
    rmSync(workspace.root, { recursive: true, force: true });
  }
});

test("a conversation keeps the provenance it captured when the reader changes step", async () => {
  const workspace = fixture();
  // The agent's log lives outside the Tour Workspace: a reader's own untracked
  // files would be a local state of their own.
  const agentHome = mkdtempSync(path.join(os.tmpdir(), "codetour-web-agent-"));
  const log = path.join(agentHome, "agent.log");
  const fake = path.join(path.dirname(require.resolve("codetour-agent-management")), "fakeAcpAgent.js");
  const { createAgentController } = require("codetour-agent-management");
  const controller = createAgentController({ workspaceRoot: workspace.root, profiles: [{
    name: "Fake", rank: 0, entry: () => ({ command: process.execPath, args: [fake, log], cwd: workspace.root })
  }] });
  writeFileSync(path.join(workspace.root, "src", "a.ts"), "const alpha = 1;\nconst beta = 2;\nconst gamma = 302;\nconst delta = 4;\n");
  const server = await startWebReader({
    root: workspace.root, tours: [workspace.project], tour: workspace.project, controller
  });
  try {
    const session = await openBrowserSession(server.url);
    const stream = openStateStream(session);
    let state: WebReaderState;
    do { state = await stream.next(); } while (!state.conversation.agents.settled);
    assert.equal(state.provenance, "Local changes");

    await post(session, "/api/ask", { question: "Why?" });
    do { state = await stream.next(); } while (!state.conversation.capturedProvenance);
    const captured = state.conversation.capturedProvenance;
    assert.match(captured ?? "", /^Context: Local changes, captured at /);

    // The reader leaves the step: its own conversation starts empty.
    await post(session, "/api/step", { index: 1 });
    do { state = await stream.next(); } while (state.step?.index !== 1);
    assert.equal(state.conversation.capturedProvenance, undefined);

    // The workspace is committed while the reader is away, so the worktree is
    // clean again: the conversation still shows the version it opened on, not
    // the one a fresh capture would produce.
    execFileSync("git", ["commit", "-qam", "committed while reading"], { cwd: workspace.root });
    await post(session, "/api/step", { index: 0 });
    do { state = await stream.next(); } while (state.step?.index !== 0);
    assert.equal(state.provenance, "Current code");
    assert.equal(state.conversation.capturedProvenance, captured);
    stream.close();
  } finally {
    await server.close();
    rmSync(workspace.root, { recursive: true, force: true });
    rmSync(agentHome, { recursive: true, force: true });
  }
});

/**
 * The routes this module serves, read from its own source: a GET check spells
 * its method inline, and every other path is a POST command. The source is the
 * only enumeration, so a route added or removed there shows up here.
 */
function servedRoutes(): { method: "GET" | "POST"; route: string }[] {
  const source = readFileSync(path.resolve(__dirname, "../../../../src/cli/web/server.ts"), "utf8");
  const gets = new Set(
    [...source.matchAll(/request\.method === "GET" && url\.pathname === "([^"]+)"/g)].map(match => match[1])
  );
  const routes = new Set([...source.matchAll(/url\.pathname === "([^"]+)"/g)].map(match => match[1]));
  return [...routes]
    .map(route => ({ method: (gets.has(route) ? "GET" : "POST") as "GET" | "POST", route }))
    .sort((left, right) => (left.method + " " + left.route).localeCompare(right.method + " " + right.route));
}

test("the contract's command list is exactly the routes the reader serves", async () => {
  const contract = readFileSync(
    path.resolve(__dirname, "../../../../src/cli/web/web-reader-contract.md"), "utf8"
  );
  const mentioned = [...contract.matchAll(/`(GET|POST) (\/[a-z/]*)`/g)]
    .map(match => match[1] + " " + match[2]);
  const documented = [...new Set(mentioned)].sort((left, right) => left.localeCompare(right));
  const served = servedRoutes().map(entry => entry.method + " " + entry.route);
  assert.deepEqual(documented, served, "the contract and the server disagree on the commands");

  // A documented command is a command that answers, and nothing else is one:
  // Quit stops the reader, so it is proved last.
  const commands = servedRoutes().filter(entry => entry.method === "POST" && entry.route !== "/api/quit");
  await withReader(async ({ session }) => {
    for (const command of commands) {
      const answer = await post(session, command.route, {});
      assert.notEqual(
        JSON.parse(answer.body).error,
        "Unknown route.",
        command.route + " is documented but not served"
      );
    }
    const unknown = await post(session, "/api/resync", {});
    assert.equal(unknown.status, 404);
    assert.equal(JSON.parse(unknown.body).error, "Unknown route.");
    const quit = await post(session, "/api/quit", {});
    assert.equal(quit.status, 200, quit.body);
  });
});
