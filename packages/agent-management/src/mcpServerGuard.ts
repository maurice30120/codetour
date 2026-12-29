import type * as acp from "@agentclientprotocol/sdk";

/**
 * The graphical CodeTour reader server must never reach an ACP agent's tool
 * catalogue (ticket #461, spec #457 decision 3): its catalogue, lists,
 * descriptions, code, diffs and diagrams stay on the Host and View side while
 * reading. This module is the one owner of that server's identity and of the
 * filter applied to every MCP server configuration CodeTour relays to an ACP
 * agent over `session/new`.
 *
 * The package stays host- and transport-free (test/noHostImports.test.ts): the
 * guard reads only the ACP `McpServer` configuration shape.
 */

/**
 * The canonical name under which a Host registers the graphical CodeTour MCP
 * App reader server — the name documented in `experiments/mcp-apps/VSCODE.md`
 * and the one that appears in the ACP `mcpServers` configurations a Host
 * relays. Matching is case-insensitive.
 *
 * Honest limit: a Host that registers the same reader server under a
 * different, user-chosen name bypasses this name match. The server's app-only
 * tool visibility (`_meta.ui.visibility: ["app"]`, ticket #460) remains the
 * primary defense; this filter is defense-in-depth at the ACP relay seam.
 */
export const CODETOUR_GRAPHICAL_MCP_SERVER_NAME = "codetourApp";

/** True when the configuration names the graphical CodeTour reader server. */
export function isGraphicalCodeTourMcpServer(server: acp.McpServer): boolean {
  return (
    typeof server.name === "string" &&
    server.name.trim().toLowerCase() === CODETOUR_GRAPHICAL_MCP_SERVER_NAME.toLowerCase()
  );
}

/**
 * The configuration to relay to an ACP agent: every server except the
 * graphical CodeTour reader. Other servers are preserved by reference and in
 * order — excluding the reader never removes or rewrites them. An absent
 * configuration relays nothing.
 */
export function excludeGraphicalMcpServers(
  servers: readonly acp.McpServer[] | undefined
): acp.McpServer[] {
  return (servers ?? []).filter(server => !isGraphicalCodeTourMcpServer(server));
}
