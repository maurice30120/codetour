/**
 * `codetour mcp-app serve`: the MCP Apps reader a Host launches (ticket #471).
 *
 * Two explicit local transports, mirroring `codetour acp serve`:
 *
 * - `--stdio` speaks the Model Context Protocol on stdin and stdout, the wire
 *   a stdio Host such as VS Code uses. Standard output is the wire: every
 *   diagnostic goes to standard error, because one stray line closes the
 *   Host's connection.
 * - `--http` serves Streamable HTTP on the IPv4 loopback interface only, the
 *   wire the official basic-host uses. No public interface is ever bound, and
 *   this module offers no way to name one.
 *
 * The command ends when the Host closes the channel (stdio) or stops the
 * process (http). Nothing is served before a transport is explicitly chosen,
 * and nothing registers this server with any agent automatically: a Host
 * starts it by running the command, and only then.
 */
import * as fs from "node:fs";
import type { Server } from "node:http";
import * as path from "node:path";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as cors from "cors";
import { ACP_AGENT_CHILD_ENV } from "codetour-agent-management";
import { createCodeTourAppServer, defaultAppConversation, type CodeTourAppServerOptions } from "./server";
import type { McpAppConversation } from "./conversation";

/** The only interface the HTTP transport ever binds: IPv4 loopback. */
export const MCP_APP_LOOPBACK_HOST = "127.0.0.1";

/** The port `--http` uses when neither `--port` nor `PORT` names one. */
export const MCP_APP_DEFAULT_PORT = 3001;

export interface McpAppServeOptions extends CodeTourAppServerOptions {
  transport: "stdio" | "http";
  port?: number;
}

/**
 * The loopback HTTP server: one stateless MCP endpoint at /mcp, a fresh
 * server per request, exactly as the experiment's transport does. The bind
 * host is fixed to the loopback interface — there is no public-server option.
 */
export function startMcpAppHttpServer(
  options: CodeTourAppServerOptions & { port: number }
): Server {
  const app = createMcpExpressApp({ host: MCP_APP_LOOPBACK_HOST });
  app.use(cors({ origin: ["http://localhost:8080", "http://127.0.0.1:8080"] }));
  app.all("/mcp", async (req, res) => {
    const server = createCodeTourAppServer(options);
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (cause) {
      console.error("CodeTour MCP error:", cause);
      if (!res.headersSent) res.status(500).json({
        jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null
      });
    }
  });
  return app.listen(options.port, MCP_APP_LOOPBACK_HOST);
}

/** Serves the reader on the chosen transport until the Host lets go. */
export async function runMcpAppServe(options: McpAppServeOptions): Promise<number> {
  // The conversation composition is held above the per-request servers, like
  // the reading-session authority (ticket #465).
  const conversation: McpAppConversation = options.conversation ?? defaultAppConversation();
  if (options.transport === "stdio") {
    const server = createCodeTourAppServer({ ...options, conversation });
    // Fired when the Host closes its end of the pipe (stdin reaches EOF); the
    // transport closes itself and the server with it.
    const closed = new Promise<void>(resolve => {
      server.server.onclose = () => resolve();
    });
    await server.connect(new StdioServerTransport());
    await closed;
    // The channel is closed, so no reader is left to answer: every agent the
    // conversation started is released instead of outliving the reader.
    await conversation.dispose();
    return 0;
  }
  const server = startMcpAppHttpServer({
    port: options.port ?? MCP_APP_DEFAULT_PORT,
    loadReaderHtml: options.loadReaderHtml,
    readingSessions: options.readingSessions,
    conversation
  });
  // Serves until the process is stopped; a close arrives only from outside.
  await new Promise<void>(resolve => server.once("close", () => resolve()));
  await conversation.dispose();
  return 0;
}

/** The `--stdio` / `--http` / `--port` flags of `codetour mcp-app serve`. */
export interface McpAppServeCommandOptions {
  stdio?: boolean;
  http?: boolean;
  port?: string;
}

/**
 * Validates the command line and serves. Exactly one transport is required —
 * a Host never gets an ambient server — and the HTTP port must be a valid TCP
 * port. The single-file UI ships next to the CLI bundle (dist/mcp-app.html),
 * so an installed archive needs no development checkout.
 *
 * The command refuses to start when it inherits the ACP-agent child marker
 * (spec #457 follow-up to #461, defense in depth): every ACP agent CodeTour
 * launches carries that marker, so a reader server that inherited it was
 * discovered and spawned by the agent itself — never by a Host. The refusal
 * is total and name-independent: whatever the agent registered the server
 * under, and whichever agent discovered the workspace configuration, no tool
 * is registered and no transport is bound. A Host's own launch carries no
 * marker and serves normally; the refusal fails closed on the marker's mere
 * presence, whatever its value.
 */
export async function runMcpAppServeCommand(options: McpAppServeCommandOptions): Promise<number> {
  if (process.env[ACP_AGENT_CHILD_ENV] !== undefined) {
    throw new Error(
      `Refusing to serve the CodeTour MCP App: ${ACP_AGENT_CHILD_ENV} is set, so this process was` +
      ` launched by an ACP agent CodeTour started, not by a Host. A recursively discovered reader` +
      ` server stays inert; a Host launches this command without the marker.`
    );
  }
  if (options.stdio && options.http) {
    throw new Error("Choose exactly one local transport: --stdio or --http.");
  }
  if (!options.stdio && !options.http) {
    throw new Error("Select an explicit local transport: --stdio or --http.");
  }
  const loadReaderHtml = () => fs.promises.readFile(path.join(__dirname, "mcp-app.html"), "utf8");
  if (options.stdio) {
    return runMcpAppServe({ transport: "stdio", loadReaderHtml });
  }
  const port = options.port !== undefined
    ? Number(options.port)
    : Number(process.env.PORT ?? MCP_APP_DEFAULT_PORT);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be a valid TCP port");
  }
  return runMcpAppServe({ transport: "http", port, loadReaderHtml });
}
