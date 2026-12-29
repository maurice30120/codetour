/**
 * #457 development harness: the production MCP App server
 * (src/cli/mcpApp/server.ts) serving the UI bundle this experiment's own
 * build produces. The shipped CLI entry (`codetour mcp-app serve`, ticket
 * #471) serves the same production server with the bundle that ships in
 * dist/ — one server, two entry points, no parallel reader.
 *
 * The reading-session authority (ticket #464) lives in the production server
 * and src/cli/readingSession.ts; this harness only injects how the UI bundle
 * is loaded and, for the cross-interface suite, an optional shared manager.
 */
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  createCodeTourAppServer as createProductionCodeTourAppServer,
  type CodeTourAppServerOptions
} from "../../src/cli/mcpApp/server";

const HTML_FILE = fileURLToPath(new URL("./dist/mcp-app.html", import.meta.url));

export function createCodeTourAppServer(
  options: Pick<CodeTourAppServerOptions, "readingSessions" | "conversation" | "reviewComments"> = {}
) {
  return createProductionCodeTourAppServer({
    loadReaderHtml: () => fs.readFile(HTML_FILE, "utf8"),
    ...options
  });
}
