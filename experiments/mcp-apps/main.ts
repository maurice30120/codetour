/**
 * #457: local-only MCP transport, used by the official basic-host over HTTP
 * or by stdio-capable hosts. The MCP App itself has no Zed-specific code.
 */
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import cors from "cors";
import { createCodeTourAppServer } from "./server";

if (process.argv.includes("--stdio")) {
  await createCodeTourAppServer().connect(new StdioServerTransport());
} else if (process.argv.includes("--http")) {
  const port = Number(process.env.PORT ?? "3001");
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be a valid TCP port");
  }
  const app = createMcpExpressApp({ host: "127.0.0.1" });
  app.use(cors({ origin: ["http://localhost:8080", "http://127.0.0.1:8080"] }));
  app.all("/mcp", async (req, res) => {
    const server = createCodeTourAppServer();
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
  app.listen(port, "127.0.0.1", () => {
    console.error("CodeTour MCP Apps listening at http://127.0.0.1:" + port + "/mcp");
  });
} else {
  throw new Error("Select an explicit local transport: --stdio or --http.");
}
