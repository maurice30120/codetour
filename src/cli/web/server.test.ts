import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { CodeTour } from "../../store";
import { displayedCodeProvenance } from "../../core/codeProvenance";
import { freezeReadonlyTourRefs } from "../stepContext";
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

interface Session {
  origin: string;
  cookie: string;
}

interface Exchange {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** Drives a real request through `node:http` so a test can forge any header. */
function exchange(
  origin: string,
  route: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<Exchange> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(new URL(route, origin), {
      method: options.method ?? "GET",
      headers: options.headers
    }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk as Buffer));
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString("utf8")
      }));
    });
    request.on("error", reject);
    if (options.body) request.write(options.body);
    request.end();
  });
}

/** Exchanges the URL token for the session cookie, the way the page does. */
async function openBrowserSession(server: WebReaderServer): Promise<Session> {
  const url = new URL(server.url);
  const page = await exchange(url.origin, "/?token=" + url.searchParams.get("token"));
  assert.equal(page.status, 303, page.body);
  const setCookie = String(page.headers["set-cookie"] ?? "");
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.equal(page.headers.location, "/");
  return { origin: url.origin, cookie: setCookie.split(";")[0] };
}

function get(session: Session, route: string, headers: Record<string, string> = {}) {
  return exchange(session.origin, route, {
    headers: { Cookie: session.cookie, ...headers }
  });
}

function post(session: Session, route: string, body: unknown, headers: Record<string, string> = {}) {
  return exchange(session.origin, route, {
    method: "POST",
    headers: {
      Cookie: session.cookie,
      Origin: session.origin,
      "Content-Type": "application/json",
      ...headers
    },
    body: JSON.stringify(body)
  });
}

interface StateStream {
  next(): Promise<WebReaderState>;
  ended: Promise<void>;
  close(): void;
}

/** One SSE stream per tab: every frame carries the whole reader state. */
function openStream(session: Session): StateStream {
  const queue: WebReaderState[] = [];
  const waiters: ((state: WebReaderState) => void)[] = [];
  let resolveEnded!: () => void;
  const ended = new Promise<void>(resolve => {
    resolveEnded = resolve;
  });
  const request = httpRequest(new URL("/events", session.origin), {
    headers: { Cookie: session.cookie, Accept: "text/event-stream" }
  }, response => {
    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers["content-type"]), /text\/event-stream/);
    response.setEncoding("utf8");
    let pending = "";
    response.on("data", chunk => {
      pending += chunk;
      let boundary = pending.indexOf("\n\n");
      while (boundary >= 0) {
        const frame = pending.slice(0, boundary);
        pending = pending.slice(boundary + 2);
        const data = frame.split("\n")
          .filter(line => line.startsWith("data: "))
          .map(line => line.slice("data: ".length))
          .join("\n");
        if (data) {
          const state = JSON.parse(data) as WebReaderState;
          const waiter = waiters.shift();
          if (waiter) waiter(state); else queue.push(state);
        }
        boundary = pending.indexOf("\n\n");
      }
    });
    response.on("end", resolveEnded);
    response.on("close", resolveEnded);
  });
  request.on("error", () => resolveEnded());
  request.end();
  return {
    next() {
      return queue.length > 0
        ? Promise.resolve(queue.shift()!)
        : new Promise<WebReaderState>(resolve => waiters.push(resolve));
    },
    ended,
    close: () => request.destroy()
  };
}

/** A real server on a real Git worktree, with one browser already signed in. */
async function withReader(
  body: (context: { server: WebReaderServer; session: Session; workspace: Workspace }) => Promise<void>
): Promise<void> {
  const workspace = fixture();
  const server = await startWebReader({
    root: workspace.root,
    tours: [workspace.project, workspace.changes],
    tour: workspace.project
  });
  try {
    await body({ server, session: await openBrowserSession(server), workspace });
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

    const stream = openStream(session);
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

test("the displayed code, diff and Code Provenance are the shared resolver's", async () => {
  await withReader(async ({ session, workspace }) => {
    const stream = openStream(session);
    const project = await stream.next();
    // A code Step carries the ±5-line window with its line numbers, the file
    // label, and the provenance label every reader derives.
    assert.match(project.step?.sourceHtml ?? "", /Read-only source/);
    assert.match(project.step?.sourceHtml ?? "", /<h2>src\/a\.ts<\/h2>/);
    // The Project Tour reads the worktree, so the Step shows its current line.
    assert.match(project.step?.sourceHtml ?? "", /    3  const gamma = 300;/);
    assert.equal(
      project.provenance,
      displayedCodeProvenance(workspace.project, { refs: freezeReadonlyTourRefs(workspace.root, workspace.project) })
    );

    const switched = await post(session, "/api/tour", { id: workspace.changes.id });
    assert.equal(switched.status, 200, switched.body);
    const changes = await stream.next();
    assert.equal(changes.tour.title, "Changes");
    // Git's authoritative unified diff, tinted row by row.
    assert.match(changes.step?.sourceHtml ?? "", /diff-line diff-add/);
    assert.match(changes.step?.sourceHtml ?? "", /diff-line diff-remove/);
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
    const first = openStream(session);
    const second = openStream(session);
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
    const refreshed = openStream(session);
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
    const stream = openStream(session);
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
    const server = await startWebReader({ root: workspace.root, tours: [tour], tour });
    try {
      const session = await openBrowserSession(server);
      const stream = openStream(session);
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

test("Quit stops the reader and releases every open stream", async () => {
  await withReader(async ({ server, session }) => {
    const stream = openStream(session);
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
