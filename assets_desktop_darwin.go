//go:build cgo

package assets

import _ "embed"

// DesktopTOML contains smol-toml with its bundled BSD-3-Clause notice.
//
//go:embed desktop/app/smol-toml.cjs
var DesktopTOML string

//go:embed desktop/jlab-desktop-macos.png
var DesktopIcon []byte
