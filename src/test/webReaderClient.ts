import { request as httpRequest } from "node:http";
import type { WebReaderState } from "../cli/web/server";

/**
 * The browser half of the web reader's HTTP/SSE contract, for tests that
 * drive a real server: the token exchange, the session cookie, the JSON
 * commands, and one SSE stream per tab. Nothing is mocked: every call is a
 * socket to the server under test.
 */

export interface WebReaderSession {
  origin: string;
  cookie: string;
}

export interface WebReaderExchange {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** Drives one request through `node:http` so a test can forge any header. */
export function exchange(
  origin: string,
  route: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<WebReaderExchange> {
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

/** Exchanges the token of the opened URL for the session cookie. */
export async function openBrowserSession(url: string): Promise<WebReaderSession> {
  const opened = new URL(url);
  const page = await exchange(opened.origin, "/?token=" + opened.searchParams.get("token"));
  if (page.status !== 303) throw new Error("the token exchange answered " + page.status + ": " + page.body);
  const setCookie = String(page.headers["set-cookie"] ?? "");
  if (!/HttpOnly/.test(setCookie) || !/SameSite=Strict/.test(setCookie)) {
    throw new Error("the session cookie is not HttpOnly and SameSite=Strict: " + setCookie);
  }
  if (page.headers.location !== "/") {
    throw new Error("the token exchange did not redirect to /: " + page.headers.location);
  }
  return { origin: opened.origin, cookie: setCookie.split(";")[0] };
}

export function get(
  session: WebReaderSession,
  route: string,
  headers: Record<string, string> = {}
): Promise<WebReaderExchange> {
  return exchange(session.origin, route, { headers: { Cookie: session.cookie, ...headers } });
}

export function post(
  session: WebReaderSession,
  route: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<WebReaderExchange> {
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

export interface WebReaderStream {
  /** The next pushed state; frames are not dropped between calls. */
  next(): Promise<WebReaderState>;
  /** Resolves when the server ends the stream. */
  ended: Promise<void>;
  close(): void;
}

/**
 * One SSE stream per tab: every frame carries the whole reader state. An
 * observer sees each frame as it arrives, so a test can record everything a
 * tab was shown instead of racing the queue `next()` drains.
 */
export function openStateStream(
  session: WebReaderSession,
  observe?: (state: WebReaderState) => void
): WebReaderStream {
  const queue: WebReaderState[] = [];
  const waiters: ((state: WebReaderState) => void)[] = [];
  let resolveEnded!: () => void;
  const ended = new Promise<void>(resolve => {
    resolveEnded = resolve;
  });
  const request = httpRequest(new URL("/events", session.origin), {
    headers: { Cookie: session.cookie, Accept: "text/event-stream" }
  }, response => {
    if (response.statusCode !== 200) {
      resolveEnded();
      return;
    }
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
          observe?.(state);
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
