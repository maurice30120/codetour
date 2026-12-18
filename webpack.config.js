const path = require("path");
const webpack = require("webpack");

const RESVG_EXTERNAL = "commonjs ./resvg-runtime/resvg-js";

// Optional native accelerators of ws/jsdom. They are always required inside
// try/catch, so the runtime require fails cleanly when they are not installed
// (VSIX ships no node_modules) and the JS fallbacks take over.
const OPTIONAL_NATIVE_EXTERNALS = {
  canvas: "commonjs canvas",
  bufferutil: "commonjs bufferutil",
  "utf-8-validate": "commonjs utf-8-validate"
};

const config = {
  entry: "./src/extension.ts",
  devtool: "source-map",
  externals: {
    vscode: "commonjs vscode",
    child_process: "commonjs child_process",
    util: "commonjs util",
    "@resvg/resvg-js": RESVG_EXTERNAL,
    "@b9g/termdom": "commonjs @b9g/termdom",
    ...OPTIONAL_NATIVE_EXTERNALS
  },
  resolve: {
    extensions: [".ts", ".js", ".json"],
    alias: {
      "codetour-workspace-identity": path.resolve(__dirname, "packages/workspace-identity/index.js"),
      // The ACP agent stack is shared by the extension and the CLI, so both
      // bundles resolve it from the package's own build output.
      "codetour-agent-management": path.resolve(
        __dirname,
        "packages/agent-management/dist/src/index.js"
      ),
      "codetour-description-renderer": path.resolve(
        __dirname,
        "packages/description-renderer/dist/src/index.js"
      ),
      // The creation rules are shared by the extension's caller and the CLI
      // subcommands, so both bundles resolve them from the same build output.
      "codetour-tour-generation": path.resolve(
        __dirname,
        "packages/tour-generation/dist/src/index.js"
      )
    }
  },
  node: {
    __filename: false,
    __dirname: false
  },
  module: {
    rules: [
      {
        test: /\.ts$/,
        exclude: /node_modules/,
        use: [
          {
            loader: "ts-loader"
          }
        ]
      }
    ]
  },
  plugins: [
    new webpack.SourceMapDevToolPlugin({
      test: /\.ts$/,
      noSources: false,
      module: true,
      columns: true
    })
  ]
};

const nodeConfig = {
  ...config,
  target: 'node',
  output: {
    path: path.resolve(__dirname, 'dist'),
    filename: 'extension-node.js',
    libraryTarget: "commonjs2",
    devtoolModuleFilenameTemplate: "../[resource-path]",
  },
  plugins: [
    ...config.plugins,
    new webpack.optimize.LimitChunkCountPlugin({ maxChunks: 1 })
  ]
};

const cliConfig = {
  ...nodeConfig,
  entry: "./src/cli/index.ts",
  output: { ...nodeConfig.output, filename: "cli.js" },
  externals: {
    ...nodeConfig.externals,
    // markdown-it (through the shared renderer) requires the deprecated
    // `punycode` core module, which prints a DeprecationWarning on every
    // start. Point the external at the userland package (tracked as a
    // standalone dependency closure, like @b9g/termdom) so the reader and the
    // creation commands write nothing to stderr.
    punycode: "commonjs punycode/"
  },
  plugins: [
    ...nodeConfig.plugins,
    // `codetour --version` reports the release the standalone CLI was built from.
    new webpack.DefinePlugin({ CODETOUR_VERSION: JSON.stringify(require("./package.json").version) }),
    new webpack.BannerPlugin({ banner: "#!/usr/bin/env node", raw: true, entryOnly: true })
  ]
};

module.exports = [nodeConfig, cliConfig];
