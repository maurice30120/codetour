import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

/**
 * Builds the single-file MCP App UI into the CLI bundle directory: the
 * shipped `codetour mcp-app serve` reads dist/mcp-app.html next to
 * dist/cli.js, so an installed archive needs no development checkout
 * (ticket #471). The experiment's own vite config builds these same sources
 * into experiments/mcp-apps/dist for the development harness.
 *
 * This config is a vite entry, not part of the CommonJS build: the root
 * tsconfig excludes it (it uses import.meta).
 */
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  resolve: {
    alias: [{
      // The package index also exports Node agent/process modules. The View
      // needs only comparison identity, so use its existing pure source module
      // directly: one owner for path semantics, no server stack in the bundle.
      find: /^codetour-agent-management$/,
      replacement: fileURLToPath(new URL("../../../packages/agent-management/src/comparisonIdentity.ts", import.meta.url))
    }]
  },
  plugins: [viteSingleFile()],
  build: {
    // dist/ also holds the webpack bundles: never empty it.
    outDir: fileURLToPath(new URL("../../../dist", import.meta.url)),
    emptyOutDir: false,
    rollupOptions: { input: fileURLToPath(new URL("./mcp-app.html", import.meta.url)) }
  }
});
