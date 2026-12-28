package assets

import "embed"

// Desktop contains the complete UI, including its offline TOML parser.
//
//go:embed desktop/app desktop/package.json
var Desktop embed.FS
