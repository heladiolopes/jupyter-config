package charts

type CDNFile struct {
	URL    string `json:"url"`
	SHA256 string `json:"-"`
}

type CDNBundle struct {
	ID       string    `json:"id"`
	Title    string    `json:"title"`
	Runtime  string    `json:"-"`
	Requests []string  `json:"requests"`
	Files    []CDNFile `json:"files"`
}

// Requests are the exact strings emitted by the recognized notebook renderers.
// Altair uses major-version aliases for Vega and Vega-Embed. Files pins the
// actual builds approved and downloaded for each complete Altair runtime.
func Catalog() []CDNBundle {
	const npm = "https://cdn.jsdelivr.net/npm/"
	const plotly = "https://cdn.plot.ly/plotly-3.7.0.min.js"
	return []CDNBundle{
		{
			ID: "altair5-5.20.1", Title: "Altair · Vega-Lite 5.20.1", Runtime: "vega5",
			Requests: []string{npm + "vega@5?noext", npm + "vega-lite@5.20.1?noext", npm + "vega-embed@6?noext"},
			Files: []CDNFile{
				{npm + "vega@5.33.1/build/vega.min.js", "463f3db6a40b20e9747b4ed38f37ed0add508838f9141b1cf8366784b07b30c8"},
				{npm + "vega-lite@5.20.1/build/vega-lite.min.js", "cfaa9b39c9dc6ba8749d81dde236cb9d89938978df400640adaf934a790cfae7"},
				{npm + "vega-embed@6.29.0/build/vega-embed.min.js", "12d02acfbe3ec59ef9a37dd4822a2e04e2961b5bbb671bbe661d2221715b99da"},
			},
		},
		{
			ID: "altair6-6.4.1", Title: "Altair · Vega-Lite 6.4.1", Runtime: "vega6",
			Requests: []string{npm + "vega@6?noext", npm + "vega-lite@6.4.1?noext", npm + "vega-embed@7?noext"},
			Files: []CDNFile{
				{npm + "vega@6.4.5/build/vega.min.js", "847bc1e2cd1564ed8448133e3c733699d91aad1f01aacdbff91914ee91fc46c5"},
				{npm + "vega-lite@6.4.1/build/vega-lite.min.js", "6d5035fdd429b4bc6f91f3754426c3f516f3dbd8e08b105cfc2496bed4ebd254"},
				{npm + "vega-embed@7.5.0/build/vega-embed.min.js", "e538a3555ac7481a8ece148524edc28928392021defe73a27933295066e1fe2b"},
			},
		},
		{
			ID: "plotly-3.7.0", Title: "Plotly.js 3.7.0", Runtime: "plotly3",
			Requests: []string{plotly},
			Files:    []CDNFile{{plotly, "8ef4c6ab1369f0019611cbcd2d5b8aafef23e5d19ef58c39d4b4249831fe2180"}},
		},
	}
}
