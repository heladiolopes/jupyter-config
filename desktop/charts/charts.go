// Package charts builds the native client's document-start script.
package charts

import (
	"compress/gzip"
	"embed"
	"encoding/json"
	"io"
	"strconv"
	"strings"
)

//go:embed adapter.js *.js.gz
var files embed.FS

var bundles = []struct {
	name  string
	files []string
}{
	{"vega5", []string{"vega-5.33.1", "vega-lite-5.23.0", "vega-embed-6.29.0"}},
	{"vega6", []string{"vega-6.4.6", "vega-lite-6.5.0", "vega-embed-7.5.0"}},
	{"plotly2", []string{"plotly-2.35.3"}},
	{"plotly3", []string{"plotly-3.7.0"}},
	{"plotly4", []string{"plotly-4.4.0"}},
}

func appendBundle(script *strings.Builder, name string) error {
	file, err := files.Open(name + ".js.gz")
	if err != nil {
		return err
	}
	defer file.Close()
	source, err := gzip.NewReader(file)
	if err != nil {
		return err
	}
	defer source.Close()
	_, err = io.Copy(script, source)
	script.WriteString("\n;\n")
	return err
}

// Script installs the adapter only on the selected JupyterLab route. Each
// bundled runtime initializes on first use and keeps its UMD exports private.
func Script(labPath string, approved map[string][][]byte, externalCharts bool) string {
	path, _ := json.Marshal(labPath)
	var script strings.Builder
	script.WriteString("(() => {\nconst lab = ")
	script.Write(path)
	script.WriteString(`;
let path;
try { path = decodeURIComponent(location.pathname); } catch { return; }
if (path !== lab && path !== lab + "/" &&
    !["/tree", "/workspaces"].some(route => path === lab + route || path.startsWith(lab + route + "/"))) return;
const runtimes = Object.create(null);
`)
	script.WriteString("const externalCharts = " + strconv.FormatBool(externalCharts) + ";\n")
	catalog, _ := json.Marshal(Catalog())
	script.WriteString("const catalog = ")
	script.Write(catalog)
	script.WriteString(";\n")
	for _, bundle := range bundles {
		var source strings.Builder
		for _, name := range bundle.files {
			if err := appendBundle(&source, name); err != nil {
				source.Reset()
				break
			}
		}
		if source.Len() == 0 {
			continue
		}
		appendRuntime(&script, bundle.name, bundle.name, source.String())
	}
	for _, bundle := range Catalog() {
		if sources := approved[bundle.ID]; len(sources) == len(bundle.Files) {
			var source strings.Builder
			for _, data := range sources {
				source.Write(data)
				source.WriteString("\n;\n")
			}
			appendRuntime(&script, bundle.ID, bundle.Runtime, source.String())
		}
	}
	adapter, _ := files.ReadFile("adapter.js")
	script.Write(adapter)
	script.WriteString("\n})();\n")
	return script.String()
}

func appendRuntime(script *strings.Builder, key, runtime, source string) {
	name, _ := json.Marshal(key)
	script.WriteString("runtimes[" + string(name) + "] = () => {\n")
	if strings.HasPrefix(runtime, "vega") {
		script.WriteString("return (function(globalThis, define, module, exports) {\n")
		script.WriteString(source)
		script.WriteString("return globalThis;\n})(Object.create(null));\n")
	} else {
		script.WriteString("const module = {exports: {}};\nconst exports = module.exports, define = undefined;\n")
		script.WriteString(source)
		script.WriteString("return module.exports;\n")
	}
	script.WriteString("};\n")
}
