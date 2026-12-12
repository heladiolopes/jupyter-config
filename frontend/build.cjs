const fs = require("node:fs");
const path = require("node:path");
const webpack = require("webpack");
const pkg = require("./package.json");

const output = path.resolve(__dirname, "..", "_extensions", pkg.name);
const provided = [
  "@codemirror/language",
  "@codemirror/state",
  "@codemirror/view",
  "@jupyterlab/apputils",
  "@jupyterlab/application",
  "@jupyterlab/codemirror",
  "@jupyterlab/notebook",
  "@jupyterlab/lsp",
  "@jupyterlab/statusbar",
  "@lumino/widgets",
  "@lezer/common",
  "@replit/codemirror-vim",
];
const shared = Object.fromEntries(provided.map(name => [name, {
  import: false,
  requiredVersion: false,
  singleton: true,
}]));

webpack({
  context: __dirname,
  mode: "production",
  entry: {},
  output: {
    path: output,
    filename: "static/[name].[contenthash].js",
    chunkFilename: "static/[id].[contenthash].js",
    publicPath: "auto",
    clean: true,
    uniqueName: pkg.name,
  },
  performance: { hints: false },
  plugins: [new webpack.container.ModuleFederationPlugin({
    name: pkg.name,
    library: { type: "var", name: ["_JUPYTERLAB", pkg.name] },
    filename: "static/remoteEntry.[contenthash].js",
    exposes: { "./extension": "./src/index.js" },
    shared,
  })],
}, (error, stats) => {
  if (error || stats.hasErrors()) {
    console.error(error || stats.toString({ colors: true, all: false, errors: true }));
    process.exitCode = 1;
    return;
  }
  const { name, version, description, dependencies } = pkg;
  const entry = stats.compilation.entrypoints.get(name).getFiles().find(file =>
    /^static\/remoteEntry\.[a-f0-9]+\.js$/.test(file)
  );
  if (!entry) {
    console.error("webpack did not produce a versioned remote entry");
    process.exitCode = 1;
    return;
  }
  fs.writeFileSync(path.join(output, "package.json"), JSON.stringify({
    name,
    version,
    description,
    dependencies,
    jupyterlab: {
      extension: true,
      _build: { load: entry, extension: "./extension" },
    },
  }, null, 2) + "\n");
  const licenses = ["@codemirror/commands", "@codemirror/search", "crelt"];
  fs.writeFileSync(path.join(output, "THIRD-PARTY-LICENSES.txt"), licenses.map(name =>
    name + "\n\n" + fs.readFileSync(path.join(__dirname, "node_modules", name, "LICENSE"), "utf8")
  ).join("\n"));
});
