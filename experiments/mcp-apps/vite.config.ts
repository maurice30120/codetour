import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import { viteSingleFile } from "vite-plugin-singlefile";

// The UI sources are the production ones (src/cli/mcpApp/, ticket #471); this
// config only rebuilds them into the experiment's own dist/ for the
// development harness. The root build (`npm run build:mcp-app-ui`) produces
// the shipped dist/mcp-app.html from the same sources. The vite root is the
// production directory so the HTML entry sits inside it; only the output
// lands in the experiment.
export default defineConfig({
  root: fileURLToPath(new URL("../../src/cli/mcpApp", import.meta.url)),
  resolve: {
    alias: [{
      // Keep the production import unchanged, but resolve its package index to
      // the existing pure comparison-identity source for this UI-only build.
      find: /^codetour-agent-management$/,
      replacement: fileURLToPath(new URL("../../packages/agent-management/src/comparisonIdentity.ts", import.meta.url))
    }]
  },
  plugins: [viteSingleFile()],
  build: {
    outDir: fileURLToPath(new URL("./dist", import.meta.url)),
    emptyOutDir: true,
    rollupOptions: { input: fileURLToPath(new URL("../../src/cli/mcpApp/mcp-app.html", import.meta.url)) }
  }
});
