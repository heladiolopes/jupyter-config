const fs = require("node:fs");
const path = require("node:path");
const webpack = require("webpack");
const pkg = require("./package.json");

const output = path.resolve(__dirname, "..", "_extensions", pkg.name);
const provided = [
  "@jupyterlab/coreutils", "@jupyterlab/docmanager", "@lumino/commands", "@lumino/domutils",
  "@jupyterlab/statusbar", "@lumino/widgets", "@jupyterlab/apputils", "@jupyterlab/notebook",
  "@jupyterlab/filebrowser", "@jupyterlab/settingregistry", "@jupyterlab/ui-components",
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
  const { name, version, description } = pkg;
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
    jupyterlab: {
      extension: true,
      schemaDir: "schemas",
      _build: { load: entry, extension: "./extension" },
    },
  }, null, 2) + "\n");
  const schemas = path.join(output, "schemas", name);
  fs.mkdirSync(schemas, { recursive: true });
  fs.copyFileSync(path.join(__dirname, "plugin.json"), path.join(schemas, "plugin.json"));
  fs.copyFileSync(path.join(output, "package.json"), path.join(schemas, "package.json.orig"));
});
